"""Publish the sky and ground the game's 地图设置 dialog chooses between.

A UGC map stores two indices just past its actor array: which of the
`UGCMap_SkyRender_N` sub-levels the game streams in behind the map, and which of
the `Ground_N` blueprints it spawns underneath it.  Neither is anything a viewer
could infer from the map file -- they name cooked levels, not map data -- so
this reads those levels and publishes what a browser can redraw them from.

What a sky comes down to, once the shader graph is gone, is one 2:1 panorama on
an unlit sphere: `BP_Sky_Sphere` carries its material instance as a plain
property, and that instance names the `SkyTexture` it samples.  The rest is the
level's own key light -- the sun's rotator, its colour, and how bright it is
against the other presets -- which is what makes 乌云 read as overcast rather
than as the same map under a different backdrop.

A ground is one plane wearing one material, and the material's `DiffusUV` says
how many times its maps repeat across that plane.  水面 is such a plane plus a
translucent sheet of water over it, and that sheet is not decoration: 水面 and
水泥 share a ground material outright, so without it the two presets are the
same picture.

Everything else in a sky level is the *renderer's* own setup rather than the
backdrop's, and it is published for the same reason: a viewer cannot infer any
of it.  The sun's colour temperature and its four shadow cascades, the sky
light's HDR probe and how far it is turned, the height fog, and the whole
post-process chain -- the film curve, the colour grading, the six bloom
gaussians, the exposure lock and the ambient occlusion -- are each read off the
cooked level and resolved against Unreal's own defaults here, so the browser
receives numbers rather than overrides.

Textures are passed through exactly as `texture_baker` passes the map's own --
the cooked BC blocks, unaltered, in one blob with an index of the same shape --
because both libraries are uploaded by one loader in the browser.  The sky
light's probe rides in the same blob; it is a cube, so its mips hold six faces
each.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType
from typing import Any

from .atomic_output import atomic_write_bytes, atomic_write_json
from .parser_adapter import (
    ParserAdapterError,
    canonical_material_module,
    canonical_package_module,
    canonical_texture_module,
)
from .texture_baker import append_texture


ENVIRONMENT_DIRECTORY = "environment-v1"
ENVIRONMENT_LIBRARY_FILENAME = "environment.bin"
ENVIRONMENT_INDEX_FILENAME = "index.json"
ENVIRONMENT_SCHEMA_VERSION = 3

# The map whose actors are the four ground blueprints, and the sky sub-levels
# beside it. `skyLevelNameIndex` is the N in the second name and
# `groundNameIndex` is the N in the `Ground_N` actor, which is the whole join
# between a settings byte and what the game draws.
UGC_MAP_LEVEL = "/Game/PaperMan/Maps/UGC/UGCMap"
SKY_LEVEL_FORMAT = "/Game/PaperMan/Maps/UGC/UGCMap_SkyRender_{index}"
# Where to stop looking for another sky. The shipped game has three, but it has
# already grown a map size past the end of its own dumped enum once, so the
# levels are probed rather than counted.
MAX_SKY_LEVELS = 16

SKY_SPHERE_CLASS = "BP_Sky_Sphere_new_C"
SKY_MATERIAL_PROPERTY = "Sky material"
# The sky sphere's own multiplier over the panorama. 晴天 ships (0.92, 1.14,
# 2.0), which is most of what separates it from a plain photograph of a sky.
SKY_TINT_PROPERTY = "Overall Color"
# The gradient the panorama is composited over, which is the whole of what the
# sky sphere shows below its own horizon -- the panoramas stop there. Spelled
# the way the blueprint spells them, which is not the way anything else does.
SKY_ZENITH_PROPERTY = "Zenith Color"
SKY_HORIZON_PROPERTY = "Horizon color"
SKY_FALLOFF_PROPERTY = "Horizon Falloff"
# Epic's own default for the parameter, and what 黄昏 and 乌云 leave it at.
DEFAULT_HORIZON_FALLOFF = 3.0
DIRECTIONAL_LIGHT_COMPONENT = "DirectionalLightComponent"
SKY_LIGHT_COMPONENT = "SkyLightComponent"
HEIGHT_FOG_COMPONENT = "ExponentialHeightFogComponent"
STATIC_MESH_COMPONENT = "StaticMeshComponent"
POST_PROCESS_VOLUME_CLASS = "PostProcessVolume"
# Unreal's own default for `UDirectionalLightComponent::Intensity`; every
# shipped sky sets it, so this only guards a level that does not.
DEFAULT_SUN_INTENSITY = 10.0
# `UDirectionalLightComponent`'s shadow defaults, for the fields a level leaves
# alone. All three skies state their own shadow distance and nothing else, so
# every other number here is one Unreal chose rather than the artist.
DEFAULT_SUN_SHADOW = {
    # Metres of view distance the cascades cover, quoted in centimetres. Zero is
    # Unreal's default for a *stationary* light, which is the mobility the
    # `ADirectionalLight` archetype sets -- so a level that states nothing casts
    # no dynamic shadow at all, and all three of these state one.
    "distance": 0.0,
    "cascades": 3,
    "distributionExponent": 3.0,
    "transitionFraction": 0.1,
    "distanceFadeoutFraction": 0.1,
    # Degrees the sun subtends, which is what softens a shadow with distance
    # from its caster. Unreal's default is the sun's real angular diameter.
    "sourceAngle": 0.5357,
}
# `USkyLightComponent::Intensity`, which 晴天 and 黄昏 both leave alone. 乌云
# raises it to 1.2, and that is the whole of how an overcast sky says it lights
# the ground more evenly than a clear one.
DEFAULT_SKY_LIGHT_INTENSITY = 1.0
# `ULightComponent::IndirectLightingIntensity`, which for a *stationary* sky
# light scales the diffuse it puts into the scene -- Unreal counts a sky light's
# diffuse as indirect lighting, which is exactly what it is. All three skies
# raise it well above one (5 / 3 / 5), and it is the whole difference between an
# ambient that lifts a shaded surface into the picture and one that leaves it
# black. Unreal's own default is 1.
DEFAULT_INDIRECT_INTENSITY = 1.0
# `bLowerHemisphereIsBlack` defaults *on*, and what it does is replace the
# cubemap's lower hemisphere with `LowerHemisphereColor` -- which itself
# defaults to black. The name is older than the colour. 晴天 leaves the flag
# alone and states a colour, so its ground bounce is that colour; 黄昏 turns the
# flag off, so its lower hemisphere is whatever the cubemap actually holds.
DEFAULT_LOWER_HEMISPHERE_IS_BLACK = True
# `UExponentialHeightFogComponent`'s constructor defaults, for the fields a
# level leaves at them -- every one of these is set by at least one sky, so a
# reader that guessed instead would be wrong about a different sky each time.
DEFAULT_FOG = {
    "density": 0.02,
    "heightFalloff": 0.2,
    "inscattering": (0.447, 0.638, 1.0),
    "maxOpacity": 1.0,
    "startDistance": 0.0,
}

GROUND_ACTOR_PATTERN = re.compile(r"^Ground_(\d+)$")

# --------------------------------------------------------------------------- #
# The post-process volume
# --------------------------------------------------------------------------- #
#
# `FPostProcessSettings` is a hundred-odd fields each paired with a
# `bOverride_` bit, and cooking writes only what differs from the struct's
# constructor -- so an override that is on with no value beside it means
# "Unreal's default", and a value with no override beside it means nothing at
# all.  Both halves have to be read for either to be right: 黄昏 turns
# `bOverride_VignetteIntensity` on and states no number, and that is the
# vignette the game draws.
#
# Only what this viewer can reproduce is published, and each entry is
# `(unreal name, kind, default)` where the default is `FPostProcessSettings`'
# own.  Getting one of these wrong is invisible in review and obvious on screen.

_SCALAR = "scalar"
_COLOUR = "colour"
_FLAG = "flag"

# The film curve. Unreal ships four presets and names them in the shader's own
# comments; these are the ACES one, which is the struct's default.
_FILM_FIELDS = {
    "slope": ("FilmSlope", _SCALAR, 0.88),
    "toe": ("FilmToe", _SCALAR, 0.55),
    "shoulder": ("FilmShoulder", _SCALAR, 0.26),
    "blackClip": ("FilmBlackClip", _SCALAR, 0.0),
    "whiteClip": ("FilmWhiteClip", _SCALAR, 0.04),
}

# Colour grading is one set of five terms per tonal range, and the ranges are
# blended by luma. `ColorSaturation` and friends with no suffix are the global
# set, which multiplies each of the other three.
_GRADING_RANGES = ("", "Shadows", "Midtones", "Highlights")
_GRADING_TERMS = (
    ("saturation", "ColorSaturation", (1.0, 1.0, 1.0, 1.0)),
    ("contrast", "ColorContrast", (1.0, 1.0, 1.0, 1.0)),
    ("gamma", "ColorGamma", (1.0, 1.0, 1.0, 1.0)),
    ("gain", "ColorGain", (1.0, 1.0, 1.0, 1.0)),
    ("offset", "ColorOffset", (0.0, 0.0, 0.0, 0.0)),
)
_GRADING_WEIGHTS = {
    "shadowsMax": ("ColorCorrectionShadowsMax", _SCALAR, 0.09),
    "highlightsMin": ("ColorCorrectionHighlightsMin", _SCALAR, 0.5),
}

# Six gaussians summed into one glow. The sizes are a percentage of the screen's
# width, all scaled by `BloomSizeScale` -- 黄昏 and 乌云 push that from 4 to 64,
# which is most of why the game's glow reads as a haze rather than a halo.
_BLOOM_GAUSSIANS = (
    (0.3, (0.3465, 0.3465, 0.3465)),
    (1.0, (0.138, 0.138, 0.138)),
    (2.0, (0.1176, 0.1176, 0.1176)),
    (10.0, (0.066, 0.066, 0.066)),
    (30.0, (0.066, 0.066, 0.066)),
    (64.0, (0.061, 0.061, 0.061)),
)
_BLOOM_FIELDS: dict[str, tuple[str, str, Any]] = {
    "intensity": ("BloomIntensity", _SCALAR, 0.675),
    # Negative means "no threshold": Unreal fades the glow in below it rather
    # than cutting, so -0.5 blooms even a mid-grey at a quarter strength.
    "threshold": ("BloomThreshold", _SCALAR, -1.0),
    "sizeScale": ("BloomSizeScale", _SCALAR, 4.0),
}
for _index, (_size, _tint) in enumerate(_BLOOM_GAUSSIANS, start=1):
    _BLOOM_FIELDS[f"size{_index}"] = (f"Bloom{_index}Size", _SCALAR, _size)
    _BLOOM_FIELDS[f"tint{_index}"] = (f"Bloom{_index}Tint", _COLOUR, _tint)

_EXPOSURE_FIELDS = {
    # Equal min and max is Unreal's way of spelling "no eye adaptation": the
    # measured luminance is clamped to a single value, so the exposure is
    # exactly `1 / that`. Both of the skies that state anything state 1.
    "minBrightness": ("AutoExposureMinBrightness", _SCALAR, 0.03),
    "maxBrightness": ("AutoExposureMaxBrightness", _SCALAR, 8.0),
    # Stops, applied on top.
    "bias": ("AutoExposureBias", _SCALAR, 0.0),
}

_AMBIENT_OCCLUSION_FIELDS = {
    "intensity": ("AmbientOcclusionIntensity", _SCALAR, 0.5),
    # How much of the occlusion also lands on lighting Unreal considers already
    # baked. Nothing in a UGC map is baked, so this is what stops the AO being
    # applied twice to the same sky light.
    "staticFraction": ("AmbientOcclusionStaticFraction", _SCALAR, 1.0),
    # Centimetres, world space.
    "radius": ("AmbientOcclusionRadius", _SCALAR, 200.0),
    "power": ("AmbientOcclusionPower", _SCALAR, 2.0),
    "fadeDistance": ("AmbientOcclusionFadeDistance", _SCALAR, 8000.0),
    "fadeRadius": ("AmbientOcclusionFadeRadius", _SCALAR, 5000.0),
    "quality": ("AmbientOcclusionQuality", _SCALAR, 50.0),
}

_IMAGE_FIELDS = {
    "vignetteIntensity": ("VignetteIntensity", _SCALAR, 0.4),
    "sceneFringeIntensity": ("SceneFringeIntensity", _SCALAR, 0.0),
}

GROUND_PLANE_COMPONENT = "PlaneComponent"
WATER_MESH_COMPONENT = "WaterMesh"
# A component authored in a Blueprint's construction script is serialized under
# its template name; the instance in the level drops the suffix.
GEN_VARIABLE_SUFFIX = "_GEN_VARIABLE"

# How many times the ground's maps repeat across the whole ground plane. The
# plane's own UV runs 0..1 corner to corner (`SM_GroudType`), so this is the
# repeat count outright rather than a size.
GROUND_TILING_PARAMETER = "DiffusUV"
# Centimetres of water surface per repeat of its caustics map.
WATER_TILE_PARAMETER = "BaseTex UV Tiling"
DEFAULT_WATER_TILE_CENTIMETRES = 400.0
WATER_COLOUR_PARAMETER = "WaterBaseColor"
# The colour the caustics are drawn in. It is authored above white -- (1.63,
# 2.0, 1.83) -- which in this game means light rather than paint, and is what
# says the wave texture is added to the surface rather than multiplied into it.
WATER_WAVE_COLOUR_PARAMETER = "WaveColor"
WATER_WAVE_TEXTURE_PARAMETER = "FlowWaveTexture"

# A sky fills the whole screen, so it is capped higher than any surface in the
# map; the ground is seen at a glancing angle over a hundred metres and its
# shading maps are, as everywhere else, published at half the colour's cap.
DEFAULT_SKY_MIP_CAP = 1024
DEFAULT_GROUND_MIP_CAP = 512
DEFAULT_DATA_MIP_CAP = 256
# The sky light's probe is never looked at directly: it is convolved into a
# radiance map before anything samples it, so a face beyond 128 is detail the
# blur throws away. Six faces at 128 is a fifth of a megabyte against three at
# 512, which is what makes shipping the real probe affordable at all.
DEFAULT_RADIANCE_MIP_CAP = 128


class EnvironmentBakeError(RuntimeError):
    """Raised when the sky and ground library cannot be assembled or written."""


@dataclass(frozen=True)
class EnvironmentLibraryResult:
    path: Path
    index_path: Path
    url: str
    sky_count: int
    ground_count: int
    texture_count: int
    byte_length: int
    sha256: str
    unresolved: tuple[str, ...]


def _load_level(root: Path, object_path: str, package_module: ModuleType) -> Any:
    """Read one cooked level from its `.umap`/`.uexp` pair.

    `PackageResolver` cannot do this: it resolves and indexes `.uasset`, and a
    level's header is a `.umap`.  The mount rule is the resolver's own for
    `/Game`, and these five levels are the only ones this baker opens.
    """

    package_path = object_path.partition(".")[0]
    mount, _, relative = package_path.lstrip("/").partition("/")
    if mount != "Game" or not relative:
        raise EnvironmentBakeError(f"'{object_path}' does not name a /Game level")
    base = root / "Content" / Path(relative)
    header, body = base.with_suffix(".umap"), base.with_suffix(".uexp")
    if not header.is_file() or not body.is_file():
        raise EnvironmentBakeError(f"cooked level is missing: '{base}'")
    uasset = header.read_bytes()
    summary = package_module.read_summary(uasset)
    names = package_module.read_name_table(uasset, summary)
    return package_module.Package(
        path=base,
        summary=summary,
        names=names,
        imports=package_module.read_imports(uasset, summary, names),
        exports=package_module.read_exports(uasset, summary, names),
        uexp=body.read_bytes(),
    )


def _floats(properties: dict[str, Any], name: str, count: int) -> tuple[float, ...] | None:
    """Read one of Unreal's raw float structs -- a rotator, a linear colour."""

    tag = properties.get(name)
    value = None if tag is None else tag.value
    if not isinstance(value, tuple) or len(value) != count:
        return None
    return tuple(float(channel) for channel in value)


def _display_colour(properties: dict[str, Any], name: str) -> list[int] | None:
    """Read an `FColor`, which Unreal stores as display bytes in BGRA order."""

    tag = properties.get(name)
    value = None if tag is None else tag.value
    if not isinstance(value, (bytes, bytearray)) or len(value) != 4:
        return None
    blue, green, red, _ = value
    return [red, green, blue]


def _export_at(package: Any, reference: Any) -> Any | None:
    """Resolve an `FPackageIndex` property that points inside this package."""

    index = getattr(reference, "value", None)
    if not isinstance(index, int) or index <= 0 or index > len(package.exports):
        return None
    return package.exports[index - 1]


def _import_path(package: Any, reference: Any) -> str:
    """Resolve an `FPackageIndex` property that points outside this package."""

    index = getattr(reference, "value", None)
    if not isinstance(index, int) or index >= 0:
        return ""
    return package.import_object_path(index)


def _sky_sphere(level: Any) -> dict[str, Any]:
    """The sky sphere the level wraps around the player.

    A level may hold more than one -- 黄昏 has a second three kilometres away,
    standing behind the distant scenery -- so the one at the origin is the sky
    and the others are set dressing.
    """

    best: tuple[float, dict[str, Any]] | None = None
    for export in level.exports:
        if level.export_class_name(export) != SKY_SPHERE_CLASS:
            continue
        properties = level.properties_of(export)
        root = _export_at(level, properties.get("RootComponent"))
        location = (0.0, 0.0, 0.0)
        if root is not None:
            located = _floats(level.properties_of(root), "RelativeLocation", 3)
            location = located if located is not None else location
        distance = sum(axis * axis for axis in location)
        if best is None or distance < best[0]:
            best = (distance, properties)
    if best is None:
        raise EnvironmentBakeError(f"'{level.path.name}' holds no {SKY_SPHERE_CLASS}")
    return best[1]


def _sun(level: Any) -> dict[str, Any] | None:
    """The level's key light: where it points, what colour, and how bright.

    Two things beyond the obvious ride on this component and both change the
    picture.  `Temperature` is a blackbody the light's own colour is multiplied
    by -- 晴天 is lit at 4500K and 黄昏 at 3800K, which is where the warmth in
    the game's sunlight comes from and is nowhere in `LightColor`.  And the
    cascade fields are the whole of the shadow setup: 晴天 shadows out to
    91 metres across four cascades, the other two to 50.
    """

    for export in level.exports:
        if level.export_class_name(export) != DIRECTIONAL_LIGHT_COMPONENT:
            continue
        properties = level.properties_of(export)
        rotation = _floats(properties, "RelativeRotation", 3) or (0.0, 0.0, 0.0)
        intensity = properties.get("Intensity")
        return {
            # Unreal's `FRotator`, in its own degrees: pitch, yaw, roll.
            "rotation": list(rotation),
            "color": _display_colour(properties, "LightColor") or [255, 255, 255],
            "intensity": float(intensity.value) if intensity is not None else DEFAULT_SUN_INTENSITY,
            # Kelvin, or null when the level does not tint by temperature at all.
            "temperature": (
                _scalar(properties, "Temperature", 6500.0)
                if _flag(properties, "bUseTemperature", False) else None
            ),
            "shadow": {
                # Centimetres, as everything Unreal measures in world units is.
                "distance": _scalar(
                    properties, "DynamicShadowDistanceStationaryLight", DEFAULT_SUN_SHADOW["distance"],
                ),
                "cascades": int(_scalar(properties, "DynamicShadowCascades", DEFAULT_SUN_SHADOW["cascades"])),
                "distributionExponent": _scalar(
                    properties, "CascadeDistributionExponent", DEFAULT_SUN_SHADOW["distributionExponent"],
                ),
                "transitionFraction": _scalar(
                    properties, "CascadeTransitionFraction", DEFAULT_SUN_SHADOW["transitionFraction"],
                ),
                "fadeoutFraction": _scalar(
                    properties, "ShadowDistanceFadeoutFraction", DEFAULT_SUN_SHADOW["distanceFadeoutFraction"],
                ),
                "sourceAngle": _scalar(properties, "LightSourceAngle", DEFAULT_SUN_SHADOW["sourceAngle"]),
                "casts": _flag(properties, "CastShadows", True) and _flag(properties, "bCastDynamicShadow", True),
            },
        }
    return None


def _sky_gradient(sphere: dict[str, Any], parameters: dict[str, Any]) -> dict[str, Any]:
    """The zenith-to-horizon wash the panorama is laid over.

    The panoramas cover the sky above the horizon and nothing below it, and this
    is what the game draws there: one colour at the poles, another in a band
    around the horizon, blended by a falloff. It is also visible *above* the
    horizon, washing over the base of the cloud bank -- 黄昏's horizon colour is
    a bright pink that the panorama does not contain anywhere.

    Each value is read from the level's own blueprint first, since that is what
    its construction script pushes into the material, and from the material
    instance only for the ones it leaves alone.
    """

    vectors = parameters["vectors"]
    scalars = parameters["scalars"]
    zenith = _floats(sphere, SKY_ZENITH_PROPERTY, 4) or vectors.get(SKY_ZENITH_PROPERTY) or (1.0, 1.0, 1.0, 1.0)
    horizon = _floats(sphere, SKY_HORIZON_PROPERTY, 4) or vectors.get(SKY_HORIZON_PROPERTY) or (1.0, 1.0, 1.0, 1.0)
    falloff = sphere.get(SKY_FALLOFF_PROPERTY)
    value = getattr(falloff, "value", None)
    if not isinstance(value, (int, float)):
        value = scalars.get(SKY_FALLOFF_PROPERTY, DEFAULT_HORIZON_FALLOFF)
    return {
        "zenith": list(zenith[:3]),
        "horizon": list(horizon[:3]),
        "falloff": float(value) if value else DEFAULT_HORIZON_FALLOFF,
    }


def _scalar(properties: dict[str, Any], name: str, default: float) -> float:
    tag = properties.get(name)
    value = None if tag is None else tag.value
    return float(value) if isinstance(value, (int, float)) else default


def _flag(properties: dict[str, Any], name: str, default: bool) -> bool:
    tag = properties.get(name)
    value = None if tag is None else tag.value
    return bool(value) if isinstance(value, bool) else default


def _overridden(settings: dict[str, Any], name: str, kind: str, default: Any) -> Any:
    """One post-process field, as the volume leaves it.

    The override bit decides whether the field is in play at all; the value
    beside it is optional, because cooking writes only what differs from the
    struct's constructor.  So "on with nothing stated" is Unreal's own default
    rather than something to guess at, and that case is not rare: it is how
    every one of the three skies specifies its ambient occlusion radius.
    """

    if not _flag(settings, f"bOverride_{name}", False):
        return None
    if kind == _SCALAR:
        return _scalar(settings, name, float(default))
    if kind == _FLAG:
        return _flag(settings, name, bool(default))
    colour = _floats(settings, name, 4)
    return list(colour) if colour else list(default)


def _apply_group(
    target: dict[str, Any],
    settings: dict[str, Any],
    fields: dict[str, tuple[str, str, Any]],
) -> None:
    for key, (name, kind, default) in fields.items():
        value = _overridden(settings, name, kind, default)
        if value is not None:
            target[key] = value


def _default_group(fields: dict[str, tuple[str, str, Any]]) -> dict[str, Any]:
    return {key: (list(default) if kind == _COLOUR else default) for key, (_, kind, default) in fields.items()}


def _grading_fields(suffix: str) -> dict[str, tuple[str, str, Any]]:
    return {key: (f"{name}{suffix}", _COLOUR, default) for key, name, default in _GRADING_TERMS}


def _range_key(suffix: str) -> str:
    """The published name of one tonal range; the unsuffixed set is the global one."""

    return suffix.lower() if suffix else "global"


def _post_process(level: Any) -> dict[str, Any]:
    """The level's post-process chain, resolved to numbers a viewer can apply.

    A level may hold more than one unbound volume -- 乌云 holds two -- and Unreal
    blends them in priority order, so the later one wins field by field.  They
    are read in exactly that order and merged onto Unreal's defaults, which is
    why what comes out is a complete setting rather than a set of overrides:
    deciding what an absent override means is this file's job, not the browser's.

    The two exposure fields are the ones worth reading twice.  黄昏 and 乌云 pin
    `AutoExposureMinBrightness` and `MaxBrightness` to the same value, which is
    Unreal's way of switching eye adaptation off, and it is what makes a viewer
    at a fixed exposure the right model of this game rather than an
    approximation of it.
    """

    resolved: dict[str, Any] = {
        "film": _default_group(_FILM_FIELDS),
        "grading": {
            "ranges": {
                _range_key(suffix): _default_group(_grading_fields(suffix)) for suffix in _GRADING_RANGES
            },
            **_default_group(_GRADING_WEIGHTS),
        },
        "bloom": _default_group(_BLOOM_FIELDS),
        "exposure": _default_group(_EXPOSURE_FIELDS),
        "ambientOcclusion": _default_group(_AMBIENT_OCCLUSION_FIELDS),
        **_default_group(_IMAGE_FIELDS),
        "volumes": [],
    }

    volumes: list[tuple[float, int, dict[str, Any]]] = []
    for index, export in enumerate(level.exports):
        if level.export_class_name(export) != POST_PROCESS_VOLUME_CLASS:
            continue
        properties = level.properties_of(export)
        # A bounded volume covers a corner of a level this viewer does not draw,
        # so only the ones that cover everything are read.
        if not _flag(properties, "bUnbound", False):
            continue
        settings = properties.get("Settings")
        if settings is None or not isinstance(settings.value, dict):
            continue
        volumes.append((_scalar(properties, "Priority", 0.0), index, settings.value))

    for _, index, settings in sorted(volumes, key=lambda entry: (entry[0], entry[1])):
        resolved["volumes"].append(level.exports[index].object_name)
        _apply_group(resolved["film"], settings, _FILM_FIELDS)
        _apply_group(resolved["grading"], settings, _GRADING_WEIGHTS)
        for range_name in _GRADING_RANGES:
            _apply_group(resolved["grading"]["ranges"][_range_key(range_name)], settings, _grading_fields(range_name))
        _apply_group(resolved["bloom"], settings, _BLOOM_FIELDS)
        _apply_group(resolved["exposure"], settings, _EXPOSURE_FIELDS)
        _apply_group(resolved["ambientOcclusion"], settings, _AMBIENT_OCCLUSION_FIELDS)
        _apply_group(resolved, settings, _IMAGE_FIELDS)
    return resolved


def _sky_light(level: Any) -> dict[str, Any] | None:
    """The ambient the level bathes its map in.

    All three skies share one colour and differ only in how much of it there is,
    which is a real difference and not one a viewer could invent: an overcast sky
    lights the ground *more* evenly than a clear one, and 乌云 says so with 1.2.

    The cubemap is the other half and it is not the sky sphere: the game lights
    its UGC maps from `T_HDR_venice_sunset`, a separate HDR probe, and drawing
    the ambient out of the panorama instead tints every green surface in the map
    teal -- 晴天's sky sphere pushes blue to twice white.  `SourceCubemapAngle`
    turns that probe about the vertical, which is how one probe serves three
    skies whose suns are in different places.
    """

    for export in level.exports:
        if level.export_class_name(export) != SKY_LIGHT_COMPONENT:
            continue
        properties = level.properties_of(export)
        lower = _floats(properties, "LowerHemisphereColor", 4)
        return {
            "color": _display_colour(properties, "LightColor") or [255, 255, 255],
            "intensity": _scalar(properties, "Intensity", DEFAULT_SKY_LIGHT_INTENSITY),
            # What the diffuse half of that ambient is scaled by; see the
            # constant's own note. 5 / 3 / 5 across the three skies.
            "indirectIntensity": _scalar(properties, "IndirectLightingIntensity", DEFAULT_INDIRECT_INTENSITY),
            # The HDR probe the ambient and every reflection are drawn from;
            # empty when the level captures the scene instead of naming one.
            "cubemap": _import_path(level, properties.get("Cubemap")),
            "cubemapAngle": _scalar(properties, "SourceCubemapAngle", 0.0),
            # What the sky light returns from below, i.e. the bounce off a
            # ground the level does not otherwise describe. Null when the level
            # leaves it at Unreal's default rather than stating one.
            "lowerHemisphere": list(lower[:3]) if lower else None,
            # Whether that colour is used at all. The flag defaults on and its
            # name is older than the colour beside it: on means "replace the
            # cubemap's lower half with `LowerHemisphereColor`", and 黄昏 turns
            # it off so its probe's own ground shows through.
            "replaceLowerHemisphere": _flag(
                properties, "bLowerHemisphereIsBlack", DEFAULT_LOWER_HEMISPHERE_IS_BLACK,
            ),
        }
    return None


def _height_fog(level: Any) -> dict[str, Any] | None:
    """The level's exponential height fog, in Unreal's own units.

    Distances and heights are centimetres and the two rates are Unreal's raw
    parameters; converting them is the renderer's job, and doing it here would
    bury the one conversion this data needs inside a file that has no business
    knowing what a metre is.

    `DirectionalInscattering` is deliberately not published. Only 黄昏 carries
    any of it, it leaves out the colour it is drawn in, and its start distance
    of 335 metres is past the far corner of the largest map -- so publishing it
    would mean publishing an Unreal default this reader invented.
    """

    for export in level.exports:
        if level.export_class_name(export) != HEIGHT_FOG_COMPONENT:
            continue
        properties = level.properties_of(export)
        inscattering = _floats(properties, "FogInscatteringColor", 4)
        location = _floats(properties, "RelativeLocation", 3)
        second = properties.get("SecondFogData")
        layer = second.value if second is not None and isinstance(second.value, dict) else None
        return {
            "inscattering": list(inscattering[:3]) if inscattering else list(DEFAULT_FOG["inscattering"]),
            "density": _scalar(properties, "FogDensity", DEFAULT_FOG["density"]),
            "heightFalloff": _scalar(properties, "FogHeightFalloff", DEFAULT_FOG["heightFalloff"]),
            # The component's own Z: the height the density is quoted at.
            "height": location[2] if location else 0.0,
            "startDistance": _scalar(properties, "StartDistance", DEFAULT_FOG["startDistance"]),
            # How much of the scene the fog is allowed to replace. 0.8 on two of
            # the three, which is why the game's horizon is a *mix* of the sky
            # sphere's own colour and the fog's rather than the fog's alone.
            "maxOpacity": _scalar(properties, "FogMaxOpacity", DEFAULT_FOG["maxOpacity"]),
            "second": {
                "density": _scalar(layer, "FogDensity", 0.0),
                "heightFalloff": _scalar(layer, "FogHeightFalloff", DEFAULT_FOG["heightFalloff"]),
                "heightOffset": _scalar(layer, "FogHeightOffset", 0.0),
            } if layer else None,
        }
    return None


def _read_sky(level: Any, index: int, material_module: ModuleType, resolver: Any) -> dict[str, Any]:
    sphere = _sky_sphere(level)
    material = _import_path(level, sphere.get(SKY_MATERIAL_PROPERTY))
    if not material:
        raise EnvironmentBakeError(f"'{level.path.name}' names no sky material")
    summary = material_module.read_material(resolver, material)
    parameters = material_module.read_material_parameters(resolver, material)
    tint = _floats(sphere, SKY_TINT_PROPERTY, 4) or parameters["vectors"].get(SKY_TINT_PROPERTY) or (1.0, 1.0, 1.0, 1.0)
    return {
        "index": index,
        "level": level.path.name,
        "material": material,
        # The panorama the sphere is painted with, unlit, above the horizon only.
        "panorama": summary.diffuse,
        "tint": list(tint[:3]),
        "gradient": _sky_gradient(sphere, parameters),
        "sun": _sun(level),
        "skyLight": _sky_light(level),
        "fog": _height_fog(level),
        # Everything between the lit scene and the screen: the film curve, the
        # grading, the glow, the exposure lock and the occlusion.
        "postProcess": _post_process(level),
    }


def _ground_classes(level: Any) -> dict[int, str]:
    """`groundNameIndex` to the blueprint class of the actor that answers to it."""

    grounds: dict[int, str] = {}
    for export in level.exports:
        match = GROUND_ACTOR_PATTERN.match(export.object_name)
        if match is None:
            continue
        class_path = level.import_object_path(export.class_index)
        if class_path:
            grounds[int(match.group(1))] = class_path
    return grounds


def _component_material(package: Any, component: str) -> str:
    """The material one named mesh component of a blueprint overrides its slot with."""

    for export in package.exports:
        if package.export_class_name(export) != STATIC_MESH_COMPONENT:
            continue
        name = export.object_name
        if name.endswith(GEN_VARIABLE_SUFFIX):
            name = name[: -len(GEN_VARIABLE_SUFFIX)]
        if name != component:
            continue
        overrides = package.properties_of(export).get("OverrideMaterials")
        if overrides is None or not isinstance(overrides.value, list):
            continue
        for reference in overrides.value:
            if isinstance(reference, int) and reference < 0:
                path = package.import_object_path(reference)
                if path:
                    return path
    return ""


def _surface(material_module: ModuleType, resolver: Any, material: str) -> dict[str, Any]:
    """The maps and the tiling one ground material draws its plane with."""

    summary = material_module.read_material(resolver, material)
    parameters = material_module.read_material_parameters(resolver, material)
    tiling = parameters["vectors"].get(GROUND_TILING_PARAMETER)
    return {
        "material": material,
        "diffuse": summary.diffuse,
        "normal": summary.normal,
        "orm": summary.orm,
        "ormPacking": summary.orm_packing,
        "tint": list(summary.tint[:3]),
        # A tiling of zero would collapse the map to one texel, which is how
        # Unreal reads an unset channel too.
        "uvTiling": [tiling[0] or 1.0, tiling[1] or 1.0] if tiling else [1.0, 1.0],
    }


def _water(material_module: ModuleType, resolver: Any, material: str) -> dict[str, Any]:
    """The translucent sheet 水面 lays over its ground.

    The alpha of `WaterBaseColor` is read as the sheet's opacity. The material's
    own `Opacity` scalar is one, and an opaque sheet would hide the ground it is
    laid over -- which is the whole of what a water preset is.

    The caustics are published beside the colour rather than as its map, and the
    difference is not cosmetic: `T_Water_Caustics_03_C` is bright ripples on
    black, so multiplying it into the base drowns the water entirely -- the
    sheet comes out very nearly opaque black. `WaveColor` being authored above
    white is the game saying it is light, so it is published as a highlight for
    the viewer to add.
    """

    summary = material_module.read_material(resolver, material)
    parameters = material_module.read_material_parameters(resolver, material)
    colour = parameters["vectors"].get(WATER_COLOUR_PARAMETER) or (1.0, 1.0, 1.0, 1.0)
    wave_colour = parameters["vectors"].get(WATER_WAVE_COLOUR_PARAMETER) or (1.0, 1.0, 1.0, 1.0)
    wave_texture = parameters["textures"].get(WATER_WAVE_TEXTURE_PARAMETER) or summary.diffuse
    centimetres = parameters["scalars"].get(WATER_TILE_PARAMETER, DEFAULT_WATER_TILE_CENTIMETRES)
    return {
        "material": material,
        "color": list(colour[:3]),
        "opacity": colour[3],
        "wave": {
            "texture": wave_texture,
            "color": list(wave_colour[:3]),
            "tileMetres": (centimetres or DEFAULT_WATER_TILE_CENTIMETRES) / 100.0,
        } if wave_texture else None,
    }


def _read_ground(
    index: int,
    class_path: str,
    material_module: ModuleType,
    resolver: Any,
) -> dict[str, Any]:
    package = resolver.load(class_path)
    plane = _component_material(package, GROUND_PLANE_COMPONENT)
    if not plane:
        raise EnvironmentBakeError(f"'{package.path.name}' names no {GROUND_PLANE_COMPONENT} material")
    water = _component_material(package, WATER_MESH_COMPONENT)
    return {
        "index": index,
        "blueprint": package.path.name,
        "surface": _surface(material_module, resolver, plane),
        "water": _water(material_module, resolver, water) if water else None,
    }


def _texture_requests(skies: list[dict[str, Any]], grounds: list[dict[str, Any]]) -> list[tuple[str, str, str]]:
    """Every texture the presets sample, as `(path, role, cap kind)`, deduplicated.

    Order is deliberate: a path bound in two presets is published once, under
    the first role it was asked for, exactly as the map's own library does it.
    """

    requests: dict[str, tuple[str, str, str]] = {}
    for sky in skies:
        if sky["panorama"]:
            requests.setdefault(sky["panorama"], (sky["panorama"], "diffuse", "sky"))
        # The sky light's HDR probe, which is a cube rather than a plane and
        # carries light rather than colour -- so it is neither decoded through
        # sRGB nor capped as tightly as the panorama it has nothing to do with.
        cubemap = (sky["skyLight"] or {}).get("cubemap")
        if cubemap:
            requests.setdefault(cubemap, (cubemap, "radiance", "radiance"))
    for ground in grounds:
        surface = ground["surface"]
        for role, kind in (("diffuse", "ground"), ("normal", "data"), ("orm", "data")):
            path = surface.get(role)
            if path:
                requests.setdefault(path, (path, role, kind))
        water = ground["water"]
        if water and water["wave"]:
            wave = water["wave"]["texture"]
            requests.setdefault(wave, (wave, "diffuse", "ground"))
    return list(requests.values())


def bake_environment_library(
    paks_root: Path | str,
    output_directory: Path | str,
    *,
    sky_mip_cap: int = DEFAULT_SKY_MIP_CAP,
    ground_mip_cap: int = DEFAULT_GROUND_MIP_CAP,
    data_mip_cap: int = DEFAULT_DATA_MIP_CAP,
    radiance_mip_cap: int = DEFAULT_RADIANCE_MIP_CAP,
) -> EnvironmentLibraryResult:
    """Read the UGC sky and ground levels and publish them as one blob."""

    package_module = canonical_package_module()
    texture_module = canonical_texture_module()
    material_module = canonical_material_module()
    root = Path(paks_root)
    resolver = package_module.PackageResolver(root)

    try:
        skies: list[dict[str, Any]] = []
        for index in range(MAX_SKY_LEVELS):
            try:
                level = _load_level(root, SKY_LEVEL_FORMAT.format(index=index), package_module)
            except EnvironmentBakeError:
                break
            skies.append(_read_sky(level, index, material_module, resolver))
        if not skies:
            raise EnvironmentBakeError("no UGCMap_SkyRender levels were found under the pak root")

        ugc_map = _load_level(root, UGC_MAP_LEVEL, package_module)
        classes = _ground_classes(ugc_map)
        if not classes:
            raise EnvironmentBakeError(f"'{ugc_map.path.name}' holds no Ground_N actors")
        grounds = [_read_ground(index, classes[index], material_module, resolver) for index in sorted(classes)]
    except (EnvironmentBakeError, ParserAdapterError):
        raise
    except Exception as exc:
        raise EnvironmentBakeError(f"cannot read the UGC environment levels: {exc}") from exc

    caps = {"sky": sky_mip_cap, "ground": ground_mip_cap, "data": data_mip_cap, "radiance": radiance_mip_cap}
    payload = bytearray()
    entries: list[dict[str, Any]] = []
    unresolved: list[str] = []
    for path, role, kind in _texture_requests(skies, grounds):
        try:
            texture = texture_module.load_texture(resolver, path)
        except Exception as exc:  # one unreadable texture must not fail the bake
            unresolved.append(f"{path}: {exc}")
            continue
        entries.append(append_texture(payload, texture, path=path, role=role, mip_cap=caps[kind]))

    directory = Path(output_directory) / ENVIRONMENT_DIRECTORY
    library_path = directory / ENVIRONMENT_LIBRARY_FILENAME
    atomic_write_bytes(library_path, bytes(payload))
    index_document = {
        "schemaVersion": ENVIRONMENT_SCHEMA_VERSION,
        "url": f"{ENVIRONMENT_DIRECTORY}/{ENVIRONMENT_LIBRARY_FILENAME}",
        "byteLength": len(payload),
        "sha256": hashlib.sha256(bytes(payload)).hexdigest(),
        "skyMipCap": sky_mip_cap,
        "groundMipCap": ground_mip_cap,
        "dataMipCap": data_mip_cap,
        "radianceMipCap": radiance_mip_cap,
        "skies": skies,
        "grounds": grounds,
        "textures": entries,
        "unresolved": unresolved,
    }
    index_path = directory / ENVIRONMENT_INDEX_FILENAME
    atomic_write_json(index_path, index_document)
    return EnvironmentLibraryResult(
        path=library_path,
        index_path=index_path,
        url=index_document["url"],
        sky_count=len(skies),
        ground_count=len(grounds),
        texture_count=len(entries),
        byte_length=len(payload),
        sha256=index_document["sha256"],
        unresolved=tuple(unresolved),
    )
