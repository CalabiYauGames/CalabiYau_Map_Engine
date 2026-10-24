use crate::archive_envelope::{self, ArchiveKind};
use crate::binary::{Error, ErrorCode, Reader, Result, Writer};
use crate::map::{Group as MapGroup, Limits, Links as MapLinks};
use crate::scene::{Bounds, CompileOutput, CustomParamValues};
use crate::writer::{
    self, ActorEdit, ActorSpec, AxisAlignedBatch, Batch, BlankOptions, BlockBatch, BoxBatch,
    BuildOutput, EditPlan, HeaderPatch, ItemParam, LinkGroup, Links, OrientedBoxBatch, PlateBatch,
    TransformSpec,
};

const MAGIC: &[u8; 4] = b"UGCW";
const VERSION: u16 = 4;
const HEADER_SIZE: usize = 12;
const COMPILE_REQUEST: u8 = 0x01;
const BLANK_BATCH_REQUEST: u8 = 0x02;
const BLANK_ACTORS_REQUEST: u8 = 0x03;
const APPEND_REQUEST: u8 = 0x04;
const EDIT_REQUEST: u8 = 0x05;
const SEAL_ARCHIVE_REQUEST: u8 = 0x06;
const OPEN_ARCHIVE_REQUEST: u8 = 0x07;
const COMPILE_RESPONSE: u8 = 0x81;
const BUILD_RESPONSE: u8 = 0x82;
const BLOB_RESPONSE: u8 = 0x83;
const ERROR_RESPONSE: u8 = 0xff;
const MAX_PROTOCOL_ENTRIES: usize = 1_000_000;
const MAX_ACTOR_SPECS: usize = 2_000_000;
const MAX_ACTOR_EDITS: usize = 2_000_000;
const MAX_PROTOCOL_VALUES: usize = MAX_ACTOR_SPECS * 3;
const MAX_BATCHES: usize = 1_024;
const MAX_STRING_UNITS: usize = 1_000_000;
const MAX_REQUEST_PAYLOAD_BYTES: usize = 768 * 1024 * 1024;

#[repr(u16)]
#[derive(Clone, Copy)]
enum BoundaryCode {
    InvalidFrame = 1,
    UnsupportedProtocol = 2,
    UnsupportedOperation = 3,
    InvalidSource = 4,
    UnsupportedFile = 5,
    Integrity = 6,
    Limit = 7,
    InvalidPayload = 8,
    InvalidBuild = 9,
    Internal = 10,
}

#[derive(Clone, Copy)]
struct BoundaryError {
    code: BoundaryCode,
    a: i64,
    b: i64,
}

impl BoundaryError {
    const fn new(code: BoundaryCode, a: i64, b: i64) -> Self {
        Self { code, a, b }
    }

    const fn simple(code: BoundaryCode) -> Self {
        Self::new(code, 0, 0)
    }
}

#[inline]
fn as_i64(value: usize) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

fn map_binary_error(error: Error, build: bool) -> BoundaryError {
    let code = match error.code {
        x if x == ErrorCode::UnsupportedVersion as u16 => BoundaryCode::UnsupportedFile,
        x if x == ErrorCode::AuthenticationFailed as u16 => BoundaryCode::Integrity,
        x if x == ErrorCode::CountLimit as u16 || x == ErrorCode::FStringLimit as u16 => {
            BoundaryCode::Limit
        }
        x if x == ErrorCode::AllocationFailed as u16 || x == ErrorCode::SizeOverflow as u16 => {
            BoundaryCode::Internal
        }
        x if build && x == ErrorCode::InvalidArgument as u16 => BoundaryCode::InvalidBuild,
        _ if build => BoundaryCode::InvalidSource,
        _ => BoundaryCode::InvalidSource,
    };
    BoundaryError::new(code, error.a, error.b)
}

fn decode_error(error: Error, build: bool) -> BoundaryError {
    let code = if build {
        BoundaryCode::InvalidBuild
    } else {
        BoundaryCode::InvalidPayload
    };
    BoundaryError::new(code, i64::from(error.code), error.a)
}

fn frame_writer(kind: u8, payload_capacity: usize) -> core::result::Result<Writer, BoundaryError> {
    let mut output = Writer::with_capacity(HEADER_SIZE.saturating_add(payload_capacity));
    output
        .write_bytes(MAGIC)
        .and_then(|_| output.write_u16(VERSION))
        .and_then(|_| output.write_u8(kind))
        .and_then(|_| output.write_u8(0))
        .and_then(|_| output.write_u32(0))
        .map_err(|error| map_binary_error(error, false))?;
    Ok(output)
}

fn finish_frame(output: Writer) -> core::result::Result<Vec<u8>, BoundaryError> {
    let mut bytes = output.into_inner();
    let payload_length = bytes.len().saturating_sub(HEADER_SIZE);
    let payload_length = u32::try_from(payload_length)
        .map_err(|_| BoundaryError::new(BoundaryCode::Internal, as_i64(payload_length), 0))?;
    bytes[8..12].copy_from_slice(&payload_length.to_le_bytes());
    Ok(bytes)
}

fn error_frame(error: BoundaryError) -> Vec<u8> {
    let Ok(mut output) = frame_writer(ERROR_RESPONSE, 18) else {
        return Vec::new();
    };
    if output
        .write_u16(error.code as u16)
        .and_then(|_| output.write_i64(error.a))
        .and_then(|_| output.write_i64(error.b))
        .is_err()
    {
        return Vec::new();
    }
    finish_frame(output).unwrap_or_default()
}

fn limited_count(reader: &mut Reader<'_>, maximum: usize, item_size: usize) -> Result<usize> {
    let raw = reader.read_u32()?;
    let count =
        usize::try_from(raw).map_err(|_| Error::new(ErrorCode::SizeOverflow, i64::from(raw), 0))?;
    if count > maximum {
        return Err(Error::new(
            ErrorCode::CountLimit,
            as_i64(count),
            as_i64(maximum),
        ));
    }
    if item_size != 0 && count > reader.remaining() / item_size {
        return Err(Error::new(
            ErrorCode::ImpossibleCount,
            as_i64(count),
            as_i64(reader.remaining()),
        ));
    }
    Ok(count)
}

fn reserved_vec<T>(count: usize) -> Result<Vec<T>> {
    let mut values = Vec::new();
    values.try_reserve_exact(count).map_err(|_| {
        Error::new(
            ErrorCode::AllocationFailed,
            as_i64(count),
            as_i64(core::mem::size_of::<T>()),
        )
    })?;
    Ok(values)
}

fn read_blob<'a>(reader: &mut Reader<'a>, maximum: usize) -> Result<&'a [u8]> {
    let raw = reader.read_u32()?;
    let length =
        usize::try_from(raw).map_err(|_| Error::new(ErrorCode::SizeOverflow, i64::from(raw), 0))?;
    if length > maximum {
        return Err(Error::new(
            ErrorCode::CountLimit,
            as_i64(length),
            as_i64(maximum),
        ));
    }
    reader.read_bytes(length)
}

fn read_u8_array(reader: &mut Reader<'_>) -> Result<Vec<u8>> {
    let count = limited_count(reader, MAX_PROTOCOL_VALUES, 1)?;
    let source = reader.read_bytes(count)?;
    let mut values = reserved_vec(count)?;
    values.extend_from_slice(source);
    Ok(values)
}

fn read_u16_array(reader: &mut Reader<'_>) -> Result<Vec<u16>> {
    let count = limited_count(reader, MAX_PROTOCOL_VALUES, 2)?;
    let mut values = reserved_vec(count)?;
    for _ in 0..count {
        values.push(reader.read_u16()?);
    }
    Ok(values)
}

fn read_f32_array(reader: &mut Reader<'_>) -> Result<Vec<f32>> {
    let count = limited_count(reader, MAX_PROTOCOL_VALUES, 4)?;
    let mut values = reserved_vec(count)?;
    for _ in 0..count {
        values.push(reader.read_f32()?);
    }
    Ok(values)
}

fn read_f64_list(reader: &mut Reader<'_>) -> Result<Vec<f64>> {
    let count = limited_count(reader, MAX_PROTOCOL_ENTRIES, 8)?;
    let mut values = reserved_vec(count)?;
    for _ in 0..count {
        values.push(reader.read_f64()?);
    }
    Ok(values)
}

fn read_u32_list(reader: &mut Reader<'_>) -> Result<Vec<u32>> {
    let count = limited_count(reader, MAX_PROTOCOL_ENTRIES, 4)?;
    let mut values = reserved_vec(count)?;
    for _ in 0..count {
        values.push(reader.read_u32()?);
    }
    Ok(values)
}

fn read_f64_3(reader: &mut Reader<'_>) -> Result<[f64; 3]> {
    Ok([reader.read_f64()?, reader.read_f64()?, reader.read_f64()?])
}

fn read_f32_3(reader: &mut Reader<'_>) -> Result<[f64; 3]> {
    Ok([
        f64::from(reader.read_f32()?),
        f64::from(reader.read_f32()?),
        f64::from(reader.read_f32()?),
    ])
}

fn read_options(reader: &mut Reader<'_>) -> Result<BlankOptions> {
    Ok(BlankOptions {
        game_mode: reader.read_f64()?,
        map_size: reader.read_f64()?,
        map_name: reader.read_utf16_units(MAX_STRING_UNITS)?,
        sky_level_name_index: reader.read_f64()?,
        ground_name_index: reader.read_f64()?,
    })
}

fn read_batches(reader: &mut Reader<'_>) -> Result<Vec<Batch>> {
    // Even an empty block batch needs its kind, three array lengths and a
    // rotation. This check prevents a tiny malformed frame from preallocating
    // a million large enum values before its first field is decoded.
    let count = limited_count(reader, MAX_BATCHES, 17)?;
    let mut batches = reserved_vec(count)?;
    for _ in 0..count {
        batches.push(match reader.read_u8()? {
            1 => Batch::Blocks(BlockBatch {
                cells: read_u16_array(reader)?,
                colors: read_f32_array(reader)?,
                item_ids: read_u16_array(reader)?,
                rotation: reader.read_f64()?,
            }),
            2 => Batch::Plates(PlateBatch {
                positions: read_f32_array(reader)?,
                colors: read_f32_array(reader)?,
                item_ids: read_u16_array(reader)?,
                scale: read_f64_3(reader)?,
                rotation: read_f64_3(reader)?,
            }),
            3 => Batch::Boxes(BoxBatch {
                positions: read_f32_array(reader)?,
                scales: read_f32_array(reader)?,
                colors: read_f32_array(reader)?,
                item_ids: read_u16_array(reader)?,
                rotation: read_f64_3(reader)?,
            }),
            4 => Batch::OrientedBoxes(OrientedBoxBatch {
                positions: read_f32_array(reader)?,
                scales: read_f32_array(reader)?,
                rotations: read_f32_array(reader)?,
                colors: read_f32_array(reader)?,
                item_ids: read_u16_array(reader)?,
            }),
            5 => Batch::AxisAligned(AxisAlignedBatch {
                positions: read_f32_array(reader)?,
                scales: read_u8_array(reader)?,
                colors: read_f32_array(reader)?,
                item_ids: read_u16_array(reader)?,
            }),
            kind => {
                return Err(Error::new(
                    ErrorCode::UnsupportedOperation,
                    i64::from(kind),
                    0,
                ));
            }
        });
    }
    Ok(batches)
}

fn read_item_params(reader: &mut Reader<'_>) -> Result<Vec<ItemParam>> {
    let count = limited_count(reader, MAX_PROTOCOL_ENTRIES, 12)?;
    let mut entries = reserved_vec(count)?;
    for _ in 0..count {
        entries.push(ItemParam {
            item_id: reader.read_f64()?,
            values: read_f64_list(reader)?,
        });
    }
    Ok(entries)
}

fn read_transform(reader: &mut Reader<'_>) -> Result<TransformSpec> {
    match reader.read_u8()? {
        1 => Ok(TransformSpec::Compact {
            cell: read_f64_3(reader)?,
            rotation_index: reader.read_f64()?,
        }),
        2 => Ok(TransformSpec::Free {
            location: read_f64_3(reader)?,
            scale: read_f64_3(reader)?,
            rotation: read_f64_3(reader)?,
        }),
        3 => Ok(TransformSpec::AxisAligned {
            location: read_f32_3(reader)?,
            scale: [reader.read_u8()?, reader.read_u8()?, reader.read_u8()?],
        }),
        mode => Err(Error::new(
            ErrorCode::UnsupportedOperation,
            i64::from(mode),
            0,
        )),
    }
}

fn read_actor(reader: &mut Reader<'_>) -> Result<ActorSpec> {
    let transform = read_transform(reader)?;
    let item_id = reader.read_f64()?;
    let mask = reader.read_u8()?;
    if mask & !0x0f != 0 {
        return Err(Error::new(
            ErrorCode::InvalidArgument,
            i64::from(mask),
            0x0f,
        ));
    }
    Ok(ActorSpec {
        transform,
        item_id,
        actor_id: if mask & 1 != 0 {
            Some(reader.read_f64()?)
        } else {
            None
        },
        color: if mask & 2 != 0 {
            Some(read_f64_3(reader)?)
        } else {
            None
        },
        params: if mask & 4 != 0 {
            Some(read_f64_list(reader)?)
        } else {
            None
        },
        raw_param_bits: if mask & 8 != 0 {
            Some(read_u32_list(reader)?)
        } else {
            None
        },
    })
}

fn read_actors(reader: &mut Reader<'_>) -> Result<Vec<ActorSpec>> {
    // Axis-aligned transform (16), item ID (8), and option mask (1).
    let count = limited_count(reader, MAX_ACTOR_SPECS, 25)?;
    let mut actors = reserved_vec(count)?;
    for _ in 0..count {
        actors.push(read_actor(reader)?);
    }
    Ok(actors)
}

fn read_links(reader: &mut Reader<'_>) -> Result<Links> {
    let pair_count = limited_count(reader, MAX_PROTOCOL_ENTRIES, 16)?;
    let mut pairs = reserved_vec(pair_count)?;
    for _ in 0..pair_count {
        pairs.push([reader.read_f64()?, reader.read_f64()?]);
    }
    let group_count = limited_count(reader, MAX_PROTOCOL_ENTRIES, 12)?;
    let mut groups = reserved_vec(group_count)?;
    for _ in 0..group_count {
        groups.push(LinkGroup {
            main: reader.read_f64()?,
            children: read_f64_list(reader)?,
        });
    }
    Ok(Links { pairs, groups })
}

fn read_actor_edits(reader: &mut Reader<'_>) -> Result<Vec<ActorEdit>> {
    let count = limited_count(reader, MAX_ACTOR_EDITS, 9)?;
    let mut edits = reserved_vec(count)?;
    for _ in 0..count {
        let index = reader.read_f64()?;
        let mask = reader.read_u8()?;
        if mask & !0x3f != 0 {
            return Err(Error::new(
                ErrorCode::InvalidArgument,
                i64::from(mask),
                0x3f,
            ));
        }
        edits.push(ActorEdit {
            index,
            transform: if mask & 1 != 0 {
                Some(read_transform(reader)?)
            } else {
                None
            },
            item_id: if mask & 2 != 0 {
                Some(reader.read_f64()?)
            } else {
                None
            },
            actor_id: if mask & 4 != 0 {
                Some(reader.read_f64()?)
            } else {
                None
            },
            color: if mask & 8 != 0 {
                Some(read_f64_3(reader)?)
            } else {
                None
            },
            params: if mask & 16 != 0 {
                Some(read_f64_list(reader)?)
            } else {
                None
            },
            raw_param_bits: if mask & 32 != 0 {
                Some(read_u32_list(reader)?)
            } else {
                None
            },
        });
    }
    Ok(edits)
}

fn read_header_patch(reader: &mut Reader<'_>) -> Result<HeaderPatch> {
    let mask = reader.read_u8()?;
    if mask & !0x1f != 0 {
        return Err(Error::new(
            ErrorCode::InvalidArgument,
            i64::from(mask),
            0x1f,
        ));
    }
    Ok(HeaderPatch {
        game_mode: if mask & 1 != 0 {
            Some(reader.read_f64()?)
        } else {
            None
        },
        map_name: if mask & 2 != 0 {
            Some(reader.read_utf16_units(MAX_STRING_UNITS)?)
        } else {
            None
        },
        map_size: if mask & 4 != 0 {
            Some(reader.read_f64()?)
        } else {
            None
        },
        sky_level_name_index: if mask & 8 != 0 {
            Some(reader.read_f64()?)
        } else {
            None
        },
        ground_name_index: if mask & 16 != 0 {
            Some(reader.read_f64()?)
        } else {
            None
        },
    })
}

fn read_edit_plan(reader: &mut Reader<'_>) -> Result<EditPlan> {
    let mask = reader.read_u8()?;
    if mask & !0x1f != 0 {
        return Err(Error::new(
            ErrorCode::InvalidArgument,
            i64::from(mask),
            0x1f,
        ));
    }
    Ok(EditPlan {
        deleted: if mask & 1 != 0 {
            Some(read_f64_list(reader)?)
        } else {
            None
        },
        edited: if mask & 2 != 0 {
            Some(read_actor_edits(reader)?)
        } else {
            None
        },
        added: if mask & 4 != 0 {
            Some(read_actors(reader)?)
        } else {
            None
        },
        header: if mask & 8 != 0 {
            Some(read_header_patch(reader)?)
        } else {
            None
        },
        links: if mask & 16 != 0 {
            Some(read_links(reader)?)
        } else {
            None
        },
    })
}

fn finish(reader: &Reader<'_>) -> Result<()> {
    if reader.remaining() == 0 {
        Ok(())
    } else {
        Err(Error::new(
            ErrorCode::TrailingData,
            as_i64(reader.remaining()),
            0,
        ))
    }
}

fn write_blob(writer: &mut Writer, value: &[u8]) -> Result<()> {
    let length = u32::try_from(value.len()).map_err(|_| {
        Error::new(
            ErrorCode::SizeOverflow,
            as_i64(value.len()),
            i64::from(u32::MAX),
        )
    })?;
    writer.write_u32(length)?;
    writer.write_bytes(value)
}

fn write_utf16(writer: &mut Writer, value: &[u16]) -> Result<()> {
    writer.write_utf16_units(value)
}

fn write_bounds(writer: &mut Writer, bounds: Bounds) -> Result<()> {
    for value in bounds.min.into_iter().chain(bounds.max) {
        writer.write_f64(value)?;
    }
    Ok(())
}

fn write_map_links(writer: &mut Writer, links: &MapLinks) -> Result<()> {
    writer.write_u32(
        u32::try_from(links.pairs.len())
            .map_err(|_| Error::new(ErrorCode::SizeOverflow, as_i64(links.pairs.len()), 0))?,
    )?;
    for (first, second) in &links.pairs {
        writer.write_i32(*first)?;
        writer.write_i32(*second)?;
    }
    writer.write_u32(
        u32::try_from(links.groups.len())
            .map_err(|_| Error::new(ErrorCode::SizeOverflow, as_i64(links.groups.len()), 0))?,
    )?;
    for MapGroup { main, children } in &links.groups {
        writer.write_i32(*main)?;
        writer.write_u32(
            u32::try_from(children.len())
                .map_err(|_| Error::new(ErrorCode::SizeOverflow, as_i64(children.len()), 0))?,
        )?;
        for child in children {
            writer.write_i32(*child)?;
        }
    }
    Ok(())
}

fn compile_response(output: CompileOutput) -> core::result::Result<Vec<u8>, BoundaryError> {
    let capacity = output
        .actors
        .len()
        .saturating_add(output.nav.len())
        .saturating_add(512);
    let mut response = frame_writer(COMPILE_RESPONSE, capacity)?;
    let result: Result<()> = (|| {
        response.write_u8(output.game_mode)?;
        response.write_i32(output.file_version)?;
        response.write_u8(output.map_size)?;
        response.write_u32(output.actor_count)?;
        response.write_u32(output.distinct_item_id_count)?;
        response.write_u32(output.tile_count)?;
        response.write_u32(output.triangle_count)?;
        response.write_i32(output.sky_level_name_index)?;
        response.write_i32(output.ground_name_index)?;
        response.write_bytes(&output.source_sha256)?;
        response.write_bytes(&output.scene_key)?;
        response.write_bytes(&output.actor_sha)?;
        response.write_bytes(&output.nav_sha)?;
        write_utf16(&mut response, &output.map_name)?;
        write_bounds(&mut response, output.origin_bounds)?;
        write_bounds(&mut response, output.actor_bounds)?;
        write_bounds(&mut response, output.scene_bounds)?;
        match output.nav_bounds {
            Some(bounds) => {
                response.write_u8(1)?;
                write_bounds(&mut response, bounds)?;
            }
            None => response.write_u8(0)?,
        }
        write_map_links(&mut response, &output.links)?;
        response.write_u32(u32::try_from(output.custom_params.len()).map_err(|_| {
            Error::new(
                ErrorCode::SizeOverflow,
                as_i64(output.custom_params.len()),
                0,
            )
        })?)?;
        for (index, values) in &output.custom_params {
            response.write_u32(*index)?;
            response.write_u8(match values {
                CustomParamValues::Floats(_) => 0,
                CustomParamValues::FloatBits(_) => 1,
            })?;
            let value_count = match values {
                CustomParamValues::Floats(values) => values.len(),
                CustomParamValues::FloatBits(values) => values.len(),
            };
            response.write_u32(
                u32::try_from(value_count)
                    .map_err(|_| Error::new(ErrorCode::SizeOverflow, as_i64(value_count), 0))?,
            )?;
            match values {
                CustomParamValues::Floats(values) => {
                    for value in values {
                        response.write_f32(*value)?;
                    }
                }
                CustomParamValues::FloatBits(values) => {
                    for value in values {
                        response.write_u32(*value)?;
                    }
                }
            }
        }
        write_blob(&mut response, &output.actors)?;
        write_blob(&mut response, &output.nav)?;
        Ok(())
    })();
    result.map_err(|error| map_binary_error(error, false))?;
    finish_frame(response)
}

fn optional_count(value: Option<u32>) -> Result<i32> {
    match value {
        Some(value) => i32::try_from(value).map_err(|_| {
            Error::new(
                ErrorCode::SizeOverflow,
                i64::from(value),
                i64::from(i32::MAX),
            )
        }),
        None => Ok(-1),
    }
}

fn build_response(output: BuildOutput) -> core::result::Result<Vec<u8>, BoundaryError> {
    let mut response = frame_writer(BUILD_RESPONSE, output.bytes.len().saturating_add(64))?;
    let result: Result<()> = (|| {
        response.write_u32(output.actor_count)?;
        response.write_i32(output.map_size)?;
        response.write_u8(output.game_mode)?;
        response.write_i32(output.file_version)?;
        response.write_i32(optional_count(output.source_actor_count)?)?;
        response.write_i32(optional_count(output.deleted_count)?)?;
        response.write_i32(optional_count(output.edited_count)?)?;
        response.write_i32(optional_count(output.added_count)?)?;
        response.write_i32(optional_count(output.repaired_count)?)?;
        response.write_i32(optional_count(output.pair_count)?)?;
        response.write_i32(optional_count(output.group_count)?)?;
        write_blob(&mut response, &output.bytes)?;
        Ok(())
    })();
    result.map_err(|error| map_binary_error(error, true))?;
    finish_frame(response)
}

fn blob_response(bytes: &[u8]) -> core::result::Result<Vec<u8>, BoundaryError> {
    let mut response = frame_writer(BLOB_RESPONSE, bytes.len().saturating_add(4))?;
    write_blob(&mut response, bytes).map_err(|error| map_binary_error(error, false))?;
    finish_frame(response)
}

fn read_archive_request<'a>(
    reader: &mut Reader<'a>,
) -> core::result::Result<(ArchiveKind, &'a [u8]), BoundaryError> {
    let kind = ArchiveKind::read(
        reader
            .read_u8()
            .map_err(|error| decode_error(error, false))?,
    )
    .map_err(|error| decode_error(error, false))?;
    let bytes =
        read_blob(reader, kind.max_file_bytes()).map_err(|error| decode_error(error, false))?;
    finish(reader).map_err(|error| decode_error(error, false))?;
    Ok((kind, bytes))
}

fn dispatch(kind: u8, payload: &[u8]) -> core::result::Result<Vec<u8>, BoundaryError> {
    let mut reader = Reader::new(payload);
    let limits = Limits::default();
    match kind {
        COMPILE_REQUEST => {
            reader
                .read_utf16_units(MAX_STRING_UNITS)
                .map_err(|error| decode_error(error, false))?;
            let source = read_blob(&mut reader, limits.max_source_bytes)
                .map_err(|error| decode_error(error, false))?;
            finish(&reader).map_err(|error| decode_error(error, false))?;
            let output = crate::scene::compile(source, &limits)
                .map_err(|error| map_binary_error(error, false))?;
            compile_response(output)
        }
        BLANK_BATCH_REQUEST => {
            let options = read_options(&mut reader).map_err(|error| decode_error(error, true))?;
            let batches = read_batches(&mut reader).map_err(|error| decode_error(error, true))?;
            let params =
                read_item_params(&mut reader).map_err(|error| decode_error(error, true))?;
            finish(&reader).map_err(|error| decode_error(error, true))?;
            let output = writer::build_blank_batches(&batches, &options, &params)
                .map_err(|error| map_binary_error(error, true))?;
            build_response(output)
        }
        BLANK_ACTORS_REQUEST => {
            let options = read_options(&mut reader).map_err(|error| decode_error(error, true))?;
            let actors = read_actors(&mut reader).map_err(|error| decode_error(error, true))?;
            let params =
                read_item_params(&mut reader).map_err(|error| decode_error(error, true))?;
            let links = read_links(&mut reader).map_err(|error| decode_error(error, true))?;
            finish(&reader).map_err(|error| decode_error(error, true))?;
            let output = writer::build_blank_actors(&actors, &options, &params, &links)
                .map_err(|error| map_binary_error(error, true))?;
            build_response(output)
        }
        APPEND_REQUEST => {
            let source = read_blob(&mut reader, limits.max_source_bytes)
                .map_err(|error| decode_error(error, true))?;
            let batches = read_batches(&mut reader).map_err(|error| decode_error(error, true))?;
            let params =
                read_item_params(&mut reader).map_err(|error| decode_error(error, true))?;
            finish(&reader).map_err(|error| decode_error(error, true))?;
            let output = writer::append(source, &batches, &params, &limits)
                .map_err(|error| map_binary_error(error, true))?;
            build_response(output)
        }
        EDIT_REQUEST => {
            let source = read_blob(&mut reader, limits.max_source_bytes)
                .map_err(|error| decode_error(error, true))?;
            let plan = read_edit_plan(&mut reader).map_err(|error| decode_error(error, true))?;
            finish(&reader).map_err(|error| decode_error(error, true))?;
            let output = writer::apply_edits(source, &plan, &limits)
                .map_err(|error| map_binary_error(error, true))?;
            build_response(output)
        }
        SEAL_ARCHIVE_REQUEST => {
            let (kind, zip) = read_archive_request(&mut reader)?;
            let output = archive_envelope::seal_archive(kind, zip)
                .map_err(|error| map_binary_error(error, false))?;
            blob_response(&output)
        }
        OPEN_ARCHIVE_REQUEST => {
            let (kind, envelope) = read_archive_request(&mut reader)?;
            let output = archive_envelope::open_archive(kind, envelope)
                .map_err(|error| map_binary_error(error, false))?;
            blob_response(&output)
        }
        _ => Err(BoundaryError::new(
            BoundaryCode::UnsupportedOperation,
            i64::from(kind),
            0,
        )),
    }
}

fn process(input: &[u8]) -> core::result::Result<Vec<u8>, BoundaryError> {
    if input.len() < HEADER_SIZE {
        return Err(BoundaryError::new(
            BoundaryCode::InvalidFrame,
            as_i64(input.len()),
            HEADER_SIZE as i64,
        ));
    }
    let mut reader = Reader::new(input);
    let magic = reader
        .read_bytes(4)
        .map_err(|_| BoundaryError::simple(BoundaryCode::InvalidFrame))?;
    if magic != MAGIC {
        return Err(BoundaryError::simple(BoundaryCode::InvalidFrame));
    }
    let version = reader
        .read_u16()
        .map_err(|_| BoundaryError::simple(BoundaryCode::InvalidFrame))?;
    if version != VERSION {
        return Err(BoundaryError::new(
            BoundaryCode::UnsupportedProtocol,
            i64::from(version),
            i64::from(VERSION),
        ));
    }
    let kind = reader
        .read_u8()
        .map_err(|_| BoundaryError::simple(BoundaryCode::InvalidFrame))?;
    let flags = reader
        .read_u8()
        .map_err(|_| BoundaryError::simple(BoundaryCode::InvalidFrame))?;
    if flags != 0 {
        return Err(BoundaryError::new(
            BoundaryCode::InvalidFrame,
            i64::from(flags),
            0,
        ));
    }
    let payload_length = reader
        .read_u32()
        .map_err(|_| BoundaryError::simple(BoundaryCode::InvalidFrame))?;
    let payload_length = usize::try_from(payload_length)
        .map_err(|_| BoundaryError::simple(BoundaryCode::InvalidFrame))?;
    if payload_length > MAX_REQUEST_PAYLOAD_BYTES {
        return Err(BoundaryError::new(
            BoundaryCode::Limit,
            as_i64(payload_length),
            as_i64(MAX_REQUEST_PAYLOAD_BYTES),
        ));
    }
    if payload_length != reader.remaining() {
        return Err(BoundaryError::new(
            BoundaryCode::InvalidFrame,
            as_i64(payload_length),
            as_i64(reader.remaining()),
        ));
    }
    let payload = reader
        .read_bytes(payload_length)
        .map_err(|_| BoundaryError::simple(BoundaryCode::InvalidFrame))?;
    dispatch(kind, payload)
}

pub fn run(input: &[u8]) -> Vec<u8> {
    process(input).unwrap_or_else(error_frame)
}

#[cfg(test)]
mod tests {
    use super::{
        ERROR_RESPONSE, HEADER_SIZE, MAGIC, MAX_ACTOR_EDITS, MAX_ACTOR_SPECS, VERSION,
        read_actor_edits, read_actors, run,
    };
    use crate::binary::{ErrorCode, Reader};

    fn kind(frame: &[u8]) -> u8 {
        assert!(frame.len() >= HEADER_SIZE);
        frame[6]
    }

    #[test]
    fn malformed_frames_return_numeric_errors() {
        assert_eq!(kind(&run(b"bad")), ERROR_RESPONSE);

        let mut frame = Vec::from(MAGIC.as_slice());
        frame.extend_from_slice(&VERSION.to_le_bytes());
        frame.extend_from_slice(&[0x77, 0]);
        frame.extend_from_slice(&0_u32.to_le_bytes());
        assert_eq!(kind(&run(&frame)), ERROR_RESPONSE);
    }

    #[test]
    fn actor_and_edit_protocol_counts_reject_two_million_and_one() {
        let actor_count = u32::try_from(MAX_ACTOR_SPECS + 1).expect("actor count");
        let actor_bytes = actor_count.to_le_bytes();
        assert_eq!(
            read_actors(&mut Reader::new(&actor_bytes))
                .expect_err("actor limit")
                .code,
            ErrorCode::CountLimit as u16
        );

        let edit_count = u32::try_from(MAX_ACTOR_EDITS + 1).expect("edit count");
        let edit_bytes = edit_count.to_le_bytes();
        assert_eq!(
            read_actor_edits(&mut Reader::new(&edit_bytes))
                .expect_err("edit limit")
                .code,
            ErrorCode::CountLimit as u16
        );
    }
}
