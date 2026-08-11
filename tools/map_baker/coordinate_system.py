"""The single authoritative UE/Detour to Three.js coordinate conversion."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Iterable, TypeAlias


Vector3: TypeAlias = tuple[float, float, float]
Quaternion: TypeAlias = tuple[float, float, float, float]
Matrix3: TypeAlias = tuple[Vector3, Vector3, Vector3]

_CENTIMETERS_TO_METERS = 0.01
_BASIS: Matrix3 = ((-1.0, 0.0, 0.0), (0.0, 0.0, 1.0), (0.0, -1.0, 0.0))


class CoordinateSystemError(ValueError):
    """Raised when a map transform cannot be represented in a scene artifact."""


@dataclass(frozen=True)
class ThreeTransform:
    position: Vector3
    quaternion: Quaternion
    scale: Vector3


def _vector3(values: Iterable[float], label: str) -> Vector3:
    result = tuple(float(value) for value in values)
    if len(result) != 3 or not all(math.isfinite(value) for value in result):
        raise CoordinateSystemError(f"{label} must contain three finite values")
    return result[0], result[1], result[2]


def actor_position_to_three(location: Iterable[float]) -> Vector3:
    """Convert Unreal actor centimeters to right-handed Y-up Three.js meters."""

    x, y, z = _vector3(location, "actor location")
    return -x * _CENTIMETERS_TO_METERS, z * _CENTIMETERS_TO_METERS, -y * _CENTIMETERS_TO_METERS


def detour_position_to_three(location: Iterable[float]) -> Vector3:
    """Convert Detour centimeters to the document's Three.js coordinate system."""

    x, y, z = _vector3(location, "Detour location")
    return x * _CENTIMETERS_TO_METERS, y * _CENTIMETERS_TO_METERS, z * _CENTIMETERS_TO_METERS


def actor_scale_to_three(scale: Iterable[float]) -> Vector3:
    """Apply the documented Unreal-to-Three axis permutation without clamping."""

    x, y, z = _vector3(scale, "actor scale")
    return x, z, y


def _transpose(matrix: Matrix3) -> Matrix3:
    return (
        (matrix[0][0], matrix[1][0], matrix[2][0]),
        (matrix[0][1], matrix[1][1], matrix[2][1]),
        (matrix[0][2], matrix[1][2], matrix[2][2]),
    )


def _multiply(left: Matrix3, right: Matrix3) -> Matrix3:
    return tuple(
        tuple(sum(left[row][k] * right[k][column] for k in range(3)) for column in range(3))
        for row in range(3)
    )  # type: ignore[return-value]


def unreal_rotation_matrix(rotation: Iterable[float]) -> Matrix3:
    """Return the documented column-vector Unreal FRotationMatrix for Pitch/Yaw/Roll."""

    pitch, yaw, roll = _vector3(rotation, "actor rotation")
    sp, cp = math.sin(math.radians(pitch)), math.cos(math.radians(pitch))
    sy, cy = math.sin(math.radians(yaw)), math.cos(math.radians(yaw))
    sr, cr = math.sin(math.radians(roll)), math.cos(math.radians(roll))
    return (
        (cp * cy, sr * sp * cy - cr * sy, -(cr * sp * cy + sr * sy)),
        (cp * sy, sr * sp * sy + cr * cy, cy * sr - cr * sp * sy),
        (sp, -sr * cp, cr * cp),
    )


def three_rotation_matrix(rotation: Iterable[float]) -> Matrix3:
    """Apply C * R_unreal * inverse(C), with inverse(C) == transpose(C)."""

    return _multiply(_multiply(_BASIS, unreal_rotation_matrix(rotation)), _transpose(_BASIS))


def _normalize_quaternion(quaternion: Quaternion) -> Quaternion:
    length = math.sqrt(sum(value * value for value in quaternion))
    if not math.isfinite(length) or length <= 0.0:
        raise CoordinateSystemError("rotation quaternion cannot be normalized")
    normalized = tuple(value / length for value in quaternion)
    if normalized[3] < 0.0:
        normalized = tuple(-value for value in normalized)
    if not all(math.isfinite(value) for value in normalized):
        raise CoordinateSystemError("rotation quaternion is not finite")
    return normalized[0], normalized[1], normalized[2], normalized[3]


def quaternion_from_matrix(matrix: Matrix3) -> Quaternion:
    """Convert a proper 3x3 rotation matrix to canonical x/y/z/w form."""

    m00, m01, m02 = matrix[0]
    m10, m11, m12 = matrix[1]
    m20, m21, m22 = matrix[2]
    trace = m00 + m11 + m22
    if trace > 0.0:
        scale = math.sqrt(trace + 1.0) * 2.0
        quaternion = ((m21 - m12) / scale, (m02 - m20) / scale, (m10 - m01) / scale, 0.25 * scale)
    elif m00 > m11 and m00 > m22:
        scale = math.sqrt(1.0 + m00 - m11 - m22) * 2.0
        quaternion = (0.25 * scale, (m01 + m10) / scale, (m02 + m20) / scale, (m21 - m12) / scale)
    elif m11 > m22:
        scale = math.sqrt(1.0 + m11 - m00 - m22) * 2.0
        quaternion = ((m01 + m10) / scale, 0.25 * scale, (m12 + m21) / scale, (m02 - m20) / scale)
    else:
        scale = math.sqrt(1.0 + m22 - m00 - m11) * 2.0
        quaternion = ((m02 + m20) / scale, (m12 + m21) / scale, 0.25 * scale, (m10 - m01) / scale)
    return _normalize_quaternion(quaternion)


def actor_rotation_to_three(rotation: Iterable[float]) -> Quaternion:
    return quaternion_from_matrix(three_rotation_matrix(rotation))


def actor_transform_to_three(transform: object) -> ThreeTransform:
    """Convert a public tools.ugc_map.ActorTransform-like object once in Python."""

    location = getattr(transform, "location")
    scale = getattr(transform, "scale")
    rotation = getattr(transform, "rotation")
    if scale is None or rotation is None:
        raise CoordinateSystemError("actor transform is missing scale or rotation")
    return ThreeTransform(
        position=actor_position_to_three(location),
        quaternion=actor_rotation_to_three(rotation),
        scale=actor_scale_to_three(scale),
    )
