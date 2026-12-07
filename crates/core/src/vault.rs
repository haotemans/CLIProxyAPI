use aes_gcm::{
    aead::{Aead, KeyInit, OsRng},
    AeadCore, Aes256Gcm, Nonce,
};
use anyhow::{anyhow, ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use zeroize::Zeroizing;

pub struct Vault(Aes256Gcm);

impl Vault {
    pub fn from_base64(key: &str) -> Result<Self> {
        let bytes = Zeroizing::new(STANDARD.decode(key)?);
        ensure!(
            bytes.len() == 32,
            "vault key must contain 32 base64-encoded bytes"
        );
        Ok(Self(
            Aes256Gcm::new_from_slice(&bytes).map_err(|_| anyhow!("invalid vault key"))?,
        ))
    }

    pub fn seal(&self, account_id: &str, secret: &[u8]) -> Result<Vec<u8>> {
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let payload = aes_gcm::aead::Payload {
            msg: secret,
            aad: account_id.as_bytes(),
        };
        let ciphertext = self
            .0
            .encrypt(&nonce, payload)
            .map_err(|_| anyhow!("encrypt credential"))?;
        let mut result = nonce.to_vec();
        result.extend(ciphertext);
        Ok(result)
    }

    pub fn open(&self, account_id: &str, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        ensure!(sealed.len() >= 28, "invalid encrypted credential");
        let payload = aes_gcm::aead::Payload {
            msg: &sealed[12..],
            aad: account_id.as_bytes(),
        };
        self.0
            .decrypt(Nonce::from_slice(&sealed[..12]), payload)
            .map(Zeroizing::new)
            .map_err(|_| anyhow!("cannot decrypt credential; check vault key"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_are_randomized_and_bound_to_their_account() {
        let vault = Vault::from_base64(&STANDARD.encode([7; 32])).unwrap();
        let first = vault.seal("account-a", b"secret-token").unwrap();
        let second = vault.seal("account-a", b"secret-token").unwrap();
        assert_ne!(first, second);
        assert!(!first.windows(12).any(|w| w == b"secret-token"));
        assert_eq!(&**vault.open("account-a", &first).unwrap(), b"secret-token");
        assert!(vault.open("account-b", &first).is_err());
        let other = Vault::from_base64(&STANDARD.encode([8; 32])).unwrap();
        assert!(other.open("account-a", &first).is_err());
        assert!(vault.open("account-a", &[0; 4]).is_err());
    }
}
