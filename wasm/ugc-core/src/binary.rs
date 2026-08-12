use core::str;

pub type Result<T> = core::result::Result<T, Error>;

#[repr(u16)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ErrorCode {
    Truncated = 1,
    SizeOverflow = 2,
    NegativeCount = 3,
    CountLimit = 4,
    ImpossibleCount = 5,
    InvalidFStringLength = 6,
    FStringLimit = 7,
    UnterminatedFString = 8,
    InvalidUtf8 = 9,
    InvalidUtf16 = 10,
    InvalidKeyLength = 11,
    UnalignedCiphertext = 12,
    FileTooSmall = 13,
    AuthenticationFailed = 14,
    InvalidArgument = 15,
    UnsupportedVersion = 16,
    TrailingData = 17,
    InvalidMagic = 18,
    UnsupportedOperation = 19,
    AllocationFailed = 20,
}

/// Compact, stable error information for the WASM boundary.
#[repr(C)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Error {
    pub code: u16,
    pub a: i64,
    pub b: i64,
}

impl Error {
    #[inline]
    pub const fn new(code: ErrorCode, a: i64, b: i64) -> Self {
        Self {
            code: code as u16,
            a,
            b,
        }
    }

    #[inline]
    pub const fn simple(code: ErrorCode) -> Self {
        Self::new(code, 0, 0)
    }
}

#[inline]
fn usize_as_i64(value: usize) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

pub struct Reader<'a> {
    data: &'a [u8],
    offset: usize,
}

impl<'a> Reader<'a> {
    #[inline]
    pub const fn new(data: &'a [u8]) -> Self {
        Self { data, offset: 0 }
    }

    #[inline]
    pub const fn offset(&self) -> usize {
        self.offset
    }

    #[inline]
    pub const fn remaining(&self) -> usize {
        self.data.len() - self.offset
    }

    #[inline]
    fn require(&self, size: usize) -> Result<usize> {
        let end = self.offset.checked_add(size).ok_or_else(|| {
            Error::new(
                ErrorCode::SizeOverflow,
                usize_as_i64(self.offset),
                usize_as_i64(size),
            )
        })?;
        if end > self.data.len() {
            return Err(Error::new(
                ErrorCode::Truncated,
                usize_as_i64(size),
                usize_as_i64(self.remaining()),
            ));
        }
        Ok(end)
    }

    #[inline]
    pub fn read_bytes(&mut self, size: usize) -> Result<&'a [u8]> {
        let start = self.offset;
        let end = self.require(size)?;
        self.offset = end;
        Ok(&self.data[start..end])
    }

    #[inline]
    pub fn read_remaining(&mut self) -> &'a [u8] {
        let start = self.offset;
        self.offset = self.data.len();
        &self.data[start..]
    }

    #[inline]
    pub fn skip(&mut self, size: usize) -> Result<()> {
        self.offset = self.require(size)?;
        Ok(())
    }

    #[inline]
    pub fn read_u8(&mut self) -> Result<u8> {
        Ok(self.read_bytes(1)?[0])
    }

    #[inline]
    pub fn read_u16(&mut self) -> Result<u16> {
        let bytes = self.read_bytes(2)?;
        Ok(u16::from_le_bytes([bytes[0], bytes[1]]))
    }

    #[inline]
    pub fn read_u32(&mut self) -> Result<u32> {
        let bytes = self.read_bytes(4)?;
        Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    #[inline]
    pub fn read_i32(&mut self) -> Result<i32> {
        let bytes = self.read_bytes(4)?;
        Ok(i32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    #[inline]
    pub fn read_u64(&mut self) -> Result<u64> {
        let bytes = self.read_bytes(8)?;
        Ok(u64::from_le_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]))
    }

    #[inline]
    pub fn read_f32(&mut self) -> Result<f32> {
        Ok(f32::from_bits(self.read_u32()?))
    }

    #[inline]
    pub fn read_f64(&mut self) -> Result<f64> {
        Ok(f64::from_bits(self.read_u64()?))
    }

    /// Reads a signed Unreal-style count and validates both policy and bounds.
    pub fn read_count(&mut self, maximum: usize, minimum_item_size: usize) -> Result<usize> {
        let count = self.read_i32()?;
        if count < 0 {
            return Err(Error::new(ErrorCode::NegativeCount, i64::from(count), 0));
        }
        let count = usize::try_from(count)
            .map_err(|_| Error::new(ErrorCode::SizeOverflow, i64::from(count), 0))?;
        if count > maximum {
            return Err(Error::new(
                ErrorCode::CountLimit,
                usize_as_i64(count),
                usize_as_i64(maximum),
            ));
        }
        if minimum_item_size != 0 && count > self.remaining() / minimum_item_size {
            return Err(Error::new(
                ErrorCode::ImpossibleCount,
                usize_as_i64(count),
                usize_as_i64(self.remaining()),
            ));
        }
        Ok(count)
    }

    /// Reads an Unreal `FString`, returning UTF-16 code units without exposing a
    /// high-level object model at the WASM boundary.
    pub fn read_fstring_units(&mut self, max_units: usize) -> Result<Vec<u16>> {
        let serialized_length = self.read_i32()?;
        if serialized_length == 0 {
            return Ok(Vec::new());
        }
        if serialized_length == i32::MIN {
            return Err(Error::new(
                ErrorCode::InvalidFStringLength,
                i64::from(serialized_length),
                0,
            ));
        }
        let unit_count = usize::try_from(serialized_length.unsigned_abs())
            .map_err(|_| Error::new(ErrorCode::SizeOverflow, i64::from(serialized_length), 0))?;
        if unit_count == 0 {
            return Err(Error::new(
                ErrorCode::InvalidFStringLength,
                i64::from(serialized_length),
                0,
            ));
        }
        if unit_count > max_units {
            return Err(Error::new(
                ErrorCode::FStringLimit,
                usize_as_i64(unit_count),
                usize_as_i64(max_units),
            ));
        }

        if serialized_length > 0 {
            let raw = self.read_bytes(unit_count)?;
            if raw.last().copied() != Some(0) {
                return Err(Error::simple(ErrorCode::UnterminatedFString));
            }
            let text = str::from_utf8(&raw[..raw.len() - 1])
                .map_err(|_| Error::simple(ErrorCode::InvalidUtf8))?;
            return Ok(text.encode_utf16().collect());
        }

        let byte_count = unit_count
            .checked_mul(2)
            .ok_or_else(|| Error::new(ErrorCode::SizeOverflow, usize_as_i64(unit_count), 2))?;
        let raw = self.read_bytes(byte_count)?;
        let mut units = Vec::with_capacity(unit_count.saturating_sub(1));
        for chunk in raw.chunks_exact(2) {
            units.push(u16::from_le_bytes([chunk[0], chunk[1]]));
        }
        if units.pop() != Some(0) {
            return Err(Error::simple(ErrorCode::UnterminatedFString));
        }
        if char::decode_utf16(units.iter().copied()).any(|item| item.is_err()) {
            return Err(Error::simple(ErrorCode::InvalidUtf16));
        }
        Ok(units)
    }

    /// Reads the flat protocol string format: `u32 unit_count + UTF-16LE`.
    pub fn read_utf16_units(&mut self, max_units: usize) -> Result<Vec<u16>> {
        let unit_count_u32 = self.read_u32()?;
        let unit_count = usize::try_from(unit_count_u32)
            .map_err(|_| Error::new(ErrorCode::SizeOverflow, i64::from(unit_count_u32), 0))?;
        if unit_count > max_units {
            return Err(Error::new(
                ErrorCode::FStringLimit,
                usize_as_i64(unit_count),
                usize_as_i64(max_units),
            ));
        }
        let byte_count = unit_count
            .checked_mul(2)
            .ok_or_else(|| Error::new(ErrorCode::SizeOverflow, usize_as_i64(unit_count), 2))?;
        let raw = self.read_bytes(byte_count)?;
        let mut units = Vec::with_capacity(unit_count);
        for chunk in raw.chunks_exact(2) {
            units.push(u16::from_le_bytes([chunk[0], chunk[1]]));
        }
        if char::decode_utf16(units.iter().copied()).any(|item| item.is_err()) {
            return Err(Error::simple(ErrorCode::InvalidUtf16));
        }
        Ok(units)
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Writer {
    data: Vec<u8>,
}

impl Writer {
    #[inline]
    pub const fn new() -> Self {
        Self { data: Vec::new() }
    }

    #[inline]
    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            data: Vec::with_capacity(capacity),
        }
    }

    #[inline]
    pub fn as_slice(&self) -> &[u8] {
        &self.data
    }

    #[inline]
    pub fn into_inner(self) -> Vec<u8> {
        self.data
    }

    #[inline]
    pub fn write_bytes(&mut self, value: &[u8]) -> Result<()> {
        self.data.len().checked_add(value.len()).ok_or_else(|| {
            Error::new(
                ErrorCode::SizeOverflow,
                usize_as_i64(self.data.len()),
                usize_as_i64(value.len()),
            )
        })?;
        self.data.extend_from_slice(value);
        Ok(())
    }

    #[inline]
    pub fn write_u8(&mut self, value: u8) -> Result<()> {
        self.write_bytes(&[value])
    }

    #[inline]
    pub fn write_u16(&mut self, value: u16) -> Result<()> {
        self.write_bytes(&value.to_le_bytes())
    }

    #[inline]
    pub fn write_u32(&mut self, value: u32) -> Result<()> {
        self.write_bytes(&value.to_le_bytes())
    }

    #[inline]
    pub fn write_i32(&mut self, value: i32) -> Result<()> {
        self.write_bytes(&value.to_le_bytes())
    }

    #[inline]
    pub fn write_u64(&mut self, value: u64) -> Result<()> {
        self.write_bytes(&value.to_le_bytes())
    }

    #[inline]
    pub fn write_i64(&mut self, value: i64) -> Result<()> {
        self.write_bytes(&value.to_le_bytes())
    }

    #[inline]
    pub fn write_f32(&mut self, value: f32) -> Result<()> {
        self.write_u32(value.to_bits())
    }

    #[inline]
    pub fn write_f64(&mut self, value: f64) -> Result<()> {
        self.write_u64(value.to_bits())
    }

    /// Writes an Unreal UTF-16 `FString`; the signed length includes its NUL.
    pub fn write_fstring_units(&mut self, units: &[u16]) -> Result<()> {
        if char::decode_utf16(units.iter().copied()).any(|item| item.is_err()) {
            return Err(Error::simple(ErrorCode::InvalidUtf16));
        }
        let serialized_units = units
            .len()
            .checked_add(1)
            .ok_or_else(|| Error::new(ErrorCode::SizeOverflow, usize_as_i64(units.len()), 1))?;
        let serialized_length = i32::try_from(serialized_units).map_err(|_| {
            Error::new(
                ErrorCode::SizeOverflow,
                usize_as_i64(serialized_units),
                i64::from(i32::MAX),
            )
        })?;
        self.write_i32(-serialized_length)?;
        for unit in units {
            self.write_u16(*unit)?;
        }
        self.write_u16(0)
    }

    /// Matches the TypeScript writer: printable ASCII uses ANSI, all other
    /// values use Unreal's UTF-16 representation.
    pub fn write_fstring(&mut self, value: &str) -> Result<()> {
        if value.bytes().all(|byte| (0x20..=0x7e).contains(&byte)) {
            let serialized_length = value
                .len()
                .checked_add(1)
                .ok_or_else(|| Error::new(ErrorCode::SizeOverflow, usize_as_i64(value.len()), 1))?;
            let serialized_length = i32::try_from(serialized_length).map_err(|_| {
                Error::new(
                    ErrorCode::SizeOverflow,
                    usize_as_i64(serialized_length),
                    i64::from(i32::MAX),
                )
            })?;
            self.write_i32(serialized_length)?;
            self.write_bytes(value.as_bytes())?;
            return self.write_u8(0);
        }
        let units: Vec<u16> = value.encode_utf16().collect();
        self.write_fstring_units(&units)
    }

    /// Writes the flat protocol string format: `u32 unit_count + UTF-16LE`.
    pub fn write_utf16_units(&mut self, units: &[u16]) -> Result<()> {
        if char::decode_utf16(units.iter().copied()).any(|item| item.is_err()) {
            return Err(Error::simple(ErrorCode::InvalidUtf16));
        }
        let count = u32::try_from(units.len()).map_err(|_| {
            Error::new(
                ErrorCode::SizeOverflow,
                usize_as_i64(units.len()),
                i64::from(u32::MAX),
            )
        })?;
        self.write_u32(count)?;
        for unit in units {
            self.write_u16(*unit)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{ErrorCode, Reader, Writer};

    #[test]
    fn little_endian_round_trip() {
        let mut writer = Writer::new();
        writer.write_u16(0x1234).expect("u16");
        writer.write_i32(-12345).expect("i32");
        writer.write_u64(0x0102_0304_0506_0708).expect("u64");
        writer.write_f32(1.25).expect("f32");

        let bytes = writer.into_inner();
        let mut reader = Reader::new(&bytes);
        assert_eq!(reader.read_u16(), Ok(0x1234));
        assert_eq!(reader.read_i32(), Ok(-12345));
        assert_eq!(reader.read_u64(), Ok(0x0102_0304_0506_0708));
        assert_eq!(reader.read_f32(), Ok(1.25));
        assert_eq!(reader.remaining(), 0);
    }

    #[test]
    fn fstring_round_trip_matches_both_encodings() {
        for value in ["Map 01", "卡拉彼丘"] {
            let mut writer = Writer::new();
            writer.write_fstring(value).expect("write FString");
            let bytes = writer.into_inner();
            let mut reader = Reader::new(&bytes);
            let decoded =
                String::from_utf16(&reader.read_fstring_units(100).expect("read FString"))
                    .expect("valid UTF-16");
            assert_eq!(decoded, value);
            assert_eq!(reader.remaining(), 0);
        }
    }

    #[test]
    fn rejects_invalid_counts_and_truncation() {
        let negative = (-1_i32).to_le_bytes();
        let mut reader = Reader::new(&negative);
        assert_eq!(
            reader.read_count(10, 0).expect_err("negative count").code,
            ErrorCode::NegativeCount as u16
        );

        let data = 3_i32.to_le_bytes();
        let mut reader = Reader::new(&data);
        assert_eq!(
            reader.read_count(10, 2).expect_err("impossible count").code,
            ErrorCode::ImpossibleCount as u16
        );
    }

    #[test]
    fn rejects_unterminated_fstring() {
        let bytes = [2, 0, 0, 0, b'A', b'B'];
        let mut reader = Reader::new(&bytes);
        assert_eq!(
            reader
                .read_fstring_units(10)
                .expect_err("unterminated")
                .code,
            ErrorCode::UnterminatedFString as u16
        );
    }
}
