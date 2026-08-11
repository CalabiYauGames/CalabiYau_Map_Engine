#!/usr/bin/env python3
"""Unreal's transform algebra, for the readers that have to compose one.

Two of them do, and for the same reason. A Blueprint attaches a component to
another component, and Cascade spawns a particle into its emitter's local
space; either way what a viewer needs is the placement relative to the actor,
and reaching it means composing a chain rather than reading one link of it.

Composition here is Unreal's own `FTransform::operator*`: the child's offset is
turned and stretched by the parent before it is added, the rotations multiply,
and the scales multiply component-wise. Under a non-uniform parent scale that
operator is itself lossy -- the exact result carries shear, which no
location/rotation/scale triple can hold -- so reproducing the operator, rather
than the algebra it approximates, is what keeps these readers agreeing with the
game.

Rotations travel as Unreal's Pitch/Yaw/Roll rotator, because that is what the
cooked packages store and what the bakers downstream expect; the matrix form
exists only for the length of a composition.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import TypeAlias


Vector3: TypeAlias = tuple[float, float, float]
Matrix3: TypeAlias = tuple[Vector3, Vector3, Vector3]

IDENTITY_LOCATION: Vector3 = (0.0, 0.0, 0.0)
IDENTITY_ROTATION: Vector3 = (0.0, 0.0, 0.0)
IDENTITY_SCALE: Vector3 = (1.0, 1.0, 1.0)


@dataclass(frozen=True)
class Transform:
    """A relative transform as Unreal serializes one, in centimetres/degrees."""

    location: Vector3 = IDENTITY_LOCATION
    rotation: Vector3 = IDENTITY_ROTATION
    scale: Vector3 = IDENTITY_SCALE


IDENTITY = Transform()


def rotation_matrix(rotation: Vector3) -> Matrix3:
    """Unreal's `FRotationMatrix` for a Pitch/Yaw/Roll rotator.

    This mirrors `map_baker.coordinate_system.unreal_rotation_matrix` rather
    than calling it: the canonical readers are what the baker is built on, so
    importing the baker back into one of them would make the dependency a loop.
    """

    pitch, yaw, roll = rotation
    sp, cp = math.sin(math.radians(pitch)), math.cos(math.radians(pitch))
    sy, cy = math.sin(math.radians(yaw)), math.cos(math.radians(yaw))
    sr, cr = math.sin(math.radians(roll)), math.cos(math.radians(roll))
    return (
        (cp * cy, sr * sp * cy - cr * sy, -(cr * sp * cy + sr * sy)),
        (cp * sy, sr * sp * sy + cr * cy, cy * sr - cr * sp * sy),
        (sp, -sr * cp, cr * cp),
    )


def _degrees(radians: float) -> float:
    """Degrees, with the negative zero the inverse trig produces folded away.

    An unturned axis comes back from `atan2(-0.0, 1.0)` as `-0.0`, which is
    equal to zero but formats as `-0.000`. Downstream that string is part of a
    geometry's cache key, so leaving it through would give one placement two
    keys depending on whether it had been composed with a parent or read
    straight off its component.
    """

    return math.degrees(radians) + 0.0


def rotator_from_matrix(matrix: Matrix3) -> Vector3:
    """Invert `rotation_matrix`, straight from the terms it is built out of."""

    pitch = _degrees(math.asin(max(-1.0, min(1.0, matrix[2][0]))))
    if abs(matrix[2][0]) > 0.999999:
        # Looking straight up or down, yaw and roll turn about the same axis;
        # Unreal resolves the pair the same way, by folding them into yaw.
        return pitch, _degrees(math.atan2(-matrix[0][1], matrix[1][1])), 0.0
    return (
        pitch,
        _degrees(math.atan2(matrix[1][0], matrix[0][0])),
        _degrees(math.atan2(-matrix[2][1], matrix[2][2])),
    )


def compose(parent: Transform, child: Transform) -> Transform:
    """Re-express `child` relative to whatever `parent` is relative to."""

    basis = rotation_matrix(parent.rotation)
    own = rotation_matrix(child.rotation)
    turned = tuple(
        tuple(sum(basis[row][k] * own[k][column] for k in range(3)) for column in range(3))
        for row in range(3)
    )
    scaled = tuple(axis * offset for axis, offset in zip(parent.scale, child.location, strict=True))
    return Transform(
        location=tuple(  # type: ignore[arg-type]
            parent.location[row] + sum(basis[row][column] * scaled[column] for column in range(3))
            for row in range(3)
        ),
        rotation=rotator_from_matrix(turned),  # type: ignore[arg-type]
        scale=tuple(axis * factor for axis, factor in zip(parent.scale, child.scale, strict=True)),  # type: ignore[arg-type]
    )
