#!/usr/bin/env python3
"""Resolve a cooked Cascade ParticleSystem to the static meshes it places.

Thirteen UGC items -- the bomb sites, the portal, the parkour start and finish,
the respawn checkpoints -- own no StaticMesh at all.  Everything a player sees
standing there is a `ParticleSystemComponent`, so a reader that walks only
`StaticMeshComponent` reports them as empty and the viewer draws a white box.

Reproducing Cascade is not the goal and is not necessary.  These markers are
built from mesh emitters whose every distribution is a constant, whose spawn is
a one-particle burst and whose lifetime is zero -- which in Cascade means the
particle never expires.  Such an emitter has exactly one state, forever, so
evaluating it once offline is not an approximation of the effect: it *is* the
effect, and it lands in the same batched mesh path as the rest of the map at no
runtime cost.  What the material does on top -- the scrolling, the additive
glow, the HDR colour -- is read separately by `ue_material`.

Sprite emitters are skipped rather than guessed at.  A camera-facing quad has
no static form, and the ones in these systems are glow cards layered over a
mesh core that is drawn anyway; `read_particle_system` reports how many it
passed over so the omission stays visible.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

try:  # imported as `tools.ue_particle_system`
    from .ue_package import Package, PackageResolver, UAssetError
    from .ue_transform import IDENTITY_ROTATION, IDENTITY_SCALE, Transform, compose
except ImportError:  # run directly, or with tools/ itself on sys.path
    from ue_package import Package, PackageResolver, UAssetError  # type: ignore[no-redef]
    from ue_transform import IDENTITY_ROTATION, IDENTITY_SCALE, Transform, compose  # type: ignore[no-redef]


# A burst that scatters particles over a volume is sampled rather than drawn in
# full: past a handful the extra copies read as one cloud anyway, and each one
# costs a distinct baked geometry.
MAX_PARTICLES_PER_EMITTER = 8
WHITE = (1.0, 1.0, 1.0, 1.0)
# Cascade stores mesh rotation in turns, not degrees.
DEGREES_PER_TURN = 360.0
# How many points an over-life curve is resampled to.
#
# The cooked curves carry between two and four keys, and what they describe is a
# fade or a single pulse, so eight evenly spaced samples reproduce them to well
# under a display's worth of precision while giving the shader a fixed-size
# array it can index without a loop over keys.
CURVE_SAMPLES = 8
ONE = (1.0,) * CURVE_SAMPLES


@dataclass(frozen=True)
class ParticleAnimation:
    """What one emitter does with a particle over the second it is alive.

    Cascade respawns these markers on a loop -- almost all of them set a
    lifetime of one second and leave `EmitterLoops` at zero, which is Cascade
    for "forever" -- so the curves are not a one-shot birth animation but the
    period of a pulse that never stops. Sampled to a fixed grid over normalized
    life, they become three small arrays a vertex shader can index directly.

    Everything here is per emitter, never per particle, which is what lets it
    ride along on the batch's material instead of needing per-instance data.
    """

    #: Seconds a particle lives, and therefore the period. Zero never expires.
    lifetime: float = 0.0
    #: Times the emitter repeats; zero is Cascade's spelling of "forever".
    loops: int = 0
    #: RGB multiplier over life, and alpha, both already including the scale
    #: modules that stack on top of the colour ones.
    color_curve: tuple[tuple[float, float, float], ...] = ()
    alpha_curve: tuple[float, ...] = ()
    #: Uniform size multiplier over life.
    size_curve: tuple[float, ...] = ()
    #: Degrees per second about the particle's own axes.
    spin: tuple[float, float, float] = (0.0, 0.0, 0.0)
    #: Unreal centimetres per second, in the emitter's space, with Cascade's
    #: drag coefficient applied to it over life.
    velocity: tuple[float, float, float] = (0.0, 0.0, 0.0)
    drag: float = 0.0

    @property
    def is_still(self) -> bool:
        """Whether anything here would move; a still emitter publishes nothing."""

        return (
            not self.color_curve
            and not self.alpha_curve
            and not self.size_curve
            and not any(self.spin)
            and not any(self.velocity)
        )

    def as_json(self) -> dict[str, Any]:
        return {
            "lifetime": self.lifetime,
            "loops": self.loops,
            "colorCurve": [list(sample) for sample in self.color_curve],
            "alphaCurve": list(self.alpha_curve),
            "sizeCurve": list(self.size_curve),
            "spin": list(self.spin),
            "velocity": list(self.velocity),
            "drag": self.drag,
        }


@dataclass(frozen=True)
class ParticleDraw:
    """One mesh particle, frozen into a placement a viewer can draw."""

    emitter: str
    mesh: str
    material: str
    location: tuple[float, float, float]
    rotation: tuple[float, float, float]
    scale: tuple[float, float, float]
    # Start colour times start alpha, unclamped: an emitter carrying `(0, 4, 10)`
    # is asking for a glow ten times brighter than white, and clamping it to one
    # is what turns a beam into a pale blue stick.
    color: tuple[float, float, float, float] = WHITE
    animation: ParticleAnimation | None = None

    def as_json(self) -> dict[str, Any]:
        return {
            "emitter": self.emitter,
            "mesh": self.mesh,
            "material": self.material,
            "location": list(self.location),
            "rotation": list(self.rotation),
            "scale": list(self.scale),
            "color": list(self.color),
            "animation": None if self.animation is None else self.animation.as_json(),
        }


@dataclass(frozen=True)
class ParticleSystemSummary:
    """Every mesh particle one system places, and what was left out."""

    path: str
    draws: tuple[ParticleDraw, ...]
    sprite_emitters: int = 0
    disabled_emitters: int = 0

    def as_json(self) -> dict[str, Any]:
        return {
            "path": self.path,
            "draws": [draw.as_json() for draw in self.draws],
            "spriteEmitters": self.sprite_emitters,
            "disabledEmitters": self.disabled_emitters,
        }


def _value(tag: Any) -> Any:
    return tag.value if hasattr(tag, "value") else tag


def _floats(value: Any, count: int) -> tuple[float, ...] | None:
    if not isinstance(value, (tuple, list)) or len(value) < count:
        return None
    try:
        return tuple(float(component) for component in value[:count])
    except (TypeError, ValueError):
        return None


def _table_values(raw: dict[str, Any]) -> tuple[float, ...] | None:
    """Read the lookup table a cooked `RawDistribution` caches inline."""

    table = _value(raw.get("Table"))
    if not isinstance(table, dict):
        return None
    values = _value(table.get("Values"))
    if not isinstance(values, (tuple, list)) or not values:
        return None
    try:
        return tuple(float(component) for component in values)
    except (TypeError, ValueError):
        return None


def _table_range(raw: dict[str, Any], count: int) -> tuple[tuple[float, ...], tuple[float, ...]] | None:
    """Return the bounds held in the lookup table, or None if it has none."""

    values = _table_values(raw)
    if values is None:
        return None
    # A uniform distribution packs its two bounds into one entry, and says so
    # with a sub-stride half the entry's width.
    table = _value(raw.get("Table"))
    sub_stride = _byte(_value(table.get("SubEntryStride")), 0) if isinstance(table, dict) else 0
    stride = _byte(_value(table.get("EntryStride")), 0) if isinstance(table, dict) else 0
    if sub_stride >= count and stride == sub_stride * 2 and len(values) >= stride:
        return tuple(values[:count]), tuple(values[sub_stride:sub_stride + count])
    if len(values) >= count:
        return values[:count], values[:count]
    # A one-entry table for a vector is a uniform constant on every axis.
    return (values[0],) * count, (values[0],) * count


def distribution_range(raw: Any, count: int) -> tuple[tuple[float, ...], tuple[float, ...]] | None:
    """Return one `RawDistribution`'s low and high bound, or None.

    A cooked distribution carries two descriptions of itself: the lookup table
    Cascade samples at runtime, and the `MinValue`/`MaxValue` pair (with
    `MinValueVec`/`MaxValueVec` for a vector) that the editor filled in beside
    it. Only the first is authoritative. The bounds come from the
    distribution's `GetRange`, which hands back the raw min and max the artist
    typed; the table is baked through `GetValue`, which first applies the
    distribution's axis lock and mirror flags. A vector locked to XY -- which
    is how an artist keeps a ring round while dragging one number -- therefore
    reads `(38, 5, 10)` from the bounds and `(38, 38, 10)` from the table, and
    the game draws the second. Trusting the bounds is what squashed the
    teleport destination's rings into ellipses and stood one of them on edge.

    So the table is read first and the bounds are the fallback, for the
    distributions that serialize no usable table at all.
    """

    raw = _value(raw)
    if not isinstance(raw, dict):
        return None
    table = _table_range(raw, count)
    if table is not None:
        return table
    if count == 1:
        low, high = _value(raw.get("MinValue")), _value(raw.get("MaxValue"))
        if isinstance(low, (int, float)) and isinstance(high, (int, float)):
            return (float(low),), (float(high),)
        if isinstance(high, (int, float)):
            # A uniform distribution serializes only the bound that differs from
            # zero, so an absent minimum is a zero rather than an unknown.
            return (0.0,), (float(high),)
        return None
    low_vec = _floats(_value(raw.get("MinValueVec")), count)
    high_vec = _floats(_value(raw.get("MaxValueVec")), count)
    if low_vec is not None and high_vec is not None:
        return low_vec, high_vec
    if low_vec is not None:
        return low_vec, low_vec
    if high_vec is not None:
        return (0.0,) * count, high_vec
    return None


def distribution_constant(raw: Any, count: int) -> tuple[float, ...] | None:
    """The midpoint of a distribution, which for a constant one is its value."""

    bounds = distribution_range(raw, count)
    if bounds is None:
        return None
    low, high = bounds
    return tuple((a + b) / 2 for a, b in zip(low, high, strict=True))


def _samples(raw: Any, count: int, wanted: int) -> tuple[tuple[float, ...], ...]:
    """Spread `wanted` particles evenly across a distribution's range.

    A constant distribution puts every particle in the same place, so it
    collapses to one: drawing eight coincident meshes only makes them fight for
    the same pixels.
    """

    bounds = distribution_range(raw, count)
    if bounds is None:
        return ((0.0,) * count,) * min(wanted, 1)
    low, high = bounds
    if low == high or wanted <= 1:
        return (tuple((a + b) / 2 for a, b in zip(low, high, strict=True)),)
    return tuple(
        tuple(a + (b - a) * (index / (wanted - 1)) for a, b in zip(low, high, strict=True))
        for index in range(wanted)
    )


def _byte(value: Any, fallback: int) -> int:
    """Read a one-byte field the property reader hands back as raw bytes."""

    if isinstance(value, (bytes, bytearray)) and value:
        return value[0]
    if isinstance(value, int):
        return value
    return fallback


def sample_curve(raw: Any, components: int) -> tuple[tuple[float, ...], ...] | None:
    """Resample a cooked distribution onto `CURVE_SAMPLES` points over life.

    A `RawDistribution` carries the table Cascade itself samples at runtime:
    `Values` flattened, `EntryCount` points of `EntryStride` floats, and a
    `TimeScale`/`TimeBias` pair that maps an input time onto that index range --
    `TimeScale` is `(EntryCount - 1) / (max - min)` and `TimeBias` is `min`, so a
    curve that only starts moving at three tenths of a life says so by biasing
    by 0.3.  Reproducing that mapping is the whole of the reader: the values
    were baked by the editor and need no curve evaluation here.

    Returns None when the distribution is a constant or unreadable, which is the
    answer for the majority of modules and means "nothing animates".
    """

    raw = _value(raw)
    if not isinstance(raw, dict):
        return None
    table = _value(raw.get("Table"))
    if not isinstance(table, dict):
        return None
    values = _value(table.get("Values"))
    if not isinstance(values, (tuple, list)) or not values:
        return None
    count = _byte(_value(table.get("EntryCount")), 1)
    stride = _byte(_value(table.get("EntryStride")), components)
    if count < 2 or stride < components or len(values) < count * stride:
        return None  # a single entry is a constant, not a curve
    scale = _value(table.get("TimeScale"))
    bias = _value(table.get("TimeBias"))
    scale = float(scale) if isinstance(scale, (int, float)) else float(count - 1)
    bias = float(bias) if isinstance(bias, (int, float)) else 0.0

    def entry(index: int) -> tuple[float, ...]:
        start = index * stride
        return tuple(float(values[start + axis]) for axis in range(components))

    samples: list[tuple[float, ...]] = []
    for step in range(CURVE_SAMPLES):
        life = step / (CURVE_SAMPLES - 1)
        position = min(max((life - bias) * scale, 0.0), float(count - 1))
        low = int(position)
        high = min(low + 1, count - 1)
        blend = position - low
        first, second = entry(low), entry(high)
        samples.append(tuple(a + (b - a) * blend for a, b in zip(first, second, strict=True)))
    return tuple(samples)


def _scalar_curve(raw: Any) -> tuple[float, ...] | None:
    sampled = sample_curve(raw, 1)
    return None if sampled is None else tuple(point[0] for point in sampled)


def _multiplied(first: tuple[float, ...] | None, second: tuple[float, ...] | None) -> tuple[float, ...]:
    """Stack two over-life scalars, either of which may be absent.

    `ColorOverLife` sets a colour and `ColorScaleOverLife` scales whatever is
    there; an emitter can carry both, and Cascade applies them in that order.
    """

    if first is None and second is None:
        return ()
    left = first or ONE
    right = second or ONE
    return tuple(a * b for a, b in zip(left, right, strict=True))


def _read_animation(modules: dict[str, dict[str, Any]], lifetime: float, loops: int) -> ParticleAnimation | None:
    """Collect every module that changes a particle after it is born."""

    colour = sample_curve(modules.get("ParticleModuleColorOverLife", {}).get("ColorOverLife"), 3)
    colour_scale = sample_curve(modules.get("ParticleModuleColorScaleOverLife", {}).get("ColorScaleOverLife"), 3)
    if colour is None:
        colour_curve = tuple(tuple(sample) for sample in colour_scale) if colour_scale else ()
    elif colour_scale is None:
        colour_curve = tuple(tuple(sample) for sample in colour)
    else:
        colour_curve = tuple(
            tuple(a * b for a, b in zip(left, right, strict=True))
            for left, right in zip(colour, colour_scale, strict=True)
        )

    alpha = _multiplied(
        _scalar_curve(modules.get("ParticleModuleColorOverLife", {}).get("AlphaOverLife")),
        _scalar_curve(modules.get("ParticleModuleColorScaleOverLife", {}).get("AlphaScaleOverLife")),
    )
    size = _multiplied(
        _scalar_curve(modules.get("ParticleModuleSizeMultiplyLife", {}).get("LifeMultiplier")),
        _scalar_curve(modules.get("ParticleModuleSizeScale", {}).get("SizeScale")),
    )

    spin = (0.0, 0.0, 0.0)
    for name in ("ParticleModuleMeshRotationRate", "ParticleModuleMeshRotationRate_Seeded", "ParticleModuleRotationRate"):
        turns = distribution_constant(modules.get(name, {}).get("StartRotationRate"), 3)
        if turns is None:
            turns = distribution_constant(modules.get(name, {}).get("RotationRate"), 1)
            turns = None if turns is None else (0.0, 0.0, turns[0])
        if turns is not None and any(turns):
            spin = tuple(axis * DEGREES_PER_TURN for axis in turns)  # type: ignore[assignment]
            break

    velocity = distribution_constant(modules.get("ParticleModuleVelocity", {}).get("StartVelocity"), 3) or (0.0, 0.0, 0.0)
    drag = distribution_constant(modules.get("ParticleModuleAccelerationDrag", {}).get("DragCoefficient"), 1)

    animation = ParticleAnimation(
        lifetime=lifetime,
        loops=loops,
        color_curve=colour_curve,
        alpha_curve=alpha,
        size_curve=size,
        spin=spin,
        velocity=(velocity[0], velocity[1], velocity[2]),
        drag=0.0 if drag is None else drag[0],
    )
    # A curve needs a period to run against, and a period with nothing to run is
    # not worth a uniform: both have to be there or there is no animation.
    return None if animation.is_still or lifetime <= 0 else animation


def _export_at(package: Package, index: Any):
    """Resolve an FPackageIndex that points inside this package."""

    if not isinstance(index, int) or index <= 0 or index > len(package.exports):
        return None
    return package.exports[index - 1]


def _modules(package: Package, level_properties: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Collect a LOD level's modules, keyed by class name.

    A level lists its modules in `Modules` and singles out the required, spawn
    and type-data ones into their own slots, so all four are walked.
    """

    indexes: list[int] = []
    for key in ("RequiredModule", "SpawnModule", "TypeDataModule"):
        index = _value(level_properties.get(key))
        if isinstance(index, int):
            indexes.append(index)
    listed = _value(level_properties.get("Modules"))
    if isinstance(listed, (tuple, list)):
        indexes.extend(index for index in listed if isinstance(index, int))

    modules: dict[str, dict[str, Any]] = {}
    for index in indexes:
        export = _export_at(package, index)
        if export is None:
            continue
        # First writer wins: a level lists its required module in both places,
        # and duplicates within `Modules` are the same object either way.
        modules.setdefault(package.export_class_name(export), package.properties_of(export))
    return modules


def _burst_count(spawn: dict[str, Any] | None) -> int:
    """How many particles the emitter releases at once, at time zero."""

    if spawn is None:
        return 1
    bursts = _value(spawn.get("BurstList"))
    if not isinstance(bursts, (tuple, list)) or not bursts:
        return 1
    total = 0
    for burst in bursts:
        if not isinstance(burst, dict):
            continue
        count = _value(burst.get("Count"))
        if isinstance(count, int) and count > 0:
            total += count
    return max(total, 1)


def _rotator_from_turns(turns: tuple[float, ...]) -> tuple[float, float, float]:
    """Read Cascade's rotation triple as the Pitch/Yaw/Roll rotator it means.

    A mesh particle's rotation is stored as an Euler vector -- X turns about X,
    Y about Y, Z about Z -- which is the order `FRotator::Euler` writes and
    `FRotator::MakeFromEuler` reads back when the renderer builds the
    particle's matrix, and the order the type data module spells out in the
    name of its own `RollPitchYawRange`. A rotator names those same three
    angles Pitch, Yaw and Roll, and lists them in that order, so the components
    have to be reordered rather than copied straight across.

    Copying them straight across is not a small error. The teleport
    destination's core turns 0.22 of a turn about Z -- a spin about its own
    upright axis, which for a round mesh is invisible -- and reading that as a
    pitch instead tips it 79 degrees onto its edge.
    """

    roll, pitch, yaw = (axis * DEGREES_PER_TURN for axis in turns)
    return pitch, yaw, roll


def _mesh_rotation(modules: dict[str, dict[str, Any]]) -> tuple[float, float, float]:
    """Read a constant mesh rotation, converted from turns to degrees.

    The random `RollPitchYawRange` on the type-data module is deliberately not
    read: it is a spread about the spawn rotation drawn per particle, and a
    static bake that picked one sample from it would be inventing an angle the
    game never holds still at.
    """

    for name in ("ParticleModuleMeshRotation", "ParticleModuleMeshRotation_Seeded", "ParticleModuleRotation"):
        module = modules.get(name)
        if module is None:
            continue
        turns = distribution_constant(module.get("StartRotation"), 3)
        if turns is not None and any(turns):
            return _rotator_from_turns(turns)
    return IDENTITY_ROTATION


def _scale(modules: dict[str, dict[str, Any]]) -> tuple[float, float, float]:
    """Start size, times any constant scale module stacked on top of it."""

    size = distribution_constant(modules.get("ParticleModuleSize", {}).get("StartSize"), 3) or IDENTITY_SCALE
    multiplier = distribution_constant(modules.get("ParticleModuleSizeScale", {}).get("SizeScale"), 3)
    if multiplier is None:
        return (size[0], size[1], size[2])
    return (size[0] * multiplier[0], size[1] * multiplier[1], size[2] * multiplier[2])


def _color(modules: dict[str, dict[str, Any]]) -> tuple[float, float, float, float]:
    """Start colour and start alpha, both unclamped."""

    module = modules.get("ParticleModuleColor")
    if module is None:
        return WHITE
    rgb = distribution_constant(module.get("StartColor"), 3) or (1.0, 1.0, 1.0)
    alpha = distribution_constant(module.get("StartAlpha"), 1)
    return (rgb[0], rgb[1], rgb[2], 1.0 if alpha is None else alpha[0])


def _emitter_draws(package: Package, emitter_index: int) -> tuple[tuple[ParticleDraw, ...], str]:
    """Resolve one emitter's LOD 0 to its draws, or say why there are none."""

    emitter = _export_at(package, emitter_index)
    if emitter is None:
        return (), "unresolved"
    emitter_properties = package.properties_of(emitter)
    # Cascade's own label for the emitter, which is what an artist sees; the
    # export name is a serial number.
    name = _value(emitter_properties.get("EmitterName")) or emitter.object_name
    levels = _value(emitter_properties.get("LODLevels"))

    level = _export_at(package, levels[0]) if isinstance(levels, (tuple, list)) and levels else None
    if level is None:
        return (), "unresolved"
    modules = _modules(package, package.properties_of(level))

    required = modules.get("ParticleModuleRequired")
    if required is None:
        return (), "unresolved"
    # Disabling an emitter in Cascade clears the flag on its required module,
    # and several of these systems ship with a spare emitter turned off.
    if _value(required.get("bEnabled")) is False:
        return (), "disabled"

    type_data = modules.get("ParticleModuleTypeDataMesh")
    if type_data is None:
        return (), "sprite"
    mesh = package.import_object_path(_value(type_data.get("Mesh")) or 0)
    if not mesh:
        return (), "sprite"

    # An emitter overrides the mesh's own material through the required module;
    # without the override the mesh keeps whatever it was cooked with, which the
    # asset map resolves from the mesh package itself.
    material = ""
    if _value(type_data.get("bOverrideMaterial")) is not False:
        material = package.import_object_path(_value(required.get("Material")) or 0)

    wanted = min(_burst_count(modules.get("ParticleModuleSpawn")), MAX_PARTICLES_PER_EMITTER)
    locations = _samples(modules.get("ParticleModuleLocation", {}).get("StartLocation"), 3, wanted)
    rotation = _mesh_rotation(modules)
    scale = _scale(modules)
    # A flat card is spelled as a zero on one axis and is drawn; a zero on every
    # axis is an emitter scaled out of existence, and baking it would add a
    # degenerate geometry to the library for nothing.
    if not any(scale):
        return (), "collapsed"
    color = _color(modules)
    lifetime = distribution_constant(modules.get("ParticleModuleLifetime", {}).get("Lifetime"), 1)
    loops = _value(required.get("EmitterLoops"))
    animation = _read_animation(
        modules,
        0.0 if lifetime is None else lifetime[0],
        loops if isinstance(loops, int) else 0,
    )

    return tuple(
        ParticleDraw(
            emitter=name,
            mesh=mesh,
            material=material,
            location=(location[0], location[1], location[2]),
            rotation=rotation,
            scale=scale,
            color=color,
            animation=animation,
        )
        for location in locations
    ), ""


def read_particle_system(resolver: PackageResolver, object_path: str) -> ParticleSystemSummary:
    """Resolve every mesh emitter of one ParticleSystem to static placements."""

    package = resolver.load(object_path)
    system = next(package.exports_of_class("ParticleSystem"), None)
    if system is None:
        raise UAssetError(f"'{object_path}' holds no ParticleSystem export")
    emitters = _value(package.properties_of(system).get("Emitters"))
    if not isinstance(emitters, (tuple, list)):
        return ParticleSystemSummary(path=object_path, draws=())

    draws: list[ParticleDraw] = []
    sprites = disabled = 0
    for index in emitters:
        if not isinstance(index, int):
            continue
        emitter_draws, skipped = _emitter_draws(package, index)
        draws.extend(emitter_draws)
        sprites += skipped == "sprite"
        disabled += skipped == "disabled"
    return ParticleSystemSummary(
        path=object_path,
        draws=tuple(draws),
        sprite_emitters=sprites,
        disabled_emitters=disabled,
    )


def attach(
    draw: ParticleDraw,
    location: tuple[float, float, float],
    rotation: tuple[float, float, float],
    scale: tuple[float, float, float],
) -> ParticleDraw:
    """Re-express one draw relative to the component that emits it.

    Cascade spawns into the emitter's local space, so a particle's transform is
    the component's transform applied on top of its own. Both rotations survive
    the trip: the sloped fan turns its component -45 degrees and its mesh
    another 180, and summing the two rotators instead of composing them would
    point the blades somewhere neither asks for.
    """

    composed = compose(
        Transform(location, rotation, scale),
        Transform(draw.location, draw.rotation, draw.scale),
    )
    return replace(
        draw,
        location=composed.location,
        rotation=composed.rotation,
        scale=composed.scale,
    )


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("paks", type=Path, help="extracted pak root")
    parser.add_argument("system", nargs="+", help="ParticleSystem object paths to resolve")
    return parser


def main(argv: list[str] | None = None) -> int:
    arguments = _build_parser().parse_args(argv)
    resolver = PackageResolver(arguments.paks)
    for path in arguments.system:
        try:
            print(json.dumps(read_particle_system(resolver, path).as_json(), ensure_ascii=False))
        except UAssetError as exc:
            print(f"error: {path}: {exc}", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
