use std::collections::{BTreeMap, BTreeSet};

use crate::binary::{Error, ErrorCode, Result, Writer};
use crate::crypto;
use crate::map::{self, Limits, Map};

const FILE_VERSION: i32 = 7;
const PARAM_COUNT: usize = 3;
const MAX_ACTOR_COUNT: usize = i32::MAX as usize;

/// Numeric details carried in `Error.a` when writer validation fails.
#[repr(i64)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WriterFault {
    InvalidInteger = 1,
    InvalidBatchShape = 2,
    InvalidRotation = 3,
    NonFinite = 4,
    ZeroScale = 5,
    ActorCountOverflow = 6,
    DuplicateItemParams = 7,
    InvalidActorIndex = 8,
    DuplicateEdit = 9,
    ConflictingEdit = 10,
    InvalidSourceSection = 11,
    LinkToZero = 12,
    MissingLinkedActor = 13,
    SelfPair = 14,
    DuplicatePairKey = 15,
    DuplicateGroupMain = 16,
    DuplicateGroupChild = 17,
    SelfGroupChild = 18,
}

#[inline]
fn invalid(fault: WriterFault, detail: i64) -> Error {
    Error::new(ErrorCode::InvalidArgument, fault as i64, detail)
}

#[inline]
fn usize_i64(value: usize) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

#[inline]
fn checked_count(value: usize) -> Result<i32> {
    i32::try_from(value).map_err(|_| invalid(WriterFault::ActorCountOverflow, usize_i64(value)))
}

#[inline]
fn output_count(value: usize) -> Result<u32> {
    u32::try_from(value).map_err(|_| {
        Error::new(
            ErrorCode::SizeOverflow,
            usize_i64(value),
            i64::from(u32::MAX),
        )
    })
}

fn integer(value: f64, minimum: i64, maximum: i64, detail: i64) -> Result<i64> {
    if !value.is_finite()
        || value.fract() != 0.0
        || value < minimum as f64
        || value > maximum as f64
    {
        return Err(invalid(WriterFault::InvalidInteger, detail));
    }
    Ok(value as i64)
}

#[inline]
fn byte(value: f64, detail: i64) -> Result<u8> {
    Ok(integer(value, 0, i64::from(u8::MAX), detail)? as u8)
}

#[inline]
fn uint16(value: f64, detail: i64) -> Result<u16> {
    Ok(integer(value, 0, i64::from(u16::MAX), detail)? as u16)
}

#[inline]
fn int32(value: f64, detail: i64) -> Result<i32> {
    Ok(integer(value, i64::from(i32::MIN), i64::from(i32::MAX), detail)? as i32)
}

#[inline]
fn index(value: f64, length: usize, detail: i64) -> Result<usize> {
    if length == 0 {
        return Err(invalid(WriterFault::InvalidActorIndex, detail));
    }
    let maximum = i64::try_from(length - 1).unwrap_or(i64::MAX);
    let parsed = integer(value, 0, maximum, detail)?;
    usize::try_from(parsed).map_err(|_| invalid(WriterFault::InvalidActorIndex, detail))
}

fn finite3(values: &[f64; 3], detail: i64) -> Result<()> {
    if let Some(axis) = values.iter().position(|value| !value.is_finite()) {
        return Err(invalid(
            WriterFault::NonFinite,
            detail.saturating_mul(4).saturating_add(axis as i64),
        ));
    }
    Ok(())
}

fn finite_f32(value: f64, detail: i64) -> Result<f32> {
    let rounded = value as f32;
    if !value.is_finite() || !rounded.is_finite() {
        return Err(invalid(WriterFault::NonFinite, detail));
    }
    Ok(rounded)
}

#[derive(Clone, Debug, PartialEq)]
pub struct BlankOptions {
    pub game_mode: f64,
    pub map_size: f64,
    pub map_name: Vec<u16>,
    pub sky_level_name_index: f64,
    pub ground_name_index: f64,
}

impl Default for BlankOptions {
    fn default() -> Self {
        Self {
            game_mode: 13.0,
            map_size: 2.0,
            map_name: "UGCMap".encode_utf16().collect(),
            sky_level_name_index: 1.0,
            ground_name_index: 0.0,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ItemParam {
    pub item_id: f64,
    pub values: Vec<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BlockBatch {
    pub cells: Vec<u16>,
    pub colors: Vec<f32>,
    pub item_ids: Vec<u16>,
    pub rotation: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PlateBatch {
    pub positions: Vec<f32>,
    pub colors: Vec<f32>,
    pub item_ids: Vec<u16>,
    pub scale: [f64; 3],
    pub rotation: [f64; 3],
}

#[derive(Clone, Debug, PartialEq)]
pub struct BoxBatch {
    pub positions: Vec<f32>,
    pub scales: Vec<f32>,
    pub colors: Vec<f32>,
    pub item_ids: Vec<u16>,
    pub rotation: [f64; 3],
}

#[derive(Clone, Debug, PartialEq)]
pub struct OrientedBoxBatch {
    pub positions: Vec<f32>,
    pub scales: Vec<f32>,
    pub rotations: Vec<f32>,
    pub colors: Vec<f32>,
    pub item_ids: Vec<u16>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct AxisAlignedBatch {
    pub positions: Vec<f32>,
    pub scales: Vec<u8>,
    pub colors: Vec<f32>,
    pub item_ids: Vec<u16>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Batch {
    Blocks(BlockBatch),
    Plates(PlateBatch),
    Boxes(BoxBatch),
    OrientedBoxes(OrientedBoxBatch),
    AxisAligned(AxisAlignedBatch),
}

#[derive(Clone, Debug, PartialEq)]
pub enum TransformSpec {
    Compact {
        cell: [f64; 3],
        rotation_index: f64,
    },
    Free {
        location: [f64; 3],
        scale: [f64; 3],
        rotation: [f64; 3],
    },
    AxisAligned {
        location: [f64; 3],
        scale: [u8; 3],
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct ActorSpec {
    pub transform: TransformSpec,
    pub item_id: f64,
    pub actor_id: Option<f64>,
    /// Raw linear float32 RGB; `None` is undyed white `(1, 1, 1)`.
    pub color: Option<[f64; 3]>,
    /// Everything after the three dye floats.
    pub params: Option<Vec<f64>>,
    /// Complete native float32 words, mutually exclusive with dye/params.
    pub raw_param_bits: Option<Vec<u32>>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ActorEdit {
    pub index: f64,
    pub transform: Option<TransformSpec>,
    pub item_id: Option<f64>,
    pub actor_id: Option<f64>,
    pub color: Option<[f64; 3]>,
    pub params: Option<Vec<f64>>,
    pub raw_param_bits: Option<Vec<u32>>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct HeaderPatch {
    pub game_mode: Option<f64>,
    pub map_name: Option<Vec<u16>>,
    pub map_size: Option<f64>,
    pub sky_level_name_index: Option<f64>,
    pub ground_name_index: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LinkGroup {
    pub main: f64,
    pub children: Vec<f64>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Links {
    pub pairs: Vec<[f64; 2]>,
    pub groups: Vec<LinkGroup>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct EditPlan {
    pub deleted: Option<Vec<f64>>,
    pub edited: Option<Vec<ActorEdit>>,
    pub added: Option<Vec<ActorSpec>>,
    pub header: Option<HeaderPatch>,
    pub links: Option<Links>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BuildOutput {
    pub bytes: Vec<u8>,
    pub actor_count: u32,
    pub map_size: i32,
    pub game_mode: u8,
    pub file_version: i32,
    pub source_actor_count: Option<u32>,
    pub deleted_count: Option<u32>,
    pub edited_count: Option<u32>,
    pub added_count: Option<u32>,
    pub repaired_count: Option<u32>,
    pub pair_count: Option<u32>,
    pub group_count: Option<u32>,
}

impl BuildOutput {
    fn written(
        bytes: Vec<u8>,
        actor_count: usize,
        map_size: u8,
        game_mode: u8,
        file_version: i32,
    ) -> Result<Self> {
        Ok(Self {
            bytes,
            actor_count: output_count(actor_count)?,
            map_size: i32::from(map_size),
            game_mode,
            file_version,
            source_actor_count: None,
            deleted_count: None,
            edited_count: None,
            added_count: None,
            repaired_count: None,
            pair_count: None,
            group_count: None,
        })
    }
}

struct ResolvedOptions {
    game_mode: u8,
    map_size: u8,
    map_name: String,
    sky_level_name_index: i32,
    ground_name_index: i32,
}

impl ResolvedOptions {
    fn read(options: &BlankOptions) -> Result<Self> {
        Ok(Self {
            game_mode: byte(options.game_mode, 0)?,
            map_size: byte(options.map_size, 1)?,
            map_name: String::from_utf16(&options.map_name)
                .map_err(|_| Error::simple(ErrorCode::InvalidUtf16))?,
            sky_level_name_index: int32(options.sky_level_name_index, 2)?,
            ground_name_index: int32(options.ground_name_index, 3)?,
        })
    }
}

struct ParamTable<'a> {
    values: BTreeMap<u16, &'a [f64]>,
}

impl<'a> ParamTable<'a> {
    fn read(params: &'a [ItemParam]) -> Result<Self> {
        let mut values = BTreeMap::new();
        for (ordinal, entry) in params.iter().enumerate() {
            let item_id = uint16(entry.item_id, usize_i64(ordinal))?;
            if values.insert(item_id, entry.values.as_slice()).is_some() {
                return Err(invalid(
                    WriterFault::DuplicateItemParams,
                    i64::from(item_id),
                ));
            }
        }
        Ok(Self { values })
    }

    #[inline]
    fn tail(&self, item_id: u16) -> &[f64] {
        self.values.get(&item_id).copied().unwrap_or(&[])
    }
}

#[inline]
fn checked_triples(length: usize, count: usize, detail: i64) -> Result<()> {
    let expected = count
        .checked_mul(3)
        .ok_or_else(|| invalid(WriterFault::InvalidBatchShape, detail))?;
    if length != expected {
        return Err(invalid(WriterFault::InvalidBatchShape, detail));
    }
    Ok(())
}

fn write_batch_tail(
    writer: &mut Writer,
    item_id: u16,
    colors: &[f32],
    actor_index: usize,
    tail: &[f64],
) -> Result<()> {
    writer.write_u16(item_id)?;
    writer.write_i32(0)?;
    writer.write_u64(0)?;
    writer.write_i32(checked_count(PARAM_COUNT.saturating_add(tail.len()))?)?;
    for axis in 0..3 {
        let channel = colors[actor_index * 3 + axis];
        if !channel.is_finite() {
            return Err(invalid(WriterFault::NonFinite, usize_i64(actor_index)));
        }
        writer.write_f32(channel)?;
    }
    for (ordinal, value) in tail.iter().copied().enumerate() {
        writer.write_f32(finite_f32(value, usize_i64(ordinal))?)?;
    }
    Ok(())
}

fn encode_blocks(
    writer: &mut Writer,
    batch: &BlockBatch,
    params: &ParamTable<'_>,
) -> Result<usize> {
    let count = batch.item_ids.len();
    checked_triples(batch.cells.len(), count, 0)?;
    checked_triples(batch.colors.len(), count, 1)?;
    let rotation = integer(batch.rotation, 0, 3, 0)
        .map_err(|_| invalid(WriterFault::InvalidRotation, 0))? as u8;
    for actor in 0..count {
        let x = batch.cells[actor * 3];
        let y = batch.cells[actor * 3 + 1];
        let z = batch.cells[actor * 3 + 2];
        writer.write_u8(1)?;
        writer.write_u8((x >> 8) as u8)?;
        writer.write_u8((y >> 8) as u8)?;
        writer.write_u8((z >> 8) as u8)?;
        writer.write_u8(x as u8)?;
        writer.write_u8(y as u8)?;
        writer.write_u8(z as u8)?;
        writer.write_u8(rotation)?;
        let item_id = batch.item_ids[actor];
        write_batch_tail(writer, item_id, &batch.colors, actor, params.tail(item_id))?;
    }
    Ok(count)
}

fn encode_plates(
    writer: &mut Writer,
    batch: &PlateBatch,
    params: &ParamTable<'_>,
) -> Result<usize> {
    let count = batch.item_ids.len();
    checked_triples(batch.positions.len(), count, 0)?;
    checked_triples(batch.colors.len(), count, 1)?;
    finite3(&batch.scale, 0)?;
    finite3(&batch.rotation, 1)?;
    if let Some(axis) = batch.scale.iter().position(|value| *value == 0.0) {
        return Err(invalid(WriterFault::ZeroScale, axis as i64));
    }
    for actor in 0..count {
        writer.write_u8(2)?;
        for axis in 0..3 {
            let position = batch.positions[actor * 3 + axis];
            if !position.is_finite() {
                return Err(invalid(WriterFault::NonFinite, usize_i64(actor)));
            }
            writer.write_f32(position)?;
        }
        for value in batch.scale {
            writer.write_f32(value as f32)?;
        }
        for value in batch.rotation {
            writer.write_f32(value as f32)?;
        }
        let item_id = batch.item_ids[actor];
        write_batch_tail(writer, item_id, &batch.colors, actor, params.tail(item_id))?;
    }
    Ok(count)
}

fn encode_boxes(writer: &mut Writer, batch: &BoxBatch, params: &ParamTable<'_>) -> Result<usize> {
    let count = batch.item_ids.len();
    checked_triples(batch.positions.len(), count, 0)?;
    checked_triples(batch.scales.len(), count, 2)?;
    checked_triples(batch.colors.len(), count, 1)?;
    finite3(&batch.rotation, 1)?;
    for (ordinal, scale) in batch.scales.iter().copied().enumerate() {
        if !scale.is_finite() {
            return Err(invalid(WriterFault::NonFinite, usize_i64(ordinal / 3)));
        }
        if scale == 0.0 {
            return Err(invalid(WriterFault::ZeroScale, usize_i64(ordinal / 3)));
        }
    }
    for actor in 0..count {
        writer.write_u8(2)?;
        for axis in 0..3 {
            let position = batch.positions[actor * 3 + axis];
            if !position.is_finite() {
                return Err(invalid(WriterFault::NonFinite, usize_i64(actor)));
            }
            writer.write_f32(position)?;
        }
        for axis in 0..3 {
            writer.write_f32(batch.scales[actor * 3 + axis])?;
        }
        for value in batch.rotation {
            writer.write_f32(value as f32)?;
        }
        let item_id = batch.item_ids[actor];
        write_batch_tail(writer, item_id, &batch.colors, actor, params.tail(item_id))?;
    }
    Ok(count)
}

fn encode_oriented_boxes(
    writer: &mut Writer,
    batch: &OrientedBoxBatch,
    params: &ParamTable<'_>,
) -> Result<usize> {
    let count = batch.item_ids.len();
    checked_triples(batch.positions.len(), count, 0)?;
    checked_triples(batch.scales.len(), count, 2)?;
    checked_triples(batch.rotations.len(), count, 3)?;
    checked_triples(batch.colors.len(), count, 1)?;
    for actor in 0..count {
        writer.write_u8(2)?;
        for axis in 0..3 {
            let position = batch.positions[actor * 3 + axis];
            if !position.is_finite() {
                return Err(invalid(WriterFault::NonFinite, usize_i64(actor)));
            }
            writer.write_f32(position)?;
        }
        for axis in 0..3 {
            let scale = batch.scales[actor * 3 + axis];
            if !scale.is_finite() {
                return Err(invalid(WriterFault::NonFinite, usize_i64(actor)));
            }
            if scale == 0.0 {
                return Err(invalid(WriterFault::ZeroScale, usize_i64(actor)));
            }
            writer.write_f32(scale)?;
        }
        for axis in 0..3 {
            let rotation = batch.rotations[actor * 3 + axis];
            if !rotation.is_finite() {
                return Err(invalid(WriterFault::NonFinite, usize_i64(actor)));
            }
            writer.write_f32(rotation)?;
        }
        let item_id = batch.item_ids[actor];
        write_batch_tail(writer, item_id, &batch.colors, actor, params.tail(item_id))?;
    }
    Ok(count)
}

fn encode_axis_aligned(
    writer: &mut Writer,
    batch: &AxisAlignedBatch,
    params: &ParamTable<'_>,
) -> Result<usize> {
    let count = batch.item_ids.len();
    checked_triples(batch.positions.len(), count, 0)?;
    checked_triples(batch.scales.len(), count, 2)?;
    checked_triples(batch.colors.len(), count, 1)?;
    for actor in 0..count {
        writer.write_u8(3)?;
        for axis in 0..3 {
            let position = batch.positions[actor * 3 + axis];
            if !position.is_finite() {
                return Err(invalid(WriterFault::NonFinite, usize_i64(actor)));
            }
            writer.write_f32(position)?;
        }
        writer.write_bytes(&batch.scales[actor * 3..actor * 3 + 3])?;
        let item_id = batch.item_ids[actor];
        write_batch_tail(writer, item_id, &batch.colors, actor, params.tail(item_id))?;
    }
    Ok(count)
}

fn encode_batches(batches: &[Batch], params: &ParamTable<'_>) -> Result<(Vec<u8>, usize)> {
    let mut writer = Writer::new();
    let mut total = 0_usize;
    for batch in batches {
        let count = match batch {
            Batch::Blocks(batch) => encode_blocks(&mut writer, batch, params)?,
            Batch::Plates(batch) => encode_plates(&mut writer, batch, params)?,
            Batch::Boxes(batch) => encode_boxes(&mut writer, batch, params)?,
            Batch::OrientedBoxes(batch) => encode_oriented_boxes(&mut writer, batch, params)?,
            Batch::AxisAligned(batch) => encode_axis_aligned(&mut writer, batch, params)?,
        };
        total = total
            .checked_add(count)
            .ok_or_else(|| invalid(WriterFault::ActorCountOverflow, i64::MAX))?;
        checked_count(total)?;
    }
    Ok((writer.into_inner(), total))
}

fn write_transform(writer: &mut Writer, transform: &TransformSpec, detail: i64) -> Result<()> {
    match transform {
        TransformSpec::Compact {
            cell,
            rotation_index,
        } => {
            let cells = [
                uint16(cell[0], detail.saturating_mul(4))?,
                uint16(cell[1], detail.saturating_mul(4).saturating_add(1))?,
                uint16(cell[2], detail.saturating_mul(4).saturating_add(2))?,
            ];
            let rotation = integer(*rotation_index, 0, 3, detail)
                .map_err(|_| invalid(WriterFault::InvalidRotation, detail))?
                as u8;
            writer.write_u8(1)?;
            writer.write_u8((cells[0] >> 8) as u8)?;
            writer.write_u8((cells[1] >> 8) as u8)?;
            writer.write_u8((cells[2] >> 8) as u8)?;
            writer.write_u8(cells[0] as u8)?;
            writer.write_u8(cells[1] as u8)?;
            writer.write_u8(cells[2] as u8)?;
            writer.write_u8(rotation)
        }
        TransformSpec::Free {
            location,
            scale,
            rotation,
        } => {
            finite3(location, detail.saturating_mul(3))?;
            finite3(scale, detail.saturating_mul(3).saturating_add(1))?;
            finite3(rotation, detail.saturating_mul(3).saturating_add(2))?;
            writer.write_u8(2)?;
            for value in location {
                writer.write_f32(*value as f32)?;
            }
            for value in scale {
                writer.write_f32(*value as f32)?;
            }
            for value in rotation {
                writer.write_f32(*value as f32)?;
            }
            Ok(())
        }
        TransformSpec::AxisAligned { location, scale } => {
            finite3(location, detail)?;
            writer.write_u8(3)?;
            for value in location {
                writer.write_f32(*value as f32)?;
            }
            writer.write_bytes(scale)
        }
    }
}

fn write_actor_tail(
    writer: &mut Writer,
    item_id: u16,
    actor_id: i32,
    unknown_value: u64,
    params: &[f32],
) -> Result<()> {
    writer.write_u16(item_id)?;
    writer.write_i32(actor_id)?;
    writer.write_u64(unknown_value)?;
    writer.write_i32(checked_count(params.len())?)?;
    for value in params {
        writer.write_f32(*value)?;
    }
    Ok(())
}

fn dye_params(color: Option<&[f64; 3]>, tail: &[f64], detail: i64) -> Result<Vec<f32>> {
    let color = color.copied().unwrap_or([1.0; 3]);
    let mut params = Vec::with_capacity(PARAM_COUNT.saturating_add(tail.len()));
    for (axis, channel) in color.into_iter().enumerate() {
        params.push(finite_f32(
            channel,
            detail.saturating_mul(4).saturating_add(axis as i64),
        )?);
    }
    for (ordinal, value) in tail.iter().copied().enumerate() {
        params.push(finite_f32(
            value,
            detail.saturating_add(usize_i64(ordinal)),
        )?);
    }
    Ok(params)
}

fn complete_param_bits(values: &[u32]) -> Vec<f32> {
    values.iter().map(|value| f32::from_bits(*value)).collect()
}

fn actor_id(spec: &ActorSpec, detail: i64) -> Result<i32> {
    spec.actor_id
        .map(|value| int32(value, detail))
        .transpose()
        .map(|value| value.unwrap_or(0))
}

fn write_actor_spec(
    writer: &mut Writer,
    spec: &ActorSpec,
    fallback_tail: Option<&[f64]>,
    detail: i64,
) -> Result<i32> {
    let item_id = uint16(spec.item_id, detail)?;
    let actor_id = actor_id(spec, detail)?;
    let params = if let Some(raw) = spec.raw_param_bits.as_deref() {
        if spec.color.is_some() || spec.params.is_some() {
            return Err(invalid(WriterFault::ConflictingEdit, detail));
        }
        complete_param_bits(raw)
    } else {
        let tail = spec.params.as_deref().or(fallback_tail).unwrap_or(&[]);
        dye_params(spec.color.as_ref(), tail, detail)?
    };
    write_transform(writer, &spec.transform, detail)?;
    write_actor_tail(writer, item_id, actor_id, 0, &params)?;
    Ok(actor_id)
}

#[derive(Clone, Debug)]
struct NormalizedGroup {
    main: i32,
    children: Vec<i32>,
}

#[derive(Clone, Debug)]
struct NormalizedLinks {
    pairs: Vec<(i32, i32)>,
    groups: Vec<NormalizedGroup>,
}

fn normalize_links(links: &Links) -> Result<NormalizedLinks> {
    checked_count(links.pairs.len())?;
    checked_count(links.groups.len())?;
    let mut pairs = Vec::with_capacity(links.pairs.len());
    for (ordinal, pair) in links.pairs.iter().enumerate() {
        pairs.push((
            int32(pair[0], usize_i64(ordinal).saturating_mul(2))?,
            int32(
                pair[1],
                usize_i64(ordinal).saturating_mul(2).saturating_add(1),
            )?,
        ));
    }
    let mut groups = Vec::with_capacity(links.groups.len());
    for (ordinal, group) in links.groups.iter().enumerate() {
        checked_count(group.children.len())?;
        let main = int32(group.main, usize_i64(ordinal))?;
        let mut children = Vec::with_capacity(group.children.len());
        for (child_ordinal, child) in group.children.iter().copied().enumerate() {
            children.push(int32(child, usize_i64(child_ordinal))?);
        }
        groups.push(NormalizedGroup { main, children });
    }
    Ok(NormalizedLinks { pairs, groups })
}

fn validate_links(links: &NormalizedLinks, live_ids: &BTreeSet<i32>) -> Result<()> {
    let require = |id: i32| -> Result<()> {
        if id == 0 {
            return Err(invalid(WriterFault::LinkToZero, 0));
        }
        if !live_ids.contains(&id) {
            return Err(invalid(WriterFault::MissingLinkedActor, i64::from(id)));
        }
        Ok(())
    };

    let mut claimed = BTreeSet::new();
    for (main, partner) in &links.pairs {
        require(*main)?;
        require(*partner)?;
        if main == partner {
            return Err(invalid(WriterFault::SelfPair, i64::from(*main)));
        }
        if !claimed.insert(*main) {
            return Err(invalid(WriterFault::DuplicatePairKey, i64::from(*main)));
        }
    }

    let mut mains = BTreeSet::new();
    for group in &links.groups {
        require(group.main)?;
        if !mains.insert(group.main) {
            return Err(invalid(
                WriterFault::DuplicateGroupMain,
                i64::from(group.main),
            ));
        }
        let mut children = BTreeSet::new();
        for child in &group.children {
            require(*child)?;
            if *child == group.main {
                return Err(invalid(WriterFault::SelfGroupChild, i64::from(*child)));
            }
            if !children.insert(*child) {
                return Err(invalid(WriterFault::DuplicateGroupChild, i64::from(*child)));
            }
        }
    }
    Ok(())
}

fn write_links(writer: &mut Writer, links: &NormalizedLinks, file_version: i32) -> Result<()> {
    if file_version >= 5 {
        writer.write_i32(checked_count(links.pairs.len())?)?;
        for (main, partner) in &links.pairs {
            writer.write_i32(*main)?;
            writer.write_i32(*partner)?;
        }
    }
    if file_version >= 6 {
        writer.write_i32(checked_count(links.groups.len())?)?;
        for group in &links.groups {
            writer.write_i32(group.main)?;
            writer.write_i32(checked_count(group.children.len())?)?;
            for child in &group.children {
                writer.write_i32(*child)?;
            }
        }
    }
    Ok(())
}

fn seal_resolved(game_mode: u8, file_version: i32, payload: &[u8]) -> Result<Vec<u8>> {
    crypto::seal_file(game_mode, file_version, payload)
}

fn blank_payload_prefix(
    writer: &mut Writer,
    options: &ResolvedOptions,
    count: usize,
) -> Result<()> {
    writer.write_fstring(&options.map_name)?;
    writer.write_u8(options.map_size)?;
    writer.write_i32(checked_count(count)?)
}

// 如果你想知道原理或代码可以联系我主页的邮箱：[https://www.miyo.wiki](https://www.miyo.wiki)
pub fn build_blank_batches(
    batches: &[Batch],
    options: &BlankOptions,
    item_params: &[ItemParam],
) -> Result<BuildOutput> {
    let options = ResolvedOptions::read(options)?;
    let table = ParamTable::read(item_params)?;
    let (actors, count) = encode_batches(batches, &table)?;
    let mut payload = Writer::new();
    blank_payload_prefix(&mut payload, &options, count)?;
    payload.write_bytes(&actors)?;
    payload.write_i32(options.sky_level_name_index)?;
    payload.write_i32(options.ground_name_index)?;
    payload.write_i32(0)?;
    payload.write_i32(0)?;
    payload.write_i32(0)?;
    let bytes = seal_resolved(options.game_mode, FILE_VERSION, payload.as_slice())?;
    BuildOutput::written(
        bytes,
        count,
        options.map_size,
        options.game_mode,
        FILE_VERSION,
    )
}

// 如果你想知道原理或代码可以联系我主页的邮箱：[https://www.miyo.wiki](https://www.miyo.wiki)
pub fn build_blank_actors(
    actors: &[ActorSpec],
    options: &BlankOptions,
    item_params: &[ItemParam],
    links: &Links,
) -> Result<BuildOutput> {
    checked_count(actors.len())?;
    let options = ResolvedOptions::read(options)?;
    let table = ParamTable::read(item_params)?;
    let normalized_links = normalize_links(links)?;
    let mut live_ids = BTreeSet::new();
    let mut payload = Writer::new();
    blank_payload_prefix(&mut payload, &options, actors.len())?;
    for (ordinal, actor) in actors.iter().enumerate() {
        let item_id = uint16(actor.item_id, usize_i64(ordinal))?;
        let actor_id = write_actor_spec(
            &mut payload,
            actor,
            Some(table.tail(item_id)),
            usize_i64(ordinal),
        )?;
        if actor_id != 0 {
            live_ids.insert(actor_id);
        }
    }
    validate_links(&normalized_links, &live_ids)?;
    payload.write_i32(options.sky_level_name_index)?;
    payload.write_i32(options.ground_name_index)?;
    write_links(&mut payload, &normalized_links, FILE_VERSION)?;
    payload.write_i32(0)?;
    let bytes = seal_resolved(options.game_mode, FILE_VERSION, payload.as_slice())?;
    BuildOutput::written(
        bytes,
        actors.len(),
        options.map_size,
        options.game_mode,
        FILE_VERSION,
    )
}

fn source_slice<'a>(map: &'a Map, start: usize, end: usize) -> Result<&'a [u8]> {
    if start > end || end > map.plaintext.len() {
        return Err(invalid(WriterFault::InvalidSourceSection, usize_i64(start)));
    }
    Ok(&map.plaintext[start..end])
}

// 如果你想知道原理或代码可以联系我主页的邮箱：[https://www.miyo.wiki](https://www.miyo.wiki)
pub fn append(
    source: &[u8],
    batches: &[Batch],
    item_params: &[ItemParam],
    limits: &Limits,
) -> Result<BuildOutput> {
    let table = ParamTable::read(item_params)?;
    let (actors, added_count) = encode_batches(batches, &table)?;
    let map = map::parse(source, limits)?;
    if map.file_version < 6 {
        return Err(Error::new(
            ErrorCode::UnsupportedVersion,
            i64::from(map.file_version),
            6,
        ));
    }
    let source_count = map.actors.len();
    let total = source_count
        .checked_add(added_count)
        .ok_or_else(|| invalid(WriterFault::ActorCountOverflow, i64::MAX))?;
    checked_count(total)?;

    let mut payload = Writer::new();
    payload.write_bytes(source_slice(&map, 0, map.sections.prefix_end)?)?;
    payload.write_i32(checked_count(total)?)?;
    payload.write_bytes(source_slice(
        &map,
        map.sections.actors_start,
        map.sections.actors_end,
    )?)?;
    payload.write_bytes(&actors)?;
    payload.write_bytes(source_slice(
        &map,
        map.sections.actors_end,
        map.sections.logical_end,
    )?)?;
    let bytes = seal_resolved(map.game_mode, map.file_version, payload.as_slice())?;
    let mut output =
        BuildOutput::written(bytes, total, map.map_size, map.game_mode, map.file_version)?;
    output.source_actor_count = Some(output_count(source_count)?);
    Ok(output)
}

fn transform_size(mode: u8) -> Result<usize> {
    match mode {
        1 => Ok(8),
        2 => Ok(37),
        3 => Ok(16),
        _ => Err(invalid(WriterFault::InvalidSourceSection, i64::from(mode))),
    }
}

fn actor_bounds(map: &Map, actor_index: usize) -> Result<(usize, usize)> {
    let start = *map
        .actor_offsets
        .get(actor_index)
        .ok_or_else(|| invalid(WriterFault::InvalidSourceSection, usize_i64(actor_index)))?;
    let end = *map
        .actor_offsets
        .get(actor_index + 1)
        .ok_or_else(|| invalid(WriterFault::InvalidSourceSection, usize_i64(actor_index)))?;
    source_slice(map, start, end)?;
    Ok((start, end))
}

fn write_source_transform(writer: &mut Writer, map: &Map, actor_index: usize) -> Result<()> {
    let (start, record_end) = actor_bounds(map, actor_index)?;
    let size = transform_size(map.actors[actor_index].transform.mode)?;
    let end = start
        .checked_add(size)
        .ok_or_else(|| invalid(WriterFault::InvalidSourceSection, usize_i64(start)))?;
    if end > record_end {
        return Err(invalid(
            WriterFault::InvalidSourceSection,
            usize_i64(actor_index),
        ));
    }
    writer.write_bytes(source_slice(map, start, end)?)
}

#[inline]
fn repaired_params(params: &[f32]) -> Vec<f32> {
    if params.len() >= PARAM_COUNT {
        params.to_vec()
    } else {
        vec![1.0; PARAM_COUNT]
    }
}

fn edited_params(
    source: &[f32],
    edit: &ActorEdit,
    detail: i64,
) -> Result<Vec<f32>> {
    if let Some(raw) = edit.raw_param_bits.as_deref() {
        if edit.color.is_some() || edit.params.is_some() {
            return Err(invalid(WriterFault::ConflictingEdit, detail));
        }
        return Ok(complete_param_bits(raw));
    }
    if edit.color.is_none() && edit.params.is_none() {
        return Ok(source.to_vec());
    }
    let repaired = repaired_params(source);
    let tail = if let Some(values) = &edit.params {
        let mut tail = Vec::with_capacity(values.len());
        for (ordinal, value) in values.iter().copied().enumerate() {
            tail.push(finite_f32(
                value,
                detail.saturating_add(usize_i64(ordinal)),
            )?);
        }
        tail
    } else {
        repaired[PARAM_COUNT..].to_vec()
    };

    let mut params = Vec::with_capacity(PARAM_COUNT.saturating_add(tail.len()));
    if let Some(color) = edit.color.as_ref() {
        for (axis, channel) in color.iter().copied().enumerate() {
            params.push(finite_f32(
                channel,
                detail.saturating_mul(4).saturating_add(axis as i64),
            )?);
        }
    } else {
        params.extend_from_slice(&repaired[..PARAM_COUNT]);
    }
    params.extend_from_slice(&tail);
    Ok(params)
}

fn write_edited_actor(
    writer: &mut Writer,
    map: &Map,
    actor_index: usize,
    edit: &ActorEdit,
) -> Result<i32> {
    let source = &map.actors[actor_index];
    let detail = usize_i64(actor_index);
    if let Some(transform) = &edit.transform {
        write_transform(writer, transform, detail)?;
    } else {
        write_source_transform(writer, map, actor_index)?;
    }
    let item_id = edit
        .item_id
        .map(|value| uint16(value, detail))
        .transpose()?
        .unwrap_or(source.item_id);
    let actor_id = edit
        .actor_id
        .map(|value| int32(value, detail))
        .transpose()?
        .unwrap_or(source.actor_id);
    let params = edited_params(&source.params, edit, detail)?;
    write_actor_tail(writer, item_id, actor_id, source.unknown_value, &params)?;
    Ok(actor_id)
}

struct ResolvedPatch {
    game_mode: Option<u8>,
    map_name: Option<String>,
    map_size: Option<u8>,
    sky_level_name_index: Option<i32>,
    ground_name_index: Option<i32>,
}

impl ResolvedPatch {
    fn read(patch: Option<&HeaderPatch>) -> Result<Self> {
        let Some(patch) = patch else {
            return Ok(Self {
                game_mode: None,
                map_name: None,
                map_size: None,
                sky_level_name_index: None,
                ground_name_index: None,
            });
        };
        Ok(Self {
            game_mode: patch.game_mode.map(|value| byte(value, 0)).transpose()?,
            map_name: patch
                .map_name
                .as_ref()
                .map(|units| {
                    String::from_utf16(units).map_err(|_| Error::simple(ErrorCode::InvalidUtf16))
                })
                .transpose()?,
            map_size: patch.map_size.map(|value| byte(value, 1)).transpose()?,
            sky_level_name_index: patch
                .sky_level_name_index
                .map(|value| int32(value, 2))
                .transpose()?,
            ground_name_index: patch
                .ground_name_index
                .map(|value| int32(value, 3))
                .transpose()?,
        })
    }
}

fn patch_level_indices(bytes: &mut [u8], patch: &ResolvedPatch) -> Result<()> {
    if patch.sky_level_name_index.is_none() && patch.ground_name_index.is_none() {
        return Ok(());
    }
    if bytes.len() < 8 {
        return Err(invalid(
            WriterFault::InvalidSourceSection,
            usize_i64(bytes.len()),
        ));
    }
    if let Some(value) = patch.sky_level_name_index {
        bytes[..4].copy_from_slice(&value.to_le_bytes());
    }
    if let Some(value) = patch.ground_name_index {
        bytes[4..8].copy_from_slice(&value.to_le_bytes());
    }
    Ok(())
}

fn write_edit_prefix(writer: &mut Writer, map: &Map, patch: &ResolvedPatch) -> Result<()> {
    if patch.map_name.is_none() && patch.map_size.is_none() {
        return writer.write_bytes(source_slice(map, 0, map.sections.prefix_end)?);
    }
    if let Some(map_name) = patch.map_name.as_deref() {
        writer.write_fstring(map_name)?;
    } else {
        let map_name = String::from_utf16(&map.map_name)
            .map_err(|_| Error::simple(ErrorCode::InvalidUtf16))?;
        writer.write_fstring(&map_name)?;
    }
    writer.write_u8(patch.map_size.unwrap_or(map.map_size))
}

fn write_edit_suffix(
    writer: &mut Writer,
    map: &Map,
    patch: &ResolvedPatch,
    replacement_links: Option<&NormalizedLinks>,
    live_ids: &BTreeSet<i32>,
) -> Result<()> {
    if let Some(links) = replacement_links {
        validate_links(links, live_ids)?;
        let mut levels =
            source_slice(map, map.sections.actors_end, map.sections.links_start)?.to_vec();
        patch_level_indices(&mut levels, patch)?;
        writer.write_bytes(&levels)?;
        write_links(writer, links, map.file_version)?;
        return writer.write_bytes(source_slice(
            map,
            map.sections.links_end,
            map.sections.logical_end,
        )?);
    }

    let mut suffix = source_slice(map, map.sections.actors_end, map.sections.logical_end)?.to_vec();
    patch_level_indices(&mut suffix, patch)?;
    writer.write_bytes(&suffix)
}

// 如果你想知道原理或代码可以联系我主页的邮箱：[https://www.miyo.wiki](https://www.miyo.wiki)
pub fn apply_edits(source: &[u8], plan: &EditPlan, limits: &Limits) -> Result<BuildOutput> {
    let map = map::parse(source, limits)?;
    if map.file_version < 6 {
        return Err(Error::new(
            ErrorCode::UnsupportedVersion,
            i64::from(map.file_version),
            6,
        ));
    }
    let source_count = map.actors.len();
    let mut deleted = BTreeSet::new();
    for (ordinal, value) in plan
        .deleted
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .copied()
        .enumerate()
    {
        deleted.insert(index(value, source_count, usize_i64(ordinal))?);
    }
    let mut edits = BTreeMap::new();
    for (ordinal, edit) in plan.edited.as_deref().unwrap_or(&[]).iter().enumerate() {
        let actor_index = index(edit.index, source_count, usize_i64(ordinal))?;
        if deleted.contains(&actor_index) {
            return Err(invalid(
                WriterFault::ConflictingEdit,
                usize_i64(actor_index),
            ));
        }
        if edits.insert(actor_index, edit).is_some() {
            return Err(invalid(WriterFault::DuplicateEdit, usize_i64(actor_index)));
        }
    }
    let added = plan.added.as_deref().unwrap_or(&[]);
    let count = source_count
        .checked_sub(deleted.len())
        .and_then(|value| value.checked_add(added.len()))
        .ok_or_else(|| invalid(WriterFault::ActorCountOverflow, i64::MAX))?;
    if count > MAX_ACTOR_COUNT {
        return Err(invalid(WriterFault::ActorCountOverflow, usize_i64(count)));
    }

    let patch = ResolvedPatch::read(plan.header.as_ref())?;
    let replacement_links = plan.links.as_ref().map(normalize_links).transpose()?;
    let mut payload = Writer::new();
    write_edit_prefix(&mut payload, &map, &patch)?;
    payload.write_i32(checked_count(count)?)?;

    let mut live_ids = BTreeSet::new();
    let repaired_count = 0_usize;
    for actor_index in 0..source_count {
        if deleted.contains(&actor_index) {
            continue;
        }
        let actor_id = if let Some(edit) = edits.get(&actor_index) {
            write_edited_actor(&mut payload, &map, actor_index, edit)?
        } else {
            let (start, end) = actor_bounds(&map, actor_index)?;
            payload.write_bytes(source_slice(&map, start, end)?)?;
            map.actors[actor_index].actor_id
        };
        if actor_id != 0 {
            live_ids.insert(actor_id);
        }
    }
    for (ordinal, actor) in added.iter().enumerate() {
        let actor_id = write_actor_spec(&mut payload, actor, None, usize_i64(ordinal))?;
        if actor_id != 0 {
            live_ids.insert(actor_id);
        }
    }
    write_edit_suffix(
        &mut payload,
        &map,
        &patch,
        replacement_links.as_ref(),
        &live_ids,
    )?;

    let game_mode = patch.game_mode.unwrap_or(map.game_mode);
    let map_size = patch.map_size.unwrap_or(map.map_size);
    let bytes = seal_resolved(game_mode, map.file_version, payload.as_slice())?;
    let mut output = BuildOutput::written(bytes, count, map_size, game_mode, map.file_version)?;
    output.source_actor_count = Some(output_count(source_count)?);
    output.deleted_count = Some(output_count(deleted.len())?);
    output.edited_count = Some(output_count(edits.len())?);
    output.added_count = Some(output_count(added.len())?);
    output.repaired_count = Some(output_count(repaired_count)?);
    output.pair_count = Some(output_count(
        replacement_links
            .as_ref()
            .map(|links| links.pairs.len())
            .unwrap_or(map.links.pairs.len()),
    )?);
    output.group_count = Some(output_count(
        replacement_links
            .as_ref()
            .map(|links| links.groups.len())
            .unwrap_or(map.links.groups.len()),
    )?);
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::{
        ActorEdit, ActorSpec, AxisAlignedBatch, Batch, BlankOptions, BlockBatch, EditPlan,
        ItemParam, LinkGroup, Links, OrientedBoxBatch, TransformSpec, WriterFault, append,
        apply_edits, build_blank_actors, build_blank_batches, write_transform,
    };
    use crate::binary::Writer;
    use crate::map::{self, Limits};

    fn one_block() -> Batch {
        Batch::Blocks(BlockBatch {
            cells: vec![300, 4, 9],
            colors: vec![0.125, -2.5, 65_536.0],
            item_ids: vec![10],
            rotation: 2.0,
        })
    }

    fn mosa_actor(raw_param_bits: Vec<u32>) -> ActorSpec {
        ActorSpec {
            transform: TransformSpec::Compact {
                cell: [0.0, 0.0, 0.0],
                rotation_index: 0.0,
            },
            item_id: 999.0,
            actor_id: Some(7.0),
            color: None,
            params: None,
            raw_param_bits: Some(raw_param_bits),
        }
    }

    #[test]
    fn blank_batch_round_trips_all_actor_fields() {
        let built = build_blank_batches(
            &[one_block()],
            &BlankOptions::default(),
            &[ItemParam {
                item_id: 10.0,
                values: vec![5.0],
            }],
        )
        .expect("build blank batch");
        let parsed = map::parse(&built.bytes, &Limits::default()).expect("parse built map");
        assert_eq!(parsed.game_mode, 13);
        assert_eq!(parsed.file_version, 7);
        assert_eq!(
            String::from_utf16(&parsed.map_name).expect("valid map name"),
            "UGCMap"
        );
        assert_eq!(parsed.actors.len(), 1);
        assert_eq!(parsed.actors[0].item_id, 10);
        assert_eq!(parsed.actors[0].transform.mode, 1);
        assert_eq!(parsed.actors[0].params.len(), 4);
        assert_eq!(parsed.actors[0].params[3], 5.0);
    }

    #[test]
    fn actor_specs_use_white_dye_and_custom_tail() {
        let actor = ActorSpec {
            transform: TransformSpec::Free {
                location: [12.5, -600.0, 250.0],
                scale: [1.0, 0.0, 0.5],
                rotation: [0.0, 45.0, 0.0],
            },
            item_id: 7.0,
            actor_id: None,
            color: None,
            params: None,
            raw_param_bits: None,
        };
        let built = build_blank_actors(
            &[actor],
            &BlankOptions::default(),
            &[ItemParam {
                item_id: 7.0,
                values: vec![9.0],
            }],
            &Links::default(),
        )
        .expect("build blank actor");
        let parsed = map::parse(&built.bytes, &Limits::default()).expect("parse built map");
        assert_eq!(parsed.actors[0].params, vec![1.0, 1.0, 1.0, 9.0]);
        assert_eq!(parsed.actors[0].transform.scale, [1.0, 0.0, 0.5]);
    }

    #[test]
    fn oriented_box_batch_round_trips_per_actor_rotations() {
        let built = build_blank_batches(
            &[Batch::OrientedBoxes(OrientedBoxBatch {
                positions: vec![100.0, 200.0, 300.0, -50.0, 25.0, 75.0],
                scales: vec![1.0, 2.0, 3.0, 0.25, 0.5, 0.75],
                rotations: vec![10.0, 20.0, 30.0, -35.0, 80.0, -15.0],
                colors: vec![1.0, 2.0, 3.0, 250.0, 128.0, 64.0],
                item_ids: vec![7, 134],
            })],
            &BlankOptions::default(),
            &[],
        )
        .expect("build oriented boxes");
        let parsed = map::parse(&built.bytes, &Limits::default()).expect("parse built map");

        assert_eq!(parsed.actors.len(), 2);
        assert_eq!(parsed.actors[0].transform.mode, 2);
        assert_eq!(parsed.actors[0].transform.location, [100.0, 200.0, 300.0]);
        assert_eq!(parsed.actors[0].transform.scale, [1.0, 2.0, 3.0]);
        assert_eq!(parsed.actors[0].transform.rotation, [10.0, 20.0, 30.0]);
        assert_eq!(parsed.actors[1].transform.rotation, [-35.0, 80.0, -15.0]);
    }

    #[test]
    fn axis_aligned_transform_is_exactly_sixteen_bytes() {
        let mut writer = Writer::new();
        write_transform(
            &mut writer,
            &TransformSpec::AxisAligned {
                location: [12.5, -20.25, 300.75],
                scale: [2, 7, 255],
            },
            0,
        )
        .expect("write axis-aligned transform");
        writer.write_u16(0xbeef).expect("write following field");

        let bytes = writer.into_inner();
        assert_eq!(bytes.len(), 18);
        assert_eq!(bytes[0], 3);
        assert_eq!(f32::from_le_bytes(bytes[1..5].try_into().unwrap()), 12.5);
        assert_eq!(f32::from_le_bytes(bytes[5..9].try_into().unwrap()), -20.25);
        assert_eq!(f32::from_le_bytes(bytes[9..13].try_into().unwrap()), 300.75);
        assert_eq!(&bytes[13..16], &[2, 7, 255]);
        assert_eq!(&bytes[16..], &0xbeefu16.to_le_bytes());
    }

    #[test]
    fn axis_aligned_actor_round_trips_without_rotation() {
        let built = build_blank_actors(
            &[ActorSpec {
                transform: TransformSpec::AxisAligned {
                    location: [12.5, -20.25, 300.75],
                    scale: [2, 7, 255],
                },
                item_id: 63.0,
                actor_id: Some(40.0),
                color: None,
                params: None,
                raw_param_bits: None,
            }],
            &BlankOptions::default(),
            &[],
            &Links::default(),
        )
        .expect("build axis-aligned actor");
        let parsed = map::parse(&built.bytes, &Limits::default()).expect("parse built map");
        let transform = &parsed.actors[0].transform;
        assert_eq!(transform.mode, 3);
        assert_eq!(transform.location, [12.5, -20.25, 300.75]);
        assert_eq!(transform.scale, [2.0, 7.0, 255.0]);
        assert_eq!(transform.rotation, [0.0, 0.0, 0.0]);
    }

    #[test]
    fn axis_aligned_batch_round_trips_integer_scales_without_rotation() {
        let built = build_blank_batches(
            &[Batch::AxisAligned(AxisAlignedBatch {
                positions: vec![100.0, 200.0, 300.0, -50.0, 25.0, 75.0],
                scales: vec![1, 2, 3, 4, 5, 255],
                colors: vec![1.0, 2.0, 3.0, 250.0, 128.0, 64.0],
                item_ids: vec![63, 5],
            })],
            &BlankOptions::default(),
            &[],
        )
        .expect("build axis-aligned boxes");
        let parsed = map::parse(&built.bytes, &Limits::default()).expect("parse built map");

        assert_eq!(parsed.actors.len(), 2);
        assert_eq!(parsed.actors[0].transform.mode, 3);
        assert_eq!(parsed.actors[0].transform.location, [100.0, 200.0, 300.0]);
        assert_eq!(parsed.actors[0].transform.scale, [1.0, 2.0, 3.0]);
        assert_eq!(parsed.actors[0].transform.rotation, [0.0, 0.0, 0.0]);
        assert_eq!(parsed.actors[1].transform.scale, [4.0, 5.0, 255.0]);
    }

    #[test]
    fn malformed_batch_has_a_stable_numeric_fault() {
        let error = build_blank_batches(
            &[Batch::Blocks(BlockBatch {
                cells: vec![1, 2],
                colors: vec![],
                item_ids: vec![1],
                rotation: 0.0,
            })],
            &BlankOptions::default(),
            &[],
        )
        .expect_err("shape must fail");
        assert_eq!(error.a, WriterFault::InvalidBatchShape as i64);
    }

    #[test]
    fn empty_append_and_edit_are_byte_exact() {
        let source =
            build_blank_batches(&[one_block()], &BlankOptions::default(), &[]).expect("source");
        let appended = append(&source.bytes, &[], &[], &Limits::default()).expect("append");
        assert_eq!(appended.bytes, source.bytes);
        let edited = apply_edits(&source.bytes, &EditPlan::default(), &Limits::default())
            .expect("empty edit");
        assert_eq!(edited.bytes, source.bytes);
        assert_eq!(edited.repaired_count, Some(0));
    }

    #[test]
    fn raw_float_words_round_trip_when_building_and_editing() {
        let initial = vec![0xffff_ffff, 0x7f80_0001, 0x8000_0000, 0xff80_0000];
        let source = build_blank_actors(
            &[mosa_actor(initial.clone())],
            &BlankOptions::default(),
            &[],
            &Links::default(),
        )
        .expect("raw source");
        let parsed = map::parse(&source.bytes, &Limits::default()).expect("parse raw source");
        assert_eq!(
            parsed.actors[0]
                .params
                .iter()
                .map(|value| value.to_bits())
                .collect::<Vec<_>>(),
            initial
        );

        let replacement = vec![0x0000_0000, 0x8000_0000, 0x7fc0_1234, 0xffff_ffff];
        let edited = apply_edits(
            &source.bytes,
            &EditPlan {
                edited: Some(vec![ActorEdit {
                    index: 0.0,
                    transform: None,
                    item_id: None,
                    actor_id: None,
                    color: None,
                    params: None,
                    raw_param_bits: Some(replacement.clone()),
                }]),
                ..EditPlan::default()
            },
            &Limits::default(),
        )
        .expect("replace raw words");
        let parsed = map::parse(&edited.bytes, &Limits::default()).expect("parse raw edit");
        assert_eq!(
            parsed.actors[0]
                .params
                .iter()
                .map(|value| value.to_bits())
                .collect::<Vec<_>>(),
            replacement
        );
    }

    #[test]
    fn short_mosa_params_survive_unrelated_saves_without_repair() {
        let words = vec![0xffff_ffff];
        let source = build_blank_actors(
            &[mosa_actor(words.clone())],
            &BlankOptions::default(),
            &[],
            &Links::default(),
        )
        .expect("short MOSA source");

        let untouched = apply_edits(&source.bytes, &EditPlan::default(), &Limits::default())
            .expect("unrelated save");
        assert_eq!(untouched.bytes, source.bytes);
        assert_eq!(untouched.repaired_count, Some(0));

        let transformed = apply_edits(
            &source.bytes,
            &EditPlan {
                edited: Some(vec![ActorEdit {
                    index: 0.0,
                    transform: Some(TransformSpec::Compact {
                        cell: [1.0, 2.0, 3.0],
                        rotation_index: 1.0,
                    }),
                    item_id: None,
                    actor_id: None,
                    color: None,
                    params: None,
                    raw_param_bits: None,
                }]),
                ..EditPlan::default()
            },
            &Limits::default(),
        )
        .expect("transform short MOSA actor");
        let parsed = map::parse(&transformed.bytes, &Limits::default()).expect("parse transform");
        assert_eq!(
            parsed.actors[0]
                .params
                .iter()
                .map(|value| value.to_bits())
                .collect::<Vec<_>>(),
            words
        );
        assert_eq!(transformed.repaired_count, Some(0));
    }

    #[test]
    fn edit_repaints_and_keeps_custom_tail() {
        let source = build_blank_batches(
            &[one_block()],
            &BlankOptions::default(),
            &[ItemParam {
                item_id: 10.0,
                values: vec![5.0],
            }],
        )
        .expect("source");
        let edited = apply_edits(
            &source.bytes,
            &EditPlan {
                edited: Some(vec![ActorEdit {
                    index: 0.0,
                    transform: None,
                    item_id: None,
                    actor_id: None,
                    color: Some([-2.5, 0.125, 65_536.0]),
                    params: None,
                    raw_param_bits: None,
                }]),
                ..EditPlan::default()
            },
            &Limits::default(),
        )
        .expect("edit");
        let parsed = map::parse(&edited.bytes, &Limits::default()).expect("parse edit");
        assert_eq!(parsed.actors[0].params.len(), 4);
        assert_eq!(parsed.actors[0].params, [-2.5, 0.125, 65_536.0, 5.0]);
    }

    #[test]
    fn actor_specs_keep_linear_float32_dye_without_byte_quantization() {
        let mut actor = mosa_actor(Vec::new());
        actor.item_id = 1.0;
        actor.raw_param_bits = None;
        actor.color = Some([-0.0, 0.1, 1.0e20]);
        let output = build_blank_actors(
            &[actor],
            &BlankOptions::default(),
            &[],
            &Links::default(),
        )
        .expect("linear dye");
        let parsed = map::parse(&output.bytes, &Limits::default()).expect("parse dye");
        let words = parsed.actors[0]
            .params
            .iter()
            .map(|value| value.to_bits())
            .collect::<Vec<_>>();
        assert_eq!(
            words,
            [-0.0_f32, 0.1_f32, 1.0e20_f32].map(f32::to_bits)
        );
    }

    #[test]
    fn rejects_nonfinite_or_overflowing_new_dye() {
        for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, f64::MAX, -f64::MAX] {
            let mut actor = mosa_actor(Vec::new());
            actor.item_id = 1.0;
            actor.raw_param_bits = None;
            actor.color = Some([value, 1.0, 1.0]);
            let error = build_blank_actors(
                &[actor],
                &BlankOptions::default(),
                &[],
                &Links::default(),
            )
            .expect_err("invalid dye");
            assert_eq!(error.a, WriterFault::NonFinite as i64);
        }
        for value in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut batch = one_block();
            let Batch::Blocks(blocks) = &mut batch else {
                unreachable!()
            };
            blocks.colors[0] = value;
            let error = build_blank_batches(&[batch], &BlankOptions::default(), &[])
                .expect_err("invalid batch dye");
            assert_eq!(error.a, WriterFault::NonFinite as i64);
        }
    }

    #[test]
    fn unrelated_saves_and_moves_preserve_every_native_parameter_word() {
        for words in [
            vec![0x8000_0000],
            vec![0x3eaa_aaab, 0x4b80_0001, 0x8000_0000, 0x7fc0_1234, 0xff80_0000],
        ] {
            let mut actor = mosa_actor(words.clone());
            actor.item_id = 1.0;
            let source = build_blank_actors(
                &[actor],
                &BlankOptions::default(),
                &[],
                &Links::default(),
            )
            .expect("native source");
            let untouched = apply_edits(&source.bytes, &EditPlan::default(), &Limits::default())
                .expect("unrelated save");
            assert_eq!(untouched.bytes, source.bytes);
            let moved = apply_edits(
                &source.bytes,
                &EditPlan {
                    edited: Some(vec![ActorEdit {
                        index: 0.0,
                        transform: Some(TransformSpec::Compact {
                            cell: [7.0, 8.0, 9.0],
                            rotation_index: 2.0,
                        }),
                        item_id: None,
                        actor_id: None,
                        color: None,
                        params: None,
                        raw_param_bits: None,
                    }]),
                    ..EditPlan::default()
                },
                &Limits::default(),
            )
            .expect("move without repaint");
            let parsed = map::parse(&moved.bytes, &Limits::default()).expect("parse moved");
            assert_eq!(
                parsed.actors[0].params.iter().map(|value| value.to_bits()).collect::<Vec<_>>(),
                words
            );
            assert_eq!(moved.repaired_count, Some(0));
        }
    }

    #[test]
    fn repaint_changes_only_dye_words_and_keeps_unusual_tail_bits() {
        let tail = [0x8000_0000, 0x7fc0_1234, 0xff80_0000];
        let mut actor = mosa_actor(
            [vec![1.0_f32.to_bits(); 3], tail.to_vec()].concat(),
        );
        actor.item_id = 1.0;
        let source = build_blank_actors(
            &[actor],
            &BlankOptions::default(),
            &[],
            &Links::default(),
        )
        .expect("source");
        let output = apply_edits(
            &source.bytes,
            &EditPlan {
                edited: Some(vec![ActorEdit {
                    index: 0.0,
                    transform: None,
                    item_id: None,
                    actor_id: None,
                    color: Some([-2.25, 0.1, 1.0e6]),
                    params: None,
                    raw_param_bits: None,
                }]),
                ..EditPlan::default()
            },
            &Limits::default(),
        )
        .expect("repaint");
        let parsed = map::parse(&output.bytes, &Limits::default()).expect("parse repaint");
        assert_eq!(&parsed.actors[0].params[..3], &[-2.25_f32, 0.1_f32, 1.0e6_f32]);
        assert_eq!(
            parsed.actors[0].params[3..].iter().map(|value| value.to_bits()).collect::<Vec<_>>(),
            tail
        );
    }

    #[test]
    fn links_must_name_live_nonzero_actor_ids() {
        let actors = [ActorSpec {
            transform: TransformSpec::Compact {
                cell: [0.0, 0.0, 0.0],
                rotation_index: 0.0,
            },
            item_id: 1.0,
            actor_id: Some(10.0),
            color: None,
            params: None,
            raw_param_bits: None,
        }];
        let error = build_blank_actors(
            &actors,
            &BlankOptions::default(),
            &[],
            &Links {
                pairs: vec![[10.0, 11.0]],
                groups: vec![LinkGroup {
                    main: 10.0,
                    children: vec![],
                }],
            },
        )
        .expect_err("missing partner");
        assert_eq!(error.a, WriterFault::MissingLinkedActor as i64);
        assert_eq!(error.b, 11);
    }
}
