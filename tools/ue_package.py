#!/usr/bin/env python3
"""Read the parts of a cooked UE 4.25 package that asset recovery needs.

A cooked package is split across `.uasset` (summary, name table, import table,
export table) and `.uexp` (the serialized export bodies).  This module exposes
just enough of that format to answer "which object is this, and what are its
tagged properties":

- the package summary and its FName table,
- the import and export tables plus `FPackageIndex` resolution,
- one export's tagged properties, located by class name.

Mesh render data, textures and Blueprint bytecode are out of scope; recovering
geometry is an offline job for a full extractor such as CUE4Parse or UModel.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator


PACKAGE_FILE_TAG = 0x9E2A83C1
CURRENT_LEGACY_FILE_VERSION = -7
NAME_HASHES_SERIALIZED_VERSION = 504
# Shipped packages are cooked unversioned: both version fields are zero and the
# reader must assume the engine that cooked them.  These paks are UE 4.25.
UNVERSIONED_PACKAGE_FILE_VERSION = 518
PKG_FILTER_EDITOR_ONLY = 0x80000000
# FObjectExport for UE 4.25, after every version-gated field is present.
EXPORT_ENTRY_SIZE = 104
IMPORT_ENTRY_SIZE = 28
MAX_NAMES = 1_000_000
MAX_ENTRIES = 1_000_000
MAX_STRING_UNITS = 1_000_000
MAX_PROPERTIES_PER_OBJECT = 4_096
TEXT_HISTORY_STRING_TABLE_ENTRY = 11


class UAssetError(ValueError):
    """Raised when a cooked package cannot be read as the expected asset."""


class Reader:
    """Bounds-checked little-endian cursor over one cooked package segment."""

    def __init__(self, data: bytes, label: str) -> None:
        self.data = data
        self.label = label
        self.offset = 0

    def take(self, count: int, field: str) -> bytes:
        if count < 0 or self.offset + count > len(self.data):
            raise UAssetError(f"{self.label} is truncated reading {field}")
        chunk = self.data[self.offset : self.offset + count]
        self.offset += count
        return chunk

    def i32(self, field: str) -> int:
        return struct.unpack("<i", self.take(4, field))[0]

    def u32(self, field: str) -> int:
        return struct.unpack("<I", self.take(4, field))[0]

    def i64(self, field: str) -> int:
        return struct.unpack("<q", self.take(8, field))[0]

    def i8(self, field: str) -> int:
        return struct.unpack("<b", self.take(1, field))[0]

    def f32(self, field: str) -> float:
        return struct.unpack("<f", self.take(4, field))[0]

    def skip(self, count: int, field: str) -> None:
        self.take(count, field)

    def string(self, field: str) -> str:
        length = self.i32(f"{field} length")
        if length == 0:
            return ""
        if abs(length) > MAX_STRING_UNITS:
            raise UAssetError(f"{self.label} {field} exceeds the reader safety limit")
        if length > 0:
            raw = self.take(length, field)
            if raw[-1:] != b"\x00":
                raise UAssetError(f"{self.label} {field} is not NUL terminated")
            return raw[:-1].decode("utf-8", errors="replace")
        raw = self.take(-length * 2, field)
        if raw[-2:] != b"\x00\x00":
            raise UAssetError(f"{self.label} {field} is not NUL terminated")
        return raw[:-2].decode("utf-16-le", errors="replace")


@dataclass(frozen=True)
class Summary:
    file_version: int
    total_header_size: int
    name_count: int
    name_offset: int
    export_count: int
    export_offset: int
    import_count: int
    import_offset: int


@dataclass(frozen=True)
class ObjectImport:
    class_package: str
    class_name: str
    outer_index: int
    object_name: str


@dataclass(frozen=True)
class ObjectExport:
    class_index: int
    super_index: int
    outer_index: int
    object_name: str
    serial_size: int
    serial_offset: int


@dataclass(frozen=True)
class PropertyTag:
    name: str
    type_name: str
    struct_name: str
    value: Any


def read_summary(uasset: bytes) -> Summary:
    """Parse the UE 4.25 package summary up to the export table offsets."""

    reader = Reader(uasset, "package summary")
    if reader.u32("package tag") != PACKAGE_FILE_TAG:
        raise UAssetError("package tag is not a cooked Unreal package")
    legacy_version = reader.i32("legacy file version")
    if not -8 <= legacy_version <= CURRENT_LEGACY_FILE_VERSION:
        raise UAssetError(f"unsupported legacy package version {legacy_version}")
    if legacy_version != -4:
        reader.skip(4, "legacy UE3 version")
    file_version = reader.i32("file version")
    licensee_version = reader.i32("licensee file version")
    if file_version == 0 and licensee_version == 0:
        file_version = UNVERSIONED_PACKAGE_FILE_VERSION
    if legacy_version <= -2:
        custom_version_count = reader.i32("custom version count")
        if not 0 <= custom_version_count <= MAX_ENTRIES:
            raise UAssetError("custom version count exceeds the reader safety limit")
        reader.skip(custom_version_count * 20, "custom versions")
    total_header_size = reader.i32("total header size")
    reader.string("folder name")
    package_flags = reader.u32("package flags")
    name_count = reader.i32("name count")
    name_offset = reader.i32("name offset")
    # PKG_FilterEditorOnly, which every cooked package sets, also suppresses the
    # localization id that would otherwise sit between the name and export tables.
    if file_version >= 516 and not package_flags & PKG_FILTER_EDITOR_ONLY:
        reader.string("localization id")
    reader.skip(8, "gatherable text data count and offset")
    export_count = reader.i32("export count")
    export_offset = reader.i32("export offset")
    import_count = reader.i32("import count")
    import_offset = reader.i32("import offset")
    for count, offset, label in (
        (name_count, name_offset, "name"),
        (export_count, export_offset, "export"),
        (import_count, import_offset, "import"),
    ):
        if not 0 <= count <= MAX_ENTRIES:
            raise UAssetError(f"{label} count exceeds the reader safety limit")
        if not 0 <= offset <= len(uasset):
            raise UAssetError(f"{label} table offset is outside the package")
    return Summary(
        file_version=file_version,
        total_header_size=total_header_size,
        name_count=name_count,
        name_offset=name_offset,
        export_count=export_count,
        export_offset=export_offset,
        import_count=import_count,
        import_offset=import_offset,
    )


def read_name_table(uasset: bytes, summary: Summary | None = None) -> tuple[str, ...]:
    """Return the package's FName table in serialized order."""

    resolved = summary or read_summary(uasset)
    reader = Reader(uasset, "name table")
    reader.offset = resolved.name_offset
    hash_size = 4 if resolved.file_version >= NAME_HASHES_SERIALIZED_VERSION else 0
    names: list[str] = []
    for index in range(resolved.name_count):
        names.append(reader.string(f"name[{index}]"))
        reader.skip(hash_size, f"name[{index}] hashes")
    return tuple(names)


def read_fname(reader: Reader, names: tuple[str, ...], field: str) -> str:
    index = reader.i32(f"{field} index")
    number = reader.i32(f"{field} number")
    if not 0 <= index < len(names):
        raise UAssetError(f"{field} references name {index} outside the name table")
    return names[index] if number == 0 else f"{names[index]}_{number - 1}"


def read_imports(uasset: bytes, summary: Summary, names: tuple[str, ...]) -> tuple[ObjectImport, ...]:
    reader = Reader(uasset, "import table")
    reader.offset = summary.import_offset
    entries: list[ObjectImport] = []
    for index in range(summary.import_count):
        entries.append(
            ObjectImport(
                class_package=read_fname(reader, names, f"import[{index}] class package"),
                class_name=read_fname(reader, names, f"import[{index}] class name"),
                outer_index=reader.i32(f"import[{index}] outer"),
                object_name=read_fname(reader, names, f"import[{index}] object name"),
            )
        )
    return tuple(entries)


def read_exports(uasset: bytes, summary: Summary, names: tuple[str, ...]) -> tuple[ObjectExport, ...]:
    """Read the export table, assuming the UE 4.25 field set."""

    if summary.export_count and summary.file_version < 511:
        raise UAssetError("packages older than 64-bit export sizes are unsupported")
    reader = Reader(uasset, "export table")
    reader.offset = summary.export_offset
    entries: list[ObjectExport] = []
    for index in range(summary.export_count):
        start = reader.offset
        class_index = reader.i32(f"export[{index}] class")
        super_index = reader.i32(f"export[{index}] super")
        reader.skip(4, f"export[{index}] template")
        outer_index = reader.i32(f"export[{index}] outer")
        object_name = read_fname(reader, names, f"export[{index}] object name")
        reader.skip(4, f"export[{index}] object flags")
        serial_size = reader.i64(f"export[{index}] serial size")
        serial_offset = reader.i64(f"export[{index}] serial offset")
        entries.append(
            ObjectExport(
                class_index=class_index,
                super_index=super_index,
                outer_index=outer_index,
                object_name=object_name,
                serial_size=serial_size,
                serial_offset=serial_offset,
            )
        )
        reader.offset = start + EXPORT_ENTRY_SIZE
    return tuple(entries)


@dataclass(frozen=True)
class Package:
    """One cooked package with the tables needed to walk its exports."""

    path: Path
    summary: Summary
    names: tuple[str, ...]
    imports: tuple[ObjectImport, ...]
    exports: tuple[ObjectExport, ...]
    uexp: bytes

    def index_name(self, package_index: int) -> str:
        """Resolve an FPackageIndex to an object name, or '' for null."""

        if package_index > 0:
            entry = self.exports[package_index - 1] if package_index <= len(self.exports) else None
            return "" if entry is None else entry.object_name
        if package_index < 0:
            entry = self.imports[-package_index - 1] if -package_index <= len(self.imports) else None
            return "" if entry is None else entry.object_name
        return ""

    def export_class_name(self, export: ObjectExport) -> str:
        """Return an export's class name.

        `class_index` points at the class *object*, so its resolved name is the
        class name; the referenced entry's own `class_name` would just be
        `Class` for every native type.
        """

        return self.index_name(export.class_index)

    def import_object_path(self, package_index: int) -> str:
        """Return `/Game/Package.Object` for an imported object reference."""

        if package_index >= 0 or -package_index > len(self.imports):
            return ""
        entry = self.imports[-package_index - 1]
        outer = self.index_name(entry.outer_index)
        if not outer.startswith("/"):
            return entry.object_name
        return f"{outer}.{entry.object_name}"

    def export_body(self, export: ObjectExport) -> Reader:
        """Return a cursor positioned at one export's serialized body."""

        start = export.serial_offset - self.summary.total_header_size
        if not 0 <= start <= len(self.uexp):
            raise UAssetError(f"export '{export.object_name}' starts outside the .uexp")
        reader = Reader(self.uexp, f"export '{export.object_name}'")
        reader.offset = start
        return reader

    def exports_of_class(self, class_name: str) -> Iterator[ObjectExport]:
        for export in self.exports:
            if self.export_class_name(export) == class_name:
                yield export

    def properties_of(self, export: ObjectExport) -> dict[str, PropertyTag]:
        return read_properties(self.export_body(export), self)


def load_package(base: Path | str) -> Package:
    """Read one cooked package from its `.uasset`/`.uexp` pair."""

    path = Path(base).with_suffix("")
    uasset_path, uexp_path = path.with_suffix(".uasset"), path.with_suffix(".uexp")
    for part in (uasset_path, uexp_path):
        if not part.is_file():
            raise UAssetError(f"cooked package part does not exist: '{part}'")
    uasset = uasset_path.read_bytes()
    summary = read_summary(uasset)
    names = read_name_table(uasset, summary)
    return Package(
        path=path,
        summary=summary,
        names=names,
        imports=read_imports(uasset, summary, names),
        exports=read_exports(uasset, summary, names),
        uexp=uexp_path.read_bytes(),
    )


def read_properties(reader: Reader, package: Package | None = None, names: tuple[str, ...] | None = None) -> dict[str, PropertyTag]:
    """Walk one object's tagged properties up to its `None` terminator."""

    table = names if names is not None else (package.names if package else ())
    properties: dict[str, PropertyTag] = {}
    for _ in range(MAX_PROPERTIES_PER_OBJECT):
        name = read_fname(reader, table, "property name")
        if name == "None":
            return properties
        type_name = read_fname(reader, table, "property type")
        size = reader.i32("property size")
        reader.skip(4, "property array index")
        if size < 0 or reader.offset + size > len(reader.data):
            raise UAssetError(f"property '{name}' declares a size outside the export")
        struct_name = ""
        bool_value: bool | None = None
        if type_name == "StructProperty":
            struct_name = read_fname(reader, table, "struct name")
            reader.skip(16, "struct guid")
        elif type_name in ("EnumProperty", "ByteProperty", "ArrayProperty", "SetProperty"):
            struct_name = read_fname(reader, table, "inner type")
        elif type_name == "MapProperty":
            struct_name = read_fname(reader, table, "key type")
            read_fname(reader, table, "value type")
        elif type_name == "BoolProperty":
            # A bool is written into its own tag and declares a body size of
            # zero, so it is the one type whose value cannot come from
            # `_read_property_value`.
            bool_value = reader.i8("bool value") != 0
        if reader.i8("property guid flag") != 0:
            reader.skip(16, "property guid")
        end = reader.offset + size
        properties[name] = PropertyTag(
            name=name,
            type_name=type_name,
            struct_name=struct_name,
            value=bool_value if type_name == "BoolProperty" else _read_property_value(reader, table, type_name, struct_name, size),
        )
        reader.offset = end
    raise UAssetError("object exceeds the tagged-property safety limit")


def _read_property_value(
    reader: Reader,
    names: tuple[str, ...],
    type_name: str,
    struct_name: str,
    size: int,
) -> Any:
    """Decode only the property types these readers need; skip the rest."""

    if type_name in ("IntProperty", "ObjectProperty"):
        return reader.i32("int value")
    if type_name in ("EnumProperty", "NameProperty"):
        return read_fname(reader, names, "name value")
    if type_name == "ByteProperty":
        # A byte-sized enum is written as its FName; a plain byte is one byte.
        return read_fname(reader, names, "byte enum value") if size == 8 else reader.take(size, "byte value")
    if type_name == "ArrayProperty":
        return _read_array_value(reader, names, struct_name, size)
    if type_name == "FloatProperty":
        return reader.f32("float value")
    if type_name == "SoftObjectProperty":
        asset_path = read_fname(reader, names, "soft object path")
        sub_path = reader.string("soft object sub-path")
        return f"{asset_path}:{sub_path}" if sub_path else asset_path
    if type_name == "StrProperty":
        return reader.string("string value")
    if type_name == "TextProperty":
        reader.skip(4, "text flags")
        if reader.i8("text history type") != TEXT_HISTORY_STRING_TABLE_ENTRY:
            return None
        table_id = read_fname(reader, names, "text table id")
        return table_id, reader.string("text key")
    if type_name == "StructProperty":
        return _read_struct_value(reader, names, struct_name, size)
    return reader.take(size, f"{type_name} value")


# Math structs that opt into a native serializer and are written as raw floats.
# Everything else nests tagged properties, which is why `FBoxSphereBounds`
# occupies 159 bytes rather than the 28 its C++ layout suggests.
_RAW_STRUCT_FLOATS = {
    "Vector": 3,
    "Rotator": 3,
    "Vector2D": 2,
    "Vector4": 4,
    "Quat": 4,
    "LinearColor": 4,
}


def _read_array_value(reader: Reader, names: tuple[str, ...], inner_type: str, size: int) -> Any:
    """Read a tagged array; struct elements are preceded by one inner tag."""

    end = reader.offset + size
    count = reader.i32("array count")
    if count < 0 or count > MAX_PROPERTIES_PER_OBJECT:
        raise UAssetError("array count exceeds the reader safety limit")
    if inner_type != "StructProperty":
        width = {"ObjectProperty": 4, "IntProperty": 4, "FloatProperty": 4}.get(inner_type)
        if width is None:
            reader.offset = end
            return None
        values = [reader.i32("element") if width == 4 and inner_type != "FloatProperty" else reader.f32("element") for _ in range(count)]
        reader.offset = end
        return values
    read_fname(reader, names, "inner tag name")
    read_fname(reader, names, "inner tag type")
    reader.i32("inner tag size")
    reader.i32("inner tag array index")
    read_fname(reader, names, "inner struct name")
    reader.skip(16, "inner struct guid")
    reader.skip(1, "inner tag guid flag")
    elements: list[dict[str, PropertyTag]] = []
    for _ in range(count):
        if reader.offset >= end:
            break
        elements.append(read_properties(reader, names=names))
    reader.offset = end
    return elements


def _read_struct_value(reader: Reader, names: tuple[str, ...], struct_name: str, size: int) -> Any:
    float_count = _RAW_STRUCT_FLOATS.get(struct_name)
    if float_count is not None and size == float_count * 4:
        return tuple(reader.f32(f"{struct_name}[{axis}]") for axis in range(float_count))
    start = reader.offset
    try:
        return read_properties(reader, names=names)
    except UAssetError:
        reader.offset = start
        return reader.take(size, f"{struct_name} value")


def read_export_prologue(
    reader: Reader,
    package: Package | None = None,
    names: tuple[str, ...] | None = None,
) -> dict[str, PropertyTag]:
    """Read tagged properties plus the trailing object-GUID flag UObject writes."""

    properties = read_properties(reader, package, names)
    if reader.i32("object guid flag") != 0:
        reader.skip(16, "object guid")
    return properties


class PackageResolver:
    """Map object paths to cooked packages under one extracted pak root.

    `/Game/...` is the cook-time mount and maps straight onto `Content/`, but
    shipped Blueprints also reference runtime mounts such as `/UGC/Mesh/...`
    that have no directory of their own.  Those fall back to a unique-basename
    lookup over an index built once per root, because rglob per reference is
    far too slow across a fully extracted pak.
    """

    def __init__(self, paks_root: Path | str) -> None:
        self.root = Path(paks_root)
        self._by_stem: dict[str, list[Path]] | None = None
        self._packages: dict[str, Package] = {}

    def _index(self) -> dict[str, list[Path]]:
        if self._by_stem is None:
            index: dict[str, list[Path]] = {}
            for path in self.root.rglob("*.uasset"):
                index.setdefault(path.stem, []).append(path.with_suffix(""))
            self._by_stem = index
        return self._by_stem

    def resolve(self, object_path: str) -> Path:
        package_path, _, _ = object_path.partition(".")
        if not package_path.startswith("/"):
            raise UAssetError(f"object path '{object_path}' is not mounted")
        mount, _, relative = package_path[1:].partition("/")
        if not relative:
            raise UAssetError(f"object path '{object_path}' names no package")
        roots = (self.root, self.root / "PM")
        for root in roots:
            # `/Game` is the project mount; anything else is a plugin, whose
            # content lives under `Plugins/<Mount>/Content`. Two packages can
            # share a basename across mounts with different contents, so the
            # mount has to be honoured rather than matched by name.
            candidates = (
                (root / "Content" / relative,)
                if mount == "Game"
                else (root / "Plugins" / mount / "Content" / relative,)
            )
            for candidate in candidates:
                if candidate.with_suffix(".uasset").is_file():
                    return candidate
        matches = self._index().get(relative.rsplit("/", 1)[-1], [])
        if not matches:
            raise UAssetError(f"could not resolve '{object_path}' under '{self.root}'")
        if len(matches) == 1:
            return matches[0]
        # Several packages share the basename. A pak can flatten content into
        # chunk directories that keep only the tail of the mount path, so match
        # the longest tail that still picks exactly one file.
        segments = relative.split("/")
        for depth in range(len(segments), 0, -1):
            suffix = "/" + "/".join(segments[-depth:])
            narrowed = [path for path in matches if path.as_posix().endswith(suffix)]
            if len(narrowed) == 1:
                return narrowed[0]
        raise UAssetError(f"'{object_path}' is ambiguous: {len(matches)} packages share its name")

    def load(self, object_path: str) -> Package:
        """Load and cache the package holding one object path."""

        resolved = self.resolve(object_path)
        key = str(resolved)
        if key not in self._packages:
            self._packages[key] = load_package(resolved)
        return self._packages[key]


def resolve_package(paks_root: Path, object_path: str) -> Path:
    """Resolve a single object path; prefer `PackageResolver` for batches."""

    return PackageResolver(paks_root).resolve(object_path)
