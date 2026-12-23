//! Encrypts secrets for the signed-in Windows user (DPAPI). `src/shell/main.ts`
//! `safeStorage` is the caller.
#![cfg_attr(test, allow(dead_code))] // Only called through NAPI in production.
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{LocalFree, HLOCAL};
use windows::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
};

fn blob(bytes: &[u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr() as *mut u8,
    }
}

/// Copies what DPAPI allocated, wipes it and frees it.
fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
    if out.pbData.is_null() {
        return Vec::new();
    }
    // SAFETY: a successful call hands over `cbData` bytes from LocalAlloc.
    unsafe {
        let bytes = std::slice::from_raw_parts_mut(out.pbData, out.cbData as usize);
        let copy = bytes.to_vec();
        for byte in bytes {
            std::ptr::write_volatile(byte, 0);
        }
        LocalFree(Some(HLOCAL(out.pbData.cast())));
        copy
    }
}

fn protect(bytes: &[u8]) -> windows::core::Result<Vec<u8>> {
    let mut out = CRYPT_INTEGER_BLOB::default();
    // SAFETY: the input outlives the call, which only reads it.
    unsafe {
        CryptProtectData(
            &blob(bytes),
            PCWSTR::null(),
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        )?;
    }
    Ok(take(out))
}

fn unprotect(bytes: &[u8]) -> windows::core::Result<Vec<u8>> {
    let mut out = CRYPT_INTEGER_BLOB::default();
    // SAFETY: as in `protect`.
    unsafe {
        CryptUnprotectData(
            &blob(bytes),
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        )?;
    }
    Ok(take(out))
}

fn failed(error: windows::core::Error) -> napi::Error {
    napi::Error::from_reason(error.message())
}

#[napi]
pub fn protect_secret(bytes: Buffer) -> napi::Result<Buffer> {
    protect(&bytes).map(Buffer::from).map_err(failed)
}

/// Fails on bytes another user or machine encrypted, and on altered ones.
#[napi]
pub fn unprotect_secret(bytes: Buffer) -> napi::Result<Buffer> {
    unprotect(&bytes).map(Buffer::from).map_err(failed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_secret_comes_back_and_an_altered_one_is_refused() {
        let secret = "clé secrète".as_bytes();
        let mut stored = protect(secret).unwrap();
        assert!(!stored.windows(secret.len()).any(|w| w == secret));
        assert_eq!(unprotect(&stored).unwrap(), secret);
        let last = stored.len() - 1;
        stored[last] ^= 1;
        assert!(unprotect(&stored).is_err());
    }
}
