#!/usr/bin/env python3
"""Read LOD0 reference-pose geometry out of a cooked UE 4.25 SkeletalMesh.

Nothing here skins anything.  The render buffers a cook ships already hold the
reference pose in component space, so their positions *are* the mesh as
authored -- for the UGC control door, the one catalog item with a skeletal
body, that is the door standing closed, which is exactly what a static viewer
wants.  The skeleton is read only far enough to check the parse and to name the
bones; skin weights and animation are stepped over.

What is decoded is what `ue_static_mesh` decodes, and for the same reasons:
positions, the first UV channel and the triangle indices.  A skeletal mesh
reaches the first two through the very same `FPositionVertexBuffer` and
`FStaticMeshVertexBuffer` a static mesh uses, so this module calls that one's
readers rather than restating layouts that would then be free to drift.

Where the two formats part company is everything in front of those buffers. A
skeletal mesh puts its material table and reference skeleton there, and then a
long stretch of section, cloth and duplicated-vertex bookkeeping whose length
no amount of reading from the outside makes safe to assume -- on the door it
runs to fifty kilobytes.  So the header is parsed only as far as the reference
skeleton, and the geometry is then found by its own signature: an index buffer
that ends exactly where a position buffer begins, which ends exactly where a
vertex buffer begins, with all three agreeing on one vertex count.

That is a search, so it is held to a higher bar than a sequential read would
be.  Three adjacent buffers agreeing on a vertex count, every index addressing
a real vertex, a whole number of triangles, and a bounding box matching the
`ImportedBounds` the header stated hundreds of bytes earlier is not a
coincidence some other stretch of a package produces.  A mesh that fails any of
those fails loudly rather than yielding plausible garbage.
"""

from __future__ import annotations

import argparse
import struct
import sys
from dataclasses import dataclass
from pathlib import Path

try:  # imported as `tools.ue_skeletal_mesh`
    from .ue_package import (
        Package,
        PackageResolver,
        Reader,
        UAssetError,
        read_export_prologue,
        read_fname,
    )
    from .ue_static_mesh import (
        BOUNDS_TOLERANCE_CM,
        MAX_VERTICES,
        POSITION_STRIDE,
        read_vertex_attributes,
    )
except ImportError:  # run directly, or with tools/ itself on sys.path
    from ue_package import (  # type: ignore[no-redef]
        Package,
        PackageResolver,
        Reader,
        UAssetError,
        read_export_prologue,
        read_fname,
    )
    from ue_static_mesh import (  # type: ignore[no-redef]
        BOUNDS_TOLERANCE_CM,
        MAX_VERTICES,
        POSITION_STRIDE,
        read_vertex_attributes,
    )


MAX_BONES = 65_536
MAX_MATERIALS = 4_096
# `FMultiSizeIndexContainer` stores whichever width the cook chose, and states
# it twice: once as its own byte, then again as the bulk array's element size.
INDEX_WIDTHS = (2, 4)
# FTransform, as a quaternion, a translation and a scale of raw floats.
BONE_POSE_STRIDE = 40
# An FName and, depending on the table, either the parent's index or the bone's.
BONE_ENTRY_STRIDE = 12
# One `FSkeletalMaterial` past its material reference and slot name: a
# four-byte field this reader does not interpret, the material's
# `FMeshUVChannelInfo` -- two flags and four densities -- and a trailing FName,
# `None` in every shipped mesh. Getting this total wrong cannot pass silently:
# the reference skeleton is read next, and a bone table whose root is not
# parentless, whose parents do not precede their children, or whose three
# lengths disagree fails the parse on the spot.
MATERIAL_ENTRY_TRAILER = 4 + (4 + 4 + 16) + 8

_POSITION_BUFFER_SIGNATURE = struct.pack("<i", POSITION_STRIDE)
_INDEX_BUFFER_SIGNATURES = {
    width: bytes((width,)) + struct.pack("<i", width) for width in INDEX_WIDTHS
}
# `FMultiSizeIndexContainer`'s width byte, then the bulk array's element size
# and count.
_INDEX_BUFFER_HEADER = 1 + 4 + 4
_POSITION_BUFFER_HEADER = 4 + 4 + 4 + 4


class SkeletalMeshError(UAssetError):
    """Raised when a cooked SkeletalMesh cannot be decoded into geometry."""


@dataclass(frozen=True)
class SkeletalMeshGeometry:
    """LOD0 of one SkeletalMesh in its reference pose, in Unreal centimetres.

    The first four fields are named as `StaticMeshGeometry` names them, so that
    a consumer -- the mesh baker above all -- can take either without first
    asking which one it was handed.
    """

    name: str
    positions: tuple[tuple[float, float, float], ...]
    indices: tuple[int, ...]
    uvs: tuple[tuple[float, float], ...] = ()
    # A skeletal mesh keeps its material table in its body rather than in a
    # tagged property, so unlike a static mesh's it can only be had by parsing.
    materials: tuple[str, ...] = ()
    bones: tuple[str, ...] = ()

    @property
    def triangle_count(self) -> int:
        return len(self.indices) // 3

    def bounds(self) -> tuple[tuple[float, float, float], tuple[float, float, float]]:
        axes = tuple(zip(*self.positions, strict=True))
        return (
            (min(axes[0]), min(axes[1]), min(axes[2])),
            (max(axes[0]), max(axes[1]), max(axes[2])),
        )


@dataclass(frozen=True)
class SkeletalMeshHeader:
    """The part of the body that is safe to read in order, and where it ends."""

    materials: tuple[str, ...]
    bones: tuple[str, ...]
    imported_bounds: tuple[tuple[float, float, float], tuple[float, float, float]]
    render_data_offset: int


def _read_imported_bounds(
    reader: Reader,
) -> tuple[tuple[float, float, float], tuple[float, float, float]]:
    """Read `ImportedBounds`, an origin and a half-extent plus its radius.

    The radius is not stored: it is the half-extent's own length, and checking
    that here is what proves the bounds were read at the right offset rather
    than merely decoded into plausible floats.
    """

    origin = tuple(reader.f32(f"imported bounds origin[{axis}]") for axis in range(3))
    extent = tuple(reader.f32(f"imported bounds extent[{axis}]") for axis in range(3))
    radius = reader.f32("imported bounds sphere radius")
    diagonal = sum(value * value for value in extent) ** 0.5
    if abs(diagonal - radius) > BOUNDS_TOLERANCE_CM:
        raise SkeletalMeshError(
            f"imported bounds radius {radius} is not the extent's diagonal {diagonal}"
        )
    return (
        tuple(origin[axis] - extent[axis] for axis in range(3)),  # type: ignore[return-value]
        tuple(origin[axis] + extent[axis] for axis in range(3)),
    )


def _read_materials(reader: Reader, package: Package) -> tuple[str, ...]:
    count = reader.i32("material count")
    if not 0 <= count <= MAX_MATERIALS:
        raise SkeletalMeshError("material count exceeds the reader safety limit")
    materials: list[str] = []
    for index in range(count):
        materials.append(package.import_object_path(reader.i32(f"material[{index}] interface")))
        reader.skip(8, f"material[{index}] slot name")
        reader.skip(MATERIAL_ENTRY_TRAILER, f"material[{index}] trailer")
    return tuple(materials)


def _read_reference_skeleton(reader: Reader, package: Package) -> tuple[str, ...]:
    """Read the bone table, and check it against the two copies of its length.

    A skeleton states how many bones it has three times over -- once for the
    bone table, once for the reference pose, once for the name lookup -- and
    orders parents before their children. That redundancy is what confirms the
    material table above was sized correctly.
    """

    count = reader.i32("bone count")
    if not 0 < count <= MAX_BONES:
        raise SkeletalMeshError("bone count exceeds the reader safety limit")
    bones: list[str] = []
    for index in range(count):
        bones.append(read_fname(reader, package.names, f"bone[{index}] name"))
        parent = reader.i32(f"bone[{index}] parent")
        if not -1 <= parent < index:
            raise SkeletalMeshError(
                f"bone[{index}] '{bones[-1]}' names parent {parent}, which does not precede it"
            )
        if (parent == -1) != (index == 0):
            raise SkeletalMeshError("the reference skeleton does not have exactly one root bone")
    for label, stride in (("pose", BONE_POSE_STRIDE), ("name map", BONE_ENTRY_STRIDE)):
        declared = reader.i32(f"bone {label} count")
        if declared != count:
            raise SkeletalMeshError(
                f"the reference skeleton has {count} bones but {declared} {label} entries"
            )
        reader.skip(count * stride, f"bone {label}")
    return tuple(bones)


def read_skeletal_mesh_header(package: Package) -> SkeletalMeshHeader:
    """Read a SkeletalMesh export up to the point its render data begins."""

    export = _sole_export(package)
    reader = package.export_body(export)
    read_export_prologue(reader, package)
    reader.skip(2, "mesh strip flags")
    imported_bounds = _read_imported_bounds(reader)
    materials = _read_materials(reader, package)
    bones = _read_reference_skeleton(reader, package)
    if reader.i32("cooked flag") != 1:
        raise SkeletalMeshError("uncooked SkeletalMesh packages are not supported")
    return SkeletalMeshHeader(
        materials=materials,
        bones=bones,
        imported_bounds=imported_bounds,
        render_data_offset=reader.offset,
    )


def _sole_export(package: Package):
    exports = list(package.exports_of_class("SkeletalMesh"))
    if len(exports) != 1:
        raise SkeletalMeshError(f"expected exactly one SkeletalMesh export, found {len(exports)}")
    return exports[0]


def _find_position_buffer(body: bytes, start: int) -> int:
    """Offset of the first `FPositionVertexBuffer` at or after `start`.

    The buffer opens by stating its stride and vertex count, then repeats both
    as the bulk array's element size and count. Four fixed words, two of them
    the constant twelve, is a cheap enough filter to run over a whole package.
    """

    at = body.find(_POSITION_BUFFER_SIGNATURE, start)
    while at != -1:
        if at + _POSITION_BUFFER_HEADER <= len(body):
            declared, element, count = struct.unpack_from("<3i", body, at + 4)
            if (
                element == POSITION_STRIDE
                and declared == count
                and 0 < count <= MAX_VERTICES
                and at + _POSITION_BUFFER_HEADER + count * POSITION_STRIDE <= len(body)
            ):
                return at
        at = body.find(_POSITION_BUFFER_SIGNATURE, at + 1)
    return -1


def _find_index_buffer(body: bytes, start: int, position_at: int) -> tuple[int, int]:
    """The index buffer that ends exactly where the position buffer begins.

    Returns its width and the offset of its data. Requiring the two buffers to
    be adjacent is what makes this a lookup rather than a guess: an index
    buffer of the right width whose last byte is the position buffer's first is
    the LOD's own, not some other array that happens to look like one.
    """

    for width, signature in _INDEX_BUFFER_SIGNATURES.items():
        at = body.find(signature, start)
        while at != -1 and at < position_at:
            count = struct.unpack_from("<i", body, at + 5)[0]
            if count >= 0 and at + _INDEX_BUFFER_HEADER + count * width == position_at:
                return width, at + _INDEX_BUFFER_HEADER
            at = body.find(signature, at + 1)
    raise SkeletalMeshError("no index buffer runs up to the LOD's position buffer")


def _validate(
    geometry: SkeletalMeshGeometry,
    declared: tuple[tuple[float, float, float], tuple[float, float, float]],
) -> None:
    """Check the decoded LOD against what the header said about it.

    The bounds are a containment test rather than the equality `ue_static_mesh`
    can demand, and the difference is the whole point of a skeletal mesh: its
    bounds have to hold the mesh in *every* pose it can be animated into, so
    the reference pose is free to sit well inside them. The AI building gun
    does exactly that -- its declared box reaches 34cm further along Y than any
    rest-pose vertex, room for the hands to swing into. Containment still
    fails decisively on a buffer read at the wrong offset, which decodes as
    floats scattered over astronomical range, not as a mesh tucked inside its
    own declared volume.
    """

    if not geometry.positions:
        raise SkeletalMeshError(f"'{geometry.name}' decoded no vertices")
    if len(geometry.indices) % 3:
        raise SkeletalMeshError(f"'{geometry.name}' index count is not a whole number of triangles")
    if max(geometry.indices, default=0) >= len(geometry.positions):
        raise SkeletalMeshError(f"'{geometry.name}' has an index outside its vertex buffer")
    if geometry.uvs and len(geometry.uvs) != len(geometry.positions):
        raise SkeletalMeshError(
            f"'{geometry.name}' has {len(geometry.uvs)} UVs for {len(geometry.positions)} vertices"
        )
    minimum, maximum = geometry.bounds()
    for axis in range(3):
        if (
            minimum[axis] < declared[0][axis] - BOUNDS_TOLERANCE_CM
            or maximum[axis] > declared[1][axis] + BOUNDS_TOLERANCE_CM
        ):
            raise SkeletalMeshError(
                f"'{geometry.name}' bounds {minimum}..{maximum} fall outside ImportedBounds "
                f"{declared[0]}..{declared[1]}"
            )


def read_skeletal_mesh(package: Package) -> SkeletalMeshGeometry:
    """Decode LOD0 of the single SkeletalMesh export in a cooked package."""

    header = read_skeletal_mesh_header(package)
    body = package.uexp
    position_at = _find_position_buffer(body, header.render_data_offset)
    if position_at < 0:
        raise SkeletalMeshError("the cooked package holds no inlined position buffer")
    vertex_count = struct.unpack_from("<i", body, position_at + 4)[0]
    positions_at = position_at + _POSITION_BUFFER_HEADER
    positions = tuple(
        struct.unpack_from("<3f", body, positions_at + vertex * POSITION_STRIDE)
        for vertex in range(vertex_count)
    )

    width, indices_at = _find_index_buffer(body, header.render_data_offset, position_at)
    index_count = (position_at - indices_at) // width
    indices = struct.unpack_from(f"<{index_count}{'H' if width == 2 else 'I'}", body, indices_at)

    reader = Reader(body, f"export '{_sole_export(package).object_name}'")
    reader.offset = positions_at + vertex_count * POSITION_STRIDE
    uvs = read_vertex_attributes(reader, vertex_count)

    geometry = SkeletalMeshGeometry(
        name=_sole_export(package).object_name,
        positions=positions,
        indices=tuple(indices),
        uvs=uvs,
        materials=header.materials,
        bones=header.bones,
    )
    _validate(geometry, header.imported_bounds)
    return geometry


def load_skeletal_mesh(resolver: PackageResolver, object_path: str) -> SkeletalMeshGeometry:
    return read_skeletal_mesh(resolver.load(object_path))


def skeletal_mesh_materials(resolver: PackageResolver, object_path: str) -> tuple[str, ...]:
    """The materials a SkeletalMesh assigns to its own slots.

    Only the header is parsed, so this stays cheap enough for the asset map to
    call while resolving a Blueprint that never needs the geometry itself.
    """

    return read_skeletal_mesh_header(resolver.load(object_path)).materials


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("paks", type=Path, help="extracted pak root")
    parser.add_argument("mesh", nargs="+", help="SkeletalMesh object paths to decode")
    return parser


def main(argv: list[str] | None = None) -> int:
    arguments = _build_parser().parse_args(argv)
    resolver = PackageResolver(arguments.paks)
    failures: list[tuple[str, str]] = []
    for path in arguments.mesh:
        try:
            geometry = load_skeletal_mesh(resolver, path)
        except UAssetError as exc:
            failures.append((path, str(exc)))
            continue
        minimum, maximum = geometry.bounds()
        print(
            f"{geometry.name}: {len(geometry.positions)} verts, {geometry.triangle_count} tris, "
            f"{'uv' if geometry.uvs else 'no uv'}, {len(geometry.bones)} bones"
        )
        print(f"  bounds {minimum} .. {maximum} cm")
        for material in geometry.materials:
            print(f"  material {material}")
    for path, message in failures:
        print(f"  failed {path}: {message}", file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
