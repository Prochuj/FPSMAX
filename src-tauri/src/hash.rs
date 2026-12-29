//! SHA-2 through Windows' own crypto library.
use std::io::Read;
use std::path::Path;
use std::time::Instant;
use windows::Win32::Security::Cryptography::{
    BCRYPT_ALG_HANDLE, BCRYPT_HASH_HANDLE, BCRYPT_SHA256_ALG_HANDLE, BCRYPT_SHA512_ALG_HANDLE, BCryptCreateHash, BCryptDestroyHash,
    BCryptFinishHash, BCryptHashData,
};

pub struct Sha(BCRYPT_HASH_HANDLE, usize);

impl Drop for Sha {
    fn drop(&mut self) {
        unsafe { _ = BCryptDestroyHash(self.0) }
    }
}

impl Sha {
    fn new(kind: BCRYPT_ALG_HANDLE, len: usize) -> Self {
        let mut h = BCRYPT_HASH_HANDLE::default();
        let status = unsafe { BCryptCreateHash(kind, &mut h, None, None, 0) };
        assert!(status.is_ok(), "SHA-2 is always present on Windows 10 and later");
        Sha(h, len)
    }
    pub fn sha256() -> Self {
        Self::new(BCRYPT_SHA256_ALG_HANDLE, 32)
    }
    pub fn sha512() -> Self {
        Self::new(BCRYPT_SHA512_ALG_HANDLE, 64)
    }
    pub fn add(&mut self, data: &[u8]) {
        let status = unsafe { BCryptHashData(self.0, data, 0) };
        assert!(status.is_ok());
    }
    pub fn finish(self) -> Vec<u8> {
        let mut out = vec![0; self.1];
        let status = unsafe { BCryptFinishHash(self.0, &mut out, 0) };
        assert!(status.is_ok());
        out
    }
    /// None when the file cannot be read or the time runs out.
    pub fn file(mut self, path: &Path, deadline: Option<Instant>) -> Option<Vec<u8>> {
        let mut f = std::fs::File::open(path).ok()?;
        let mut buf = vec![0; 1 << 20];
        loop {
            if deadline.is_some_and(|d| Instant::now() > d) {
                return None;
            }
            match f.read(&mut buf).ok()? {
                0 => return Some(self.finish()),
                n => self.add(&buf[..n]),
            }
        }
    }
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_digests() {
        let mut s = Sha::sha256();
        s.add(b"a");
        s.add(b"bc");
        assert_eq!(hex(&s.finish()), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert!(hex(&Sha::sha512().finish()).starts_with("cf83e1357eefb8bd"));
    }
}
