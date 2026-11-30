//! Persistent ECDSA P-256 identity and strict SPKI SHA-256 pinning.
//!
//! Trust model: the client knows exactly one thing about the host — the
//! lowercase hex SHA-256 of the host certificate's `SubjectPublicKeyInfo` DER.
//! [`SpkiPinnedServerVerifier`] verifies the TLS 1.3 CertificateVerify
//! signature with the *ring* provider (so the peer actually holds the private
//! key) **and** requires the presented certificate's SPKI hash to equal the
//! pin in constant time. An empty or malformed pin is rejected up front so a
//! missing descriptor can never degrade into "trust anything".
//!
//! The SPKI hash is computed by a minimal ASN.1 DER TLV walker
//! ([`extract_spki_sha256_from_cert_der`]) rather than a full X.509 parser so
//! the exact same walk can be reproduced on iOS (`SecCertificateCopyData` +
//! the same three-level descent), guaranteeing identical pins across platforms.

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use rcgen::{CertificateParams, DistinguishedName, DnType, KeyPair, PKCS_ECDSA_P256_SHA256};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tracing::{debug, info, warn};

/// File name of the persisted certificate (DER).
pub const CERT_FILE: &str = "cert.der";
/// File name of the persisted private key (PKCS#8 DER).
pub const KEY_FILE: &str = "key.der";
/// Default SAN when the caller supplies none.
pub const DEFAULT_SAN: &str = "localhost";

/// A host identity: certificate, private key and the SPKI pin clients use.
#[derive(Clone)]
pub struct CertIdentity {
    /// DER-encoded X.509 certificate.
    pub cert_der: Vec<u8>,
    /// DER-encoded PKCS#8 private key.
    pub key_der: Vec<u8>,
    /// Lowercase hex SHA-256 of the certificate's SubjectPublicKeyInfo.
    pub spki_sha256: String,
}

impl fmt::Debug for CertIdentity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Never print key material.
        f.debug_struct("CertIdentity")
            .field("cert_der_len", &self.cert_der.len())
            .field("key_der_len", &self.key_der.len())
            .field("spki_sha256", &self.spki_sha256)
            .finish()
    }
}

impl CertIdentity {
    /// Build an identity from already-encoded DER parts, computing the pin.
    pub fn from_der(cert_der: Vec<u8>, key_der: Vec<u8>) -> Result<Self, IdentityError> {
        let spki_sha256 = extract_spki_sha256_from_cert_der(&cert_der)?;
        Ok(Self {
            cert_der,
            key_der,
            spki_sha256,
        })
    }

    /// The certificate as a rustls `CertificateDer`.
    pub fn certificate(&self) -> CertificateDer<'static> {
        CertificateDer::from(self.cert_der.clone())
    }

    /// The private key as a rustls `PrivateKeyDer`.
    pub fn private_key(&self) -> PrivateKeyDer<'static> {
        PrivatePkcs8KeyDer::from(self.key_der.clone()).into()
    }
}

/// Errors produced by identity generation, persistence and pinning.
#[derive(Debug, thiserror::Error)]
pub enum IdentityError {
    /// Certificate/key generation or parsing failed.
    #[error("certificate error: {0}")]
    Cert(#[from] rcgen::Error),
    /// Certificate DER could not be walked to the SPKI.
    #[error("SPKI extraction failed: {0}")]
    Spki(#[from] SpkiError),
    /// Reading or writing the identity directory failed.
    #[error("identity io error ({path}): {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    /// The persisted certificate does not match the persisted private key.
    #[error("persisted certificate does not match the persisted private key")]
    KeyMismatch,
}

/// Result alias for identity operations.
pub type IdentityResult<T> = Result<T, IdentityError>;

/// Generate a fresh self-signed ECDSA P-256 certificate.
pub fn generate_identity(san_names: &[String]) -> IdentityResult<CertIdentity> {
    let key_pair = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256)?;
    let mut params = CertificateParams::new(san_names.to_vec())?;
    params.distinguished_name = DistinguishedName::new();
    params
        .distinguished_name
        .push(DnType::CommonName, "Se Remote Host");
    params.not_before = rcgen::date_time_ymd(1975, 1, 1);
    params.not_after = rcgen::date_time_ymd(4096, 1, 1);
    let cert = params.self_signed(&key_pair)?;
    let cert_der = cert.der().to_vec();
    let key_der = key_pair.serialize_der();
    let identity = CertIdentity::from_der(cert_der, key_der)?;
    debug!(spki = %identity.spki_sha256, "generated new ECDSA P-256 host identity");
    Ok(identity)
}

/// Load the persisted identity from `dir`, generating it if absent or corrupt.
///
/// Files: `cert.der` (0644) and `key.der` (**0600** on Unix). If either file
/// is unreadable, unparsable, or the key does not match the certificate, both
/// are regenerated — never partially reused.
pub fn load_or_generate_identity(dir: &Path, san_names: &[String]) -> IdentityResult<CertIdentity> {
    std::fs::create_dir_all(dir).map_err(|e| IdentityError::Io {
        path: dir.to_path_buf(),
        source: e,
    })?;
    let cert_path = dir.join(CERT_FILE);
    let key_path = dir.join(KEY_FILE);

    if let (Ok(cert_der), Ok(key_der)) = (
        std::fs::read(&cert_path),
        std::fs::read(&key_path),
    ) {
        match try_identity(cert_der, key_der) {
            Ok(id) => {
                debug!(spki = %id.spki_sha256, "loaded persisted host identity");
                // Re-assert key permissions in case the file was copied.
                let _ = set_key_permissions(&key_path);
                return Ok(id);
            }
            Err(e) => {
                warn!(error = %e, "persisted identity unusable; regenerating");
            }
        }
    }

    let identity = generate_identity(san_names)?;
    persist_identity(dir, &identity)?;
    Ok(identity)
}

fn try_identity(cert_der: Vec<u8>, key_der: Vec<u8>) -> IdentityResult<CertIdentity> {
    // Key must parse as PKCS#8 ECDSA P-256.
    let key_pair = KeyPair::from_der_and_sign_algo(
        &PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key_der.clone())),
        &PKCS_ECDSA_P256_SHA256,
    )?;
    let identity = CertIdentity::from_der(cert_der, key_der)?;
    // Certificate SPKI must equal the key's SPKI (same key pair).
    let key_spki = hex::encode(Sha256::digest(key_pair.public_key_der()));
    if key_spki != identity.spki_sha256 {
        return Err(IdentityError::KeyMismatch);
    }
    Ok(identity)
}

/// Write `cert.der` and `key.der` into `dir` with restrictive permissions.
///
/// The key is written with mode 0600 on Unix; on other platforms only the
/// directory's ACL protects it. Writes are atomic (temp file + rename).
pub fn persist_identity(dir: &Path, identity: &CertIdentity) -> IdentityResult<()> {
    std::fs::create_dir_all(dir).map_err(|e| IdentityError::Io {
        path: dir.to_path_buf(),
        source: e,
    })?;
    let cert_path = dir.join(CERT_FILE);
    let key_path = dir.join(KEY_FILE);
    write_atomic(&cert_path, &identity.cert_der, 0o644)?;
    write_atomic(&key_path, &identity.key_der, 0o600)?;
    Ok(())
}

fn write_atomic(path: &Path, data: &[u8], unix_mode: u32) -> IdentityResult<()> {
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    let write = || -> std::io::Result<()> {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.create(true).truncate(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(unix_mode);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
        Ok(())
    };
    write().map_err(|e| IdentityError::Io {
        path: tmp.clone(),
        source: e,
    })?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(IdentityError::Io {
            path: path.to_path_buf(),
            source: e,
        });
    }
    set_permissions(path, unix_mode);
    info!(path = %path.display(), "persisted identity file");
    Ok(())
}

#[cfg(unix)]
fn set_permissions(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    if let Err(e) = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)) {
        warn!(error = %e, path = %path.display(), "could not set file mode");
    }
}

#[cfg(not(unix))]
fn set_permissions(_path: &Path, _mode: u32) {}

#[cfg(unix)]
fn set_key_permissions(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
fn set_key_permissions(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

// ---------------------------------------------------------------------------
// Minimal ASN.1 DER walker
// ---------------------------------------------------------------------------

/// Errors from the SPKI DER walker.
#[derive(Debug, thiserror::Error)]
pub enum SpkiError {
    /// A TLV header was truncated or used an unsupported encoding.
    #[error("malformed DER at offset {offset}: {reason}")]
    Malformed { offset: usize, reason: &'static str },
    /// The certificate ended before the expected element was found.
    #[error("unexpected end of DER at offset {offset}")]
    Eof { offset: usize },
    /// The `subjectPublicKeyInfo` field is missing from the TBS certificate.
    #[error("subjectPublicKeyInfo not found")]
    SpkiNotFound,
}

/// Result alias for SPKI operations.
pub type SpkiResult<T> = Result<T, SpkiError>;

#[derive(Debug, Clone, Copy)]
struct Tlv<'a> {
    tag: u8,
    /// Content bytes (header stripped).
    content: &'a [u8],
    /// Absolute offset of the content within the root slice.
    start: usize,
}

impl<'a> Tlv<'a> {
    /// Absolute offset just past this TLV.
    fn end(&self) -> usize {
        self.start + self.content.len()
    }

    /// Absolute offset of this TLV's tag byte (start of its header).
    ///
    /// The header is `tag + length`; its size is recovered by re-reading the
    /// length byte(s) immediately before `start`, which is safe because
    /// `read_tlv` already validated them.
    fn header_start(&self, root: &[u8]) -> SpkiResult<usize> {
        // The length byte directly precedes the content only for short-form;
        // for long form, `n` length bytes precede it. Find the tag byte by
        // scanning back at most 6 bytes and validating a TLV that ends exactly
        // at our content start.
        for back in 2..=6usize {
            if self.start < back {
                break;
            }
            let candidate = self.start - back;
            if let Ok(tlv) = read_tlv(root, candidate) {
                if tlv.start == self.start && tlv.content.len() == self.content.len() {
                    return Ok(candidate);
                }
            }
        }
        Err(SpkiError::Malformed {
            offset: self.start,
            reason: "could not locate TLV header",
        })
    }
}

/// Read one DER TLV at absolute `offset`; long-form lengths are supported.
fn read_tlv(bytes: &[u8], offset: usize) -> SpkiResult<Tlv<'_>> {
    let mut pos = offset;
    let tag = *bytes.get(pos).ok_or(SpkiError::Eof { offset: pos })?;
    pos += 1;
    let first = *bytes.get(pos).ok_or(SpkiError::Eof { offset: pos })?;
    pos += 1;
    let len = if first & 0x80 == 0 {
        first as usize
    } else {
        let n = (first & 0x7f) as usize;
        if n == 0 || n > 4 {
            return Err(SpkiError::Malformed {
                offset: pos - 1,
                reason: "unsupported DER length",
            });
        }
        if pos + n > bytes.len() {
            return Err(SpkiError::Eof { offset: pos });
        }
        let mut len = 0usize;
        for b in &bytes[pos..pos + n] {
            len = (len << 8) | *b as usize;
        }
        pos += n;
        len
    };
    if pos + len > bytes.len() {
        return Err(SpkiError::Eof { offset: pos });
    }
    Ok(Tlv {
        tag,
        content: &bytes[pos..pos + len],
        start: pos,
    })
}

/// Walk the children of a constructed TLV, returning each child with
/// absolute offsets into `root`.
fn children<'a>(root: &'a [u8], tlv: &Tlv<'a>) -> SpkiResult<Vec<Tlv<'a>>> {
    let mut out = Vec::new();
    let mut pos = tlv.start;
    let end = tlv.end();
    while pos < end {
        let child = read_tlv(root, pos)?;
        pos = child.end();
        out.push(child);
    }
    Ok(out)
}

/// Compute the lowercase hex SHA-256 of the `subjectPublicKeyInfo` DER inside
/// an X.509 certificate.
///
/// Walk: `Certificate ::= SEQUENCE { tbsCertificate, signatureAlgorithm,
/// signatureValue }`; `TBSCertificate` is a SEQUENCE whose fields are
/// `[version?][serialNumber][signature][issuer][validity][subject]
/// [subjectPublicKeyInfo][optional extensions…]`. The optional `version`
/// (`[0]` context tag) is skipped when present; the SPKI is then the 6th
/// remaining element (index 5). The complete SPKI TLV — including its header
/// — is hashed, which is exactly what `SecCertificateCopyData`-based walkers
/// and `openssl x509 -pubkey | openssl pkey -pubin -outform DER | sha256sum`
/// produce.
pub fn extract_spki_sha256_from_cert_der(cert_der: &[u8]) -> SpkiResult<String> {
    let spki = extract_spki_der(cert_der)?;
    Ok(hex::encode(Sha256::digest(spki)))
}

/// Return the raw `subjectPublicKeyInfo` DER (header included) from a cert.
///
/// `Tlv::start` is always an absolute offset into `cert_der`, so the SPKI
/// TLV is simply `cert_der[spki.header_start()..spki.end()]`.
pub fn extract_spki_der(cert_der: &[u8]) -> SpkiResult<&[u8]> {
    let cert = read_tlv(cert_der, 0)?;
    if cert.tag != 0x30 {
        return Err(SpkiError::Malformed {
            offset: 0,
            reason: "certificate is not a SEQUENCE",
        });
    }
    let fields = children(cert_der, &cert)?;
    let tbs = fields.first().ok_or(SpkiError::Eof { offset: 0 })?;
    if tbs.tag != 0x30 {
        return Err(SpkiError::Malformed {
            offset: tbs.start,
            reason: "tbsCertificate is not a SEQUENCE",
        });
    }
    let mut tbs_fields = children(cert_der, tbs)?.into_iter().peekable();
    // Optional version [0] EXPLICIT INTEGER
    if let Some(first) = tbs_fields.peek() {
        if first.tag == 0xA0 {
            tbs_fields.next();
        }
    }
    // serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo
    let spki = tbs_fields.nth(5).ok_or(SpkiError::SpkiNotFound)?;
    if spki.tag != 0x30 {
        return Err(SpkiError::Malformed {
            offset: spki.start,
            reason: "subjectPublicKeyInfo is not a SEQUENCE",
        });
    }
    let full_start = spki.header_start(cert_der)?;
    Ok(&cert_der[full_start..spki.end()])
}

// ---------------------------------------------------------------------------
// Strict SPKI-pinned server verifier
// ---------------------------------------------------------------------------

/// A strict `rustls` server verifier that trusts exactly one SPKI.
///
/// The expected pin must be a 64-char lowercase hex string; anything else is
/// rejected at construction so an empty pin can never be "configured".
#[derive(Debug)]
pub struct SpkiPinnedServerVerifier {
    expected_spki_sha256: String,
    expected: [u8; 32],
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl SpkiPinnedServerVerifier {
    /// Build a verifier for `expected_spki_sha256` (lowercase hex, 64 chars).
    ///
    /// Uppercase hex and surrounding whitespace are normalized; anything that
    /// is not exactly 64 hex characters is rejected.
    pub fn new(expected_spki_sha256: &str) -> Result<Self, PinError> {
        let normalized = expected_spki_sha256.trim().to_ascii_lowercase();
        let expected = decode_pin(&normalized)?;
        Ok(Self {
            expected_spki_sha256: normalized,
            expected,
            provider: Arc::new(rustls::crypto::ring::default_provider()),
        })
    }

    /// The normalized pin this verifier accepts.
    pub fn expected_pin(&self) -> &str {
        &self.expected_spki_sha256
    }

    /// Verify a certificate's SPKI against the pin (constant time).
    pub fn verify_pin(&self, cert_der: &[u8]) -> Result<(), PinError> {
        let spki = extract_spki_der(cert_der).map_err(|_| PinError::SpkiMismatch)?;
        let actual: [u8; 32] = Sha256::digest(spki).into();
        if actual.ct_eq(&self.expected).into() {
            Ok(())
        } else {
            Err(PinError::SpkiMismatch)
        }
    }
}

fn hex_val(b: u8) -> u8 {
    match b {
        b'0'..=b'9' => b - b'0',
        b'a'..=b'f' => b - b'a' + 10,
        _ => 0,
    }
}

fn decode_pin(hex_str: &str) -> Result<[u8; 32], PinError> {
    if hex_str.len() != 64 || !hex_str.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(PinError::MalformedPin);
    }
    let mut out = [0u8; 32];
    for (i, b) in hex_str.as_bytes().chunks(2).enumerate() {
        out[i] = hex_val(b[0]) << 4 | hex_val(b[1]);
    }
    Ok(out)
}

impl ServerCertVerifier for SpkiPinnedServerVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        self.verify_pin(end_entity.as_ref()).map_err(|e| {
            debug!(error = %e, "rejecting server certificate: SPKI pin mismatch");
            rustls::Error::InvalidCertificate(rustls::CertificateError::ApplicationVerificationFailure)
        })?;
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        // QUIC mandates TLS 1.3; refuse anything else outright.
        Err(rustls::Error::General("TLS 1.2 signatures are not accepted".into()))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// Errors from pin construction and verification.
#[derive(Debug, thiserror::Error)]
pub enum PinError {
    /// The pin was empty or not 64 lowercase hex characters.
    #[error("malformed SPKI pin")]
    MalformedPin,
    /// The certificate's SPKI did not match the pin (or was unparsable).
    #[error("SPKI pin mismatch")]
    SpkiMismatch,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    fn tmp_dir() -> PathBuf {
        tempfile::tempdir().unwrap().keep()
    }

    #[test]
    fn generate_identity_produces_p256_and_matching_spki() {
        let id = generate_identity(&["localhost".into(), "127.0.0.1".into()]).unwrap();
        assert_eq!(id.spki_sha256.len(), 64);
        assert!(id.spki_sha256.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        // Cross-check against rcgen's own SPKI serialization.
        let key = KeyPair::from_der_and_sign_algo(
            &PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(id.key_der.clone())),
            &PKCS_ECDSA_P256_SHA256,
        )
        .unwrap();
        assert_eq!(hex::encode(Sha256::digest(key.public_key_der())), id.spki_sha256);
        // Certificate must be an X.509 SEQUENCE with a parseable SPKI.
        let spki = extract_spki_der(&id.cert_der).unwrap();
        assert_eq!(spki[0], 0x30);
        assert_eq!(hex::encode(Sha256::digest(spki)), id.spki_sha256);
    }

    #[test]
    fn extract_spki_matches_openssl_style_walk() {
        // Build via rcgen and compare the DER walker with the key's SPKI.
        let id = generate_identity(&["se.test".into()]).unwrap();
        let key = KeyPair::from_der_and_sign_algo(
            &PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(id.key_der.clone())),
            &PKCS_ECDSA_P256_SHA256,
        )
        .unwrap();
        let key_spki = key.public_key_der();
        let extracted = extract_spki_der(&id.cert_der).unwrap();
        assert_eq!(extracted, &key_spki[..], "walker must return the exact SPKI TLV");
    }

    #[test]
    fn spki_walker_rejects_garbage() {
        assert!(extract_spki_sha256_from_cert_der(&[]).is_err());
        assert!(extract_spki_sha256_from_cert_der(&[0x30, 0x03, 0x02, 0x01, 0x00]).is_err());
        assert!(extract_spki_sha256_from_cert_der(&[0x31, 0x03, 0x02, 0x01, 0x00]).is_err());
        // Truncated certificate.
        let id = generate_identity(&["x.test".into()]).unwrap();
        for cut in 1..id.cert_der.len() {
            assert!(extract_spki_sha256_from_cert_der(&id.cert_der[..cut]).is_err(), "cut={cut}");
        }
    }

    #[test]
    fn load_or_generate_persists_and_reloads() {
        let dir = tmp_dir();
        let a = load_or_generate_identity(&dir, &["localhost".into()]).unwrap();
        assert!(dir.join(CERT_FILE).exists());
        assert!(dir.join(KEY_FILE).exists());
        let b = load_or_generate_identity(&dir, &["other.test".into()]).unwrap();
        assert_eq!(a.spki_sha256, b.spki_sha256, "second load must reuse the persisted identity");
        assert_eq!(b.cert_der, a.cert_der);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.join(KEY_FILE)).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "private key must be 0600");
            let cert_mode = std::fs::metadata(dir.join(CERT_FILE)).unwrap().permissions().mode() & 0o777;
            assert_eq!(cert_mode, 0o644);
        }
    }

    #[cfg(unix)]
    #[test]
    fn corrupt_key_triggers_regeneration() {
        let dir = tmp_dir();
        let a = load_or_generate_identity(&dir, &["localhost".into()]).unwrap();
        std::fs::write(dir.join(KEY_FILE), b"not a key").unwrap();
        let b = load_or_generate_identity(&dir, &["localhost".into()]).unwrap();
        assert_ne!(a.spki_sha256, b.spki_sha256, "corrupt key must force a new identity");
        let mode = std::fs::metadata(dir.join(KEY_FILE)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn mismatched_key_triggers_regeneration() {
        let dir = tmp_dir();
        let _a = load_or_generate_identity(&dir, &["localhost".into()]).unwrap();
        // Overwrite the key with a *valid* key that does not match the cert.
        let other = generate_identity(&["localhost".into()]).unwrap();
        std::fs::write(dir.join(KEY_FILE), &other.key_der).unwrap();
        let b = load_or_generate_identity(&dir, &["localhost".into()]).unwrap();
        assert_ne!(b.key_der, other.key_der, "mismatched pair must be regenerated, not reused");
        let key_spki = {
            let kp = KeyPair::from_der_and_sign_algo(
                &PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(b.key_der.clone())),
                &PKCS_ECDSA_P256_SHA256,
            )
            .unwrap();
            hex::encode(Sha256::digest(kp.public_key_der()))
        };
        assert_eq!(key_spki, b.spki_sha256);
    }

    #[test]
    fn verifier_rejects_malformed_pins() {
        assert!(matches!(SpkiPinnedServerVerifier::new(""), Err(PinError::MalformedPin)));
        assert!(matches!(SpkiPinnedServerVerifier::new("abc"), Err(PinError::MalformedPin)));
        assert!(SpkiPinnedServerVerifier::new(&"AB".repeat(32)).is_ok(), "uppercase is normalized");
        assert!(SpkiPinnedServerVerifier::new(&"zz".repeat(32)).is_err());
        assert!(SpkiPinnedServerVerifier::new(&"ab".repeat(31)).is_err());
        assert!(SpkiPinnedServerVerifier::new(&"ab".repeat(33)).is_err());
    }

    #[test]
    fn verifier_accepts_matching_and_rejects_wrong_cert() {
        let good = generate_identity(&["localhost".into()]).unwrap();
        let other = generate_identity(&["localhost".into()]).unwrap();
        let v = SpkiPinnedServerVerifier::new(&good.spki_sha256).unwrap();
        assert!(v.verify_pin(&good.cert_der).is_ok());
        assert!(matches!(v.verify_pin(&other.cert_der), Err(PinError::SpkiMismatch)));
        assert!(matches!(v.verify_pin(&[]), Err(PinError::SpkiMismatch)));
        assert_eq!(v.expected_pin(), &good.spki_sha256);
        // Pin of `other` must not accept `good`.
        let v2 = SpkiPinnedServerVerifier::new(&other.spki_sha256).unwrap();
        assert!(v2.verify_pin(&good.cert_der).is_err());
    }

    #[test]
    fn debug_never_prints_key_material() {
        let id = generate_identity(&["localhost".into()]).unwrap();
        let dbg = format!("{id:?}");
        assert!(!dbg.contains(&hex::encode(&id.key_der)));
        assert!(dbg.contains("spki_sha256"));
    }
}
