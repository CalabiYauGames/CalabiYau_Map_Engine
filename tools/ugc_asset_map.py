#!/usr/bin/env python3
"""Resolve which cooked assets each UGC ItemID actually places.

A `.data` map stores only an ItemID.  `UGCItem` maps that to a Blueprint, and
the Blueprint's `SimpleConstructionScript` component templates hold the
`StaticMesh` references plus the relative transform each one is attached with.
Many items set no mesh of their own and inherit the component from a parent
Blueprint class, so the lookup walks the class chain.

Some items place no mesh at all.  The bomb sites, the portal and the parkour
markers are built entirely out of `ParticleSystemComponent`, so those are
resolved too -- see `ue_particle_system` for why a static evaluation is the
whole effect rather than an approximation of it.

The result is two things a mesh extractor needs:

- the deduplicated list of mesh packages to export, and
- per item, which meshes to assemble and at what relative transform.

Geometry itself is out of scope; export it with FModel/CUE4Parse or UModel and
match the results back by package path.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

try:  # imported as `tools.ugc_asset_map`
    from .ue_material import (
        DEFAULT_OPACITY_MASK_CLIP,
        component_materials,
        material_ancestry,
        mesh_materials,
        read_material,
        read_material_parameters,
        read_ugc_base_material,
    )
    from .ue_package import Package, PackageResolver, UAssetError
    from .ue_particle_system import attach, read_particle_system
    from .ue_skeletal_mesh import read_skeletal_mesh
    from . import ue_static_mesh as read_static_mesh_module
    from .ue_transform import IDENTITY_LOCATION, IDENTITY_ROTATION, IDENTITY_SCALE, Transform, compose
    from .ugc_item_table import UGCItem, load_item_catalog
except ImportError:  # run directly, or with tools/ itself on sys.path
    from ue_material import (  # type: ignore[no-redef]
        DEFAULT_OPACITY_MASK_CLIP,
        component_materials,
        material_ancestry,
        mesh_materials,
        read_material,
        read_material_parameters,
        read_ugc_base_material,
    )
    from ue_package import Package, PackageResolver, UAssetError  # type: ignore[no-redef]
    from ue_particle_system import attach, read_particle_system  # type: ignore[no-redef]
    from ue_skeletal_mesh import read_skeletal_mesh  # type: ignore[no-redef]
    import ue_static_mesh as read_static_mesh_module  # type: ignore[no-redef]
    from ue_transform import IDENTITY_LOCATION, IDENTITY_ROTATION, IDENTITY_SCALE, Transform, compose  # type: ignore[no-redef]
    from ugc_item_table import UGCItem, load_item_catalog  # type: ignore[no-redef]


ASSET_MAP_SCHEMA_VERSION = 10
MAX_PARENT_CLASS_DEPTH = 8
# A component tree deeper than this is a cycle in a package that should not
# have one; the walk stops rather than following it.
MAX_ATTACH_DEPTH = 16
WHITE = (1.0, 1.0, 1.0, 1.0)
# `MeshPlacement.section` for a part that draws a mesh's whole index buffer,
# which is every mesh with one material over all of it.
WHOLE_MESH_SECTION = -1

# The red crystal Blueprint is a logic-only variant in the cooked build: its
# `PrefabSMComponent` deliberately carries no StaticMesh. Point it at the blue
# crystal's visual so both faction ItemIDs share the same baked geometry.
RED_CRYSTAL_BLUEPRINT = "/Game/PaperMan/PMUGC/Mosa/Shuijing/SM_Shuijing_red.SM_Shuijing_red"
SHARED_CRYSTAL_MESH = "/Game/PaperMan/PMUGC/Art/SceneAssets/Meshes/Function/Akns/S_Envi_AknsUGC_Crystal_02a.S_Envi_AknsUGC_Crystal_02a"
DIRECT_VISUAL_MESHES = {
    RED_CRYSTAL_BLUEPRINT: (SHARED_CRYSTAL_MESH, "PrefabSMComponent"),
}


DEFAULT_BLEND_MODE = "BLEND_Opaque"
TRANSLUCENT_BLEND_MODES = frozenset({"BLEND_Translucent", "BLEND_Additive", "BLEND_AlphaComposite"})

# The master behind every hazard volume, and the terms `read_flame_volume` reads
# off its instances. Recognised by ancestry rather than by name: the six items
# that use it are spelled six different ways and `M_UGC_Fire` is not one of them.
FLAME_MASTER = "/Game/PaperMan/PMUGC/MaterialBase/M_UGC_Flame.M_UGC_Flame"
FLAME_RAMP_PARAMETERS = ("Color", "ColorB", "ColorC")
FLAME_GRADIENT_SCALE = "UV_Vscale"
FLAME_GRADIENT_OFFSET = "UV_Voffset"
FLAME_ALPHA_PARAMETER = "Alpha"
# How big one tile of the noise is, and how fast it drifts. See
# `read_flame_volume` for why this is a size rather than a repeat count.
FLAME_TILE_PARAMETER = "FireTexUV_Tiling"
FLAME_SPEED_PARAMETERS = ("FireTexUV_Uspeed", "FireTexUV_Vspeed")
# The exponent the noise is raised to before it drives the ramp, as `1 / p`.
FLAME_CONTRAST_PARAMETER = "p"
# Far enough either way to cover anything an artist would type, and short of
# the range where `pow` in a fragment shader stops being cheap or stable.
FLAME_CONTRAST_LIMITS = (1.0, 32.0)

# 禁弦块's master, and the same three terms `map_baker.environment_baker` reads
# off the ground preset's water sheet -- it is the same shader, laid over a
# whole map there and wrapped round one cell here.
WATER_MASTER = "/Game/PaperMan/PMUGC/MaterialBase/M_UGC_Water.M_UGC_Water"
WATER_COLOUR_PARAMETER = "WaterBaseColor"
WATER_WAVE_COLOUR_PARAMETER = "WaveColor"
WATER_WAVE_TEXTURE_PARAMETER = "FlowWaveTexture"
# Unreal centimetres of world the caustics repeat over; the ground sheet's
# reader defaults to the same number for a preset that states none.
WATER_TILE_PARAMETER = "BaseTex UV Tiling"
DEFAULT_WATER_TILE_CENTIMETRES = 400.0



@dataclass(frozen=True)
class MeshPlacement:
    """One component template resolved to a mesh, transform and look.

    A placement, not an item, is the unit a viewer draws. A damage zone attaches
    a translucent trigger volume and an opaque emitter at the same position;
    merging those into one geometry forces a single blend mode onto both and
    leaves them fighting for the same pixels.
    """

    component: str
    mesh: str
    material: str
    location: tuple[float, float, float]
    rotation: tuple[float, float, float]
    scale: tuple[float, float, float]
    # Which reader turns `mesh` into geometry: "static" or "skeletal". The two
    # are different cooked formats, and the package path alone does not say
    # which one a placement points at.
    mesh_kind: str = "static"
    blend_mode: str = DEFAULT_BLEND_MODE
    opacity: float = 1.0
    diffuse: str = ""
    # Tangent-space normals and Unreal's occlusion/roughness/metalness packing,
    # which together with the diffuse are the whole PBR set the atoms ship.
    normal: str = ""
    orm: str = ""
    orm_packing: str = "ORM"
    two_sided: bool = False
    opacity_mask_clip: float = DEFAULT_OPACITY_MASK_CLIP
    # The material's own colour, times the emitter's start colour when the
    # placement came from a particle system. Left unclamped: the effects carry
    # theirs far above one, and that headroom is what a bloom pass turns into
    # light rather than into paint.
    tint: tuple[float, float, float, float] = WHITE
    unlit: bool = False
    uv_tiling: tuple[float, float] = (1.0, 1.0)
    uv_pan: tuple[float, float] = (0.0, 0.0)
    # The material's opacity mask and how it is addressed, and how far behind the
    # surface the scene has to be before it draws at full strength. Together they
    # are what gives an effects card a soft edge instead of a hard quad: see
    # `ue_material` for what each one is read from.
    mask: str = ""
    mask_channel: str = "r"
    mask_intensity: float = 1.0
    mask_tiling: tuple[float, float] = (1.0, 1.0)
    mask_offset: tuple[float, float] = (0.0, 0.0)
    mask_pan: tuple[float, float] = (0.0, 0.0)
    mask_clamp: tuple[bool, bool] = (False, False)
    depth_fade: float = 0.0
    # The ParticleSystem this placement was evaluated out of, or "" when the
    # Blueprint placed the mesh directly.
    source: str = ""
    # What the emitter does to the particle over the second it is alive, or None
    # for a still one. Per emitter rather than per particle, so it rides along on
    # the material the batch already shares.
    animation: dict[str, Any] | None = None
    # The hazard volumes' own terms, or None for every other material. See
    # `read_flame_volume`: one master draws all six of them, and the two things
    # a viewer cannot get from anywhere else are its colour ramp and the
    # vertical falloff it measures off the mesh's V.
    flame: dict[str, Any] | None = None
    # 禁弦块's, or None for every other material. See `read_water_volume`: its
    # one texture is caustics rather than a colour map, and drawing it as one is
    # the difference between a pale mint volume and a near-black box.
    water: dict[str, Any] | None = None
    # Which section of `mesh` this part draws, or `WHOLE_MESH_SECTION` for all of
    # it. A cooked StaticMesh slices its index buffer into sections with a
    # material slot each, and the carved models use two or three; see
    # `_static_sections` for what reading only the first one looked like.
    section: int = WHOLE_MESH_SECTION
    ugc_base: dict[str, Any] | None = None

    @property
    def asset_key(self) -> str:
        return asset_key((self,))

    @property
    def is_translucent(self) -> bool:
        return self.blend_mode in TRANSLUCENT_BLEND_MODES

    def as_json(self) -> dict[str, Any]:
        return {
            "assetKey": self.asset_key,
            "component": self.component,
            "mesh": self.mesh,
            "meshKind": self.mesh_kind,
            "section": self.section,
            "material": self.material,
            "blendMode": self.blend_mode,
            "opacity": self.opacity,
            "twoSided": self.two_sided,
            "opacityMaskClipValue": self.opacity_mask_clip,
            "diffuse": self.diffuse,
            "normal": self.normal,
            "orm": self.orm,
            "ormPacking": self.orm_packing,
            "tint": list(self.tint),
            "unlit": self.unlit,
            "ugcBase": self.ugc_base,
            "uvTiling": list(self.uv_tiling),
            "uvPan": list(self.uv_pan),
            "mask": self.mask,
            "maskChannel": self.mask_channel,
            "maskIntensity": self.mask_intensity,
            "maskTiling": list(self.mask_tiling),
            "maskOffset": list(self.mask_offset),
            "maskPan": list(self.mask_pan),
            "maskClamp": list(self.mask_clamp),
            "depthFade": self.depth_fade,
            "flame": self.flame,
            "water": self.water,
            "source": self.source,
            "animation": self.animation,
            "location": list(self.location),
            "rotation": list(self.rotation),
            "scale": list(self.scale),
        }


def asset_key(meshes: tuple[MeshPlacement, ...]) -> str:
    """Return a stable key for what an item is assembled from.

    Keying on the composition rather than the ItemID lets the several items
    that place the same mesh at the same offset share one geometry, both in the
    baked library and in the viewer's batch. An item with no mesh gets the empty
    key, which is the viewer's placeholder box.
    """

    if not meshes:
        return ""
    return ";".join(sorted(
        "|".join((
            mesh.mesh,
            ",".join(f"{value:.3f}" for value in mesh.location),
            ",".join(f"{value:.3f}" for value in mesh.rotation),
            ",".join(f"{value:.3f}" for value in mesh.scale),
            # Only when the mesh was split, so every single-material mesh keeps
            # the key it has always had and the baked library stays stable.
            *(() if mesh.section == WHOLE_MESH_SECTION else (f"#{mesh.section}",)),
        ))
        for mesh in meshes
    ))


@dataclass(frozen=True)
class ItemAssets:
    item_id: int
    name: str
    blueprint: str
    inherited_from: str
    meshes: tuple[MeshPlacement, ...]
    unresolved: str
    incomplete: str = ""

    @property
    def parts(self) -> tuple[MeshPlacement, ...]:
        """The placements a viewer should draw, or none when geometry is missing."""

        return () if self.incomplete else self.meshes

    def as_json(self) -> dict[str, Any]:
        return {
            "id": self.item_id,
            "name": self.name,
            "blueprint": self.blueprint,
            "inheritedFrom": self.inherited_from,
            "incomplete": self.incomplete,
            "parts": [part.as_json() for part in self.parts],
            "unresolved": self.unresolved,
        }


def _vector(tag: Any, default: tuple[float, float, float]) -> tuple[float, float, float]:
    if tag is None or not isinstance(tag.value, tuple) or len(tag.value) != 3:
        return default
    return (float(tag.value[0]), float(tag.value[1]), float(tag.value[2]))


def _relative_transform(properties: dict[str, Any]) -> Transform:
    """One component's own transform, relative to whatever it hangs off."""

    return Transform(
        location=_vector(properties.get("RelativeLocation"), IDENTITY_LOCATION),
        rotation=_vector(properties.get("RelativeRotation"), IDENTITY_ROTATION),
        scale=_vector(properties.get("RelativeScale3D"), IDENTITY_SCALE),
    )


def _scs_parents(package: Package) -> dict[int, int]:
    """Map each SCS component template to the template it is attached to.

    A Blueprint's component tree lives in its `SimpleConstructionScript`, not on
    the components: a template records only its transform relative to its
    parent, and the parent is named by the `SCS_Node` that owns it. Two edges
    express that. `ChildNodes` attaches one node's template beneath another's,
    and `ParentComponentOrVariableName` attaches a root node beneath a component
    the class inherited natively, which is a plain export in the same package.

    Reading a template's transform without this is what collapsed the machine
    door: its two leaves record no offset of their own and take the +-95cm from
    the `LeftPart`/`RightPart` scene components they hang off, so both halves
    landed on the centre line, overlapping each other and exposing the frame's
    inner faces either side.
    """

    by_name = {export.object_name: index for index, export in enumerate(package.exports, start=1)}
    nodes: dict[int, dict[str, Any]] = {}
    for index, export in enumerate(package.exports, start=1):
        if package.export_class_name(export) != "SCS_Node":
            continue
        try:
            nodes[index] = package.properties_of(export)
        except UAssetError:
            continue

    def template_of(node: int) -> int | None:
        tag = nodes.get(node, {}).get("ComponentTemplate")
        return tag.value if tag is not None and isinstance(tag.value, int) else None

    parents: dict[int, int] = {}
    for node, properties in nodes.items():
        template = template_of(node)
        if template is None:
            continue
        children = properties.get("ChildNodes")
        for child in children.value if children is not None and isinstance(children.value, list) else ():
            child_template = template_of(child)
            if child_template is not None:
                parents[child_template] = template
        native = properties.get("ParentComponentOrVariableName")
        if native is None or not isinstance(native.value, str):
            continue
        # A Blueprint's own components are named `<variable>_GEN_VARIABLE`;
        # a natively declared one carries the variable name unadorned.
        inherited = by_name.get(native.value) or by_name.get(f"{native.value}_GEN_VARIABLE")
        if inherited is not None:
            parents.setdefault(template, inherited)
    return parents


def _attach_parent(parents: dict[int, int], index: int, properties: dict[str, Any]) -> int | None:
    """What a component hangs off: its SCS node's parent, or its own link.

    Components the class declares natively are not in the construction script
    and record `AttachParent` themselves.
    """

    if index in parents:
        return parents[index]
    tag = properties.get("AttachParent")
    return tag.value if tag is not None and isinstance(tag.value, int) and tag.value > 0 else None


def _actor_relative_transform(
    package: Package,
    parents: dict[int, int],
    index: int,
    properties: dict[str, Any],
) -> Transform:
    """Fold in every transform between a component and the actor's root."""

    transform = _relative_transform(properties)
    parent = _attach_parent(parents, index, properties)
    seen = {index}
    for _ in range(MAX_ATTACH_DEPTH):
        if parent is None or parent in seen or not 0 < parent <= len(package.exports):
            return transform
        seen.add(parent)
        try:
            inherited = package.properties_of(package.exports[parent - 1])
        except UAssetError:
            # An unreadable ancestor costs this component its offset, which is
            # what the reader produced before the chain was walked at all; it
            # must not cost the whole item its geometry.
            return transform
        transform = compose(_relative_transform(inherited), transform)
        parent = _attach_parent(parents, parent, inherited)
    return transform


def _static_sections(resolver: PackageResolver, mesh: str) -> tuple[Any, ...]:
    """The sections of a mesh that are drawn with more than one material.

    A cooked StaticMesh is a vertex buffer plus a list of sections, each a slice
    of the index buffer with a material slot of its own -- and the interesting
    models are all built that way. 冰雕拱门 is three: 119 triangles of the ice
    brickwork it is set into, 704 of its own carved surround, and 5767 of snow.
    Reading only slot 0, which is what this did until the sections were looked
    at, paints all six and a half thousand of them in the brickwork's blue: 98%
    of the model wearing the wrong material, and the arch coming out a flat blue
    slab where the game draws carved ice under snow.

    Empty for a mesh this reader cannot decode, and for the ordinary case of one
    material over the whole thing -- one section is one part, which is what every
    building block is, and leaving those alone keeps their geometry keys and so
    the whole baked library stable.
    """

    try:
        geometry = read_static_mesh_module.load_static_mesh(resolver, mesh)
    except UAssetError:
        return ()
    sections = tuple(geometry.sections)
    return sections if len({section.material_index for section in sections}) > 1 else ()


def _section_material(materials: tuple[str, ...], slot: int) -> str:
    """The material in one slot, or the first as a fallback.

    A component's `OverrideMaterials` can be shorter than the mesh's slot list --
    an artist overriding only the first entry leaves the rest unwritten -- and a
    section pointing past the end of it must not cost the item its geometry.
    """

    if 0 <= slot < len(materials):
        return materials[slot]
    return materials[0] if materials else ""


def _mesh_placements(resolver: PackageResolver, package: Package) -> tuple[MeshPlacement, ...]:
    parents = _scs_parents(package)
    placements: list[MeshPlacement] = []
    for index, export in enumerate(package.exports, start=1):
        if package.export_class_name(export) != "StaticMeshComponent":
            continue
        properties = package.properties_of(export)
        reference = properties.get("StaticMesh")
        if reference is None:
            continue
        mesh = package.import_object_path(reference.value)
        if not mesh:
            continue
        try:
            materials = component_materials(resolver, package, export, mesh)
        except UAssetError:
            materials = ()
        transform = _actor_relative_transform(package, parents, index, properties)
        sections = _static_sections(resolver, mesh)
        for section_index, material in (
            [(index_, _section_material(materials, section.material_index)) for index_, section in enumerate(sections)]
            or [(WHOLE_MESH_SECTION, materials[0] if materials else "")]
        ):
            placements.append(
                MeshPlacement(
                    component=export.object_name,
                    mesh=mesh,
                    material=material,
                    location=transform.location,
                    rotation=transform.rotation,
                    scale=transform.scale,
                    section=section_index,
                )
            )
    return tuple(placements)


def _direct_mesh_placements(
    resolver: PackageResolver,
    mesh: str,
    component: str,
) -> tuple[MeshPlacement, ...]:
    """Place a cooked mesh whose logic Blueprint omits its visual reference.

    Some UGC logic Blueprints intentionally leave `PrefabSMComponent.StaticMesh`
    empty while the art package is still present in paks. Resolve its own
    material slots and sections exactly as a StaticMeshComponent would carry
    them, keeping the missing Blueprint reference from turning into a borrowed
    visual.
    """

    materials = mesh_materials(resolver, mesh)
    sections = _static_sections(resolver, mesh)
    return tuple(
        MeshPlacement(
            component=component,
            mesh=mesh,
            material=_section_material(materials, section.material_index),
            location=IDENTITY_LOCATION,
            rotation=IDENTITY_ROTATION,
            scale=IDENTITY_SCALE,
            section=section_index,
        )
        for section_index, section in enumerate(sections)
    ) or (MeshPlacement(
        component=component,
        mesh=mesh,
        material=materials[0] if materials else "",
        location=IDENTITY_LOCATION,
        rotation=IDENTITY_ROTATION,
        scale=IDENTITY_SCALE,
    ),)


def _skeletal_placements(resolver: PackageResolver, package: Package) -> tuple[MeshPlacement, ...]:
    """Resolve the Blueprint's skeletal components to their reference pose.

    A skinned mesh is still a mesh standing in one place until something
    animates it, and the pose a cook ships its buffers in is the one the item
    reads as at rest -- the control door closed rather than swung open. That is
    the right thing for a map viewer to draw, so a skeletal component is placed
    exactly as a static one is.

    The geometry is decoded here rather than merely referenced. An item that
    quietly loses its body to an unreadable mesh is the worst outcome
    available: the door would come out as the two lamps bolted to its frame,
    floating four metres up with nothing between them.
    `_unreadable_skeletal_body` turns that absence into an honest marker, and it
    can only see the absence if this function declines to invent a placement it
    cannot back with geometry.
    """

    parents = _scs_parents(package)
    placements: list[MeshPlacement] = []
    for index, export in enumerate(package.exports, start=1):
        if package.export_class_name(export) != "SkeletalMeshComponent":
            continue
        properties = package.properties_of(export)
        reference = properties.get("SkeletalMesh")
        if reference is None:
            continue
        mesh = package.import_object_path(reference.value)
        if not mesh:
            continue
        try:
            read_skeletal_mesh(resolver.load(mesh))
            materials = component_materials(resolver, package, export, mesh)
        except UAssetError:
            continue
        transform = _actor_relative_transform(package, parents, index, properties)
        placements.append(
            MeshPlacement(
                component=export.object_name,
                mesh=mesh,
                material=materials[0] if materials else "",
                location=transform.location,
                rotation=transform.rotation,
                scale=transform.scale,
                mesh_kind="skeletal",
            )
        )
    return tuple(placements)


def _particle_placements(resolver: PackageResolver, package: Package) -> tuple[MeshPlacement, ...]:
    """Resolve the Blueprint's particle systems to the meshes they place.

    An unreadable or unresolvable system is skipped rather than raised on: a
    Blueprint usually attaches decoration this way on top of geometry that read
    fine, and losing the item over one effect is the worse outcome.
    """

    placements: list[MeshPlacement] = []
    parents = _scs_parents(package)
    for index, export in enumerate(package.exports, start=1):
        if package.export_class_name(export) != "ParticleSystemComponent":
            continue
        properties = package.properties_of(export)
        template = properties.get("Template")
        system = package.import_object_path(template.value) if template is not None and isinstance(template.value, int) else ""
        if not system:
            continue
        try:
            summary = read_particle_system(resolver, system)
        except UAssetError:
            continue
        emitting = _actor_relative_transform(package, parents, index, properties)
        for draw in summary.draws:
            attached = attach(draw, emitting.location, emitting.rotation, emitting.scale)
            material = attached.material
            if not material:
                try:
                    material = next(iter(mesh_materials(resolver, attached.mesh)), "")
                except UAssetError:
                    material = ""
            placements.append(
                MeshPlacement(
                    # Two coordinates, because a system can place the same mesh
                    # from several emitters and a component name alone would not
                    # say which one a placement came from.
                    component=f"{export.object_name}/{attached.emitter}",
                    mesh=attached.mesh,
                    material=material,
                    location=attached.location,
                    rotation=attached.rotation,
                    scale=attached.scale,
                    tint=attached.color,
                    source=system,
                    animation=None if attached.animation is None else attached.animation.as_json(),
                )
            )
    return tuple(placements)


def _placements(resolver: PackageResolver, blueprint: str) -> tuple[MeshPlacement, ...]:
    """Everything one Blueprint class draws, from any kind of mesh component."""

    package = resolver.load(blueprint)
    return (
        _mesh_placements(resolver, package)
        + _skeletal_placements(resolver, package)
        + _particle_placements(resolver, package)
    )



def _parent_blueprint(resolver: PackageResolver, blueprint: str) -> str:
    """Return the parent Blueprint asset, or '' when the chain ends.

    The chain ends at a native class such as `/Script/PMGame.CyUGCAttributeActor`,
    which lives in the executable rather than in a package.  Items rooted there
    place no mesh from data, so that is a resolved answer and not a failure.
    """

    package = resolver.load(blueprint)
    for export in package.exports_of_class("BlueprintGeneratedClass"):
        parent = package.import_object_path(export.super_index)
        if parent.startswith("/Script/") or not parent.startswith("/") or parent == blueprint:
            continue
        # A generated class is named `<Blueprint>_C`; the asset is not.
        return parent[:-2] if parent.endswith("_C") else parent
    return ""


def resolve_item_meshes(resolver: PackageResolver, blueprint: str) -> tuple[tuple[MeshPlacement, ...], str]:
    """Return an item's placements and the class they were inherited from."""

    derived: list[str] = []
    current = blueprint
    for depth in range(MAX_PARENT_CLASS_DEPTH):
        placements = _placements(resolver, current)
        if placements:
            return _with_derived_materials(resolver, derived, placements), "" if depth == 0 else current
        parent = _parent_blueprint(resolver, current)
        if not parent:
            return (), ""
        derived.append(current)
        current = parent
    raise UAssetError(f"'{blueprint}' exceeds the parent class depth limit")


def _with_derived_materials(
    resolver: PackageResolver,
    derived: list[str],
    placements: tuple[MeshPlacement, ...],
) -> tuple[MeshPlacement, ...]:
    """Let a derived class re-skin a component it inherited the mesh from.

    `Slide` carries an `AtomComponent` with no mesh but with the real material
    override, while its parent carries the same component with the mesh and the
    engine's placeholder grid material. Reading only the class that supplied the
    mesh would texture nearly ten thousand instances with a checkerboard.
    """

    if not derived:
        return placements
    overrides: dict[str, str] = {}
    for blueprint in reversed(derived):  # least derived first, so the child wins
        try:
            package = resolver.load(blueprint)
        except UAssetError:
            continue
        for class_name in ("StaticMeshComponent", "SkeletalMeshComponent"):
            for export in package.exports_of_class(class_name):
                try:
                    materials = component_materials(resolver, package, export)
                except UAssetError:
                    continue
                if materials:
                    overrides[export.object_name] = materials[0]
    return tuple(
        replace(placement, material=overrides.get(placement.component, placement.material))
        for placement in placements
    )


def build_asset_map(paks_root: Path | str, items: tuple[UGCItem, ...]) -> tuple[ItemAssets, ...]:
    """Resolve every catalog item to the meshes its Blueprint places."""

    resolver = PackageResolver(paks_root)
    resolved: list[ItemAssets] = []
    for item in items:
        if not item.blueprint:
            resolved.append(ItemAssets(item.item_id, item.name, "", "", (), "item has no Blueprint"))
            continue
        try:
            direct_visual = DIRECT_VISUAL_MESHES.get(item.blueprint)
            if direct_visual:
                placements = _direct_mesh_placements(resolver, *direct_visual)
                inherited_from = ""
            else:
                placements, inherited_from = resolve_item_meshes(resolver, item.blueprint)
            unresolved = "" if placements else "Blueprint places no StaticMesh or mesh particle"
        except UAssetError as exc:
            placements, inherited_from, unresolved = (), "", str(exc)
        resolved.append(
            ItemAssets(
                item_id=item.item_id,
                name=item.name,
                blueprint=item.blueprint,
                inherited_from=inherited_from,
                meshes=tuple(_with_surface(resolver, placement) for placement in placements),
                unresolved=unresolved,
                incomplete=_unreadable_skeletal_body(resolver, item.blueprint, placements),
            )
        )
    return tuple(resolved)


def read_flame_volume(resolver: PackageResolver, material: str) -> dict[str, Any] | None:
    """Read a hazard volume's own terms, or None for anything else.

    `M_UGC_Flame` is the master behind the six blocks a builder drops to hurt,
    kill, heal, re-armour, resupply or hide whoever stands in them, and each is
    the same prefab: a four-sided additive skirt (`S_Envi_FlameBlock_01`) around
    a closed translucent cube (`S_Envi_FlameBlock_02`), one instance of the
    master apiece. Only the colours and a couple of speeds differ between them,
    which is why one reader covers all twelve materials.

    The master's graph does not survive the cook -- `M_UGC_Flame` serializes as a
    single `Material` export with its expressions stripped -- so what a viewer
    can honour is the parameter values, and only those whose meaning is fixed by
    something outside the graph:

    - `Color`, `ColorB` and `ColorC` are a three-stop ramp. Four of the six were
      authored as a clean brightness ladder -- peaks of 0.25, 0.66 and 1.0 in
      that order -- which is what says which end is which; 伤害 and 必杀, the two
      oldest, keep the same order at their own values.
    - `UV_Vscale` and `UV_Voffset` remap the mesh's own V. The skirt's UV runs
      from 1.0 along its bottom edge to 0.11 along its top, so `V * 1.5 - 0.2`
      is one at the foot of the block and reaches zero a few centimetres above
      its head: the vertical falloff of a flame, measured off the geometry.
    - `FireTexUV_Tiling` is the *size* of one tile of noise, not how many tiles
      there are. That reading comes from the sibling master: `M_UGC_Water`'s
      `BaseTex UV Tiling` is 400, and 400 repeats across a ground plane is
      meaningless while 400 centimetres a repeat is what the water visibly does
      -- so in these materials `... UV Tiling` names a tile, and the same author
      spelled both. At `(6, 3)` a skirt face shows about a sixth of the noise
      across and a third of it up: one soft blob to a block, which is the scale
      the game draws. Read as a repeat count it is eighteen tiles to a face, a
      fine speckle nothing like it. `FireTexUV_Uspeed` and `_Vspeed` drift that
      tile, and are applied before the divide, which is the order a `Panner`
      feeding a scale produces.
    - `p`, with `B` = 0 and `E` = 1 beside it, is the one remap in the parameter
      set, and the noise needs one. `T_Noise_8002` occupies about 0.55 to 1.0,
      so a three-stop ramp driven by the raw sample never leaves its top third
      -- and 伤害区's second and third stops are both the same red, which makes
      the whole skirt one flat colour. `pow(sample, 1 / p)` opens it back out:
      at `p` = 0.1 that is the tenth power, the sample spreads over the whole
      ramp, and the result is the soft light-and-dark lobing the game draws.
      This is the one term here that is a *reading* rather than a fact -- `B`,
      `E` and `p` are named for nothing in particular -- but it is the only
      remap on offer, its values fit it, and the picture it produces matches.
    - `Alpha` is the flat inner cube's constant opacity, 0.5 for five of them and
      0.1 for 隐身区域, which is meant to be barely there. The name is far too
      generic for `ue_material`'s shared reader to claim in general -- so it is
      read here, where the master is known, and nowhere else.

    Everything else the instances carry is left alone. The dissolve group
    (`Dissolve(0-1)`, `DsvCore`, `DsvOutline`, two noise maps) cannot be pinned
    down: 伤害 and 必杀 set 0.2 against a contrast of 10.6 while the other four
    set 1.24 against 0.58, and no single sign convention leaves both groups
    visible. `DepthFadePower` and `DepthFadeIntensity` have no distance beside
    them, which is the one input Unreal's `DepthFade` node fixes the meaning of.
    `Param111`, `Param222` and `safa` are scratch. Guessing at any of them would
    be applied to six items across every map, so none of them is guessed at.
    """

    if FLAME_MASTER not in material_ancestry(resolver, material):
        return None
    try:
        parameters = read_material_parameters(resolver, material)
    except UAssetError:
        return None
    scalars, vectors = parameters["scalars"], parameters["vectors"]
    ramp = [vectors[name][:3] for name in FLAME_RAMP_PARAMETERS if name in vectors]
    alpha = scalars.get(FLAME_ALPHA_PARAMETER)
    tile = vectors.get(FLAME_TILE_PARAMETER)
    return {
        # Empty on the inner cube, which takes the `BaseColor` every other flat
        # unlit surface does and needs no ramp at all.
        "ramp": [list(colour) for colour in ramp] if len(ramp) == len(FLAME_RAMP_PARAMETERS) else [],
        "gradient": [
            float(scalars.get(FLAME_GRADIENT_SCALE, 0.0)),
            float(scalars.get(FLAME_GRADIENT_OFFSET, 0.0)),
        ],
        # A tile of zero would divide the UV by nothing; one leaves the noise at
        # its own size, which is what a material stating no tiling means.
        "tiling": [float(tile[0] or 1.0), float(tile[1] or 1.0)] if tile else [1.0, 1.0],
        "pan": [float(scalars.get(name, 0.0)) for name in FLAME_SPEED_PARAMETERS],
        "contrast": _flame_contrast(scalars.get(FLAME_CONTRAST_PARAMETER)),
        "opacity": float(alpha) if isinstance(alpha, (int, float)) else 1.0,
    }


def _flame_contrast(p: Any) -> float:
    """`1 / p`, bounded; one for a material that states no remap."""

    if not isinstance(p, (int, float)) or p <= 0:
        return FLAME_CONTRAST_LIMITS[0]
    return min(max(1.0 / float(p), FLAME_CONTRAST_LIMITS[0]), FLAME_CONTRAST_LIMITS[1])


def read_water_volume(resolver: PackageResolver, material: str) -> dict[str, Any] | None:
    """Read 禁弦块's own terms, or None for anything else.

    `M_UGC_Water` is the same shader the ground presets lay over a whole map as
    水面, wrapped round a single cell instead -- so this reads exactly what
    `map_baker.environment_baker._water` reads, and for exactly the same reason.

    The reason is worth spelling out here too, because the failure it prevents
    was shipped: the material's one interesting sampler is `FlowWaveTexture`,
    and `ue_material`'s last-resort guess -- an effects material names its map
    something ending in `Texture` -- picks it up as the base colour. It is not
    one. `T_Water_Caustics_03_C` is bright ripples on black, so multiplied in as
    a diffuse it drowns the block: 禁弦块 rendered as an opaque near-black cube
    veined with dark red, which is the texture itself and nothing like the pale
    mint volume the game draws. `WaveColor` being authored above white --
    `(1.63, 2.0, 1.84)` -- is the game saying the ripples are light, so they are
    published beside the colour for the viewer to add rather than as its map.

    The alpha of `WaterBaseColor` is the surface's opacity, as it is for the
    sheet. The material's own `Opacity` scalar is one, and an opaque 禁弦块 hides
    the far faces of its own cube -- the waterline that makes it read as a
    volume rather than as a painted box.

    The tiling is world units, not UV: at four metres a repeat it is a projection
    onto the world's horizontal plane, which is what makes a raft of these blocks
    one continuous surface rather than one pattern stamped per cell. Everything
    else the instance carries -- two scrolling normal maps, a flattened cubemap
    for reflections, a fresnel, five more depth and edge terms -- belongs to a
    graph this reader does not have.
    """

    if WATER_MASTER not in material_ancestry(resolver, material):
        return None
    try:
        parameters = read_material_parameters(resolver, material)
    except UAssetError:
        return None
    scalars, vectors, textures = parameters["scalars"], parameters["vectors"], parameters["textures"]
    colour = vectors.get(WATER_COLOUR_PARAMETER)
    wave_colour = vectors.get(WATER_WAVE_COLOUR_PARAMETER) or WHITE
    if colour is None or not textures.get(WATER_WAVE_TEXTURE_PARAMETER):
        return None
    centimetres = scalars.get(WATER_TILE_PARAMETER) or DEFAULT_WATER_TILE_CENTIMETRES
    return {
        "color": list(colour[:3]),
        "wave": list(wave_colour[:3]),
        "opacity": colour[3],
        "tileMetres": centimetres / 100.0,
    }


def _with_surface(resolver: PackageResolver, placement: MeshPlacement) -> MeshPlacement:

    if not placement.material:
        return placement
    try:
        summary = read_material(resolver, placement.material)
    except UAssetError:
        return placement
    flame = read_flame_volume(resolver, placement.material)
    water = read_water_volume(resolver, placement.material)
    return replace(
        placement,
        blend_mode=summary.blend_mode,
        # A hazard volume and 禁弦块 both state their own constant alpha, under
        # names too generic for the shared reader to trust; see the two readers.
        opacity=(flame or water or {}).get("opacity", summary.opacity),
        diffuse=summary.diffuse,
        normal=summary.normal,
        orm=summary.orm,
        orm_packing=summary.orm_packing,
        two_sided=summary.two_sided,
        opacity_mask_clip=summary.opacity_mask_clip,
        # The emitter's colour and the material's are both multipliers on the
        # same output, exactly as Cascade feeds the particle colour into the
        # mesh's material, so the placement carries their product.
        tint=tuple(  # type: ignore[arg-type]
            own * material for own, material in zip(placement.tint, summary.tint, strict=True)
        ),
        unlit=summary.unlit,
        ugc_base=read_ugc_base_material(resolver, placement.material, summary.blend_mode),
        uv_tiling=summary.uv_tiling,
        uv_pan=summary.uv_pan,
        mask=summary.mask,
        mask_channel=summary.mask_channel,
        mask_intensity=summary.mask_intensity,
        mask_tiling=summary.mask_tiling,
        mask_offset=summary.mask_offset,
        mask_pan=summary.mask_pan,
        mask_clamp=summary.mask_clamp,
        depth_fade=summary.depth_fade,
        flame=flame,
        water=water,
    )


def _unreadable_skeletal_body(
    resolver: PackageResolver,
    blueprint: str,
    placements: tuple[MeshPlacement, ...],
) -> str:
    """Report a skeletal body that produced no geometry, and so no placement.

    Once `_skeletal_placements` draws the reference pose, a skeletal component
    is no longer a reason to give up on an item -- but a component this reader
    still cannot decode is, and for the reason it always was. Drawing an item's
    static decoration without its body leaves the control door as two lamps
    floating four metres up. Declaring the item incomplete instead costs it its
    parts and buys a placeholder that at least occupies the right space.
    """

    if not blueprint:
        return ""
    try:
        package = resolver.load(blueprint)
    except UAssetError:
        return ""
    drawn = {placement.component for placement in placements}
    missing = [
        export.object_name
        for export in package.exports_of_class("SkeletalMeshComponent")
        if export.object_name not in drawn
    ]
    return f"skeletal body did not decode ({missing[0]})" if missing else ""


def bake_list(assets: tuple[ItemAssets, ...]) -> tuple[str, ...]:
    """Return the deduplicated mesh packages an extractor has to export."""

    meshes = {part.mesh for asset in assets for part in asset.parts}
    return tuple(sorted(meshes))


def parts_by_asset_key(assets: tuple[ItemAssets, ...]) -> dict[str, MeshPlacement]:
    """One representative placement per distinct geometry key."""

    unique: dict[str, MeshPlacement] = {}
    for asset in assets:
        for part in asset.parts:
            unique.setdefault(part.asset_key, part)
    return unique


def export_directories(meshes: tuple[str, ...]) -> tuple[str, ...]:
    """Collapse mesh packages to the folders to select in a GUI extractor."""

    return tuple(sorted({mesh.rsplit("/", 1)[0] for mesh in meshes}))


def asset_map_as_json(assets: tuple[ItemAssets, ...]) -> dict[str, Any]:
    meshes = bake_list(assets)
    return {
        "schemaVersion": ASSET_MAP_SCHEMA_VERSION,
        "itemCount": len(assets),
        "assetCount": len(parts_by_asset_key(assets)),
        "translucentAssetKeys": sorted(
            key for key, part in parts_by_asset_key(assets).items() if part.is_translucent
        ),
        "meshCount": len(meshes),
        "meshes": list(meshes),
        "exportDirectories": list(export_directories(meshes)),
        "items": [asset.as_json() for asset in assets],
    }


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("paks", type=Path, help="extracted pak root containing UGCItem.uasset")
    parser.add_argument("--json", type=Path, help="write the asset map to this path")
    parser.add_argument("--dirs", action="store_true", help="print only the folders to export")
    return parser


def main(argv: list[str] | None = None) -> int:
    arguments = _build_parser().parse_args(argv)
    try:
        assets = build_asset_map(arguments.paks, load_item_catalog(arguments.paks))
    except UAssetError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    document = asset_map_as_json(assets)
    if arguments.json:
        arguments.json.write_text(
            json.dumps(document, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        print(f"wrote {document['itemCount']} items and {document['meshCount']} meshes to {arguments.json}")
        return 0
    if arguments.dirs:
        for directory in document["exportDirectories"]:
            print(directory)
        return 0
    unresolved = [asset for asset in assets if asset.unresolved]
    print(f"{document['itemCount']} items -> {document['meshCount']} distinct meshes")
    print(f"{len(document['exportDirectories'])} folders to export, {len(unresolved)} items unresolved")
    for asset in unresolved:
        print(f"  unresolved id={asset.item_id} {asset.name or '?'}: {asset.unresolved}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
