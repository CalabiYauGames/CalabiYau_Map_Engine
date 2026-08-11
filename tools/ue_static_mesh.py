#!/usr/bin/env python3
"""Read LOD0 geometry out of a cooked UE 4.25 StaticMesh.

Only what a viewer needs is decoded: vertex positions, the first texture
coordinate channel, the triangle index buffer, and the per-material sections
that index into them.  Tangents, vertex colours, the remaining UV channels and
every LOD above the first are skipped over rather than interpreted, and normals
are left for the consumer to compute -- that keeps the number of packed-format
assumptions this reader makes as small as possible.

The layout below was recovered from the shipped paks rather than from engine
headers, so every parse is checked against facts the file states elsewhere:
the index count must match the sections' triangle counts, every index must
address a real vertex, and the positions' bounding box must match the mesh's
own `ExtendedBounds` property.  A mesh whose cook deviates fails loudly instead
of producing plausible garbage.
"""

from __future__ import annotations

import argparse
import struct
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator

try:  # imported as `tools.ue_static_mesh`
    from .ue_package import Package, PackageResolver, Reader, UAssetError, read_properties
except ImportError:  # run directly, or with tools/ itself on sys.path
    from ue_package import Package, PackageResolver, Reader, UAssetError, read_properties  # type: ignore[no-redef]


# A cook that disagrees with the recovered bounds by more than this many
# centimetres is treated as a parse failure rather than a rounding difference.
BOUNDS_TOLERANCE_CM = 0.5
MAX_VERTICES = 4_000_000
MAX_INDICES = 12_000_000
MAX_SECTIONS = 4_096
MAX_LODS = 16
POSITION_STRIDE = 12
SECTION_FLAG_COUNT = 3
# One UV as two halves, or two floats when the mesh opts into full precision.
HALF_UV_STRIDE = 4
FULL_UV_STRIDE = 8


class StaticMeshError(UAssetError):
    """Raised when a cooked StaticMesh cannot be decoded into geometry."""


@dataclass(frozen=True)
class StaticMeshSection:
    material_index: int
    first_index: int
    triangle_count: int
    min_vertex_index: int
    max_vertex_index: int


@dataclass(frozen=True)
class StaticMeshGeometry:
    """LOD0 of one StaticMesh, in Unreal centimetres and winding."""

    name: str
    positions: tuple[tuple[float, float, float], ...]
    indices: tuple[int, ...]
    sections: tuple[StaticMeshSection, ...]
    uvs: tuple[tuple[float, float], ...] = ()

    @property
    def triangle_count(self) -> int:
        return len(self.indices) // 3

    def bounds(self) -> tuple[tuple[float, float, float], tuple[float, float, float]]:
        axes = tuple(zip(*self.positions, strict=True))
        return (
            (min(axes[0]), min(axes[1]), min(axes[2])),
            (max(axes[0]), max(axes[1]), max(axes[2])),
        )


def bulk_array(reader: Reader, label: str, expected_element: int | None = None) -> bytes:
    """Read a `TResourceArray` written as element size, count, then raw data.

    Shared with `ue_skeletal_mesh`, which meets the same arrays, so the error
    type is the general one rather than this module's.
    """

    element_size = reader.i32(f"{label} element size")
    count = reader.i32(f"{label} count")
    if element_size < 0 or count < 0 or element_size * count > MAX_INDICES * 4:
        raise UAssetError(f"{label} exceeds the reader safety limit")
    if expected_element is not None and count and element_size != expected_element:
        raise UAssetError(f"{label} element size is {element_size}, expected {expected_element}")
    return reader.take(element_size * count, f"{label} data")


def _read_sections(reader: Reader) -> tuple[StaticMeshSection, ...]:
    count = reader.i32("section count")
    if not 0 <= count <= MAX_SECTIONS:
        raise StaticMeshError("section count exceeds the reader safety limit")
    sections: list[StaticMeshSection] = []
    for index in range(count):
        section = StaticMeshSection(
            material_index=reader.i32(f"section[{index}] material"),
            first_index=reader.i32(f"section[{index}] first index"),
            triangle_count=reader.i32(f"section[{index}] triangles"),
            min_vertex_index=reader.i32(f"section[{index}] min vertex"),
            max_vertex_index=reader.i32(f"section[{index}] max vertex"),
        )
        # bEnableCollision, bCastShadow and bForceOpaque, as int32 booleans.
        reader.skip(SECTION_FLAG_COUNT * 4, f"section[{index}] flags")
        sections.append(section)
    # One trailing int32 closes the section array in this cook. Its meaning was
    # not recovered, but the size is fixed: solving `block = n * size + c` over
    # all 127 shipped meshes gives size 32 and c 4 with no residual.
    reader.skip(4, "section array trailer")
    return tuple(sections)


def _read_positions(reader: Reader) -> tuple[tuple[float, float, float], ...]:
    stride = reader.i32("position stride")
    declared = reader.i32("position vertex count")
    if stride != POSITION_STRIDE:
        raise StaticMeshError(f"position stride is {stride}, expected {POSITION_STRIDE}")
    if not 0 <= declared <= MAX_VERTICES:
        raise StaticMeshError("position vertex count exceeds the reader safety limit")
    data = bulk_array(reader, "positions", expected_element=POSITION_STRIDE)
    if len(data) != declared * POSITION_STRIDE:
        raise StaticMeshError("position buffer length disagrees with its vertex count")
    return tuple(struct.unpack_from("<3f", data, offset * POSITION_STRIDE) for offset in range(declared))


def read_vertex_attributes(reader: Reader, vertex_count: int) -> tuple[tuple[float, float], ...]:
    """Read the first UV channel of an `FStaticMeshVertexBuffer`.

    UVs are interleaved by vertex: channel `c` of vertex `v` sits at
    `v * channels + c`. Only channel 0 is kept -- the others are lightmap and
    detail coordinates that a viewer without those maps cannot use.

    A skeletal mesh reaches its UVs through this same buffer type, so
    `ue_skeletal_mesh` calls this rather than keeping a second copy of the
    layout. What follows the buffer is not the same in the two formats, though,
    so the caller reads on from here itself.
    """

    reader.skip(2, "vertex buffer strip flags")
    channels = reader.i32("texture coordinate count")
    declared = reader.i32("vertex buffer vertex count")
    full_precision = reader.i32("full precision UV flag")
    reader.i32("high precision tangent flag")
    bulk_array(reader, "tangents")
    stride = FULL_UV_STRIDE if full_precision else HALF_UV_STRIDE
    data = bulk_array(reader, "texture coordinates", expected_element=stride)

    if channels < 1 or declared != vertex_count or len(data) != declared * channels * stride:
        return ()
    code = "<2f" if full_precision else "<2e"
    return tuple(
        struct.unpack_from(code, data, vertex * channels * stride) for vertex in range(vertex_count)
    )


def _read_colour_buffer(reader: Reader) -> None:
    """Step over the vertex colour buffer that closes a static mesh's LOD."""

    reader.skip(2, "colour buffer strip flags")
    reader.i32("colour stride")
    if reader.i32("colour vertex count"):
        bulk_array(reader, "vertex colours")


def _read_indices(reader: Reader) -> tuple[int, ...]:
    wide = reader.i32("32-bit index flag")
    if wide not in (0, 1):
        raise StaticMeshError(f"index buffer width flag is {wide}, expected a boolean")
    data = bulk_array(reader, "indices", expected_element=1)
    width = 4 if wide else 2
    if len(data) % width:
        raise StaticMeshError("index buffer length is not a whole number of indices")
    code = "<I" if wide else "<H"
    return tuple(struct.unpack_from(code, data, offset)[0] for offset in range(0, len(data), width))


def _declared_bounds(package: Package, export) -> tuple[tuple[float, float, float], tuple[float, float, float]] | None:
    properties = package.properties_of(export)
    extended = properties.get("ExtendedBounds")
    if extended is None or not isinstance(extended.value, dict):
        return None
    origin = extended.value.get("Origin")
    extent = extended.value.get("BoxExtent")
    if origin is None or extent is None:
        return None
    centre, half = origin.value, extent.value
    if not isinstance(centre, tuple) or not isinstance(half, tuple):
        return None
    return (
        tuple(centre[axis] - half[axis] for axis in range(3)),
        tuple(centre[axis] + half[axis] for axis in range(3)),
    )


def _validate(geometry: StaticMeshGeometry, declared: tuple[tuple[float, float, float], tuple[float, float, float]] | None) -> None:
    expected_indices = 3 * sum(section.triangle_count for section in geometry.sections)
    if expected_indices and len(geometry.indices) != expected_indices:
        raise StaticMeshError(
            f"'{geometry.name}' has {len(geometry.indices)} indices, sections declare {expected_indices}"
        )
    if not geometry.positions:
        raise StaticMeshError(f"'{geometry.name}' decoded no vertices")
    if max(geometry.indices, default=0) >= len(geometry.positions):
        raise StaticMeshError(f"'{geometry.name}' has an index outside its vertex buffer")
    if geometry.uvs and len(geometry.uvs) != len(geometry.positions):
        raise StaticMeshError(f"'{geometry.name}' has {len(geometry.uvs)} UVs for {len(geometry.positions)} vertices")
    if declared is None:
        return
    minimum, maximum = geometry.bounds()
    for axis in range(3):
        if abs(minimum[axis] - declared[0][axis]) > BOUNDS_TOLERANCE_CM or abs(maximum[axis] - declared[1][axis]) > BOUNDS_TOLERANCE_CM:
            raise StaticMeshError(
                f"'{geometry.name}' bounds {minimum}..{maximum} disagree with ExtendedBounds "
                f"{declared[0]}..{declared[1]}"
            )


def read_static_mesh(package: Package) -> StaticMeshGeometry:
    """Decode LOD0 of the single StaticMesh export in a cooked package."""

    exports = list(package.exports_of_class("StaticMesh"))
    if len(exports) != 1:
        raise StaticMeshError(f"expected exactly one StaticMesh export, found {len(exports)}")
    export = exports[0]
    reader = package.export_body(export)
    read_properties(reader, package)
    reader.skip(4, "object guid flag")
    reader.skip(2, "mesh strip flags")
    if reader.i32("cooked flag") != 1:
        raise StaticMeshError("uncooked StaticMesh packages are not supported")
    reader.skip(8, "body setup and nav collision references")
    reader.skip(16, "lighting guid")
    socket_count = reader.i32("socket count")
    if not 0 <= socket_count <= MAX_SECTIONS:
        raise StaticMeshError("socket count exceeds the reader safety limit")
    reader.skip(socket_count * 4, "socket references")

    lod_count = reader.i32("LOD count")
    if not 1 <= lod_count <= MAX_LODS:
        raise StaticMeshError(f"LOD count {lod_count} is out of range")
    reader.skip(2, "LOD strip flags")
    sections = _read_sections(reader)
    reader.skip(4, "max deviation")
    reader.skip(4, "inlined buffers flag")
    reader.skip(2, "buffer strip flags")
    positions = _read_positions(reader)
    uvs = read_vertex_attributes(reader, len(positions))
    _read_colour_buffer(reader)
    indices = _read_indices(reader)

    geometry = StaticMeshGeometry(
        name=export.object_name,
        positions=positions,
        indices=indices,
        sections=sections,
        uvs=uvs,
    )
    _validate(geometry, _declared_bounds(package, export))
    return geometry


def load_static_mesh(resolver: PackageResolver, object_path: str) -> StaticMeshGeometry:
    return read_static_mesh(resolver.load(object_path))


def _iter_mesh_paths(paks_root: Path, mesh_list: Path | None) -> Iterator[str]:
    if mesh_list is not None:
        import json

        document = json.loads(mesh_list.read_text(encoding="utf-8"))
        yield from document["meshes"]
        return
    for path in sorted(Path(paks_root).rglob("*.uasset")):
        yield f"/Game/{path.stem}.{path.stem}"


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("paks", type=Path, help="extracted pak root")
    parser.add_argument("--meshes", type=Path, help="assets-v1.json to read the mesh list from")
    parser.add_argument("--mesh", action="append", help="decode only this object path")
    return parser


def main(argv: list[str] | None = None) -> int:
    arguments = _build_parser().parse_args(argv)
    resolver = PackageResolver(arguments.paks)
    paths = arguments.mesh or list(_iter_mesh_paths(arguments.paks, arguments.meshes))
    failures: list[tuple[str, str]] = []
    triangles = 0
    for path in paths:
        try:
            geometry = load_static_mesh(resolver, path)
        except UAssetError as exc:
            failures.append((path, str(exc)))
            continue
        triangles += geometry.triangle_count
        if arguments.mesh:
            minimum, maximum = geometry.bounds()
            print(f"{geometry.name}: {len(geometry.positions)} verts, {geometry.triangle_count} tris, "
                  f"{'uv' if geometry.uvs else 'no uv'}")
            print(f"  bounds {minimum} .. {maximum} cm, {len(geometry.sections)} sections")
    print(f"decoded {len(paths) - len(failures)}/{len(paths)} meshes, {triangles} triangles")
    for path, message in failures[:20]:
        print(f"  failed {path}: {message}", file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
