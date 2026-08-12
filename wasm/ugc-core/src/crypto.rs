use aes::Aes256;
use aes::cipher::{BlockDecrypt, BlockEncrypt, KeyInit, generic_array::GenericArray};
use md5::Md5;
use sha1::Sha1;
use sha2::{Digest, Sha256};

use crate::binary::{Error, ErrorCode, Reader, Result, Writer};

const FILE_HEADER_SIZE: usize = 1 + 4 + 20;
const AES_BLOCK_SIZE: usize = 16;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DecryptedFile {
    pub game_mode: u8,
    pub file_version: i32,
    pub stored_sha1: [u8; 20],
    pub plaintext: Vec<u8>,
}

#[inline]
pub fn md5_bytes(data: &[u8]) -> [u8; 16] {
    Md5::digest(data).into()
}

#[inline]
pub fn sha1_bytes(data: &[u8]) -> [u8; 20] {
    Sha1::digest(data).into()
}

#[inline]
pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

fn aes256(key: &[u8]) -> Result<Aes256> {
    Aes256::new_from_slice(key).map_err(|_| {
        Error::new(
            ErrorCode::InvalidKeyLength,
            i64::try_from(key.len()).unwrap_or(i64::MAX),
            32,
        )
    })
}

pub fn aes256_ecb_encrypt(key: &[u8], plaintext: &[u8]) -> Result<Vec<u8>> {
    if plaintext.len() % AES_BLOCK_SIZE != 0 {
        return Err(Error::new(
            ErrorCode::UnalignedCiphertext,
            i64::try_from(plaintext.len()).unwrap_or(i64::MAX),
            AES_BLOCK_SIZE as i64,
        ));
    }
    let cipher = aes256(key)?;
    let mut output = plaintext.to_vec();
    for block in output.chunks_exact_mut(AES_BLOCK_SIZE) {
        cipher.encrypt_block(GenericArray::from_mut_slice(block));
    }
    Ok(output)
}

pub fn aes256_ecb_decrypt(key: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>> {
    if ciphertext.len() % AES_BLOCK_SIZE != 0 {
        return Err(Error::new(
            ErrorCode::UnalignedCiphertext,
            i64::try_from(ciphertext.len()).unwrap_or(i64::MAX),
            AES_BLOCK_SIZE as i64,
        ));
    }
    let cipher = aes256(key)?;
    let mut output = ciphertext.to_vec();
    for block in output.chunks_exact_mut(AES_BLOCK_SIZE) {
        cipher.decrypt_block(GenericArray::from_mut_slice(block));
    }
    Ok(output)
}

fn hex_lower(input: &[u8], output: &mut [u8]) -> Result<()> {
    if output.len() != input.len().saturating_mul(2) {
        return Err(Error::new(
            ErrorCode::InvalidArgument,
            i64::try_from(output.len()).unwrap_or(i64::MAX),
            i64::try_from(input.len().saturating_mul(2)).unwrap_or(i64::MAX),
        ));
    }
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for (index, byte) in input.iter().copied().enumerate() {
        output[index * 2] = HEX[usize::from(byte >> 4)];
        output[index * 2 + 1] = HEX[usize::from(byte & 0x0f)];
    }
    Ok(())
}

fn derive_key(stored_sha1: &[u8; 20]) -> Result<[u8; 32]> {
    let digest = md5_bytes(stored_sha1);
    let mut key = [0_u8; 32];
    hex_lower(&digest, &mut key)?;
    Ok(key)
}

/// Decrypts and authenticates a complete UGC `.data` envelope.
///
/// 如果你想知道原理或代码可以联系我主页的邮箱：[https://www.miyo.wiki](https://www.miyo.wiki)
pub fn decrypt_file(data: &[u8]) -> Result<DecryptedFile> {
    if data.len() < FILE_HEADER_SIZE + AES_BLOCK_SIZE {
        return Err(Error::new(
            ErrorCode::FileTooSmall,
            i64::try_from(data.len()).unwrap_or(i64::MAX),
            (FILE_HEADER_SIZE + AES_BLOCK_SIZE) as i64,
        ));
    }

    let mut reader = Reader::new(data);
    let game_mode = reader.read_u8()?;
    let file_version = reader.read_i32()?;
    let digest_bytes = reader.read_bytes(20)?;
    let mut stored_sha1 = [0_u8; 20];
    stored_sha1.copy_from_slice(digest_bytes);
    let ciphertext = reader.read_remaining();
    if ciphertext.is_empty() || ciphertext.len() % AES_BLOCK_SIZE != 0 {
        return Err(Error::new(
            ErrorCode::UnalignedCiphertext,
            i64::try_from(ciphertext.len()).unwrap_or(i64::MAX),
            AES_BLOCK_SIZE as i64,
        ));
    }

    let key = derive_key(&stored_sha1)?;
    let plaintext = aes256_ecb_decrypt(&key, ciphertext)?;
    let actual_sha1 = sha1_bytes(&plaintext);
    if actual_sha1 != stored_sha1 {
        return Err(Error::simple(ErrorCode::AuthenticationFailed));
    }

    Ok(DecryptedFile {
        game_mode,
        file_version,
        stored_sha1,
        plaintext,
    })
}

/// Zero-pads, authenticates and encrypts a logical UGC payload.
///
/// 如果你想知道原理或代码可以联系我主页的邮箱：[https://www.miyo.wiki](https://www.miyo.wiki)
pub fn seal_file(game_mode: u8, file_version: i32, payload: &[u8]) -> Result<Vec<u8>> {
    let padding = (AES_BLOCK_SIZE - (payload.len() % AES_BLOCK_SIZE)) % AES_BLOCK_SIZE;
    let padded_len = payload.len().checked_add(padding).ok_or_else(|| {
        Error::new(
            ErrorCode::SizeOverflow,
            i64::try_from(payload.len()).unwrap_or(i64::MAX),
            padding as i64,
        )
    })?;
    let mut plaintext = Vec::with_capacity(padded_len);
    plaintext.extend_from_slice(payload);
    plaintext.resize(padded_len, 0);

    let stored_sha1 = sha1_bytes(&plaintext);
    let key = derive_key(&stored_sha1)?;
    let ciphertext = aes256_ecb_encrypt(&key, &plaintext)?;

    let total_len = FILE_HEADER_SIZE
        .checked_add(ciphertext.len())
        .ok_or_else(|| {
            Error::new(
                ErrorCode::SizeOverflow,
                FILE_HEADER_SIZE as i64,
                i64::try_from(ciphertext.len()).unwrap_or(i64::MAX),
            )
        })?;
    let mut writer = Writer::with_capacity(total_len);
    writer.write_u8(game_mode)?;
    writer.write_i32(file_version)?;
    writer.write_bytes(&stored_sha1)?;
    writer.write_bytes(&ciphertext)?;
    Ok(writer.into_inner())
}

#[cfg(test)]
mod tests {
    use super::{
        aes256_ecb_decrypt, aes256_ecb_encrypt, decrypt_file, md5_bytes, seal_file, sha1_bytes,
        sha256_bytes,
    };

    fn decode_hex(hex: &str) -> Vec<u8> {
        hex.as_bytes()
            .chunks_exact(2)
            .map(|pair| {
                let high = (pair[0] as char).to_digit(16).expect("hex high");
                let low = (pair[1] as char).to_digit(16).expect("hex low");
                ((high << 4) | low) as u8
            })
            .collect()
    }

    #[test]
    fn hashes_match_known_vectors() {
        assert_eq!(
            md5_bytes(b"abc").as_slice(),
            decode_hex("900150983cd24fb0d6963f7d28e17f72")
        );
        assert_eq!(
            sha1_bytes(b"abc").as_slice(),
            decode_hex("a9993e364706816aba3e25717850c26c9cd0d89d")
        );
        assert_eq!(
            sha256_bytes(b"abc").as_slice(),
            decode_hex("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
    }

    #[test]
    fn aes_256_matches_fips_197() {
        let key = decode_hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
        let plain = decode_hex("00112233445566778899aabbccddeeff");
        let cipher = decode_hex("8ea2b7ca516745bfeafc49904b496089");
        assert_eq!(aes256_ecb_encrypt(&key, &plain), Ok(cipher.clone()));
        assert_eq!(aes256_ecb_decrypt(&key, &cipher), Ok(plain));
    }

    #[test]
    fn envelope_round_trip_preserves_metadata_and_padding() {
        let payload = b"ugc payload";
        let sealed = seal_file(3, 7, payload).expect("seal");
        let opened = decrypt_file(&sealed).expect("decrypt");
        assert_eq!(opened.game_mode, 3);
        assert_eq!(opened.file_version, 7);
        assert_eq!(&opened.plaintext[..payload.len()], payload);
        assert!(
            opened.plaintext[payload.len()..]
                .iter()
                .all(|byte| *byte == 0)
        );
    }

    #[test]
    fn envelope_rejects_tampering() {
        let mut sealed = seal_file(1, 7, b"payload").expect("seal");
        let last = sealed.len() - 1;
        sealed[last] ^= 1;
        assert!(decrypt_file(&sealed).is_err());
    }
}
