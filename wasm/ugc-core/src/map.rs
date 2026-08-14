use crate::binary::{Error, ErrorCode, Reader, Result};
use crate::crypto::{DecryptedFile, decrypt_file};

pub(crate) const MIN_SUPPORTED_FILE_VERSION: i32 = 3;
pub(crate) const LATEST_KNOWN_FILE_VERSION: i32 = 7;
const AES_BLOCK_SIZE: usize = 16;
pub(crate) const MIN_ACTOR_SIZE: usize = 1 + 7 + 2 + 4 + 8;
const UGC_NAVMESH_MAGIC: u32 = 0x5547_4357;
const DETOUR_NAVMESH_MAGIC: u32 = 0x444e_4156;
const DETOUR_NAVMESH_VERSION: u32 = 7;
const DETOUR_MESH_HEADER_SIZE: usize = 116;
const DETOUR_MAX_VERTICES_PER_POLYGON: usize = 6;
const DETOUR_POLY_SIZE: usize = 32;
const DETOUR_LINK_SIZE: usize = 16;
const DETOUR_DETAIL_MESH_SIZE: usize = 12;
const DETOUR_BV_NODE_SIZE: usize = 16;
const DETOUR_OFF_MESH_CONNECTION_SIZE: usize = 40;
const DETOUR_OFF_MESH_SEGMENT_CONNECTION_SIZE: usize = 64;
const DETOUR_CLUSTER_SIZE: usize = 20;
pub(crate) const MAX_FSTRING_UNITS: usize = 1_000_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Limits {
    pub max_actors: usize,
    pub max_params_per_actor: usize,
    pub max_total_actor_param_bytes: usize,
    pub max_source_bytes: usize,
    pub max_actor_artifact_bytes: usize,
    pub max_container_entries: usize,
    pub max_container_values_per_entry: usize,
    pub max_navmesh_size: usize,
    pub max_navmesh_tiles: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            // Full-size generated maps legitimately exceed one million actors.
            // The count is still bounded by the payload before any allocation.
            max_actors: 2_000_000,
            max_params_per_actor: 1_000_000,
            max_total_actor_param_bytes: 64 * 1024 * 1024,
            max_source_bytes: 512 * 1024 * 1024,
            max_actor_artifact_bytes: 128 * 1024 * 1024,
            max_container_entries: 1_000_000,
            max_container_values_per_entry: 1_000_000,
            max_navmesh_size: 512 * 1024 * 1024,
            max_navmesh_tiles: 1_000_000,
        }
    }
}

pub(crate) fn validate_source_size(source: &[u8], limits: &Limits) -> Result<()> {
    if source.len() > limits.max_source_bytes {
        return Err(Error::new(
            ErrorCode::CountLimit,
            as_i64(source.len()),
            as_i64(limits.max_source_bytes),
        ));
    }
    Ok(())
}

pub(crate) fn account_actor_param_bytes(
    total: &mut usize,
    param_count: usize,
    limits: &Limits,
) -> Result<()> {
    let bytes = param_count
        .checked_mul(core::mem::size_of::<f32>())
        .ok_or_else(|| Error::new(ErrorCode::SizeOverflow, as_i64(param_count), 4))?;
    *total = total
        .checked_add(bytes)
        .ok_or_else(|| Error::new(ErrorCode::SizeOverflow, as_i64(*total), as_i64(bytes)))?;
    if *total > limits.max_total_actor_param_bytes {
        return Err(Error::new(
            ErrorCode::CountLimit,
            as_i64(*total),
            as_i64(limits.max_total_actor_param_bytes),
        ));
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq)]
pub struct Transform {
    pub mode: u8,
    pub location: [f64; 3],
    pub scale: [f64; 3],
    pub rotation: [f64; 3],
}

#[derive(Clone, Debug, PartialEq)]
pub struct Actor {
    pub transform: Transform,
    pub item_id: u16,
    pub actor_id: i32,
    pub unknown_value: u64,
    pub params: Vec<f32>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Group {
    pub main: i32,
    pub children: Vec<i32>,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Links {
    pub pairs: Vec<(i32, i32)>,
    pub groups: Vec<Group>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct NavTile {
    pub off_mesh_base: usize,
    pub vertices: Vec<f32>,
    pub detail_vertices: Vec<f32>,
    pub detail_triangles: Vec<u8>,
    pub polygon_vertex_counts: Vec<u8>,
    pub polygon_vertex_indices: Vec<u16>,
    pub detail_vertex_base: Vec<u32>,
    pub detail_triangle_base: Vec<u32>,
    pub detail_triangle_count: Vec<u32>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct NavMesh {
    pub tiles: Vec<NavTile>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Sections {
    pub prefix_end: usize,
    pub actors_start: usize,
    pub actors_end: usize,
    pub links_start: usize,
    pub links_end: usize,
    pub logical_end: usize,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Map {
    pub game_mode: u8,
    pub file_version: i32,
    pub stored_sha1: [u8; 20],
    pub plaintext_size: usize,
    pub map_name: Vec<u16>,
    pub map_size: u8,
    pub sky_level_name_index: i32,
    pub ground_name_index: i32,
    pub actors: Vec<Actor>,
    pub actor_offsets: Vec<usize>,
    pub links: Links,
    pub navmesh: Option<NavMesh>,
    pub plaintext: Vec<u8>,
    pub sections: Sections,
}

#[inline]
fn as_i64(value: usize) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

#[inline]
fn invalid(a: i64, b: i64) -> Error {
    Error::new(ErrorCode::InvalidArgument, a, b)
}

#[inline]
fn read_vec3(reader: &mut Reader<'_>) -> Result<[f64; 3]> {
    Ok([
        f64::from(reader.read_f32()?),
        f64::from(reader.read_f32()?),
        f64::from(reader.read_f32()?),
    ])
}

fn read_transform(reader: &mut Reader<'_>, actor_index: usize) -> Result<Transform> {
    let mode = reader.read_u8()?;
    match mode {
        1 => {
            let compact = reader.read_bytes(7)?;
            let rotation_index = compact[6];
            let rotation = match rotation_index {
                0 => [0.0, 0.0, 0.0],
                1 => [0.0, 90.0, 0.0],
                2 => [0.0, 180.0, 0.0],
                3 => [0.0, 270.0, 0.0],
                _ => {
                    return Err(invalid(i64::from(rotation_index), as_i64(actor_index)));
                }
            };
            Ok(Transform {
                mode,
                location: [
                    f64::from(compact[3]) * 100.0 + f64::from(compact[0]) * 25_600.0 + 50.0,
                    f64::from(compact[4]) * 100.0 + f64::from(compact[1]) * 25_600.0 + 50.0,
                    f64::from(compact[5]) * 100.0 + f64::from(compact[2]) * 25_600.0,
                ],
                scale: [1.0, 1.0, 1.0],
                rotation,
            })
        }
        2 => Ok(Transform {
            mode,
            location: read_vec3(reader)?,
            scale: read_vec3(reader)?,
            rotation: read_vec3(reader)?,
        }),
        3 => {
            let location = read_vec3(reader)?;
            let scale = reader.read_bytes(3)?;
            Ok(Transform {
                mode,
                location,
                scale: [
                    f64::from(scale[0]),
                    f64::from(scale[1]),
                    f64::from(scale[2]),
                ],
                rotation: [0.0, 0.0, 0.0],
            })
        }
        _ => Err(invalid(i64::from(mode), as_i64(actor_index))),
    }
}

pub(crate) fn read_actor(
    reader: &mut Reader<'_>,
    actor_index: usize,
    file_version: i32,
    max_params: usize,
) -> Result<Actor> {
    let transform = read_transform(reader, actor_index)?;
    let item_id = reader.read_u16()?;
    let actor_id = reader.read_i32()?;
    let unknown_value = reader.read_u64()?;
    let params = if file_version == 3 {
        Vec::new()
    } else if file_version <= 5 {
        vec![reader.read_f32()?, reader.read_f32()?, reader.read_f32()?]
    } else {
        let count = reader.read_count(max_params, 4)?;
        let mut values = Vec::with_capacity(count);
        for _ in 0..count {
            values.push(reader.read_f32()?);
        }
        values
    };
    Ok(Actor {
        transform,
        item_id,
        actor_id,
        unknown_value,
        params,
    })
}

pub(crate) fn read_links(
    reader: &mut Reader<'_>,
    file_version: i32,
    limits: &Limits,
) -> Result<Links> {
    let mut links = Links::default();
    if file_version >= 5 {
        let count = reader.read_count(limits.max_container_entries, 8)?;
        links.pairs.reserve(count);
        for _ in 0..count {
            links.pairs.push((reader.read_i32()?, reader.read_i32()?));
        }
    }
    if file_version >= 6 {
        let count = reader.read_count(limits.max_container_entries, 8)?;
        links.groups.reserve(count);
        for _ in 0..count {
            let main = reader.read_i32()?;
            let child_count = reader.read_count(limits.max_container_values_per_entry, 4)?;
            let mut children = Vec::with_capacity(child_count);
            for _ in 0..child_count {
                children.push(reader.read_i32()?);
            }
            links.groups.push(Group { main, children });
        }
    }
    Ok(links)
}

#[inline]
fn checked_product(count: usize, stride: usize) -> Result<usize> {
    count
        .checked_mul(stride)
        .ok_or_else(|| Error::new(ErrorCode::SizeOverflow, as_i64(count), as_i64(stride)))
}

#[inline]
fn checked_sum(left: usize, right: usize) -> Result<usize> {
    left.checked_add(right)
        .ok_or_else(|| Error::new(ErrorCode::SizeOverflow, as_i64(left), as_i64(right)))
}

fn tile_count(value: i32, stride: usize, tile_size: usize) -> Result<usize> {
    if value < 0 {
        return Err(Error::new(ErrorCode::NegativeCount, i64::from(value), 0));
    }
    let count = usize::try_from(value)
        .map_err(|_| Error::new(ErrorCode::SizeOverflow, i64::from(value), 0))?;
    if stride != 0 && count > tile_size / stride {
        return Err(Error::new(
            ErrorCode::ImpossibleCount,
            as_i64(count),
            as_i64(tile_size),
        ));
    }
    Ok(count)
}

fn align4(value: usize) -> Result<usize> {
    value
        .checked_add(3)
        .map(|size| size & !3)
        .ok_or_else(|| Error::new(ErrorCode::SizeOverflow, as_i64(value), 3))
}

fn read_detour_tile(tile_data: &[u8], tile_index: usize) -> Result<NavTile> {
    if tile_data.len() < DETOUR_MESH_HEADER_SIZE {
        return Err(Error::new(
            ErrorCode::Truncated,
            DETOUR_MESH_HEADER_SIZE as i64,
            as_i64(tile_data.len()),
        ));
    }
    let mut tile = Reader::new(tile_data);
    let magic = tile.read_u32()?;
    if magic != DETOUR_NAVMESH_MAGIC {
        return Err(Error::new(
            ErrorCode::InvalidMagic,
            i64::from(magic),
            i64::from(DETOUR_NAVMESH_MAGIC),
        ));
    }
    let version = tile.read_u32()?;
    if version != DETOUR_NAVMESH_VERSION {
        return Err(Error::new(
            ErrorCode::UnsupportedVersion,
            i64::from(version),
            i64::from(DETOUR_NAVMESH_VERSION),
        ));
    }

    tile.skip(3 * 4 + 4)?; // x, y, layer, user ID
    let polygon_count = tile_count(tile.read_i32()?, DETOUR_POLY_SIZE, tile_data.len())?;
    let vertex_count = tile_count(tile.read_i32()?, 12, tile_data.len())?;
    let max_link_count = tile_count(tile.read_i32()?, DETOUR_LINK_SIZE, tile_data.len())?;
    let detail_mesh_count = tile_count(tile.read_i32()?, DETOUR_DETAIL_MESH_SIZE, tile_data.len())?;
    let detail_vertex_count = tile_count(tile.read_i32()?, 12, tile_data.len())?;
    let detail_triangle_count = tile_count(tile.read_i32()?, 4, tile_data.len())?;
    let bv_node_count = tile_count(tile.read_i32()?, DETOUR_BV_NODE_SIZE, tile_data.len())?;
    let off_mesh_connection_count = tile_count(
        tile.read_i32()?,
        DETOUR_OFF_MESH_CONNECTION_SIZE,
        tile_data.len(),
    )?;
    let off_mesh_segment_connection_count = tile_count(
        tile.read_i32()?,
        DETOUR_OFF_MESH_SEGMENT_CONNECTION_SIZE,
        tile_data.len(),
    )?;
    let off_mesh_base_i32 = tile.read_i32()?;
    if off_mesh_base_i32 <= 0 {
        return Err(invalid(i64::from(off_mesh_base_i32), as_i64(tile_index)));
    }
    let off_mesh_base = usize::try_from(off_mesh_base_i32)
        .map_err(|_| invalid(i64::from(off_mesh_base_i32), as_i64(tile_index)))?;
    tile.skip(2 * 4)?; // off-mesh segment polygon/vertex bases
    tile.skip(3 * 4)?; // walkable height/radius/climb
    tile.skip(6 * 4)?; // bounds
    tile.read_f32()?; // BV quantization factor
    let cluster_count = tile_count(tile.read_i32()?, DETOUR_CLUSTER_SIZE, tile_data.len())?;
    if tile.offset() != DETOUR_MESH_HEADER_SIZE {
        return Err(invalid(
            as_i64(tile.offset()),
            DETOUR_MESH_HEADER_SIZE as i64,
        ));
    }
    if polygon_count == 0 || vertex_count == 0 || off_mesh_base > polygon_count {
        return Err(invalid(as_i64(off_mesh_base), as_i64(polygon_count)));
    }

    let sections = [
        (vertex_count, 12),
        (polygon_count, DETOUR_POLY_SIZE),
        (max_link_count, DETOUR_LINK_SIZE),
        (detail_mesh_count, DETOUR_DETAIL_MESH_SIZE),
        (detail_vertex_count, 12),
        (detail_triangle_count, 4),
        (bv_node_count, DETOUR_BV_NODE_SIZE),
        (off_mesh_connection_count, DETOUR_OFF_MESH_CONNECTION_SIZE),
        (
            off_mesh_segment_connection_count,
            DETOUR_OFF_MESH_SEGMENT_CONNECTION_SIZE,
        ),
        (cluster_count, DETOUR_CLUSTER_SIZE),
    ];
    let mut expected = DETOUR_MESH_HEADER_SIZE;
    for (count, stride) in sections {
        expected = checked_sum(expected, checked_product(count, stride)?)?;
    }
    expected = checked_sum(expected, align4(checked_product(off_mesh_base, 2)?)?)?;
    if expected != tile_data.len() {
        return Err(Error::new(
            ErrorCode::TrailingData,
            as_i64(expected),
            as_i64(tile_data.len()),
        ));
    }

    let mut vertices = Vec::with_capacity(checked_product(vertex_count, 3)?);
    for _ in 0..checked_product(vertex_count, 3)? {
        vertices.push(tile.read_f32()?);
    }

    let mut polygon_vertex_counts = Vec::with_capacity(polygon_count);
    let mut polygon_vertex_indices = Vec::with_capacity(checked_product(
        polygon_count,
        DETOUR_MAX_VERTICES_PER_POLYGON,
    )?);
    for polygon in 0..polygon_count {
        tile.read_u32()?; // saved first link
        for _ in 0..DETOUR_MAX_VERTICES_PER_POLYGON {
            polygon_vertex_indices.push(tile.read_u16()?);
        }
        tile.skip(DETOUR_MAX_VERTICES_PER_POLYGON * 2)?; // neighbours
        tile.read_u16()?; // flags
        let vertex_count_for_polygon = tile.read_u8()?;
        if usize::from(vertex_count_for_polygon) > DETOUR_MAX_VERTICES_PER_POLYGON {
            return Err(invalid(
                i64::from(vertex_count_for_polygon),
                as_i64(polygon),
            ));
        }
        polygon_vertex_counts.push(vertex_count_for_polygon);
        tile.read_u8()?; // area and type
    }

    tile.skip(checked_product(max_link_count, DETOUR_LINK_SIZE)?)?;
    let mut detail_vertex_base = Vec::with_capacity(detail_mesh_count);
    let mut detail_triangle_base = Vec::with_capacity(detail_mesh_count);
    let mut detail_triangle_counts = Vec::with_capacity(detail_mesh_count);
    for _ in 0..detail_mesh_count {
        detail_vertex_base.push(tile.read_u32()?);
        detail_triangle_base.push(tile.read_u32()?);
        tile.read_u8()?; // detail vertex count
        detail_triangle_counts.push(u32::from(tile.read_u8()?));
        tile.skip(2)?; // padding
    }

    let mut detail_vertices = Vec::with_capacity(checked_product(detail_vertex_count, 3)?);
    for _ in 0..checked_product(detail_vertex_count, 3)? {
        detail_vertices.push(tile.read_f32()?);
    }
    let detail_triangles = tile
        .read_bytes(checked_product(detail_triangle_count, 4)?)?
        .to_vec();

    if off_mesh_base > detail_mesh_count {
        return Err(invalid(as_i64(off_mesh_base), as_i64(detail_mesh_count)));
    }
    validate_ground_detail(
        off_mesh_base,
        vertex_count,
        detail_vertex_count,
        detail_triangle_count,
        &polygon_vertex_counts,
        &polygon_vertex_indices,
        &detail_vertex_base,
        &detail_triangle_base,
        &detail_triangle_counts,
        &detail_triangles,
        tile_index,
    )?;

    Ok(NavTile {
        off_mesh_base,
        vertices,
        detail_vertices,
        detail_triangles,
        polygon_vertex_counts,
        polygon_vertex_indices,
        detail_vertex_base,
        detail_triangle_base,
        detail_triangle_count: detail_triangle_counts,
    })
}

#[allow(clippy::too_many_arguments)]
fn validate_ground_detail(
    ground_count: usize,
    vertex_count: usize,
    detail_vertex_count: usize,
    detail_triangle_count: usize,
    polygon_vertex_counts: &[u8],
    polygon_vertex_indices: &[u16],
    detail_vertex_base: &[u32],
    detail_triangle_base: &[u32],
    detail_triangle_counts: &[u32],
    detail_triangles: &[u8],
    tile_index: usize,
) -> Result<()> {
    for polygon in 0..ground_count {
        let polygon_vertex_count = usize::from(polygon_vertex_counts[polygon]);
        for corner in 0..polygon_vertex_count {
            let index = usize::from(
                polygon_vertex_indices[polygon * DETOUR_MAX_VERTICES_PER_POLYGON + corner],
            );
            if index >= vertex_count {
                return Err(invalid(as_i64(index), as_i64(vertex_count)));
            }
        }

        let triangle_start = usize::try_from(detail_triangle_base[polygon])
            .map_err(|_| invalid(as_i64(polygon), as_i64(tile_index)))?;
        let triangle_len = usize::try_from(detail_triangle_counts[polygon])
            .map_err(|_| invalid(as_i64(polygon), as_i64(tile_index)))?;
        let triangle_end = triangle_start
            .checked_add(triangle_len)
            .ok_or_else(|| invalid(as_i64(triangle_start), as_i64(triangle_len)))?;
        if triangle_end > detail_triangle_count {
            return Err(invalid(as_i64(triangle_end), as_i64(detail_triangle_count)));
        }

        let extra_base = usize::try_from(detail_vertex_base[polygon])
            .map_err(|_| invalid(as_i64(polygon), as_i64(tile_index)))?;
        for triangle in triangle_start..triangle_end {
            for slot in 0..3 {
                let corner = usize::from(detail_triangles[triangle * 4 + slot]);
                if corner < polygon_vertex_count {
                    let index = usize::from(
                        polygon_vertex_indices[polygon * DETOUR_MAX_VERTICES_PER_POLYGON + corner],
                    );
                    if index >= vertex_count {
                        return Err(invalid(as_i64(index), as_i64(vertex_count)));
                    }
                } else {
                    let extra = extra_base
                        .checked_add(corner - polygon_vertex_count)
                        .ok_or_else(|| invalid(as_i64(extra_base), as_i64(corner)))?;
                    if extra >= detail_vertex_count {
                        return Err(invalid(as_i64(extra), as_i64(detail_vertex_count)));
                    }
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn read_navmesh(reader: &mut Reader<'_>, limits: &Limits) -> Result<NavMesh> {
    let serialized_size = reader.read_count(limits.max_navmesh_size, 0)?;
    let raw = reader.read_bytes(serialized_size)?;
    if raw.is_empty() {
        return Ok(NavMesh::default());
    }

    let mut nav = Reader::new(raw);
    let magic = nav.read_u32()?;
    if magic != UGC_NAVMESH_MAGIC {
        return Err(Error::new(
            ErrorCode::InvalidMagic,
            i64::from(magic),
            i64::from(UGC_NAVMESH_MAGIC),
        ));
    }
    nav.skip(3 * 4 + 2 * 4 + 2 * 4)?;
    let tile_count = nav.read_count(limits.max_navmesh_tiles, 4)?;
    let mut tiles = Vec::with_capacity(tile_count);
    for tile_index in 0..tile_count {
        let maximum = nav.remaining();
        let tile_size = nav.read_count(maximum, 0)?;
        let tile_data = nav.read_bytes(tile_size)?;
        tiles.push(read_detour_tile(tile_data, tile_index)?);
    }
    if nav.remaining() != 0 {
        return Err(Error::new(
            ErrorCode::TrailingData,
            as_i64(nav.remaining()),
            as_i64(tile_count),
        ));
    }
    Ok(NavMesh { tiles })
}

pub(crate) fn validate_file_version(file_version: i32) -> Result<()> {
    if (MIN_SUPPORTED_FILE_VERSION..=LATEST_KNOWN_FILE_VERSION).contains(&file_version) {
        return Ok(());
    }
    Err(Error::new(
        ErrorCode::UnsupportedVersion,
        i64::from(file_version),
        i64::from(LATEST_KNOWN_FILE_VERSION),
    ))
}

pub(crate) fn validate_padding(reader: &mut Reader<'_>) -> Result<()> {
    let logical_end = reader.offset();
    let padding = reader.read_remaining();
    if padding.len() >= AES_BLOCK_SIZE {
        return Err(Error::new(
            ErrorCode::TrailingData,
            as_i64(padding.len()),
            (AES_BLOCK_SIZE - 1) as i64,
        ));
    }
    if let Some((index, byte)) = padding
        .iter()
        .copied()
        .enumerate()
        .find(|(_, byte)| *byte != 0)
    {
        return Err(Error::new(
            ErrorCode::TrailingData,
            as_i64(logical_end + index),
            i64::from(byte),
        ));
    }
    Ok(())
}

/// Decrypt, authenticate and strictly parse a supported UGC `.data` source.
///
/// 如果你想知道原理或代码可以联系我主页的邮箱：[https://www.miyo.wiki](https://www.miyo.wiki)
pub fn parse(source: &[u8], limits: &Limits) -> Result<Map> {
    validate_source_size(source, limits)?;
    let DecryptedFile {
        game_mode,
        file_version,
        stored_sha1,
        plaintext,
    } = decrypt_file(source)?;
    validate_file_version(file_version)?;

    let plaintext_size = plaintext.len();
    let mut reader = Reader::new(&plaintext);
    let map_name = reader.read_fstring_units(MAX_FSTRING_UNITS)?;
    let map_size = reader.read_u8()?;
    let prefix_end = reader.offset();
    let actor_count = reader.read_count(limits.max_actors, MIN_ACTOR_SIZE)?;
    let actors_start = reader.offset();
    let mut actors = Vec::with_capacity(actor_count);
    let mut actor_offsets = Vec::with_capacity(actor_count.saturating_add(1));
    let mut actor_param_bytes = 0;
    for actor_index in 0..actor_count {
        actor_offsets.push(reader.offset());
        let actor = read_actor(
            &mut reader,
            actor_index,
            file_version,
            limits.max_params_per_actor,
        )?;
        account_actor_param_bytes(&mut actor_param_bytes, actor.params.len(), limits)?;
        actors.push(actor);
    }
    let actors_end = reader.offset();
    actor_offsets.push(actors_end);

    let sky_level_name_index = reader.read_i32()?;
    let ground_name_index = reader.read_i32()?;
    let links_start = reader.offset();
    let links = read_links(&mut reader, file_version, limits)?;
    let links_end = reader.offset();
    let navmesh = if file_version >= 7 {
        Some(read_navmesh(&mut reader, limits)?)
    } else {
        None
    };
    let logical_end = reader.offset();

    validate_padding(&mut reader)?;

    Ok(Map {
        game_mode,
        file_version,
        stored_sha1,
        plaintext_size,
        map_name,
        map_size,
        sky_level_name_index,
        ground_name_index,
        actors,
        actor_offsets,
        links,
        navmesh,
        plaintext,
        sections: Sections {
            prefix_end,
            actors_start,
            actors_end,
            links_start,
            links_end,
            logical_end,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::{Limits, account_actor_param_bytes, parse};
    use crate::binary::{ErrorCode, Writer};
    use crate::crypto::seal_file;

    fn minimal_payload(version: i32) -> Vec<u8> {
        let mut writer = Writer::new();
        writer.write_fstring("UGCMap").expect("map name");
        writer.write_u8(2).expect("map size");
        writer.write_i32(0).expect("actors");
        writer.write_i32(1).expect("sky");
        writer.write_i32(0).expect("ground");
        if version >= 5 {
            writer.write_i32(0).expect("pairs");
        }
        if version >= 6 {
            writer.write_i32(0).expect("groups");
        }
        if version >= 7 {
            writer.write_i32(0).expect("navmesh");
        }
        writer.into_inner()
    }

    #[test]
    fn parses_supported_version_layouts() {
        for version in 3..=7 {
            let sealed = seal_file(13, version, &minimal_payload(version)).expect("seal");
            let parsed = parse(&sealed, &Limits::default()).expect("parse");
            assert_eq!(parsed.file_version, version);
            assert_eq!(parsed.map_name, "UGCMap".encode_utf16().collect::<Vec<_>>());
            assert_eq!(parsed.sections.logical_end, minimal_payload(version).len());
            assert!(parsed.actors.is_empty());
        }
    }

    #[test]
    fn rejects_versions_outside_three_through_seven() {
        for version in [2, 8] {
            let sealed = seal_file(13, version, &minimal_payload(3)).expect("seal");
            let error = parse(&sealed, &Limits::default()).expect_err("version");
            assert_eq!(error.code, ErrorCode::UnsupportedVersion as u16);
        }
    }

    #[test]
    fn rejects_nonzero_or_excess_trailing_payload() {
        let mut payload = minimal_payload(7);
        payload.push(1);
        let sealed = seal_file(13, 7, &payload).expect("seal");
        assert_eq!(
            parse(&sealed, &Limits::default())
                .expect_err("nonzero padding")
                .code,
            ErrorCode::TrailingData as u16
        );

        let mut payload = minimal_payload(6);
        payload.extend_from_slice(&[0; 16]);
        let sealed = seal_file(13, 6, &payload).expect("seal");
        assert_eq!(
            parse(&sealed, &Limits::default())
                .expect_err("excess padding")
                .code,
            ErrorCode::TrailingData as u16
        );
    }

    #[test]
    fn enforces_source_and_aggregate_parameter_byte_budgets() {
        let sealed = seal_file(13, 7, &minimal_payload(7)).expect("seal");
        let mut limits = Limits::default();
        limits.max_source_bytes = sealed.len() - 1;
        assert_eq!(
            parse(&sealed, &limits).expect_err("source budget").code,
            ErrorCode::CountLimit as u16
        );

        limits.max_total_actor_param_bytes = 11;
        let mut total = 0;
        assert_eq!(
            account_actor_param_bytes(&mut total, 3, &limits)
                .expect_err("parameter budget")
                .code,
            ErrorCode::CountLimit as u16
        );
    }
}
