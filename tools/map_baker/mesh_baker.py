"""Assemble cooked meshes into one glTF asset library for the viewer.

`tools/ue_static_mesh` and `tools/ue_skeletal_mesh` read geometry in Unreal's
centimetres and winding; this module owns the step across the coordinate
contract in section 8 and the packaging of the result.  Which of the two reads
a given part is the asset map's call, not a guess made here -- a placement
carries a `meshKind`, because the package path alone does not say which cooked
format sits behind it.

Two facts drive the implementation:

- The basis change is a mirror. `C = ((-1,0,0),(0,0,1),(0,-1,0))` has
  determinant -1, so a triangle transformed by it comes out wound the other
  way -- and that reversal is exactly the one the conversion needs, because
  Unreal is left-handed and treats clockwise triangles as front facing while
  three.js is right-handed and treats counter-clockwise ones as front. Indices
  are therefore left as cooked, and swapped only when a component's own scale
  mirrors it a second time. Rotation is unaffected either way: `C R C^T` is a
  conjugation and keeps determinant +1.
- An item is a prefab, not a mesh, and its parts are not interchangeable. A
  Blueprint can attach several mesh components at their own relative
  transforms *and their own blend modes* -- a damage zone pairs an additive
  trigger volume with a translucent emitter -- so each part is baked as its own
  geometry with its relative transform applied, and the viewer places one
  instance per part.

A skeletal part is baked as the still geometry of its reference pose. Nothing
downstream skins it, so the control door arrives closed, which is the pose a
map viewer wants and the one its own bind pose already describes.

The output is one `.glb` holding every asset as a named mesh. A single file
keeps the viewer to one fetch, and glTF keeps the result openable in any DCC
tool for inspection.
"""

from __future__ import annotations

import hashlib
import json
import math
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Sequence

from .atomic_output import atomic_write_bytes, atomic_write_json
from .coordinate_system import Vector3, actor_position_to_three, unreal_rotation_matrix
from .parser_adapter import (
    ParserAdapterError,
    canonical_asset_map_module,
    canonical_item_table_module,
    canonical_package_module,
    canonical_skeletal_mesh_module,
    canonical_static_mesh_module,
)


MESH_LIBRARY_DIRECTORY = "mesh-v1"
MESH_LIBRARY_FILENAME = "assets.glb"
MESH_INDEX_FILENAME = "index.json"
MESH_LIBRARY_SCHEMA_VERSION = 1
GLB_MAGIC = 0x46546C67
GLB_VERSION = 2
GLB_JSON_CHUNK = 0x4E4F534A
GLB_BIN_CHUNK = 0x004E4942
COMPONENT_FLOAT = 5126
COMPONENT_UNSIGNED_SHORT = 5123
COMPONENT_UNSIGNED_INT = 5125
UV_STRIDE = 8
TARGET_ARRAY_BUFFER = 34962
TARGET_ELEMENT_ARRAY_BUFFER = 34963


class MeshBakeError(RuntimeError):
    """Raised when the asset library cannot be assembled or written."""


@dataclass(frozen=True)
class BakedAsset:
    asset_key: str
    mesh_name: str
    vertex_count: int
    triangle_count: int


@dataclass(frozen=True)
class MeshLibraryResult:
    path: Path
    index_path: Path
    url: str
    asset_count: int
    triangle_count: int
    byte_length: int
    sha256: str
    unresolved: tuple[str, ...]


def _component_matrix(location: Vector3, rotation: Vector3, scale: Vector3) -> tuple[tuple[float, ...], ...]:
    """Return the component's Unreal-space transform as rows plus a translation."""

    basis = unreal_rotation_matrix(rotation)
    return tuple(tuple(basis[row][column] * scale[column] for column in range(3)) for row in range(3)), location


def _winding_needs_swap(scale: Vector3) -> bool:
    """Whether this component's triangles have to be reordered.

    The conversion needs exactly one orientation reversal to carry Unreal's
    clockwise front faces into three.js's counter-clockwise ones, and `C`
    already supplies it: `det(C * R * S)` is `-(sx * sy * sz)`, so an unmirrored
    component arrives wound the way the renderer wants and must be left alone.
    Only a component whose own scale mirrors it a second time -- making the
    total map orientation preserving -- has to be swapped back.

    Reversing this is not subtle once real meshes replace symmetric boxes:
    every face turns away from the camera, backface culling drops the near side
    of every wall, and the viewer looks straight into the building.
    """

    return scale[0] * scale[1] * scale[2] < 0.0


def _transform_component(
    positions: Sequence[Vector3],
    location: Vector3,
    rotation: Vector3,
    scale: Vector3,
) -> list[Vector3]:
    (basis, translation) = _component_matrix(location, rotation, scale)
    result: list[Vector3] = []
    for position in positions:
        unreal = tuple(
            sum(basis[row][column] * position[column] for column in range(3)) + translation[row]
            for row in range(3)
        )
        result.append(actor_position_to_three(unreal))
    return result


@dataclass
class _Geometry:
    positions: list[Vector3]
    indices: list[int]
    uvs: list[tuple[float, float]]

    def append(
        self,
        positions: Iterable[Vector3],
        indices: Iterable[int],
        flip: bool,
        uvs: Iterable[tuple[float, float]] = (),
    ) -> None:
        base = len(self.positions)
        self.positions.extend(positions)
        # Unreal and glTF both put UV (0, 0) at a texture's top left, and the
        # viewer uploads the cooked BC blocks in their stored order rather than
        # flipping them, so texture coordinates pass through untouched.
        # Mirroring V moved every lookup into an atlas onto a neighbouring
        # sprite instead: the snow cedar came out brown and the ice roof sandy.
        self.uvs.extend((float(u), float(v)) for u, v in uvs)
        triangle: list[int] = []
        for index in indices:
            triangle.append(base + index)
            if len(triangle) == 3:
                self.indices.extend((triangle[0], triangle[2], triangle[1]) if flip else triangle)
                triangle = []
        if triangle:
            raise MeshBakeError("component index buffer is not a whole number of triangles")


def _section_slice(source: Any, section: int) -> tuple[Sequence[Vector3], Sequence[int], Sequence[tuple[float, float]]]:
    """One section's own vertices, indices and UVs, rebased onto themselves.

    A cooked StaticMesh is one vertex buffer plus sections that each take a
    slice of the index buffer and a material slot of their own. The asset map
    now publishes a part per section, so each one has to bake as a geometry of
    its own -- 冰雕拱门's 6590 triangles are 119 of ice brickwork, 704 of carved
    surround and 5767 of snow, and drawing them as one mesh is what put the
    brickwork's blue over the whole arch.

    The vertex window comes from the section itself. Keeping the whole buffer
    for every section would be correct and would trip the arch's vertices three
    times over; `min_vertex_index` and `max_vertex_index` are exactly the range
    its indices address, so each part carries only what it draws. An index that
    falls outside that window means the header cannot be trusted, so the whole
    buffer is kept rather than silently corrupting the mesh.
    """

    positions, uvs = source.positions, tuple(getattr(source, "uvs", ()))
    sections = tuple(getattr(source, "sections", ()))
    if section < 0 or section >= len(sections):
        return positions, source.indices, uvs
    span = sections[section]
    indices = source.indices[span.first_index:span.first_index + span.triangle_count * 3]
    low, high = span.min_vertex_index, span.max_vertex_index
    if not indices:
        raise MeshBakeError(f"mesh section {section} names no triangles")
    if low > high or high >= len(positions) or any(index < low or index > high for index in indices):
        return positions, indices, uvs
    return (
        positions[low:high + 1],
        [index - low for index in indices],
        uvs[low:high + 1] if uvs else (),
    )


def build_geometry(meshes: Sequence[tuple[Any, dict[str, Any]]]) -> _Geometry:
    """Merge one asset's components into a single Three.js-space geometry."""

    geometry = _Geometry(positions=[], indices=[], uvs=[])
    for source, placement in meshes:
        location = tuple(float(value) for value in placement["location"])
        rotation = tuple(float(value) for value in placement["rotation"])
        scale = tuple(float(value) for value in placement["scale"])
        if not all(math.isfinite(value) for value in (*location, *rotation, *scale)):
            raise MeshBakeError("component transform contains a non-finite value")
        positions, indices, uvs = _section_slice(source, int(placement.get("section", -1)))
        geometry.append(
            _transform_component(positions, location, rotation, scale),
            indices,
            _winding_needs_swap(scale),
            uvs,
        )
    if geometry.uvs and len(geometry.uvs) != len(geometry.positions):
        raise MeshBakeError("component UV count does not match its vertex count")
    return geometry


def _pad(data: bytearray, alignment: int, filler: int = 0) -> None:
    while len(data) % alignment:
        data.append(filler)


def write_glb(assets: Sequence[tuple[str, _Geometry]]) -> tuple[bytes, tuple[BakedAsset, ...]]:
    """Serialize named geometries as a single binary glTF 2.0 asset library."""

    binary = bytearray()
    accessors: list[dict[str, Any]] = []
    buffer_views: list[dict[str, Any]] = []
    meshes: list[dict[str, Any]] = []
    nodes: list[dict[str, Any]] = []
    baked: list[BakedAsset] = []

    for index, (asset_key, geometry) in enumerate(assets):
        if not geometry.positions or not geometry.indices:
            continue
        name = f"asset{index:04d}"
        wide = len(geometry.positions) > 0xFFFF
        _pad(binary, 4)
        position_offset = len(binary)
        for position in geometry.positions:
            binary.extend(struct.pack("<3f", *position))
        _pad(binary, 4)
        uv_offset = len(binary)
        has_uvs = len(geometry.uvs) == len(geometry.positions)
        for uv in geometry.uvs if has_uvs else ():
            binary.extend(struct.pack("<2f", *uv))
        _pad(binary, 4)
        index_offset = len(binary)
        code = "<I" if wide else "<H"
        for value in geometry.indices:
            binary.extend(struct.pack(code, value))
        _pad(binary, 4)

        axes = tuple(zip(*geometry.positions, strict=True))
        buffer_views.append({
            "buffer": 0,
            "byteOffset": position_offset,
            "byteLength": len(geometry.positions) * 12,
            "target": TARGET_ARRAY_BUFFER,
        })
        position_accessor = len(accessors)
        accessors.append({
            "bufferView": len(buffer_views) - 1,
            "componentType": COMPONENT_FLOAT,
            "count": len(geometry.positions),
            "type": "VEC3",
            "min": [min(axis) for axis in axes],
            "max": [max(axis) for axis in axes],
        })
        attributes = {"POSITION": position_accessor}
        if has_uvs:
            buffer_views.append({
                "buffer": 0,
                "byteOffset": uv_offset,
                "byteLength": len(geometry.uvs) * UV_STRIDE,
                "target": TARGET_ARRAY_BUFFER,
            })
            attributes["TEXCOORD_0"] = len(accessors)
            accessors.append({
                "bufferView": len(buffer_views) - 1,
                "componentType": COMPONENT_FLOAT,
                "count": len(geometry.uvs),
                "type": "VEC2",
            })
        buffer_views.append({
            "buffer": 0,
            "byteOffset": index_offset,
            "byteLength": len(geometry.indices) * (4 if wide else 2),
            "target": TARGET_ELEMENT_ARRAY_BUFFER,
        })
        accessors.append({
            "bufferView": len(buffer_views) - 1,
            "componentType": COMPONENT_UNSIGNED_INT if wide else COMPONENT_UNSIGNED_SHORT,
            "count": len(geometry.indices),
            "type": "SCALAR",
        })
        meshes.append({
            "name": name,
            "primitives": [{
                "attributes": attributes,
                "indices": len(accessors) - 1,
                "mode": 4,
            }],
        })
        nodes.append({"mesh": len(meshes) - 1, "name": name})
        baked.append(
            BakedAsset(
                asset_key=asset_key,
                mesh_name=name,
                vertex_count=len(geometry.positions),
                triangle_count=len(geometry.indices) // 3,
            )
        )

    document = {
        "asset": {"version": "2.0", "generator": "map_engine_export.mesh_baker"},
        "scene": 0,
        "scenes": [{"nodes": list(range(len(nodes)))}],
        "nodes": nodes,
        "meshes": meshes,
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": len(binary)}],
    }
    json_chunk = bytearray(json.dumps(document, separators=(",", ":")).encode("utf-8"))
    _pad(json_chunk, 4, filler=0x20)
    _pad(binary, 4)
    total = 12 + 8 + len(json_chunk) + 8 + len(binary)
    glb = bytearray(struct.pack("<III", GLB_MAGIC, GLB_VERSION, total))
    glb.extend(struct.pack("<II", len(json_chunk), GLB_JSON_CHUNK))
    glb.extend(json_chunk)
    glb.extend(struct.pack("<II", len(binary), GLB_BIN_CHUNK))
    glb.extend(binary)
    return bytes(glb), tuple(baked)


def bake_mesh_library(paks_root: Path | str, output_directory: Path | str) -> MeshLibraryResult:
    """Read every mapped mesh, of either kind, and publish one glTF library."""

    items_module = canonical_item_table_module()
    assets_module = canonical_asset_map_module()
    mesh_module = canonical_static_mesh_module()
    skeletal_module = canonical_skeletal_mesh_module()
    package_module = canonical_package_module()
    root = Path(paks_root)
    try:
        items = items_module.load_item_catalog(root)
        asset_map = assets_module.asset_map_as_json(assets_module.build_asset_map(root, items))
    except ParserAdapterError:
        raise
    except Exception as exc:
        raise MeshBakeError(f"cannot resolve the UGC asset map: {exc}") from exc

    resolver = package_module.PackageResolver(root)
    sources: dict[tuple[str, str], Any] = {}
    unresolved: list[str] = []

    def source_for(path: str, kind: str) -> Any | None:
        # Keyed by kind as well as path: the two readers decode different cooked
        # formats, and only the asset map knows which one a placement meant.
        if (kind, path) not in sources:
            read = skeletal_module.load_skeletal_mesh if kind == "skeletal" else mesh_module.load_static_mesh
            try:
                sources[(kind, path)] = read(resolver, path)
            except Exception as exc:  # a single bad mesh must not fail the bake
                sources[(kind, path)] = None
                unresolved.append(f"{path}: {exc}")
        return sources[(kind, path)]

    # One geometry per part, not per item: parts of the same item can carry
    # different blend modes, and a merged geometry can only have one.
    assets: list[tuple[str, _Geometry]] = []
    seen: set[str] = set()
    for item in asset_map["items"]:
        for part in item.get("parts", ()):
            asset_key = part.get("assetKey", "")
            if not asset_key or asset_key in seen:
                continue
            seen.add(asset_key)
            source = source_for(part["mesh"], part.get("meshKind", "static"))
            if source is None:
                continue
            assets.append((asset_key, build_geometry([(source, part)])))

    payload, baked = write_glb(assets)
    directory = Path(output_directory) / MESH_LIBRARY_DIRECTORY
    library_path = directory / MESH_LIBRARY_FILENAME
    atomic_write_bytes(library_path, payload)
    index = {
        "schemaVersion": MESH_LIBRARY_SCHEMA_VERSION,
        "url": f"{MESH_LIBRARY_DIRECTORY}/{MESH_LIBRARY_FILENAME}",
        "byteLength": len(payload),
        "sha256": hashlib.sha256(payload).hexdigest(),
        "assetCount": len(baked),
        "triangleCount": sum(asset.triangle_count for asset in baked),
        "assets": [
            {
                "assetKey": asset.asset_key,
                "mesh": asset.mesh_name,
                "vertexCount": asset.vertex_count,
                "triangleCount": asset.triangle_count,
            }
            for asset in baked
        ],
        "unresolved": unresolved,
    }
    index_path = directory / MESH_INDEX_FILENAME
    atomic_write_json(index_path, index)
    return MeshLibraryResult(
        path=library_path,
        index_path=index_path,
        url=index["url"],
        asset_count=len(baked),
        triangle_count=index["triangleCount"],
        byte_length=len(payload),
        sha256=index["sha256"],
        unresolved=tuple(unresolved),
    )
