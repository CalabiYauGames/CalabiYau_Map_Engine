use std::collections::BTreeSet;

use libm::{cos, sin, sqrt};

use crate::binary::{Error, ErrorCode, Reader, Result, Writer};
use crate::crypto::{decrypt_file, sha256_bytes};
use crate::map::{self, Actor, Limits, Links, NavMesh, NavTile};

const UGCA_HEADER_SIZE: usize = 16;
const UGCA_RECORD_STRIDE: usize = 60;
const UGCA_VERSION: u16 = 3;
const UGCA_FLAG_HAS_COLOR: u8 = 0x01;
const UGCN_HEADER_SIZE: usize = 16;
const UGCN_RECORD_STRIDE: usize = 44;
const UGCN_VERSION: u16 = 1;
const MAX_VERTICES_PER_POLYGON: usize = 6;
const DYE_PARAM_COUNT: usize = 3;
const MOSA_SETTINGS_ITEM_ID: u16 = 999;
const CENTIMETERS_TO_METERS: f64 = 0.01;
const DEG2RAD: f64 = core::f64::consts::PI / 180.0;
const BASIS: Matrix3 = [[-1.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, -1.0, 0.0]];
const ZERO: Bounds = Bounds {
    min: [0.0, 0.0, 0.0],
    max: [0.0, 0.0, 0.0],
};

type Vector3 = [f64; 3];
type Quaternion = [f64; 4];
type Matrix3 = [Vector3; 3];

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bounds {
    pub min: Vector3,
    pub max: Vector3,
}

#[derive(Clone, Debug, PartialEq)]
pub enum CustomParamValues {
    Floats(Vec<f32>),
    FloatBits(Vec<u32>),
}

#[derive(Clone, Debug, PartialEq)]
pub struct CompileOutput {
    pub source_sha256: [u8; 32],
    pub scene_key: [u8; 32],
    pub map_name: Vec<u16>,
    pub game_mode: u8,
    pub file_version: i32,
    pub map_size: u8,
    pub sky_level_name_index: i32,
    pub ground_name_index: i32,
    pub actor_count: u32,
    pub distinct_item_id_count: u32,
    pub tile_count: u32,
    pub triangle_count: u32,
    pub links: Links,
    pub custom_params: Vec<(u32, CustomParamValues)>,
    pub origin_bounds: Bounds,
    pub actor_bounds: Bounds,
    pub nav_bounds: Option<Bounds>,
    pub scene_bounds: Bounds,
    pub actors: Vec<u8>,
    pub nav: Vec<u8>,
    pub actor_sha: [u8; 32],
    pub nav_sha: [u8; 32],
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Placement {
    actor_id: i32,
    item_id: u16,
    transform_mode: u8,
    position: Vector3,
    quaternion: Quaternion,
    scale: Vector3,
    color: Vector3,
    has_color: bool,
}

#[derive(Clone, Debug, PartialEq)]
struct ExpandedNav {
    triangle_count: u32,
    bytes: Vec<u8>,
    bounds: Option<Bounds>,
}

#[inline]
fn as_i64(value: usize) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

#[inline]
fn invalid(a: i64, b: i64) -> Error {
    Error::new(ErrorCode::InvalidArgument, a, b)
}

fn checked_artifact_size(header: usize, count: usize, stride: usize) -> Result<usize> {
    let records = count
        .checked_mul(stride)
        .ok_or_else(|| Error::new(ErrorCode::SizeOverflow, as_i64(count), as_i64(stride)))?;
    header
        .checked_add(records)
        .ok_or_else(|| Error::new(ErrorCode::SizeOverflow, as_i64(header), as_i64(records)))
}

fn require_finite3(values: Vector3) -> Result<()> {
    for (axis, value) in values.into_iter().enumerate() {
        if !value.is_finite() {
            return Err(invalid(as_i64(axis), value.to_bits() as i64));
        }
    }
    Ok(())
}

fn actor_position_to_three(location: Vector3) -> Result<Vector3> {
    require_finite3(location)?;
    let [x, y, z] = location;
    Ok([
        -x * CENTIMETERS_TO_METERS,
        z * CENTIMETERS_TO_METERS,
        -y * CENTIMETERS_TO_METERS,
    ])
}

fn actor_scale_to_three(scale: Vector3) -> Result<Vector3> {
    require_finite3(scale)?;
    let [x, y, z] = scale;
    Ok([x, z, y])
}

fn detour_position_to_three(location: [f32; 3]) -> Vector3 {
    [
        f64::from(location[0]) * CENTIMETERS_TO_METERS,
        f64::from(location[1]) * CENTIMETERS_TO_METERS,
        f64::from(location[2]) * CENTIMETERS_TO_METERS,
    ]
}

fn transpose(matrix: Matrix3) -> Matrix3 {
    [
        [matrix[0][0], matrix[1][0], matrix[2][0]],
        [matrix[0][1], matrix[1][1], matrix[2][1]],
        [matrix[0][2], matrix[1][2], matrix[2][2]],
    ]
}

fn multiply(left: Matrix3, right: Matrix3) -> Matrix3 {
    let mut output = [[0.0; 3]; 3];
    for row in 0..3 {
        for column in 0..3 {
            output[row][column] = left[row][0] * right[0][column]
                + left[row][1] * right[1][column]
                + left[row][2] * right[2][column];
        }
    }
    output
}

fn unreal_rotation_matrix(rotation: Vector3) -> Result<Matrix3> {
    require_finite3(rotation)?;
    let [pitch, yaw, roll] = rotation;
    let sp = sin(pitch * DEG2RAD);
    let cp = cos(pitch * DEG2RAD);
    let sy = sin(yaw * DEG2RAD);
    let cy = cos(yaw * DEG2RAD);
    let sr = sin(roll * DEG2RAD);
    let cr = cos(roll * DEG2RAD);
    Ok([
        [cp * cy, sr * sp * cy - cr * sy, -(cr * sp * cy + sr * sy)],
        [cp * sy, sr * sp * sy + cr * cy, cy * sr - cr * sp * sy],
        [sp, -sr * cp, cr * cp],
    ])
}

fn normalize_quaternion(quaternion: Quaternion) -> Result<Quaternion> {
    let length = sqrt(
        quaternion[0] * quaternion[0]
            + quaternion[1] * quaternion[1]
            + quaternion[2] * quaternion[2]
            + quaternion[3] * quaternion[3],
    );
    if !length.is_finite() || length <= 0.0 {
        return Err(invalid(length.to_bits() as i64, 0));
    }
    let mut normalized = [
        quaternion[0] / length,
        quaternion[1] / length,
        quaternion[2] / length,
        quaternion[3] / length,
    ];
    if normalized[3] < 0.0 {
        normalized = [
            -normalized[0],
            -normalized[1],
            -normalized[2],
            -normalized[3],
        ];
    }
    if normalized.into_iter().any(|value| !value.is_finite()) {
        return Err(Error::simple(ErrorCode::InvalidArgument));
    }
    Ok(normalized)
}

fn quaternion_from_matrix(matrix: Matrix3) -> Result<Quaternion> {
    let [m00, m01, m02] = matrix[0];
    let [m10, m11, m12] = matrix[1];
    let [m20, m21, m22] = matrix[2];
    let trace = m00 + m11 + m22;
    let quaternion = if trace > 0.0 {
        let scale = sqrt(trace + 1.0) * 2.0;
        [
            (m21 - m12) / scale,
            (m02 - m20) / scale,
            (m10 - m01) / scale,
            0.25 * scale,
        ]
    } else if m00 > m11 && m00 > m22 {
        let scale = sqrt(1.0 + m00 - m11 - m22) * 2.0;
        [
            0.25 * scale,
            (m01 + m10) / scale,
            (m02 + m20) / scale,
            (m21 - m12) / scale,
        ]
    } else if m11 > m22 {
        let scale = sqrt(1.0 + m11 - m00 - m22) * 2.0;
        [
            (m01 + m10) / scale,
            0.25 * scale,
            (m12 + m21) / scale,
            (m02 - m20) / scale,
        ]
    } else {
        let scale = sqrt(1.0 + m22 - m00 - m11) * 2.0;
        [
            (m02 + m20) / scale,
            (m12 + m21) / scale,
            0.25 * scale,
            (m10 - m01) / scale,
        ]
    };
    normalize_quaternion(quaternion)
}

fn actor_rotation_to_three(rotation: Vector3) -> Result<Quaternion> {
    let unreal = unreal_rotation_matrix(rotation)?;
    quaternion_from_matrix(multiply(multiply(BASIS, unreal), transpose(BASIS)))
}

fn paint_color(params: &[f32]) -> Result<(Vector3, bool)> {
    if params.len() < DYE_PARAM_COUNT {
        return Ok(([1.0, 1.0, 1.0], false));
    }
    let color = [
        f64::from(params[0]),
        f64::from(params[1]),
        f64::from(params[2]),
    ];
    if color
        .into_iter()
        .any(|value| !value.is_finite())
    {
        return Err(invalid(0, 3));
    }
    Ok((color, true))
}

fn placement(actor: &Actor) -> Result<Placement> {
    let (color, has_color) = if actor.item_id == MOSA_SETTINGS_ITEM_ID {
        ([1.0, 1.0, 1.0], false)
    } else {
        paint_color(&actor.params)?
    };
    Ok(Placement {
        actor_id: actor.actor_id,
        item_id: actor.item_id,
        transform_mode: actor.transform.mode,
        position: actor_position_to_three(actor.transform.location)?,
        quaternion: actor_rotation_to_three(actor.transform.rotation)?,
        scale: actor_scale_to_three(actor.transform.scale)?,
        color,
        has_color,
    })
}

fn actor_binary_writer(actor_count: usize, maximum_bytes: usize) -> Result<Writer> {
    let count = u32::try_from(actor_count).map_err(|_| {
        Error::new(
            ErrorCode::CountLimit,
            as_i64(actor_count),
            i64::from(u32::MAX),
        )
    })?;
    let capacity = checked_artifact_size(UGCA_HEADER_SIZE, actor_count, UGCA_RECORD_STRIDE)?;
    if capacity > maximum_bytes {
        return Err(Error::new(
            ErrorCode::CountLimit,
            as_i64(capacity),
            as_i64(maximum_bytes),
        ));
    }
    let mut writer = Writer::with_capacity(capacity);
    writer.write_bytes(b"UGCA")?;
    writer.write_u16(UGCA_VERSION)?;
    writer.write_u16(UGCA_HEADER_SIZE as u16)?;
    writer.write_u32(count)?;
    writer.write_u32(UGCA_RECORD_STRIDE as u32)?;
    Ok(writer)
}

fn write_placement(writer: &mut Writer, placement: Placement) -> Result<()> {
    writer.write_i32(placement.actor_id)?;
    writer.write_u16(placement.item_id)?;
    writer.write_u8(placement.transform_mode)?;
    writer.write_u8(if placement.has_color {
        UGCA_FLAG_HAS_COLOR
    } else {
        0
    })?;
    for value in placement.position {
        writer.write_f32(value as f32)?;
    }
    for value in placement.quaternion {
        writer.write_f32(value as f32)?;
    }
    for value in placement.scale {
        writer.write_f32(value as f32)?;
    }
    for value in placement.color {
        writer.write_f32(value as f32)?;
    }
    Ok(())
}

fn detail_vertex(tile: &NavTile, polygon: usize, corner: usize) -> Result<Vector3> {
    let polygon_vertex_count = usize::from(tile.polygon_vertex_counts[polygon]);
    let source = if corner < polygon_vertex_count {
        let vertex_index =
            usize::from(tile.polygon_vertex_indices[polygon * MAX_VERTICES_PER_POLYGON + corner]);
        let base = vertex_index
            .checked_mul(3)
            .ok_or_else(|| invalid(as_i64(vertex_index), 3))?;
        if base + 2 >= tile.vertices.len() {
            return Err(invalid(
                as_i64(vertex_index),
                as_i64(tile.vertices.len() / 3),
            ));
        }
        [
            tile.vertices[base],
            tile.vertices[base + 1],
            tile.vertices[base + 2],
        ]
    } else {
        let extra_base = usize::try_from(tile.detail_vertex_base[polygon])
            .map_err(|_| invalid(as_i64(polygon), 0))?;
        let vertex_index = extra_base
            .checked_add(corner - polygon_vertex_count)
            .ok_or_else(|| invalid(as_i64(extra_base), as_i64(corner)))?;
        let base = vertex_index
            .checked_mul(3)
            .ok_or_else(|| invalid(as_i64(vertex_index), 3))?;
        if base + 2 >= tile.detail_vertices.len() {
            return Err(invalid(
                as_i64(vertex_index),
                as_i64(tile.detail_vertices.len() / 3),
            ));
        }
        [
            tile.detail_vertices[base],
            tile.detail_vertices[base + 1],
            tile.detail_vertices[base + 2],
        ]
    };
    Ok(detour_position_to_three(source))
}

fn extend_bounds(bounds: &mut Option<Bounds>, value: Vector3) {
    match bounds {
        None => {
            *bounds = Some(Bounds {
                min: value,
                max: value,
            });
        }
        Some(bounds) => {
            for axis in 0..3 {
                if value[axis] < bounds.min[axis] {
                    bounds.min[axis] = value[axis];
                }
                if value[axis] > bounds.max[axis] {
                    bounds.max[axis] = value[axis];
                }
            }
        }
    }
}

fn nav_tiles(navmesh: Option<&NavMesh>) -> &[NavTile] {
    navmesh.map(|value| value.tiles.as_slice()).unwrap_or(&[])
}

fn nav_triangle_count(navmesh: Option<&NavMesh>) -> Result<usize> {
    let mut total = 0_usize;
    for tile in nav_tiles(navmesh) {
        if tile.off_mesh_base > tile.detail_triangle_count.len() {
            return Err(invalid(
                as_i64(tile.off_mesh_base),
                as_i64(tile.detail_triangle_count.len()),
            ));
        }
        for &count in &tile.detail_triangle_count[..tile.off_mesh_base] {
            total = total
                .checked_add(usize::try_from(count).map_err(|_| invalid(i64::from(count), 0))?)
                .ok_or_else(|| {
                    Error::new(ErrorCode::SizeOverflow, as_i64(total), i64::from(count))
                })?;
        }
    }
    Ok(total)
}

fn encode_navmesh_binary(navmesh: Option<&NavMesh>) -> Result<ExpandedNav> {
    let total = nav_triangle_count(navmesh)?;
    let triangle_count = u32::try_from(total)
        .map_err(|_| Error::new(ErrorCode::CountLimit, as_i64(total), i64::from(u32::MAX)))?;
    let capacity = checked_artifact_size(UGCN_HEADER_SIZE, total, UGCN_RECORD_STRIDE)?;
    let mut writer = Writer::with_capacity(capacity);
    writer.write_bytes(b"UGCN")?;
    writer.write_u16(UGCN_VERSION)?;
    writer.write_u16(UGCN_HEADER_SIZE as u16)?;
    writer.write_u32(triangle_count)?;
    writer.write_u32(UGCN_RECORD_STRIDE as u32)?;
    let mut bounds = None;

    for (tile_index, tile) in nav_tiles(navmesh).iter().enumerate() {
        let tile_index_u32 = u32::try_from(tile_index)
            .map_err(|_| invalid(as_i64(tile_index), i64::from(u32::MAX)))?;
        let triangle_slots = tile.detail_triangles.len() / 4;
        for polygon in 0..tile.off_mesh_base {
            let start = usize::try_from(tile.detail_triangle_base[polygon])
                .map_err(|_| invalid(as_i64(polygon), as_i64(tile_index)))?;
            let count = usize::try_from(tile.detail_triangle_count[polygon])
                .map_err(|_| invalid(as_i64(polygon), as_i64(tile_index)))?;
            let end = start
                .checked_add(count)
                .ok_or_else(|| invalid(as_i64(start), as_i64(count)))?;
            if end > triangle_slots {
                return Err(invalid(as_i64(end), as_i64(triangle_slots)));
            }
            let polygon_u32 = u32::try_from(polygon)
                .map_err(|_| invalid(as_i64(polygon), i64::from(u32::MAX)))?;
            for triangle in start..end {
                let a = detail_vertex(
                    tile,
                    polygon,
                    usize::from(tile.detail_triangles[triangle * 4]),
                )?;
                let b = detail_vertex(
                    tile,
                    polygon,
                    usize::from(tile.detail_triangles[triangle * 4 + 1]),
                )?;
                let c = detail_vertex(
                    tile,
                    polygon,
                    usize::from(tile.detail_triangles[triangle * 4 + 2]),
                )?;
                for value in [a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]] {
                    writer.write_f32(value as f32)?;
                }
                writer.write_u32(tile_index_u32)?;
                writer.write_u32(polygon_u32)?;
                extend_bounds(&mut bounds, a);
                extend_bounds(&mut bounds, b);
                extend_bounds(&mut bounds, c);
            }
        }
    }

    let bytes = writer.into_inner();
    if bytes.len() != capacity {
        return Err(invalid(as_i64(bytes.len()), as_i64(capacity)));
    }
    Ok(ExpandedNav {
        triangle_count,
        bytes,
        bounds,
    })
}

fn quaternion_matrix(quaternion: Quaternion) -> Matrix3 {
    let [x, y, z, w] = quaternion;
    let xx = x * x;
    let yy = y * y;
    let zz = z * z;
    let xy = x * y;
    let xz = x * z;
    let yz = y * z;
    let wx = w * x;
    let wy = w * y;
    let wz = w * z;
    [
        [1.0 - 2.0 * (yy + zz), 2.0 * (xy - wz), 2.0 * (xz + wy)],
        [2.0 * (xy + wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz - wx)],
        [2.0 * (xz - wy), 2.0 * (yz + wx), 1.0 - 2.0 * (xx + yy)],
    ]
}

fn placeholder_bounds(placement: Placement) -> Bounds {
    let rotation = quaternion_matrix(placement.quaternion);
    let scaled_center = [0.0, 0.5 * placement.scale[1], 0.0];
    let mut center = [0.0; 3];
    for row in 0..3 {
        center[row] = placement.position[row]
            + rotation[row][0] * scaled_center[0]
            + rotation[row][1] * scaled_center[1]
            + rotation[row][2] * scaled_center[2];
    }
    let half = [
        0.5 * placement.scale[0].abs(),
        0.5 * placement.scale[1].abs(),
        0.5 * placement.scale[2].abs(),
    ];
    let mut extents = [0.0; 3];
    for row in 0..3 {
        extents[row] = rotation[row][0].abs() * half[0]
            + rotation[row][1].abs() * half[1]
            + rotation[row][2].abs() * half[2];
    }
    Bounds {
        min: [
            center[0] - extents[0],
            center[1] - extents[1],
            center[2] - extents[2],
        ],
        max: [
            center[0] + extents[0],
            center[1] + extents[1],
            center[2] + extents[2],
        ],
    }
}

fn union_bounds(left: Bounds, right: Bounds) -> Bounds {
    Bounds {
        min: [
            left.min[0].min(right.min[0]),
            left.min[1].min(right.min[1]),
            left.min[2].min(right.min[2]),
        ],
        max: [
            left.max[0].max(right.max[0]),
            left.max[1].max(right.max[1]),
            left.max[2].max(right.max[2]),
        ],
    }
}

fn extend_placement_bounds(
    origins: &mut Option<Bounds>,
    actors: &mut Option<Bounds>,
    placement: Placement,
) {
    extend_bounds(origins, placement.position);
    let placement_bounds = placeholder_bounds(placement);
    *actors = Some(match actors.take() {
        Some(bounds) => union_bounds(bounds, placement_bounds),
        None => placement_bounds,
    });
}

fn hex_lower(input: &[u8]) -> Vec<u8> {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = Vec::with_capacity(input.len() * 2);
    for byte in input {
        output.push(HEX[usize::from(byte >> 4)]);
        output.push(HEX[usize::from(byte & 0x0f)]);
    }
    output
}

fn scene_key(source_sha256: &[u8; 32]) -> [u8; 32] {
    let source_hex = hex_lower(source_sha256);
    let prefix = b"{\"actorBinaryVersion\":3,\"actorCoordinateVersion\":\"actor-to-three-v1\",\"detourCoordinateVersion\":\"detour-to-three-v1\",\"exporterContractVersion\":1,\"navmeshBinaryVersion\":1,\"parserContractVersion\":1,\"sceneSchemaVersion\":1,\"sourceSha256\":\"";
    let suffix = b"\"}";
    let mut contract = Vec::with_capacity(prefix.len() + source_hex.len() + suffix.len());
    contract.extend_from_slice(prefix);
    contract.extend_from_slice(&source_hex);
    contract.extend_from_slice(suffix);
    sha256_bytes(&contract)
}

/// Compile an authenticated `.data` source into flat scene artifacts and metadata.
///
/// 如果你想知道原理或代码可以联系我主页的邮箱：[https://www.miyo.wiki](https://www.miyo.wiki)
pub fn compile(source: &[u8], limits: &Limits) -> Result<CompileOutput> {
    map::validate_source_size(source, limits)?;
    let source_sha256 = sha256_bytes(source);
    let decrypted = decrypt_file(source)?;
    let game_mode = decrypted.game_mode;
    let file_version = decrypted.file_version;
    map::validate_file_version(file_version)?;

    let mut reader = Reader::new(&decrypted.plaintext);
    let map_name = reader.read_fstring_units(map::MAX_FSTRING_UNITS)?;
    let map_size = reader.read_u8()?;
    let actor_count_usize = reader.read_count(limits.max_actors, map::MIN_ACTOR_SIZE)?;
    let actor_count = u32::try_from(actor_count_usize).map_err(|_| {
        Error::new(
            ErrorCode::CountLimit,
            as_i64(actor_count_usize),
            i64::from(u32::MAX),
        )
    })?;
    let mut actor_writer = actor_binary_writer(actor_count_usize, limits.max_actor_artifact_bytes)?;
    let mut item_ids = BTreeSet::new();
    let mut custom_params = Vec::new();
    let mut actor_param_bytes = 0;
    let mut origin_bounds = None;
    let mut actor_bounds = None;
    for actor_index in 0..actor_count_usize {
        let actor = map::read_actor(
            &mut reader,
            actor_index,
            file_version,
            limits.max_params_per_actor,
        )?;
        map::account_actor_param_bytes(&mut actor_param_bytes, actor.params.len(), limits)?;
        let visible = actor.item_id != MOSA_SETTINGS_ITEM_ID;
        if !visible {
            custom_params.push((
                actor_index as u32,
                CustomParamValues::FloatBits(
                    actor.params.iter().map(|value| value.to_bits()).collect(),
                ),
            ));
        } else if actor.params.len() > DYE_PARAM_COUNT {
            custom_params.push((
                actor_index as u32,
                CustomParamValues::Floats(actor.params[DYE_PARAM_COUNT..].to_vec()),
            ));
        }
        if visible {
            item_ids.insert(actor.item_id);
        }
        let placement = placement(&actor)?;
        write_placement(&mut actor_writer, placement)?;
        if visible {
            extend_placement_bounds(&mut origin_bounds, &mut actor_bounds, placement);
        }
    }
    let expected_actor_bytes =
        checked_artifact_size(UGCA_HEADER_SIZE, actor_count_usize, UGCA_RECORD_STRIDE)?;
    let actors = actor_writer.into_inner();
    if actors.len() != expected_actor_bytes {
        return Err(invalid(as_i64(actors.len()), as_i64(expected_actor_bytes)));
    }

    let sky_level_name_index = reader.read_i32()?;
    let ground_name_index = reader.read_i32()?;
    let links = map::read_links(&mut reader, file_version, limits)?;
    let navmesh = if file_version >= 7 {
        Some(map::read_navmesh(&mut reader, limits)?)
    } else {
        None
    };
    map::validate_padding(&mut reader)?;

    let nav = encode_navmesh_binary(navmesh.as_ref())?;
    let origin_bounds = origin_bounds.unwrap_or(ZERO);
    let actor_bounds = actor_bounds.unwrap_or(ZERO);
    let scene_bounds = nav
        .bounds
        .map(|nav_bounds| union_bounds(actor_bounds, nav_bounds))
        .unwrap_or(actor_bounds);
    let distinct_item_id_count =
        u32::try_from(item_ids.len()).map_err(|_| Error::simple(ErrorCode::SizeOverflow))?;
    let tile_count_usize = navmesh
        .as_ref()
        .map(|navmesh| navmesh.tiles.len())
        .unwrap_or(0);
    let tile_count = u32::try_from(tile_count_usize)
        .map_err(|_| invalid(as_i64(tile_count_usize), i64::from(u32::MAX)))?;
    let actor_sha = sha256_bytes(&actors);
    let nav_sha = sha256_bytes(&nav.bytes);

    Ok(CompileOutput {
        source_sha256,
        scene_key: scene_key(&source_sha256),
        map_name,
        game_mode,
        file_version,
        map_size,
        sky_level_name_index,
        ground_name_index,
        actor_count,
        distinct_item_id_count,
        tile_count,
        triangle_count: nav.triangle_count,
        links,
        custom_params,
        origin_bounds,
        actor_bounds,
        nav_bounds: nav.bounds,
        scene_bounds,
        actors,
        nav: nav.bytes,
        actor_sha,
        nav_sha,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        Bounds, CustomParamValues, UGCA_HEADER_SIZE, UGCA_RECORD_STRIDE, ZERO, actor_binary_writer,
        actor_rotation_to_three, compile, paint_color, scene_key,
    };
    use crate::binary::{ErrorCode, Writer};
    use crate::crypto::{seal_file, sha256_bytes};
    use crate::map::Limits;
    use crate::writer::{ActorSpec, BlankOptions, Links, TransformSpec, build_blank_actors};

    fn minimal_source() -> Vec<u8> {
        let mut writer = Writer::new();
        writer.write_fstring("UGCMap").expect("name");
        writer.write_u8(2).expect("size");
        writer.write_i32(0).expect("actors");
        writer.write_i32(1).expect("sky");
        writer.write_i32(0).expect("ground");
        writer.write_i32(0).expect("pairs");
        writer.write_i32(0).expect("groups");
        writer.write_i32(0).expect("navmesh");
        seal_file(13, 7, &writer.into_inner()).expect("seal")
    }

    #[test]
    fn zero_rotation_is_identity() {
        let quaternion = actor_rotation_to_three([0.0, 0.0, 0.0]).expect("quaternion");
        assert_eq!(quaternion, [0.0, 0.0, 0.0, 1.0]);
    }

    #[test]
    fn raw_dye_keeps_negative_hdr_and_signed_zero() {
        let (color, has_color) = paint_color(&[-2.5, 1.0e20, -0.0]).expect("raw dye");
        assert!(has_color);
        assert_eq!(color[..2], [-2.5, f64::from(1.0e20_f32)]);
        assert_eq!((color[2] as f32).to_bits(), (-0.0_f32).to_bits());
        assert_eq!(paint_color(&[0.25]).expect("missing RGB"), ([1.0; 3], false));
    }

    #[test]
    fn nonfinite_dye_is_rejected_instead_of_replaced_with_white() {
        for value in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            assert!(paint_color(&[value, 1.0, 1.0]).is_err());
        }
    }

    #[test]
    fn scene_key_matches_canonical_contract() {
        let digest = sha256_bytes(b"source");
        assert_eq!(
            scene_key(&digest),
            sha256_bytes(b"{\"actorBinaryVersion\":3,\"actorCoordinateVersion\":\"actor-to-three-v1\",\"detourCoordinateVersion\":\"detour-to-three-v1\",\"exporterContractVersion\":1,\"navmeshBinaryVersion\":1,\"parserContractVersion\":1,\"sceneSchemaVersion\":1,\"sourceSha256\":\"41cf6794ba4200b839c53531555f0f3998df4cbb01a4d5cb0b94e3ca5e23947d\"}")
        );
    }

    #[test]
    fn empty_map_compiles_to_header_only_artifacts() {
        let source = minimal_source();
        let output = compile(&source, &Limits::default()).expect("compile");
        assert_eq!(&output.actors[..4], b"UGCA");
        assert_eq!(output.actors.len(), 16);
        assert_eq!(&output.nav[..4], b"UGCN");
        assert_eq!(output.nav.len(), 16);
        assert_eq!(output.actor_count, 0);
        assert_eq!(output.triangle_count, 0);
        assert_eq!(output.origin_bounds, ZERO);
        assert_eq!(
            output.actor_bounds,
            Bounds {
                min: [0.0; 3],
                max: [0.0; 3]
            }
        );
    }

    #[test]
    fn mosa_settings_actor_keeps_its_record_and_params_but_not_visible_metadata() {
        let visible = ActorSpec {
            transform: TransformSpec::Free {
                location: [200.0, 300.0, 400.0],
                scale: [1.0, 2.0, 3.0],
                rotation: [0.0, 0.0, 0.0],
            },
            item_id: 7.0,
            actor_id: Some(41.0),
            color: None,
            params: None,
            raw_param_bits: None,
        };
        let settings = ActorSpec {
            transform: TransformSpec::Free {
                location: [900_000.0, -800_000.0, 700_000.0],
                scale: [100.0, 100.0, 100.0],
                rotation: [0.0, 0.0, 0.0],
            },
            item_id: 999.0,
            actor_id: Some(42.0),
            color: None,
            params: None,
            raw_param_bits: Some(vec![
                0.0_f32.to_bits(),
                2.5_f32.to_bits(),
                7.0_f32.to_bits(),
                0xffff_ffff,
                0x7f80_0001,
                0x8000_0000,
            ]),
        };
        let options = BlankOptions::default();
        let expected_source = build_blank_actors(
            core::slice::from_ref(&visible),
            &options,
            &[],
            &Links::default(),
        )
        .expect("visible source");
        let source = build_blank_actors(&[visible, settings], &options, &[], &Links::default())
            .expect("source with MOSA settings");
        let expected =
            compile(&expected_source.bytes, &Limits::default()).expect("visible compile");
        let output = compile(&source.bytes, &Limits::default()).expect("MOSA compile");

        assert_eq!(output.actor_count, 2);
        assert_eq!(output.distinct_item_id_count, 1);
        assert_eq!(
            output.custom_params,
            vec![(
                1,
                CustomParamValues::FloatBits(vec![
                    0.0_f32.to_bits(),
                    2.5_f32.to_bits(),
                    7.0_f32.to_bits(),
                    0xffff_ffff,
                    0x7f80_0001,
                    0x8000_0000,
                ])
            )]
        );
        assert_eq!(output.origin_bounds, expected.origin_bounds);
        assert_eq!(output.actor_bounds, expected.actor_bounds);
        assert_eq!(output.scene_bounds, expected.scene_bounds);

        let item_offset = UGCA_HEADER_SIZE + UGCA_RECORD_STRIDE + 4;
        assert_eq!(
            u16::from_le_bytes(
                output.actors[item_offset..item_offset + 2]
                    .try_into()
                    .unwrap()
            ),
            999,
        );
    }

    #[test]
    fn rejects_actor_artifacts_over_the_byte_budget_before_allocation() {
        let required = UGCA_HEADER_SIZE + UGCA_RECORD_STRIDE;
        assert_eq!(
            actor_binary_writer(1, required - 1)
                .expect_err("artifact budget")
                .code,
            ErrorCode::CountLimit as u16
        );
    }
}
