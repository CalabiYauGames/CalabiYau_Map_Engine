#!/usr/bin/env python3
"""Read the cooked UGCItem DataTable that maps UGC ItemID to game assets.

`UGCItem.uasset`/`.uexp` is a cooked UE 4.25 `UDataTable` whose `RowStruct` is
`PMGame.CyUGCItemTableRow`.  Each row carries the placed Blueprint's soft
object path, the icon the build menu draws for the item, the item category, the
`IfNotColored` flag that decides whether the build menu offers a dye picker, and
`CustomProperty` -- the list of gameplay attributes the item exposes under the
in-game "press G" panel.

`CustomProperty` decides how long an actor's parameter array has to be, and
getting that wrong is not cosmetic: **every record the game writes carries three
dye floats followed by one float per `CustomProperty` entry**, and the game
reads them back without checking the length.  See `read_attribute_table` for
where the defaults come from and `UGC_MAP_FORMAT.md` for the record layout.

Display names are `FText` values that reference the `ST_UGCItem` string table
by key, so the localized text lives in a second cooked package.

The Unreal package format itself lives in `ue_package`; this module only knows
about the three asset types it reads.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Iterator, Sequence

try:  # imported as `tools.ugc_item_table` by Map_Engine's parser adapter
    from .ue_package import (
        PackageResolver,
        Reader,
        UAssetError,
        load_package,
        read_export_prologue,
        read_fname,
        read_name_table,
        read_properties,
        resolve_package,
    )
except ImportError:  # run directly, or with tools/ itself on sys.path
    from ue_package import (  # type: ignore[no-redef]
        PackageResolver,
        Reader,
        UAssetError,
        load_package,
        read_export_prologue,
        read_fname,
        read_name_table,
        read_properties,
        resolve_package,
    )


MAX_TABLE_ROWS = 1_000_000
MAX_STRING_TABLE_ENTRIES = 1_000_000
ITEM_TABLE_PACKAGE = "UGCItem"
ITEM_TABLE_ROW_STRUCT = "CyUGCItemTableRow"
ATTRIBUTE_TABLE_PACKAGE = "UGCCustomAttribute"
ATTRIBUTE_TABLE_ROW_STRUCT = "CyUGCCustomAttributeTableRow"
#: Blueprint class-default properties that declare an item's relationships.
#: `ConnectItemID` is the one-to-one partner written to the file's connect map;
#: `ChildItemID` is the kind of actor that may hang off this one in the
#: main-child map.  See `read_relationships`.
CONNECT_PROPERTY = "ConnectItemID"
CHILD_PROPERTY = "ChildItemID"
#: A scene component carrying these scales itself, and everything under it, from
#: one of the item's own custom parameters.  See `read_param_scale`.
SCALE_PARAM_PROPERTY = "UGCCustomParamScaleName"
SCALE_RATIO_PROPERTY = "ScaleRatio"
NO_INSTANCE_EXTEND_PROPERTY = "bNoInstanceExtend"
CATALOG_SCHEMA_VERSION = 6
MAX_BLUEPRINT_SUPER_DEPTH = 64

# The native roots reached by all shipped UGC item Blueprints. Keep this an
# explicit allow-list: a new actor class can have different persistence rules,
# so silently assigning it the common mode would corrupt authored transforms.
NATIVE_TRANSFORM_MODES = {
    "/Script/PMGame.CyUGCAttributeActor": 2,
    "/Script/PMGame.CyMosaSettingActor": 1,
    "/Script/PMGame.PMUGCSlideActor": 1,
    "/Script/PMGame.PMUGCTriggerActor": 3,
    "/Script/UGC.UGCAtomActor": 1,
    "/Script/UGC.UGCPlaneActor": 2,
    "/Script/UGC.UGCReferencePrefabActor": 1,
    "/Script/UGC.UGCSKPrefabActor": 2,
    "/Script/UGC.UGCSMPrefabActor": 1,
    "/Script/UGC.UGCSMPrefabFunctionalActor": 2,
}


@dataclass(frozen=True)
class ParamScale:
    """Part of a prefab whose size is one of the item's own parameters.

    `CyUGCTransformScene` carries `UGCCustomParamScaleName` and `ScaleRatio`,
    and scales itself -- and therefore its whole subtree -- by
    `stored * ScaleRatio`.  防御塔 is the only item that uses it: its
    `FX_PaoTai_AttackRange` particle system hangs under one whose name is
    `TurretAttackRange` and whose ratio is 0.001, so the twenty-metre ball is
    drawn at exactly the range the tower shoots.

    Without this the ring is a constant, which is worse than no ring: it states
    a number that is not the one the actor was configured with.
    """

    #: The attribute's `Name`, e.g. `TurretAttackRange`.
    attribute: str
    #: Its `UGCCustomAttribute` row ID, so a caller can find the record slot.
    attribute_id: int
    #: Scale = stored value * this.
    ratio: float
    #: Object names of the component templates under the scaling node, which is
    #: what an asset part's `component` field is built from.
    components: tuple[str, ...]

    def as_json(self) -> dict[str, Any]:
        return {
            "attribute": self.attribute,
            "attributeId": self.attribute_id,
            "ratio": self.ratio,
            "components": list(self.components),
        }


@dataclass(frozen=True)
class UGCItem:
    """One `CyUGCItemTableRow` reduced to the fields a viewer can use."""

    item_id: int
    name: str
    description: str
    blueprint: str
    category: str
    colorable: bool
    order: int
    max_count: int
    unlock_type: str
    #: Native map Transform persistence mode resolved from the Blueprint class
    #: hierarchy. Zero is internal-only until `_with_blueprint_facts` resolves it.
    transform_mode: int = 0
    #: The `Texture2D` the game's build menu draws for this item, or "" when
    #: the row names none. `ItemIcon` and `ItemBigicon` are the same asset on
    #: every shipped row, so only one of them is carried.
    icon: str = ""
    #: `CustomProperty`: the `UGCCustomAttribute` row IDs this item exposes, in
    #: the order their floats follow the dye in an actor's parameter array.
    custom_property: tuple[int, ...] = ()
    #: The stored value of each of those attributes when nobody has changed it,
    #: already multiplied by its `ConversionRate` -- i.e. exactly the floats the
    #: game writes after the three dye floats for a freshly placed actor.
    custom_defaults: tuple[float, ...] = ()
    #: `ConnectItemID`: the ItemID of this item's one-to-one partner, or 0.
    #: Placing the item places both, and the file's connect map records the
    #: pair. 89 -> 92 (机关门套件) and 112 -> 113 (传送门) are the only two.
    connect_item_id: int = 0
    #: `ChildItemID`: the ItemID of the actors that may be attached to this one,
    #: or 0. Unlike a connect partner, a child is an ordinary placeable item and
    #: the attachment is a separate act; the file's main-child map records it.
    child_item_id: int = 0
    #: One of this item's custom parameters scaling part of its own prefab, or
    #: None.  See `read_param_scale`; 防御塔's attack-range ring is the only one.
    param_scale: ParamScale | None = None

    def as_json(self) -> dict[str, Any]:
        if self.transform_mode not in (1, 2, 3):
            raise UAssetError(f"ItemID {self.item_id} has no resolved transform mode")
        return {
            "id": self.item_id,
            "name": self.name,
            "description": self.description,
            "blueprint": self.blueprint,
            "category": self.category,
            "colorable": self.colorable,
            "order": self.order,
            "maxCount": self.max_count,
            "unlockType": self.unlock_type,
            "transformMode": self.transform_mode,
            "icon": self.icon,
            "customProperty": list(self.custom_property),
            "customDefaults": list(self.custom_defaults),
            "connectItemId": self.connect_item_id,
            "childItemId": self.child_item_id,
            "paramScale": self.param_scale.as_json() if self.param_scale else None,
        }


def _enum_value(tag: Any) -> str:
    if tag is None or not isinstance(tag.value, str):
        return ""
    _, _, leaf = tag.value.rpartition("::")
    return leaf


def _int_value(tag: Any, default: int = 0) -> int:
    return tag.value if tag is not None and isinstance(tag.value, int) else default


def _float_value(tag: Any, default: float = 0.0) -> float:
    if tag is None or isinstance(tag.value, bool) or not isinstance(tag.value, (int, float)):
        return default
    return float(tag.value)


def _int_array(tag: Any) -> tuple[int, ...]:
    """An `TArray<int32>` column, with anything unreadable read as empty."""

    if tag is None or not isinstance(tag.value, (list, tuple)):
        return ()
    return tuple(value for value in tag.value if isinstance(value, int) and not isinstance(value, bool))


def _text_key(tag: Any) -> str:
    if tag is None or not isinstance(tag.value, tuple) or len(tag.value) != 2:
        return ""
    return tag.value[1]


def _soft_path(tag: Any) -> str:
    """A `SoftObjectProperty`'s target, with the unset sentinel read as unset."""

    if tag is None or not isinstance(tag.value, str) or tag.value == "None":
        return ""
    return tag.value


def read_string_table(uasset: bytes, uexp: bytes) -> dict[str, str]:
    """Return the key to source-string map of a cooked `UStringTable`."""

    names = read_name_table(uasset)
    reader = Reader(uexp, "string table export")
    read_export_prologue(reader, names=names)
    reader.string("table namespace")
    entry_count = reader.i32("string table entry count")
    if not 0 <= entry_count <= MAX_STRING_TABLE_ENTRIES:
        raise UAssetError("string table entry count exceeds the reader safety limit")
    entries: dict[str, str] = {}
    for index in range(entry_count):
        key = reader.string(f"string table key[{index}]")
        entries[key] = reader.string(f"string table source[{index}]")
    return entries


def _iter_rows(reader: Reader, names: tuple[str, ...], row_count: int) -> Iterator[tuple[str, dict[str, Any]]]:
    for index in range(row_count):
        row_name = read_fname(reader, names, f"row[{index}] name")
        yield row_name, read_properties(reader, names=names)


def _open_row_block(uasset: bytes, uexp: bytes, row_struct: str) -> tuple[Reader, tuple[str, ...], int]:
    names = read_name_table(uasset)
    if row_struct not in names:
        raise UAssetError(f"package does not reference {row_struct}")
    reader = Reader(uexp, "data table export")
    read_export_prologue(reader, names=names)
    row_count = reader.i32("data table row count")
    if not 0 <= row_count <= MAX_TABLE_ROWS:
        raise UAssetError("data table row count exceeds the reader safety limit")
    return reader, names, row_count


def _check_rows_consumed(reader: Reader, uexp: bytes) -> None:
    """A cooked `.uexp` ends with the package tag; landing exactly on it proves
    the row layout was walked correctly rather than merely plausibly."""

    if reader.offset != len(uexp) - 4:
        raise UAssetError(
            f"data table rows ended at {reader.offset}, expected {len(uexp) - 4}"
        )


def read_blueprint_defaults(
    paks_root: Path,
    blueprint: str,
    resolver: PackageResolver | None = None,
) -> dict[str, Any]:
    """Return the class-default properties of a cooked Blueprint.

    A cooked `.uasset` keeps one `Default__<Class>_C` export holding the values
    the class was authored with, which is where an item's relationship to other
    items is declared.  The graph does not survive the cook, but these do.
    """

    package = resolver.load(blueprint) if resolver is not None else load_package(resolve_package(paks_root, blueprint))
    default = next((export for export in package.exports if export.object_name.startswith("Default__")), None)
    if default is None:
        return {}
    uexp = package.uexp
    start = default.serial_offset - package.summary.total_header_size
    if start < 0 or start + default.serial_size > len(uexp):
        raise UAssetError(f"'{blueprint}' class defaults lie outside its .uexp")
    reader = Reader(uexp[start: start + default.serial_size], "class defaults")
    return read_properties(reader, names=package.names)


def read_param_scale(
    paks_root: Path | str,
    blueprint: str,
    attribute_ids: dict[str, int],
    resolver: PackageResolver | None = None,
) -> ParamScale | None:
    """Find the component a custom parameter scales, and everything under it.

    A `CyUGCTransformScene` node in the Blueprint's construction script carries
    `UGCCustomParamScaleName` and `ScaleRatio` and applies `stored * ratio` to
    itself; its `ChildNodes` inherit that, so the answer is a subtree rather
    than one component.  For 防御塔 the subtree is the `ParticleSystem` whose
    template is `FX_PaoTai_AttackRange` -- the attack-range ring -- while the
    tower body hangs off the native root and keeps its size.

    Returns None for items that scale nothing, which is the common path.
    """

    if not blueprint:
        return None
    root = Path(paks_root)
    package = resolver.load(blueprint) if resolver is not None else load_package(resolve_package(root, blueprint))
    if SCALE_PARAM_PROPERTY not in package.names:
        return None
    uexp = package.uexp
    header = package.summary.total_header_size
    nodes: dict[str, dict[str, Any]] = {}
    for export in package.exports:
        start = export.serial_offset - header
        if start < 0 or start + export.serial_size > len(uexp):
            continue
        reader = Reader(uexp[start: start + export.serial_size], export.object_name)
        try:
            nodes[export.object_name] = read_properties(reader, names=package.names)
        except UAssetError:
            continue

    def name_of(index: Any) -> str:
        return package.exports[index - 1].object_name if isinstance(index, int) and 0 < index <= len(package.exports) else ""

    # The node whose *template* carries the two properties is not the node that
    # lists the children; find the template first, then the node holding it.
    template = next((name for name, props in nodes.items() if SCALE_PARAM_PROPERTY in props), None)
    if template is None:
        return None
    settings = nodes[template]
    attribute = settings[SCALE_PARAM_PROPERTY].value
    if not isinstance(attribute, str) or attribute not in attribute_ids:
        raise UAssetError(f"'{blueprint}' scales by '{attribute}', which UGCCustomAttribute does not define")
    owner = next(
        (name for name, props in nodes.items()
         if name.startswith("SCS_Node") and name_of(getattr(props.get("ComponentTemplate"), "value", None)) == template),
        None,
    )
    components: list[str] = [template]
    if owner is not None:
        # Breadth-first over ChildNodes: everything under the scaling node is
        # scaled with it, however deep.
        queue = [owner]
        seen = {owner}
        while queue:
            props = nodes.get(queue.pop(), {})
            for child in getattr(props.get("ChildNodes"), "value", []) or []:
                child_name = name_of(child)
                if not child_name or child_name in seen:
                    continue
                seen.add(child_name)
                queue.append(child_name)
                child_template = name_of(getattr(nodes.get(child_name, {}).get("ComponentTemplate"), "value", None))
                if child_template:
                    components.append(child_template)
    return ParamScale(
        attribute=attribute,
        attribute_id=attribute_ids[attribute],
        ratio=_float_value(settings.get(SCALE_RATIO_PROPERTY), 1.0),
        components=tuple(components),
    )


def read_relationships(
    paks_root: Path | str,
    blueprint: str,
    resolver: PackageResolver | None = None,
) -> tuple[int, int]:
    """Return `(ConnectItemID, ChildItemID)` for one item's Blueprint.

    These are the two ways the game relates one placed actor to another, and
    which is which decides how the editor has to behave:

    - **`ConnectItemID`** is a one-to-one partner that has no menu entry of its
      own (92 and 113 are the only two items with a blank display name). Placing
      the parent places both, and the file's connect map pairs their actor IDs.
    - **`ChildItemID`** names a kind of actor that may be *attached* to this one
      later. Children are ordinary placeable items -- 得分区, 移动路径, 复活点 --
      so the attachment is a separate act, recorded in the main-child map, and a
      child with no parent is still a legal actor.

    Zero for either means "no such relationship".
    """

    if not blueprint:
        return 0, 0
    defaults = read_blueprint_defaults(Path(paks_root), blueprint, resolver)
    return _int_value(defaults.get(CONNECT_PROPERTY)), _int_value(defaults.get(CHILD_PROPERTY))


def _generated_class(package: Any, object_path: str) -> Any:
    """Find the `BlueprintGeneratedClass` named by an object path."""

    _, separator, object_name = object_path.partition(".")
    if not separator or not object_name:
        raise UAssetError(f"Blueprint path '{object_path}' names no object")
    classes = tuple(package.exports_of_class("BlueprintGeneratedClass"))
    # A table row names the Blueprint asset, whose generated class adds `_C`.
    # A super import already names the generated class itself. Try exact first
    # so a parent such as `Foo_C` does not accidentally become `Foo_C_C`.
    for expected in (object_name, f"{object_name}_C"):
        matches = [export for export in classes if export.object_name == expected]
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            raise UAssetError(f"'{object_path}' has duplicate generated class '{expected}'")
    raise UAssetError(
        f"'{object_path}' has no matching BlueprintGeneratedClass "
        f"(found {[export.object_name for export in classes]})"
    )


def _no_instance_extend_override(package: Any, generated_class: Any) -> bool | None:
    """Return an explicitly serialized CDO override, or None if inherited."""

    default_name = f"Default__{generated_class.object_name}"
    defaults = [export for export in package.exports if export.object_name == default_name]
    if not defaults:
        return None
    if len(defaults) != 1:
        raise UAssetError(f"generated class '{generated_class.object_name}' has duplicate CDO exports")
    tag = package.properties_of(defaults[0]).get(NO_INSTANCE_EXTEND_PROPERTY)
    if tag is None:
        return None
    if tag.type_name != "BoolProperty" or not isinstance(tag.value, bool):
        raise UAssetError(
            f"{default_name}.{NO_INSTANCE_EXTEND_PROPERTY} is not a readable BoolProperty"
        )
    return tag.value


def _resolve_transform_mode(
    resolver: PackageResolver,
    blueprint: str,
) -> tuple[int, tuple[Path, ...]]:
    """Resolve a Blueprint's mode and the cooked packages that decided it."""

    if not blueprint:
        raise UAssetError("item Blueprint path is empty")
    package = resolver.load(blueprint)
    generated_class = _generated_class(package, blueprint)
    inherited_override: bool | None = None
    visited: set[tuple[str, str]] = set()
    package_paths: list[Path] = []

    for _ in range(MAX_BLUEPRINT_SUPER_DEPTH):
        package_path = Path(package.path)
        if package_path not in package_paths:
            package_paths.append(package_path)
        identity = (str(package.path), generated_class.object_name)
        if identity in visited:
            raise UAssetError(f"Blueprint superclass cycle at '{generated_class.object_name}'")
        visited.add(identity)
        if inherited_override is None:
            inherited_override = _no_instance_extend_override(package, generated_class)

        super_index = generated_class.super_index
        if super_index > 0:
            if super_index > len(package.exports):
                raise UAssetError(
                    f"'{generated_class.object_name}' has invalid local superclass index {super_index}"
                )
            generated_class = package.exports[super_index - 1]
            if package.export_class_name(generated_class) != "BlueprintGeneratedClass":
                raise UAssetError(
                    f"'{identity[1]}' local superclass '{generated_class.object_name}' is not a BlueprintGeneratedClass"
                )
            continue
        if super_index == 0:
            raise UAssetError(f"'{generated_class.object_name}' has no superclass")

        parent = package.import_object_path(super_index)
        if parent.startswith("/Script/"):
            mode = NATIVE_TRANSFORM_MODES.get(parent)
            if mode is None:
                raise UAssetError(
                    f"unknown native UGC root '{parent}' for Blueprint '{blueprint}'"
                )
            return (3 if inherited_override is True else mode), tuple(package_paths)
        if not parent.startswith("/"):
            raise UAssetError(
                f"'{generated_class.object_name}' has unresolved superclass index {super_index}"
            )
        package = resolver.load(parent)
        generated_class = _generated_class(package, parent)

    raise UAssetError(
        f"Blueprint '{blueprint}' exceeds {MAX_BLUEPRINT_SUPER_DEPTH} superclass levels"
    )


def resolve_transform_mode(resolver: PackageResolver, blueprint: str) -> int:
    """Resolve a Blueprint's native root and its effective persistence mode."""

    return _resolve_transform_mode(resolver, blueprint)[0]


@dataclass(frozen=True)
class UGCAttribute:
    """One `CyUGCCustomAttributeTableRow`: a gameplay value a player can set.

    The in-game panel (`UGCCustomParamItem.lua`) shows `stored / conversion_rate`
    and writes back `shown * conversion_rate`, so `default_value` below is the
    *stored* form -- what a freshly placed actor's parameter array contains.
    """

    attribute_id: int
    #: The row's own name, e.g. `TurretTargetCamp`. Not shown; it is the prefix
    #: the string table keys a switch's value labels by.
    name: str
    #: The localized label the panel puts beside the control.
    description: str
    #: 1 draws a slider with + / - ; 2 and 3 draw one button per value.
    kind: int
    conversion_rate: float
    #: Stored value when nobody has changed it: `Default * ConversionRate`.
    default_value: float
    #: Bounds and granularity, in *shown* units -- the panel clamps before it
    #: multiplies, so these are not comparable with `default_value`.
    minimum: int
    maximum: int
    step: int
    #: For a switch, the label of each value, in ascending order.
    options: tuple[tuple[int, str], ...] = ()

    def as_json(self) -> dict[str, Any]:
        return {
            "id": self.attribute_id,
            "name": self.name,
            "description": self.description,
            "kind": self.kind,
            "conversionRate": self.conversion_rate,
            "default": self.default_value,
            "min": self.minimum,
            "max": self.maximum,
            "step": self.step,
            "options": [{"value": value, "label": label} for value, label in self.options],
        }


def read_attribute_table(uasset: bytes, uexp: bytes, strings: dict[str, str] | None = None) -> tuple[UGCAttribute, ...]:
    """Decode `UGCCustomAttribute`, resolving display text through `strings`.

    A switch's value labels are keyed by the row's `Name` with the value glued
    on -- `TurretTargetCamp1`, `TurretTargetCamp2` -- which is exactly what
    `UGCCustomParamItem:UpdateSwitchBar` looks up, so they are gathered here
    rather than left to a caller to guess at.
    """

    reader, names, row_count = _open_row_block(uasset, uexp, ATTRIBUTE_TABLE_ROW_STRUCT)
    lookup = strings or {}
    attributes: list[UGCAttribute] = []
    seen: set[int] = set()
    for row_name, row in _iter_rows(reader, names, row_count):
        attribute_id = _int_value(row.get("Id"), default=-1)
        if attribute_id < 0:
            raise UAssetError(f"attribute row '{row_name}' has no usable Id column")
        if attribute_id in seen:
            raise UAssetError(f"attribute row '{row_name}' repeats attribute ID {attribute_id}")
        seen.add(attribute_id)
        name = row["Name"].value if "Name" in row and isinstance(row["Name"].value, str) else ""
        rate = _float_value(row.get("ConversionRate"), 1.0)
        kind = _int_value(row.get("Type"), default=1)
        minimum = _int_value(row.get("Min"))
        maximum = _int_value(row.get("Max"))
        step = max(_int_value(row.get("Step"), default=1), 1)
        options: list[tuple[int, str]] = []
        if kind != 1 and name:
            value = minimum
            while value <= maximum:
                label = lookup.get(f"{name}{value}")
                if label:
                    options.append((value, label))
                value += step
        attributes.append(UGCAttribute(
            attribute_id=attribute_id,
            name=name,
            description=lookup.get(_text_key(row.get("Desc")), ""),
            kind=kind,
            conversion_rate=rate,
            default_value=_float_value(row.get("Default")) * rate,
            minimum=minimum,
            maximum=maximum,
            step=step,
            options=tuple(options),
        ))
    _check_rows_consumed(reader, uexp)
    return tuple(sorted(attributes, key=lambda attribute: attribute.attribute_id))


def read_item_table(
    uasset: bytes,
    uexp: bytes,
    strings: dict[str, str] | None = None,
    attribute_defaults: dict[int, float] | None = None,
) -> tuple[UGCItem, ...]:
    """Decode `UGCItem` rows, resolving display text through `strings`."""

    reader, names, row_count = _open_row_block(uasset, uexp, ITEM_TABLE_ROW_STRUCT)
    lookup = strings or {}
    attributes = attribute_defaults if attribute_defaults is not None else {}
    items: list[UGCItem] = []
    seen: set[int] = set()
    for row_name, row in _iter_rows(reader, names, row_count):
        # The row name is a stale CSV import artifact; shipped rows can
        # disagree with their Id column.  UGCItemProxy.lua keys its config
        # by `tostring(itemInfo.Id)`, and the ST_UGCItem keys follow Id too, so
        # Id is the identifier that `.data` actor records refer to.
        item_id = _int_value(row.get("Id"), default=-1)
        if item_id < 0:
            raise UAssetError(f"row '{row_name}' has no usable Id column")
        if item_id in seen:
            raise UAssetError(f"row '{row_name}' repeats ItemID {item_id}")
        seen.add(item_id)
        blueprint = row["BluePrint"].value if "BluePrint" in row else ""
        custom_property = _int_array(row.get("CustomProperty"))
        # An attribute the table does not define would silently shorten the
        # parameter array, and the array's *length* is what the game indexes.
        missing = [attribute for attribute in custom_property if attribute not in attributes]
        if missing:
            raise UAssetError(
                f"ItemID {item_id} names custom attribute(s) {missing} that "
                f"{ATTRIBUTE_TABLE_PACKAGE} does not define"
            )
        items.append(
            UGCItem(
                item_id=item_id,
                name=lookup.get(_text_key(row.get("ItemName")), ""),
                description=lookup.get(_text_key(row.get("ItemDesc")), ""),
                blueprint=blueprint if isinstance(blueprint, str) else "",
                category=_enum_value(row.get("ItemCategory")),
                colorable=_int_value(row.get("IfNotColored")) == 0,
                order=_int_value(row.get("ItemOrder")),
                max_count=_int_value(row.get("ItemMaxnum")),
                unlock_type=_enum_value(row.get("UnlockType")),
                icon=_soft_path(row.get("ItemIcon")),
                custom_property=custom_property,
                custom_defaults=tuple(attributes[attribute] for attribute in custom_property),
            )
        )

    _check_rows_consumed(reader, uexp)
    return tuple(sorted(items, key=lambda item: item.item_id))


def _string_table_id(uasset: bytes, uexp: bytes) -> str:
    """Return the string-table object path the first row's text points at."""

    reader, names, row_count = _open_row_block(uasset, uexp, ITEM_TABLE_ROW_STRUCT)
    for _, row in _iter_rows(reader, names, min(row_count, 1)):
        tag = row.get("ItemName")
        if tag is not None and isinstance(tag.value, tuple) and len(tag.value) == 2:
            return tag.value[0]
    return ""


def _read_package_parts(base: Path) -> tuple[bytes, bytes]:
    uasset, uexp = base.with_suffix(".uasset"), base.with_suffix(".uexp")
    for path in (uasset, uexp):
        if not path.is_file():
            raise UAssetError(f"cooked package part does not exist: '{path}'")
    return uasset.read_bytes(), uexp.read_bytes()


def _table_base(paks_root: Path, package: str) -> Path:
    base = paks_root / package
    if base.with_suffix(".uasset").is_file():
        return base
    matches = sorted(paks_root.rglob(f"{package}.uasset"))
    if len(matches) != 1:
        raise UAssetError(f"could not find a unique {package}.uasset under '{paks_root}'")
    return matches[0].with_suffix("")


def _item_table_base(paks_root: Path) -> Path:
    return _table_base(paks_root, ITEM_TABLE_PACKAGE)


def load_item_catalog(paks_root: Path | str) -> tuple[UGCItem, ...]:
    """Read `UGCItem`, its string table and its attribute table from a pak.

    The string table is best-effort -- a display name is an enrichment. The
    attribute table is not: without it the published parameter defaults would be
    silently short, and an actor record with too few parameters is what makes
    the game crash on load, so a missing one fails the bake.

    Each row's Blueprint is then opened for its relationship columns. That is
    one extra package per row, and it is worth it: an item's partner and child
    IDs are declared only there, and a writer that does not know them produces
    half a 传送门. An unreadable Blueprint fails the bake rather than being
    skipped -- all shipped rows are expected to resolve, so a failure means the
    pak is wrong.
    """

    root = Path(paks_root)
    uasset, uexp = _read_package_parts(_item_table_base(root))
    strings = _item_strings(root, uasset, uexp)
    attributes = load_attribute_table(root, strings)
    items = read_item_table(uasset, uexp, strings, default_values(attributes))
    ids_by_name = {attribute.name: attribute.attribute_id for attribute in attributes if attribute.name}
    resolver = PackageResolver(root)
    return tuple(_with_blueprint_facts(root, item, ids_by_name, resolver) for item in items)


def load_attribute_table(paks_root: Path | str, strings: dict[str, str] | None = None) -> tuple[UGCAttribute, ...]:
    """Read `UGCCustomAttribute` from an extracted pak."""

    root = Path(paks_root)
    if strings is None:
        strings = _item_strings(root)
    return read_attribute_table(*_read_package_parts(_table_base(root, ATTRIBUTE_TABLE_PACKAGE)), strings)


def default_values(attributes: Sequence[UGCAttribute]) -> dict[int, float]:
    """Attribute ID to the stored value a freshly placed actor carries."""

    return {attribute.attribute_id: attribute.default_value for attribute in attributes}


def _with_blueprint_facts(
    paks_root: Path,
    item: UGCItem,
    attribute_ids: dict[str, int],
    resolver: PackageResolver,
) -> UGCItem:
    """Everything about an item that only its cooked Blueprint knows."""

    try:
        connect, child = read_relationships(paks_root, item.blueprint, resolver)
        scale = read_param_scale(paks_root, item.blueprint, attribute_ids, resolver)
        transform_mode = resolve_transform_mode(resolver, item.blueprint)
    except (UAssetError, OSError) as exc:
        raise UAssetError(f"ItemID {item.item_id}: cannot read '{item.blueprint}': {exc}") from exc
    return replace(
        item,
        connect_item_id=connect,
        child_item_id=child,
        param_scale=scale,
        transform_mode=transform_mode,
    )


def _item_strings(paks_root: Path, uasset: bytes | None = None, uexp: bytes | None = None) -> dict[str, str]:
    """The `ST_UGCItem` entries the item and attribute tables point at.

    Best-effort: a display name is an enrichment, and a catalog with raw IDs in
    it is far better than no catalog. Everything that changes written bytes --
    the parameter defaults, the relationships -- fails the bake instead.
    """

    if uasset is None or uexp is None:
        uasset, uexp = _read_package_parts(_item_table_base(paks_root))
    table_id = _string_table_id(uasset, uexp)
    if not table_id:
        return {}
    try:
        return read_string_table(*_read_package_parts(resolve_package(paks_root, table_id)))
    except UAssetError:
        return {}


def _update_package_digest(digest: Any, root: Path, base: Path) -> None:
    """Add one named `.uasset`/`.uexp` pair without concatenation ambiguity."""

    resolved_root = root.resolve()
    resolved_base = base.resolve()
    try:
        label = resolved_base.relative_to(resolved_root).as_posix()
    except ValueError:
        label = resolved_base.as_posix()
    encoded_label = label.encode("utf-8")
    digest.update(len(encoded_label).to_bytes(4, "little"))
    digest.update(encoded_label)
    for suffix in (".uasset", ".uexp"):
        path = resolved_base.with_suffix(suffix)
        if not path.is_file():
            raise UAssetError(f"cooked package part does not exist: '{path}'")
        payload = path.read_bytes()
        digest.update(suffix.encode("ascii"))
        digest.update(len(payload).to_bytes(8, "little"))
        digest.update(payload)


def catalog_source_sha256(
    paks_root: Path,
    items: Sequence[UGCItem] | None = None,
) -> str:
    """Digest every cooked package that can change the published catalog.

    The attribute table is in here because a change to a `Default` or a
    `ConversionRate` changes the bytes a placed actor is written with, so a
    catalog baked before that change is stale even though `UGCItem` did not move.
    Each item's Blueprint superclass chain is included because its CDO and
    native root decide `transformMode`; the item Blueprint also carries the
    relationship and parameter-scale facts published beside that mode.
    """

    root = Path(paks_root)
    digest = hashlib.sha256()
    table_bases: list[Path] = []
    for package in (ITEM_TABLE_PACKAGE, ATTRIBUTE_TABLE_PACKAGE):
        try:
            table_bases.append(_table_base(root, package))
        except UAssetError:
            return ""
    for base in table_bases:
        _update_package_digest(digest, root, base)

    resolved_items = tuple(items) if items is not None else load_item_catalog(root)
    resolver = PackageResolver(root)
    blueprint_bases: set[Path] = set()
    for item in resolved_items:
        _, dependencies = _resolve_transform_mode(resolver, item.blueprint)
        blueprint_bases.update(dependencies)
    for base in sorted(blueprint_bases, key=lambda path: path.as_posix().casefold()):
        _update_package_digest(digest, root, base)
    return digest.hexdigest()


def catalog_as_json(
    items: tuple[UGCItem, ...],
    attributes: tuple[UGCAttribute, ...] = (),
    *,
    source_sha256: str = "",
) -> dict[str, Any]:
    return {
        "schemaVersion": CATALOG_SCHEMA_VERSION,
        "sourceSha256": source_sha256,
        "itemCount": len(items),
        "items": [item.as_json() for item in items],
        # Every attribute, not only the referenced ones: an item's
        # `customProperty` is the index into this list, so a catalog missing one
        # would leave a control the panel cannot label.
        "attributes": [attribute.as_json() for attribute in attributes],
    }


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("paks", type=Path, help="extracted pak root containing UGCItem.uasset")
    parser.add_argument("--json", type=Path, help="write the catalog to this path instead of stdout")
    parser.add_argument("--id", type=int, action="append", help="print only these ItemIDs")
    return parser


def main(argv: list[str] | None = None) -> int:
    arguments = _build_parser().parse_args(argv)
    try:
        items = load_item_catalog(arguments.paks)
        attributes = load_attribute_table(arguments.paks)
        source_sha256 = catalog_source_sha256(Path(arguments.paks), items)
    except UAssetError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    if arguments.id:
        wanted = set(arguments.id)
        items = tuple(item for item in items if item.item_id in wanted)
    catalog = catalog_as_json(items, attributes, source_sha256=source_sha256)
    if arguments.json:
        arguments.json.write_text(
            json.dumps(catalog, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        print(f"wrote {len(items)} items to {arguments.json}")
        return 0
    for item in items:
        paint = "paintable" if item.colorable else "fixed"
        # `3 + n` is the parameter-array length an actor of this item must have.
        params = f"params {3 + len(item.custom_property)}"
        link = ""
        if item.connect_item_id:
            link = f"pair->{item.connect_item_id}"
        elif item.child_item_id:
            link = f"children->{item.child_item_id}"
        print(
            f"{item.item_id:>5}  {item.name or '?':<16} {item.category:<17} "
            f"{paint:<9} {params:<10} {link:<14} {item.blueprint}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
