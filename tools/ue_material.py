#!/usr/bin/env python3
"""Summarize a cooked MaterialInstanceConstant for a viewer.

Only the handful of facts a renderer can honour without reimplementing Unreal's
shader graph are extracted: how the surface blends, how opaque it is, its tint
parameter, which textures it samples, and how it scrolls them.

Material instances inherit from a parent chain, and a property is only present
in the child when it overrides one, so lookups walk that chain until a value is
found.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

try:  # imported as `tools.ue_material`
    from .ue_package import Package, PackageResolver, UAssetError
    from .ue_skeletal_mesh import read_skeletal_mesh_header
except ImportError:  # run directly, or with tools/ itself on sys.path
    from ue_package import Package, PackageResolver, UAssetError  # type: ignore[no-redef]
    from ue_skeletal_mesh import read_skeletal_mesh_header  # type: ignore[no-redef]


MAX_PARENT_DEPTH = 8
UGC_BASE_MASTER = "/UGC/Material/M_UGCBase.M_UGCBase"
# Verified against the installed shader archive and its frozen uniform data.
UGC_BASE_STATE_ID = bytes.fromhex("66d8f5599a068b49baedf914c775b1e7")
DEFAULT_BLEND_MODE = "BLEND_Opaque"
# Unreal's own default for `OpacityMaskClipValue`; a masked material only
# serializes the property when it overrides that.
DEFAULT_OPACITY_MASK_CLIP = 0.3333
# The shading model the FX materials override to, and the one fact that
# separates a glow from a surface: an unlit material ignores every light and
# outputs its emissive directly.
UNLIT_SHADING_MODEL = "MSM_Unlit"
OPACITY_PARAMETERS = ("AlphaScale", "Opacity", "OpacityScale")
# `E_Color` is deliberately absent. Thirty-odd wall materials inherit the same
# warm `(1, 0.935, 0.609)` emissive from `MI_AtomBase`, gated in the graph by a
# mask that picks out the glowing seams; reading it as a colour would set every
# building block in the map half-alight. What is left is the base colour, whose
# meaning is unambiguous -- for an unlit material it is the output.
TINT_PARAMETERS = ("Color", "BaseColor", "Tint")
# Materials do not agree on what the base colour map is called: the atom
# materials use `Diffuse`, the ice ones `BaseTex`, the glass ones simply `D`,
# and the effects ones `MainTexture` or `FireTexture`.
DIFFUSE_PARAMETERS = (
    "Diffuse",
    "BaseTex",
    "D",
    "BaseColor",
    "Albedo",
    "DiffuseTexture",
    "Base",
    "MainTexture",
    "MainTex",
    "FireTexture",
)
# Failing all of those, the art names diffuse maps with a `_D` suffix.
DIFFUSE_SUFFIX = "_D"
# And failing that, an effects material names its one interesting sampler
# something ending in `Texture` or `Tex`; a mask or noise map is a far better
# guess at what it draws than nothing at all, which renders as flat white.
DIFFUSE_NAME_SUFFIXES = ("Texture", "Tex")
# The other two maps of a standard PBR set. The atom materials spell them
# `Normal` and `ORM` -- occlusion, roughness and metalness in R, G and B, which
# is Unreal's own packing -- and a handful of older ones use these aliases.
# Neither is ever guessed at by filename: an unrecognised map bound as a normal
# would corrupt the shading of a surface that was merely plain.
NORMAL_PARAMETERS = ("Normal", "NormalMap", "N")
# `ORNormal` reads like a normal and is not one: the glass binds its packed
# occlusion/roughness/metalness map to it.
ORM_PARAMETERS = ("ORM", "ORNormal", "T_ORMS", "RM")
# Two packings ship in the same game. Most maps are `_ORM` -- occlusion,
# roughness, metalness in R, G, B, which is Unreal's own convention -- but the
# weapon, crystal and supply-box materials use `_RMO`, which is the same three
# channels rotated. Reading one as the other swaps a surface's roughness with
# its occlusion, so the packing travels with the path. The filename is what
# says which: the parameter is called `ORM` in both cases.
ORM_PACKING_ORM = "ORM"
ORM_PACKING_RMO = "RMO"
RMO_SUFFIXES = ("_RMO", "_RMOA")

# `FireTexUV_Uspeed` scrolls `FireTexture`. The shared `<prefix>UV_` spelling is
# what ties an animation to the sampler it animates.
UV_SPEED_PATTERN = re.compile(r"^(?P<prefix>.+)UV_(?P<axis>[UV])speed$", re.IGNORECASE)
UV_TILING_PATTERN = re.compile(r"^(?P<prefix>.+)UV_Tiling$", re.IGNORECASE)

# The opacity mask, and the whole reason an effects card has a soft edge.
#
# `M_FxBasic` -- the master thirty-five of the effects materials inherit from --
# multiplies its scrolling colour map by a second sampler before that becomes the
# surface's opacity. The mask is what shapes the card: `T_Mask_Yy_017`, which the
# wind tunnel uses, is a soft oval that reaches pure black at every border, and
# the 1x256 ones are plain falloff ramps. Without it a card covers its whole
# rectangle at a constant alpha, which is a hard-edged slab of noise cutting
# through the room -- the shape being drawn is the quad, not the effect.
#
# `Alpha Mask` is one older material's spelling of the same parameter.
MASK_PARAMETERS = ("AlphaMaskA_Tex", "Alpha Mask")
# Scalars that scale the sampled mask. Absent means one.
MASK_INTENSITY_PARAMETERS = ("MaskA_Intensity",)
# `AlphaMaskA_UVTiling` packs tiling in XY and offset in ZW, unlike the
# `<prefix>UV_Tiling` spelling above -- note the missing underscore, which is why
# the mask reads its own group rather than going through `_uv_animation`.
MASK_TILING_PARAMETERS = ("AlphaMaskA_UVTiling", "Alpha MaskUV")
# Per-axis switch: clamp the mask's UV instead of wrapping it. Held per material
# rather than on the texture, because one mask map is shared by materials that
# disagree about it.
MASK_CLAMP_PARAMETERS = ("AlphaMaskA_UVClamp",)
# Switch: read the mask out of the map's alpha channel rather than its red.
MASK_CHANNEL_PARAMETERS = ("AlphaMaskA_AlphaChannel",)
MASK_SPEED_PARAMETERS = ("AlphaMaskA_UV_Uspeed", "AlphaMaskA_UV_Vspeed")
MASK_CHANNEL_RED = "r"
MASK_CHANNEL_ALPHA = "a"
# Half a unit, for parameters Unreal uses as booleans: the graph feeds them to a
# lerp, so anything above the midpoint is the switch being on.
SWITCH_ON = 0.5

# How far behind a translucent surface the scene has to be before that surface
# draws at full strength, in Unreal centimetres.
#
# This is Unreal's `DepthFade` node, and it is the other half of a soft edge: it
# is what keeps a card from cutting a razor line into the floor it stands on.
# The wind tunnel fades over three metres.
#
# `DepthFadePower`, `DepthFadeIntensity` and the `IF_...` switches that ride
# alongside it are deliberately not read. The distance is the one input whose
# meaning is fixed by the node itself; the rest are wired into a graph this
# reader does not have, and a guess at them would be applied to the handful of
# materials that are already the hardest to check.
DEPTH_FADE_PARAMETERS = ("DepthFadeDistance",)



@dataclass(frozen=True)
class MaterialSummary:
    """What a viewer can act on without reproducing the shader graph."""

    path: str
    blend_mode: str
    opacity: float
    tint: tuple[float, float, float, float]
    diffuse: str
    # A masked material cuts its silhouette out of the diffuse's alpha at this
    # threshold, and foliage cards are drawn from both sides. Both are cheap for
    # a viewer to honour and both are visible when it does not: the alternative
    # is a plant drawn as a solid rectangle, half of which faces away.
    two_sided: bool = False
    opacity_mask_clip: float = DEFAULT_OPACITY_MASK_CLIP
    # An unlit material is not shaded at all; drawing one with a lit shader puts
    # a directional light's falloff across a beam that should be uniformly
    # bright, and turns the side facing away from the sun black.
    unlit: bool = False
    # The tint is deliberately not clamped. Effects carry theirs far above one
    # -- `MI_Line_LK_009` is `(50, 28.3, 0)` -- because the value is what drives
    # the bloom that makes the beam read as light rather than as orange paint.
    # Texels per cell and cells per second, both in UV space. The effects
    # materials animate almost entirely by scrolling one map over a fixed mesh,
    # so these two are the difference between a live beam and a static decal.
    uv_tiling: tuple[float, float] = (1.0, 1.0)
    uv_pan: tuple[float, float] = (0.0, 0.0)
    # Tangent-space normals, and Unreal's occlusion/roughness/metalness packed
    # into one map's R/G/B. Together with the diffuse they are the whole PBR set
    # the atom materials ship, and the difference between a flat-shaded block and
    # a surface that has grout lines, worn metal and a sheen that moves.
    normal: str = ""
    orm: str = ""
    # Which of the two packings the ORM map uses; meaningless when there is none.
    orm_packing: str = ORM_PACKING_ORM
    # The opacity mask and how it is addressed. Empty means the material shapes
    # its opacity somewhere this reader cannot follow, which is the state every
    # effects card was in before: drawn over its whole quad at a constant alpha.
    mask: str = ""
    mask_channel: str = MASK_CHANNEL_RED
    mask_intensity: float = 1.0
    mask_tiling: tuple[float, float] = (1.0, 1.0)
    mask_offset: tuple[float, float] = (0.0, 0.0)
    mask_pan: tuple[float, float] = (0.0, 0.0)
    # Per axis, whether the mask's UV is clamped rather than wrapped. A falloff
    # ramp addressed past its end wraps back to the opposite end, which puts a
    # hard line exactly where the fade was supposed to finish.
    mask_clamp: tuple[bool, bool] = (False, False)
    # Unreal centimetres of scene depth over which the surface fades in; zero
    # for a material that does not fade against what is behind it.
    depth_fade: float = 0.0

    @property
    def is_translucent(self) -> bool:
        return self.blend_mode in ("BLEND_Translucent", "BLEND_Additive", "BLEND_AlphaComposite")

    def as_json(self) -> dict[str, Any]:
        return {
            "path": self.path,
            "blendMode": self.blend_mode,
            "opacity": self.opacity,
            "tint": list(self.tint),
            "diffuse": self.diffuse,
            "normal": self.normal,
            "orm": self.orm,
            "ormPacking": self.orm_packing,
            "twoSided": self.two_sided,
            "opacityMaskClipValue": self.opacity_mask_clip,
            "unlit": self.unlit,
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
        }



def _material_export(package: Package):
    for export in package.exports:
        if "Material" in package.export_class_name(export):
            return export
    raise UAssetError(f"'{package.path.name}' holds no material export")


def _parameters(package: Package, properties: dict[str, Any], key: str) -> dict[str, Any]:
    """Return `{parameter name: value}` for one parameter-value array."""

    tag = properties.get(key)
    if tag is None or not isinstance(tag.value, list):
        return {}
    result: dict[str, Any] = {}
    for element in tag.value:
        info = element.get("ParameterInfo")
        if info is None or not isinstance(info.value, dict):
            continue
        name = info.value.get("Name")
        value = element.get("ParameterValue")
        if name is None or value is None:
            continue
        result[str(name.value)] = value.value
    return result


def _first(parameters: dict[str, Any], names: tuple[str, ...]) -> Any | None:
    for name in names:
        if name in parameters:
            return parameters[name]
    return None


def _resolved_textures(package: Package, textures: dict[str, Any]) -> dict[str, str]:
    return {
        name: package.import_object_path(reference)
        for name, reference in textures.items()
        if isinstance(reference, int)
    }


def orm_packing_of(path: str) -> str:
    """Read a packed map's channel order off its filename."""

    stem = path.rsplit("/", 1)[-1].split(".")[0]
    return ORM_PACKING_RMO if stem.endswith(RMO_SUFFIXES) else ORM_PACKING_ORM


def _named_map(resolved: dict[str, str], names: tuple[str, ...]) -> str:
    """Pick a map by parameter name only.

    Unlike the diffuse there is no filename fallback: a normal or an ORM bound
    from the wrong texture corrupts the shading of a surface that was merely
    plain, which is worse than the plain surface.
    """

    for name in names:
        if resolved.get(name):
            return resolved[name]
    return ""


def _diffuse_of(package: Package, textures: dict[str, Any]) -> tuple[str, str]:
    """Pick the base colour map, as `(parameter name, object path)`.

    The parameter's own name is returned along with the texture because the
    scroll speeds are named after it -- `FireTexUV_Uspeed` animates
    `FireTexture` -- and there is no other link between the two.
    """

    resolved = _resolved_textures(package, textures)
    for name in DIFFUSE_PARAMETERS:
        if resolved.get(name):
            return name, resolved[name]
    for name, path in sorted(resolved.items()):
        if path.split(".")[0].endswith(DIFFUSE_SUFFIX):
            return name, path
    for name, path in sorted(resolved.items()):
        # The opacity mask is named `AlphaMaskA_Tex` and would answer the guess
        # below, which would bind one map as both the colour and the opacity and
        # square the falloff. It has a slot of its own; leave it there.
        if path and name.endswith(DIFFUSE_NAME_SUFFIXES) and name not in MASK_PARAMETERS:
            return name, path
    return "", ""


def _linear_color(value: Any) -> tuple[float, float, float, float] | None:
    """Read an `FLinearColor` parameter value.

    The package reader decodes the four floats of a `LinearColor` as a raw
    tuple rather than as tagged properties, and a material instance can also
    carry one as a `Vector4`-shaped struct; both spellings are accepted so that
    a tint is never silently dropped back to white.
    """

    if isinstance(value, (tuple, list)) and len(value) >= 3:
        channels = [float(component) for component in value[:4]]
        while len(channels) < 4:
            channels.append(1.0)
        return channels[0], channels[1], channels[2], channels[3]
    if isinstance(value, dict):
        return tuple(  # type: ignore[return-value]
            float(value[axis].value) if axis in value and isinstance(value[axis].value, float) else 1.0
            for axis in ("R", "G", "B", "A")
        )
    return None


def _uv_animation(
    parameter: str,
    scalars: dict[str, Any],
    vectors: dict[str, Any],
) -> tuple[tuple[float, float] | None, tuple[float, float] | None]:
    """Return the tiling and scroll speed that drive one texture parameter.

    A material can scroll several maps at once, so the group is chosen by the
    prefix its parameters share with the sampler being animated; the longest
    match wins, which keeps `MainTex` from claiming `MainTexDetail`. When the
    material names only one group and the diffuse was found by filename rather
    than by parameter, that single group is used -- there is nothing else it
    could be animating.
    """

    groups: dict[str, dict[str, float]] = {}
    for name, value in scalars.items():
        match = UV_SPEED_PATTERN.match(name)
        if match is None or not isinstance(value, (int, float)):
            continue
        groups.setdefault(match.group("prefix"), {})[match.group("axis").upper()] = float(value)
    tilings: dict[str, tuple[float, float]] = {}
    for name, value in vectors.items():
        match = UV_TILING_PATTERN.match(name)
        colour = _linear_color(value) if match is not None else None
        if match is None or colour is None:
            continue
        tilings[match.group("prefix")] = (colour[0], colour[1])

    prefixes = set(groups) | set(tilings)
    if not prefixes:
        return None, None
    if parameter:
        candidates = [prefix for prefix in prefixes if parameter.lower().startswith(prefix.lower())]
        chosen = max(candidates, key=len) if candidates else ""
    else:
        chosen = next(iter(prefixes)) if len(prefixes) == 1 else ""
    if not chosen:
        return None, None
    speeds = groups.get(chosen, {})
    pan = (speeds.get("U", 0.0), speeds.get("V", 0.0)) if speeds else None
    # A tiling of zero would collapse the map to one texel; Unreal treats an
    # unset channel that way too, so it is read as "not tiled on that axis".
    tiling = tilings.get(chosen)
    if tiling is not None:
        tiling = (tiling[0] or 1.0, tiling[1] or 1.0)
    return tiling, pan



def _mask_addressing(vectors: dict[str, Any]) -> tuple[tuple[float, float], tuple[float, float]] | None:
    """Split the mask's one addressing vector into the pair it packs.

    `AlphaMaskA_UVTiling` is a colour whose XY is the tiling and whose ZW is the
    offset -- the offsets are small nudges that centre a falloff on the card,
    which is exactly where a hard edge would otherwise show.
    """

    packed = _linear_color(_first(vectors, MASK_TILING_PARAMETERS))
    if packed is None:
        return None
    # A tiling of zero would collapse the map to one texel; Unreal treats an
    # unset channel that way too, so it is read as "not tiled on that axis".
    return (packed[0] or 1.0, packed[1] or 1.0), (packed[2], packed[3])


def _switch_pair(vectors: dict[str, Any], names: tuple[str, ...]) -> tuple[bool, bool] | None:
    """Read the first two channels of one of Unreal's colour-shaped booleans."""

    colour = _linear_color(_first(vectors, names))
    return None if colour is None else (colour[0] >= SWITCH_ON, colour[1] >= SWITCH_ON)


def _mask_pan(scalars: dict[str, Any]) -> tuple[float, float] | None:
    """Read the mask's own scroll speed, which is spelled per axis."""

    speeds = [scalars.get(name) for name in MASK_SPEED_PARAMETERS]
    if not any(isinstance(speed, (int, float)) for speed in speeds):
        return None
    return tuple(float(speed) if isinstance(speed, (int, float)) else 0.0 for speed in speeds)  # type: ignore[return-value]


def _overridden(overrides: dict[str, Any], name: str) -> Any | None:
    """Return one overridden base property, honouring its `bOverride_` gate.

    A material instance serializes an override's value and the flag that arms
    it separately, and Unreal ignores the value when the flag is off.
    """

    gate = overrides.get(f"bOverride_{name}")
    if gate is not None and gate.value is False:
        return None
    tag = overrides.get(name)
    return None if tag is None else tag.value


def read_material(resolver: PackageResolver, object_path: str) -> MaterialSummary:
    """Read one material instance, inheriting unset values from its parents."""

    blend_mode = ""
    opacity: float | None = None
    tint: tuple[float, float, float, float] | None = None
    diffuse = ""
    diffuse_parameter = ""
    normal = ""
    orm = ""
    two_sided: bool | None = None
    opacity_mask_clip: float | None = None
    unlit: bool | None = None
    uv_tiling: tuple[float, float] | None = None
    uv_pan: tuple[float, float] | None = None
    mask = ""
    mask_channel: str | None = None
    mask_intensity: float | None = None
    mask_tiling: tuple[float, float] | None = None
    mask_offset: tuple[float, float] | None = None
    mask_pan: tuple[float, float] | None = None
    mask_clamp: tuple[bool, bool] | None = None
    depth_fade: float | None = None
    current = object_path
    for _ in range(MAX_PARENT_DEPTH):
        package = resolver.load(current)
        properties = package.properties_of(_material_export(package))

        tag = properties.get("BasePropertyOverrides")
        overrides = tag.value if tag is not None and isinstance(tag.value, dict) else {}
        if not blend_mode:
            mode = _overridden(overrides, "BlendMode")
            if isinstance(mode, str):
                blend_mode = mode
        if two_sided is None:
            flag = _overridden(overrides, "TwoSided")
            if isinstance(flag, bool):
                two_sided = flag
        if opacity_mask_clip is None:
            clip = _overridden(overrides, "OpacityMaskClipValue")
            if isinstance(clip, float):
                opacity_mask_clip = clip
        if unlit is None:
            model = _overridden(overrides, "ShadingModel")
            if isinstance(model, str):
                unlit = model == UNLIT_SHADING_MODEL

        scalars = _parameters(package, properties, "ScalarParameterValues")
        if opacity is None:
            found = _first(scalars, OPACITY_PARAMETERS)
            if isinstance(found, (int, float)):
                opacity = float(found)

        vectors = _parameters(package, properties, "VectorParameterValues")
        if tint is None:
            tint = _linear_color(_first(vectors, TINT_PARAMETERS))

        if not diffuse:
            diffuse_parameter, diffuse = _diffuse_of(package, _parameters(package, properties, "TextureParameterValues"))
        # Each map is inherited on its own: a child that overrides only the
        # diffuse keeps its parent's normal, which is how the reskinned wall
        # variants are authored.
        resolved = _resolved_textures(package, _parameters(package, properties, "TextureParameterValues"))
        if not normal:
            normal = _named_map(resolved, NORMAL_PARAMETERS)
        if not orm:
            orm = _named_map(resolved, ORM_PARAMETERS)
        # The opacity mask, and every term that addresses it, each inherited on
        # its own for the same reason the maps above are: a child that overrides
        # only the mask's tiling keeps its parent's mask.
        if not mask:
            mask = _named_map(resolved, MASK_PARAMETERS)
        if mask_intensity is None:
            found = _first(scalars, MASK_INTENSITY_PARAMETERS)
            if isinstance(found, (int, float)):
                mask_intensity = float(found)
        if mask_tiling is None:
            addressing = _mask_addressing(vectors)
            if addressing is not None:
                mask_tiling, mask_offset = addressing
        if mask_clamp is None:
            mask_clamp = _switch_pair(vectors, MASK_CLAMP_PARAMETERS)
        if mask_channel is None:
            channel = _switch_pair(vectors, MASK_CHANNEL_PARAMETERS)
            if channel is not None:
                mask_channel = MASK_CHANNEL_ALPHA if channel[0] else MASK_CHANNEL_RED
        if mask_pan is None:
            mask_pan = _mask_pan(scalars)
        if depth_fade is None:
            found = _first(scalars, DEPTH_FADE_PARAMETERS)
            if isinstance(found, (int, float)):
                depth_fade = float(found)
        # The animation is read from whichever class in the chain still has the
        # scalars, but always against the sampler the diffuse resolved to.
        if uv_tiling is None or uv_pan is None:
            tiling, pan = _uv_animation(diffuse_parameter, scalars, vectors)
            uv_tiling = uv_tiling if uv_tiling is not None else tiling
            uv_pan = uv_pan if uv_pan is not None else pan

        parent = properties.get("Parent")
        parent_path = package.import_object_path(parent.value) if parent is not None and isinstance(parent.value, int) else ""
        if not parent_path or parent_path == current:
            break
        current = parent_path

    return MaterialSummary(
        path=object_path,
        blend_mode=blend_mode or DEFAULT_BLEND_MODE,
        opacity=1.0 if opacity is None else opacity,
        tint=tint or (1.0, 1.0, 1.0, 1.0),
        diffuse=diffuse,
        two_sided=bool(two_sided),
        opacity_mask_clip=DEFAULT_OPACITY_MASK_CLIP if opacity_mask_clip is None else opacity_mask_clip,
        unlit=bool(unlit),
        uv_tiling=(1.0, 1.0) if uv_tiling is None else uv_tiling,
        uv_pan=(0.0, 0.0) if uv_pan is None else uv_pan,
        normal=normal,
        orm=orm,
        orm_packing=orm_packing_of(orm),
        mask=mask,
        mask_channel=mask_channel or MASK_CHANNEL_RED,
        mask_intensity=1.0 if mask_intensity is None else mask_intensity,
        mask_tiling=(1.0, 1.0) if mask_tiling is None else mask_tiling,
        mask_offset=(0.0, 0.0) if mask_offset is None else mask_offset,
        mask_pan=(0.0, 0.0) if mask_pan is None else mask_pan,
        mask_clamp=(False, False) if mask_clamp is None else mask_clamp,
        depth_fade=0.0 if depth_fade is None else depth_fade,
    )


def read_material_parameters(resolver: PackageResolver, object_path: str) -> dict[str, dict[str, Any]]:
    """Return every parameter a material instance carries, by kind.

    `read_material` answers "what can a viewer draw this as", which means it
    only looks at the handful of parameters whose meaning is the same in every
    material. Some callers want a parameter that only one family of materials
    has -- the UGC ground's `DiffusUV`, which is how many times its diffuse
    repeats across the ground plane, or the water's `WaterBaseColor` -- and
    those are readable for exactly the same reason the others are: a cooked
    instance still stores its overrides even though its parent's graph is gone.

    The chain is walked child first, so an override wins over what it overrides,
    which is the same rule `read_material` follows and the one Unreal itself
    applies. Vectors come back as four-channel linear colours and textures as
    resolved object paths, so a caller never has to know how the array element
    was shaped.
    """

    scalars: dict[str, float] = {}
    vectors: dict[str, tuple[float, float, float, float]] = {}
    textures: dict[str, str] = {}
    current = object_path
    for _ in range(MAX_PARENT_DEPTH):
        package = resolver.load(current)
        properties = package.properties_of(_material_export(package))
        for name, value in _parameters(package, properties, "ScalarParameterValues").items():
            if isinstance(value, (int, float)):
                scalars.setdefault(name, float(value))
        for name, value in _parameters(package, properties, "VectorParameterValues").items():
            colour = _linear_color(value)
            if colour is not None:
                vectors.setdefault(name, colour)
        resolved = _resolved_textures(package, _parameters(package, properties, "TextureParameterValues"))
        for name, path in resolved.items():
            if path:
                textures.setdefault(name, path)

        parent = properties.get("Parent")
        parent_path = package.import_object_path(parent.value) if parent is not None and isinstance(parent.value, int) else ""
        if not parent_path or parent_path == current:
            break
        current = parent_path
    return {"scalars": scalars, "vectors": vectors, "textures": textures}


def material_ancestry(resolver: PackageResolver, object_path: str) -> tuple[str, ...]:
    """Return the master this instance descends from, and everything between.

    Which master a material inherits from is the only reliable way to ask "is
    this one of *those*" -- the family whose parameters mean something specific.
    A name test is not: the six hazard-volume instances are spelled `Flame`,
    `MustDie`, `HealthRecover`, `AmmorRecover`, `AddAmmo` and `Yinshen`, and
    `M_UGC_Fire` is a different master that none of them uses.

    The chain starts with `object_path` itself, so an instance is its own first
    ancestor, and ends at the master -- whose own graph is stripped by the cook,
    which is exactly why the family has to be recognised rather than followed.
    """

    chain: list[str] = []
    current = object_path
    for _ in range(MAX_PARENT_DEPTH):
        chain.append(current)
        try:
            package = resolver.load(current)
            properties = package.properties_of(_material_export(package))
        except UAssetError:
            break
        parent = properties.get("Parent")
        parent_path = package.import_object_path(parent.value) if parent is not None and isinstance(parent.value, int) else ""
        if not parent_path or parent_path in chain:
            break
        current = parent_path
    return tuple(chain)


def read_ugc_base_material(
    resolver: PackageResolver,
    object_path: str,
    blend_mode: str = DEFAULT_BLEND_MODE,
) -> dict[str, Any] | None:
    """Read the verified UGC albedo/alpha-emissive shader parameters."""

    if blend_mode != "BLEND_Opaque":
        return None
    chain = material_ancestry(resolver, object_path)
    if not chain or chain[-1] != UGC_BASE_MASTER:
        return None
    master = resolver.load(UGC_BASE_MASTER)
    state = master.properties_of(_material_export(master)).get("StateId")
    if state is None or state.value != UGC_BASE_STATE_ID:
        raise UAssetError("M_UGCBase has changed since its compiled shader was verified")

    alpha_emissive: bool | None = None
    for path in chain:
        package = resolver.load(path)
        static = package.properties_of(_material_export(package)).get("StaticParameters")
        if static is None or not isinstance(static.value, dict):
            continue
        switches = static.value.get("StaticSwitchParameters")
        if switches is None or not isinstance(switches.value, list):
            continue
        for entry in switches.value:
            info = entry.get("ParameterInfo")
            if info is None or not isinstance(info.value, dict):
                continue
            name = info.value.get("Name")
            overridden = entry.get("bOverride")
            value = entry.get("Value")
            if (name is not None and name.value == "IsAlphaEmissive"
                and overridden is not None and overridden.value is True
                and value is not None and isinstance(value.value, bool)):
                alpha_emissive = value.value
                break
        if alpha_emissive is not None:
            break

    parameters = read_material_parameters(resolver, object_path)
    vectors = parameters["vectors"]
    scalars = parameters["scalars"]
    # Defaults are from this StateId's frozen preshader parameter records.
    dye = vectors.get("Diffuse_Color", (1.0, 1.0, 1.0, 0.0))
    selection = vectors.get("SelectionColor", (0.0, 0.0, 0.0, 0.0))
    emissive = None
    if alpha_emissive is True:
        emissive = {
            "color": list(vectors.get("E_Color", (0.0, 0.0, 0.0, 0.0))),
            "intensity": float(scalars.get("E_Level", 1.0)),
        }
    return {
        "dyeColor": list(dye[:3]),
        "dyeMask": "orm-alpha",
        "emissive": emissive,
        "selectionColor": list(selection),
    }


def component_materials(
    resolver: PackageResolver,
    package: Package,
    component,
    mesh_path: str = "",
) -> tuple[str, ...]:
    """Resolve which materials a mesh component template actually renders.

    A component may override the mesh's material slots, but an override entry
    can also be null or point at an export in its own package, in which case the
    mesh's own slots remain in force.
    """

    tag = package.properties_of(component).get("OverrideMaterials")
    overrides: tuple[str, ...] = ()
    if tag is not None and isinstance(tag.value, list):
        overrides = tuple(path for path in (package.import_object_path(index) for index in tag.value) if path)
    if overrides or not mesh_path:
        return overrides
    try:
        return mesh_materials(resolver, mesh_path)
    except UAssetError:
        # Which materials a component renders is an enrichment; an unreadable
        # mesh package means "unknown", never the loss of the placement itself.
        return ()


def mesh_materials(resolver: PackageResolver, mesh_path: str) -> tuple[str, ...]:
    """Return the materials a mesh assigns to its own slots.

    A StaticMesh publishes them as a tagged property. A SkeletalMesh does not:
    its table lives in the serialized body, so the only way to the door's
    material is to parse the header that holds it.
    """

    package = resolver.load(mesh_path)
    for export in package.exports_of_class("StaticMesh"):
        tag = package.properties_of(export).get("StaticMaterials")
        if tag is None or not isinstance(tag.value, list):
            continue
        paths = []
        for element in tag.value:
            reference = element.get("MaterialInterface")
            if reference is None or not isinstance(reference.value, int):
                continue
            resolved = package.import_object_path(reference.value)
            if resolved:
                paths.append(resolved)
        if paths:
            return tuple(paths)
    if next(package.exports_of_class("SkeletalMesh"), None) is not None:
        return tuple(path for path in read_skeletal_mesh_header(package).materials if path)
    return ()


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("paks", type=Path, help="extracted pak root")
    parser.add_argument("material", nargs="+", help="material object paths to summarize")
    return parser


def main(argv: list[str] | None = None) -> int:
    arguments = _build_parser().parse_args(argv)
    resolver = PackageResolver(arguments.paks)
    for path in arguments.material:
        try:
            print(json.dumps(read_material(resolver, path).as_json(), ensure_ascii=False))
        except UAssetError as exc:
            print(f"error: {path}: {exc}", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
