use crate::binary::{Error, ErrorCode, Reader, Result, Writer};
use crate::crypto::{decrypt_file, seal_file};

const INNER_MAGIC: &[u8; 8] = b"CYARCH\0\0";
const INNER_VERSION: u8 = 1;
const INNER_HEADER_SIZE: usize = 16;
const DATA_HEADER_SIZE: usize = 1 + 4 + 20;
const AES_BLOCK_SIZE: usize = 16;
const ZIP_LOCAL_PREFIX: &[u8; 4] = b"PK\x03\x04";

pub const MAX_CUGC_FILE_BYTES: usize = 512 * 1024 * 1024;
pub const MAX_UGCP_FILE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum ArchiveKind {
    Cugc = 1,
    Ugcp = 2,
}

impl ArchiveKind {
    pub fn read(value: u8) -> Result<Self> {
        match value {
            1 => Ok(Self::Cugc),
            2 => Ok(Self::Ugcp),
            _ => Err(Error::new(ErrorCode::InvalidArgument, i64::from(value), 0)),
        }
    }

    pub const fn max_file_bytes(self) -> usize {
        match self {
            Self::Cugc => MAX_CUGC_FILE_BYTES,
            Self::Ugcp => MAX_UGCP_FILE_BYTES,
        }
    }

    const fn header_game_mode(self) -> u8 {
        match self {
            Self::Cugc => b'C',
            Self::Ugcp => b'U',
        }
    }

    const fn header_file_version(self) -> i32 {
        match self {
            Self::Cugc => i32::from_le_bytes(*b"UGC1"),
            Self::Ugcp => i32::from_le_bytes(*b"GCP1"),
        }
    }
}

#[inline]
fn as_i64(value: usize) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

fn encrypted_size(payload_size: usize) -> Result<usize> {
    let framed = INNER_HEADER_SIZE
        .checked_add(payload_size)
        .ok_or_else(|| Error::new(ErrorCode::SizeOverflow, as_i64(payload_size), 0))?;
    let padding = (AES_BLOCK_SIZE - (framed % AES_BLOCK_SIZE)) % AES_BLOCK_SIZE;
    DATA_HEADER_SIZE
        .checked_add(framed)
        .and_then(|size| size.checked_add(padding))
        .ok_or_else(|| Error::new(ErrorCode::SizeOverflow, as_i64(payload_size), 0))
}

fn require_zip(bytes: &[u8]) -> Result<()> {
    if bytes.len() < ZIP_LOCAL_PREFIX.len() || &bytes[..ZIP_LOCAL_PREFIX.len()] != ZIP_LOCAL_PREFIX
    {
        return Err(Error::new(
            ErrorCode::InvalidMagic,
            as_i64(bytes.len()),
            i64::from(u32::from_le_bytes(*ZIP_LOCAL_PREFIX)),
        ));
    }
    Ok(())
}

/// Seal one CUGC/UGCP ZIP inside the exact native `.data` AES envelope.
pub fn seal_archive(kind: ArchiveKind, zip: &[u8]) -> Result<Vec<u8>> {
    require_zip(zip)?;
    let output_size = encrypted_size(zip.len())?;
    if output_size > kind.max_file_bytes() {
        return Err(Error::new(
            ErrorCode::CountLimit,
            as_i64(output_size),
            as_i64(kind.max_file_bytes()),
        ));
    }
    let zip_length = u32::try_from(zip.len()).map_err(|_| {
        Error::new(
            ErrorCode::CountLimit,
            as_i64(zip.len()),
            i64::from(u32::MAX),
        )
    })?;

    let mut framed = Writer::with_capacity(INNER_HEADER_SIZE.saturating_add(zip.len()));
    framed.write_bytes(INNER_MAGIC)?;
    framed.write_u8(INNER_VERSION)?;
    framed.write_u8(kind as u8)?;
    framed.write_u16(0)?;
    framed.write_u32(zip_length)?;
    framed.write_bytes(zip)?;
    seal_file(
        kind.header_game_mode(),
        kind.header_file_version(),
        &framed.into_inner(),
    )
}

/// Open only the expected project archive kind and return the exact ZIP bytes.
pub fn open_archive(kind: ArchiveKind, envelope: &[u8]) -> Result<Vec<u8>> {
    if envelope.len() > kind.max_file_bytes() {
        return Err(Error::new(
            ErrorCode::CountLimit,
            as_i64(envelope.len()),
            as_i64(kind.max_file_bytes()),
        ));
    }
    let opened = decrypt_file(envelope)?;
    if opened.game_mode != kind.header_game_mode()
        || opened.file_version != kind.header_file_version()
    {
        return Err(Error::new(
            ErrorCode::InvalidMagic,
            i64::from(opened.game_mode),
            i64::from(opened.file_version),
        ));
    }

    let mut reader = Reader::new(&opened.plaintext);
    if reader.read_bytes(INNER_MAGIC.len())? != INNER_MAGIC {
        return Err(Error::simple(ErrorCode::InvalidMagic));
    }
    let version = reader.read_u8()?;
    if version != INNER_VERSION {
        return Err(Error::new(
            ErrorCode::UnsupportedVersion,
            i64::from(version),
            i64::from(INNER_VERSION),
        ));
    }
    let actual_kind = ArchiveKind::read(reader.read_u8()?)?;
    if actual_kind != kind {
        return Err(Error::new(
            ErrorCode::InvalidMagic,
            i64::from(actual_kind as u8),
            i64::from(kind as u8),
        ));
    }
    let flags = reader.read_u16()?;
    if flags != 0 {
        return Err(Error::new(ErrorCode::InvalidArgument, i64::from(flags), 0));
    }
    let zip_length =
        usize::try_from(reader.read_u32()?).map_err(|_| Error::simple(ErrorCode::SizeOverflow))?;
    if zip_length > reader.remaining() {
        return Err(Error::new(
            ErrorCode::Truncated,
            as_i64(reader.remaining()),
            as_i64(zip_length),
        ));
    }
    let zip = reader.read_bytes(zip_length)?.to_vec();
    let padding = reader.read_remaining();
    if padding.len() >= AES_BLOCK_SIZE || padding.iter().any(|byte| *byte != 0) {
        return Err(Error::new(
            ErrorCode::TrailingData,
            as_i64(padding.len()),
            AES_BLOCK_SIZE as i64,
        ));
    }
    require_zip(&zip)?;
    Ok(zip)
}

#[cfg(test)]
mod tests {
    use super::{ArchiveKind, open_archive, seal_archive};
    use crate::binary::ErrorCode;

    fn zip(extra: usize) -> Vec<u8> {
        let mut bytes = b"PK\x03\x04archive".to_vec();
        bytes.extend(core::iter::repeat_n(0x5a, extra));
        bytes
    }

    #[test]
    fn round_trip_restores_exact_zip_length_across_padding_boundaries() {
        for extra in [0, 1, 15, 16, 17, 31] {
            for kind in [ArchiveKind::Cugc, ArchiveKind::Ugcp] {
                let source = zip(extra);
                let sealed = seal_archive(kind, &source).expect("seal archive");
                assert_ne!(&sealed[..2], b"PK");
                assert_eq!(open_archive(kind, &sealed), Ok(source));
            }
        }
    }

    #[test]
    fn kind_mismatch_and_ciphertext_tampering_are_rejected() {
        let sealed = seal_archive(ArchiveKind::Cugc, &zip(3)).expect("seal archive");
        assert!(open_archive(ArchiveKind::Ugcp, &sealed).is_err());

        let mut tampered = sealed;
        let last = tampered.len() - 1;
        tampered[last] ^= 1;
        assert_eq!(
            open_archive(ArchiveKind::Cugc, &tampered)
                .expect_err("tampering")
                .code,
            ErrorCode::AuthenticationFailed as u16,
        );
    }

    #[test]
    fn non_zip_payload_is_rejected_before_encryption() {
        assert_eq!(
            seal_archive(ArchiveKind::Cugc, b"not a zip")
                .expect_err("zip magic")
                .code,
            ErrorCode::InvalidMagic as u16,
        );
    }
}
