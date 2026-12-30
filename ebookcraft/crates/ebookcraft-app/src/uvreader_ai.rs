//! Optional import of the user's configured UV Reader AI provider.
//!
//! UV Reader stores non-secret settings in
//! `%APPDATA%\uvreader-desktop\data\data.json` and API keys in `secrets.json`,
//! encrypted by Electron `safeStorage` (Chromium OSCrypt v10 on Windows: a
//! DPAPI-protected master key in `Local State` + AES-256-GCM). The imported
//! values live only in memory in EbookCraft; nothing is written back.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::ai_providers::{AI_PROVIDERS, ai_provider, normalize_ai_base};

#[derive(Clone, Default)]
pub(crate) struct ImportedAiProfile {
    pub provider: String,
    pub base: String,
    pub model: String,
    pub key: String,
    pub thinking: bool,
    pub models: HashMap<String, String>,
    pub bases: HashMap<String, String>,
    pub keys: HashMap<String, String>,
    pub thinking_map: HashMap<String, bool>,
}

impl ImportedAiProfile {
    pub fn provider_label(&self) -> String {
        ai_provider(&self.provider)
            .map(|provider| provider.label.to_string())
            .unwrap_or_else(|| self.provider.clone())
    }
}

pub(crate) fn uvreader_user_data_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("EBOOKCRAFT_UVREADER_DATA_DIR") {
        let text = dir.to_string_lossy().trim().to_string();
        if !text.is_empty() {
            return Some(PathBuf::from(text));
        }
    }
    #[cfg(windows)]
    {
        std::env::var_os("APPDATA").map(|dir| PathBuf::from(dir).join("uvreader-desktop"))
    }
    #[cfg(not(windows))]
    {
        None
    }
}

pub(crate) fn load_uvreader_ai_profile() -> Result<ImportedAiProfile, String> {
    let dir = uvreader_user_data_dir()
        .ok_or_else(|| "未找到 UV Reader 数据目录，可手动选择 AI 服务".to_string())?;
    load_uvreader_ai_profile_from(&dir)
}

pub(crate) fn load_uvreader_ai_profile_from(dir: &Path) -> Result<ImportedAiProfile, String> {
    let data_path = dir.join("data").join("data.json");
    let raw = fs::read_to_string(&data_path)
        .map_err(|error| format!("未找到 UV Reader 配置：{error}"))?;
    let value: Value =
        serde_json::from_str(&raw).map_err(|error| format!("读取 UV Reader 配置失败：{error}"))?;
    let settings = value.get("settings").unwrap_or(&value);
    let object = settings
        .as_object()
        .ok_or_else(|| "UV Reader 配置格式不正确".to_string())?;

    let string_at = |key: &str| -> Option<String> {
        object
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    };
    let string_map = |key: &str| -> HashMap<String, String> {
        object
            .get(key)
            .and_then(Value::as_object)
            .map(|map| {
                map.iter()
                    .filter_map(|(name, value)| {
                        value
                            .as_str()
                            .map(str::trim)
                            .filter(|text| !text.is_empty())
                            .map(|text| (name.clone(), text.to_string()))
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    let bool_map = |key: &str| -> HashMap<String, bool> {
        object
            .get(key)
            .and_then(Value::as_object)
            .map(|map| {
                map.iter()
                    .filter_map(|(name, value)| {
                        value.as_bool().map(|enabled| (name.clone(), enabled))
                    })
                    .collect()
            })
            .unwrap_or_default()
    };

    let raw_provider = string_at("aiProvider").unwrap_or_default();
    // Retired/unknown UV Reader providers are carried over as a custom endpoint
    // when they still have a base/model, matching UV Reader's own migration.
    let mut custom_fallback = false;
    let mut provider = raw_provider.clone();
    if !provider.is_empty() && ai_provider(&provider).is_none() {
        custom_fallback = true;
        provider = "custom".to_string();
    }
    if provider.is_empty() {
        return Err("UV Reader 尚未选择 AI 服务，可手动选择".to_string());
    }

    let mut bases: HashMap<String, String> = string_map("aiBases")
        .into_iter()
        .map(|(name, value)| (name, normalize_ai_base(&value)))
        .filter(|(_name, value)| !value.is_empty())
        .collect();
    let mut models = string_map("aiModels");
    let mut thinking_map = bool_map("aiThinking");
    let legacy_base = string_at("aiBase").map(|value| normalize_ai_base(&value));
    let legacy_model = string_at("aiModel");
    let legacy_key = string_at("aiKey");
    let legacy_secret_id = string_at("aiSecret");
    let secret_ids = string_map("aiSecrets");
    let secrets = read_json(&dir.join("secrets.json"))
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();

    if custom_fallback {
        if let Some(base) = bases.get(&raw_provider).cloned().or(legacy_base.clone()) {
            bases.entry("custom".to_string()).or_insert(base);
        }
        if let Some(model) = models.get(&raw_provider).cloned().or(legacy_model.clone()) {
            models.entry("custom".to_string()).or_insert(model);
        }
        if let Some(enabled) = thinking_map.get(&raw_provider).copied() {
            thinking_map.entry("custom".to_string()).or_insert(enabled);
        }
    }

    let decrypt_provider_secret = |provider_id: &str| -> Option<String> {
        let secret_id = secret_ids.get(provider_id).cloned().or_else(|| {
            (provider_id == raw_provider)
                .then(|| legacy_secret_id.clone())
                .flatten()
        })?;
        let stored = secrets.get(&secret_id)?.as_str()?;
        decrypt_secret_value(stored, dir).filter(|key| !key.is_empty())
    };
    let mut keys = HashMap::new();
    for preset in AI_PROVIDERS {
        if let Some(key) = decrypt_provider_secret(preset.id) {
            keys.insert(preset.id.to_string(), key);
        }
    }
    if custom_fallback
        && !keys.contains_key("custom")
        && let Some(key) = decrypt_provider_secret(&raw_provider)
    {
        keys.insert("custom".to_string(), key);
    }
    if provider == raw_provider
        && !keys.contains_key(&provider)
        && let Some(key) = legacy_key.clone()
    {
        keys.insert(provider.clone(), key);
    }

    let preset = ai_provider(&provider);
    let base_from_map = bases.get(&provider).cloned().unwrap_or_default();
    let base_from_legacy = if provider == raw_provider || custom_fallback {
        legacy_base.clone().unwrap_or_default()
    } else {
        String::new()
    };
    let base = if !base_from_map.is_empty() {
        base_from_map
    } else if !base_from_legacy.is_empty() {
        base_from_legacy
    } else {
        preset.map(|item| item.base.to_string()).unwrap_or_default()
    };
    let base = normalize_ai_base(&base);
    if !base.is_empty() {
        bases.insert(provider.clone(), base.clone());
    }

    let model_from_map = models.get(&provider).cloned().unwrap_or_default();
    let model_from_legacy = if provider == raw_provider || custom_fallback {
        legacy_model.clone().unwrap_or_default()
    } else {
        String::new()
    };
    let model = if !model_from_map.is_empty() {
        model_from_map
    } else if !model_from_legacy.is_empty() {
        model_from_legacy
    } else {
        preset
            .map(|item| item.model.to_string())
            .unwrap_or_default()
    };
    if !model.is_empty() {
        models.insert(provider.clone(), model.clone());
    }

    let key = keys.get(&provider).cloned().unwrap_or_default();
    if !key.is_empty() {
        keys.insert(provider.clone(), key.clone());
    }
    let thinking = preset
        .map(|item| item.supports_thinking && thinking_map.get(&provider).copied().unwrap_or(true))
        .unwrap_or(false);
    if preset.is_some() {
        thinking_map.insert(provider.clone(), thinking);
    }

    Ok(ImportedAiProfile {
        provider,
        base,
        model,
        key,
        thinking,
        models,
        bases,
        keys,
        thinking_map,
    })
}

fn read_json(path: &Path) -> Option<Value> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub(crate) fn decrypt_secret_value(value: &str, dir: &Path) -> Option<String> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if let Some(encoded) = value.strip_prefix("plain:") {
        let bytes = base64_decode(encoded)?;
        return Some(String::from_utf8_lossy(&bytes).trim().to_string());
    }
    if let Some(encoded) = value.strip_prefix("enc:") {
        let raw = base64_decode(encoded)?;
        // Chromium OSCrypt v10: "v10" | 12-byte nonce | ciphertext | 16-byte tag.
        if raw.len() < 3 + 12 + 16 || &raw[..3] != b"v10" {
            return None;
        }
        let key = os_crypt_key(dir)?;
        let nonce = &raw[3..15];
        let tag = &raw[raw.len() - 16..];
        let ciphertext = &raw[15..raw.len() - 16];
        let plain = aes_256_gcm_decrypt(&key, nonce, ciphertext, tag)?;
        return Some(String::from_utf8_lossy(&plain).trim().to_string());
    }
    Some(value.to_string())
}

fn os_crypt_key(dir: &Path) -> Option<Vec<u8>> {
    let local_state = read_json(&dir.join("Local State"))?;
    let encoded = local_state
        .get("os_crypt")?
        .get("encrypted_key")?
        .as_str()?;
    let raw = base64_decode(encoded)?;
    let protected = raw.strip_prefix(b"DPAPI")?;
    let key = dpapi_unprotect(protected)?;
    (key.len() == 32).then_some(key)
}

#[cfg(windows)]
fn dpapi_unprotect(data: &[u8]) -> Option<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CRYPT_INTEGER_BLOB, CryptUnprotectData};

    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(data.len()).ok()?,
        pbData: data.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return None;
    }
    let result =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe {
        LocalFree(output.pbData as *mut core::ffi::c_void);
    }
    Some(result)
}

#[cfg(not(windows))]
fn dpapi_unprotect(_data: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(windows)]
fn aes_256_gcm_decrypt(key: &[u8], nonce: &[u8], ciphertext: &[u8], tag: &[u8]) -> Option<Vec<u8>> {
    use windows_sys::Win32::Security::Cryptography::{
        BCRYPT_AES_ALGORITHM, BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO,
        BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO_VERSION, BCRYPT_CHAINING_MODE, BCRYPT_OBJECT_LENGTH,
        BCryptCloseAlgorithmProvider, BCryptDecrypt, BCryptDestroyKey, BCryptGenerateSymmetricKey,
        BCryptGetProperty, BCryptOpenAlgorithmProvider, BCryptSetProperty,
    };
    if key.len() != 32 || nonce.len() != 12 || tag.len() != 16 {
        return None;
    }
    unsafe {
        let mut algorithm = std::ptr::null_mut();
        if BCryptOpenAlgorithmProvider(&mut algorithm, BCRYPT_AES_ALGORITHM, std::ptr::null(), 0)
            < 0
        {
            return None;
        }
        let mut output = None;
        let mode: Vec<u16> = "ChainingModeGCM"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let chain_ok = BCryptSetProperty(
            algorithm,
            BCRYPT_CHAINING_MODE,
            mode.as_ptr() as *const u8,
            (mode.len() * 2) as u32,
            0,
        ) >= 0;
        if chain_ok {
            let mut object_length: u32 = 0;
            let mut written: u32 = 0;
            let object_ok = BCryptGetProperty(
                algorithm,
                BCRYPT_OBJECT_LENGTH,
                &mut object_length as *mut u32 as *mut u8,
                std::mem::size_of::<u32>() as u32,
                &mut written,
                0,
            ) >= 0
                && object_length > 0;
            if object_ok {
                let mut key_object = vec![0u8; object_length as usize];
                let mut key_handle = std::ptr::null_mut();
                let key_ok = BCryptGenerateSymmetricKey(
                    algorithm,
                    &mut key_handle,
                    key_object.as_mut_ptr(),
                    key_object.len() as u32,
                    key.as_ptr(),
                    key.len() as u32,
                    0,
                ) >= 0;
                if key_ok {
                    let mut nonce_buffer = nonce.to_vec();
                    let mut tag_buffer = tag.to_vec();
                    let mut info = BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO {
                        cbSize: std::mem::size_of::<BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO>() as u32,
                        dwInfoVersion: BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO_VERSION,
                        pbNonce: nonce_buffer.as_mut_ptr(),
                        cbNonce: nonce_buffer.len() as u32,
                        pbAuthData: std::ptr::null_mut(),
                        cbAuthData: 0,
                        pbTag: tag_buffer.as_mut_ptr(),
                        cbTag: tag_buffer.len() as u32,
                        pbMacContext: std::ptr::null_mut(),
                        cbMacContext: 0,
                        cbAAD: 0,
                        cbData: 0,
                        dwFlags: 0,
                    };
                    let mut plaintext = vec![0u8; ciphertext.len()];
                    let mut produced: u32 = 0;
                    let status = BCryptDecrypt(
                        key_handle,
                        ciphertext.as_ptr(),
                        ciphertext.len() as u32,
                        &mut info as *mut _ as *const core::ffi::c_void,
                        std::ptr::null_mut(),
                        0,
                        plaintext.as_mut_ptr(),
                        plaintext.len() as u32,
                        &mut produced,
                        0,
                    );
                    if status >= 0 {
                        plaintext.truncate(produced as usize);
                        output = Some(plaintext);
                    }
                    BCryptDestroyKey(key_handle);
                }
            }
        }
        BCryptCloseAlgorithmProvider(algorithm, 0);
        output
    }
}

#[cfg(not(windows))]
fn aes_256_gcm_decrypt(
    _key: &[u8],
    _nonce: &[u8],
    _ciphertext: &[u8],
    _tag: &[u8],
) -> Option<Vec<u8>> {
    None
}

fn base64_decode(input: &str) -> Option<Vec<u8>> {
    let mut output = Vec::with_capacity(input.len() * 3 / 4 + 3);
    let mut buffer: u32 = 0;
    let mut bits = 0u32;
    for byte in input.bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        if byte == b'=' {
            break;
        }
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return None,
        };
        buffer = (buffer << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            output.push((buffer >> bits) as u8);
            buffer &= (1u32 << bits) - 1;
        }
    }
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ebookcraft-uvreader-{tag}-{}-{}",
            std::process::id(),
            ebookcraft_core::now_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("data")).unwrap();
        dir
    }

    #[test]
    fn base64_decoder_handles_padding_and_whitespace() {
        assert_eq!(base64_decode("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(base64_decode(" aGVs\nbG8= ").unwrap(), b"hello");
        assert_eq!(base64_decode("").unwrap(), b"");
        assert!(base64_decode("not base64!").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn aes_gcm_decrypts_known_vector() {
        let key = [0u8; 32];
        let nonce = [0u8; 12];
        let plain = aes_256_gcm_decrypt(
            &key,
            &nonce,
            &hex_bytes("a6c22c5122401c017522a1"),
            &hex_bytes("abb09809c04b9316629264b4ab744e2c"),
        )
        .unwrap();
        assert_eq!(plain, b"hello world");
        assert!(
            aes_256_gcm_decrypt(
                &key,
                &nonce,
                &hex_bytes("a6c22c5122401c017522a1"),
                &hex_bytes("00000000000000000000000000000000"),
            )
            .is_none(),
            "bad auth tag must fail"
        );
    }

    #[test]
    fn imports_uvreader_provider_maps_and_plain_secret() {
        let dir = temp_dir("plain");
        fs::write(
            dir.join("data").join("data.json"),
            serde_json::json!({
                "settings": {
                    "aiProvider": "opencode-go",
                    "aiModels": { "deepseek": "deepseek-v4-flash", "opencode-go": "deepseek-v4.1-flash" },
                    "aiBases": { "opencode-go": "https://opencode.ai/zen/go/v1/" },
                    "aiSecrets": { "opencode-go": "secret-oc" },
                    "aiThinking": { "opencode-go": true, "deepseek": false },
                    "aiModel": "legacy-model",
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("secrets.json"),
            serde_json::json!({ "secret-oc": "plain:aGVsbG8ta2V5" }).to_string(),
        )
        .unwrap();
        let profile = load_uvreader_ai_profile_from(&dir).unwrap();
        assert_eq!(profile.provider, "opencode-go");
        assert_eq!(profile.base, "https://opencode.ai/zen/go/v1");
        assert_eq!(profile.model, "deepseek-v4.1-flash");
        assert_eq!(profile.key, "hello-key");
        assert_eq!(profile.keys.get("opencode-go").unwrap(), "hello-key");
        assert!(profile.thinking);
        assert_eq!(profile.models.get("deepseek").unwrap(), "deepseek-v4-flash");
        assert_eq!(profile.provider_label(), "OpenCode Go");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn migrates_unknown_uvreader_provider_to_custom_endpoint() {
        let dir = temp_dir("custom");
        fs::write(
            dir.join("data").join("data.json"),
            serde_json::json!({
                "settings": {
                    "aiProvider": "siliconflow",
                    "aiBases": { "siliconflow": "https://api.siliconflow.cn/v1" },
                    "aiModels": { "siliconflow": "Qwen/Qwen3-8B" },
                    "aiSecret": "secret-old"
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("secrets.json"),
            serde_json::json!({ "secret-old": "plain:b2xkLWtleQ==" }).to_string(),
        )
        .unwrap();
        let profile = load_uvreader_ai_profile_from(&dir).unwrap();
        assert_eq!(profile.provider, "custom");
        assert_eq!(profile.base, "https://api.siliconflow.cn/v1");
        assert_eq!(profile.model, "Qwen/Qwen3-8B");
        assert_eq!(profile.key, "old-key");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn loads_real_uvreader_profile_when_data_dir_is_set() {
        let Some(dir) = std::env::var_os("EBOOKCRAFT_UVREADER_DATA_DIR") else {
            return;
        };
        let profile = load_uvreader_ai_profile_from(Path::new(&dir))
            .expect("real UV Reader profile should import");
        assert!(!profile.provider.is_empty());
        assert!(!profile.base.is_empty());
        assert!(!profile.model.is_empty());
        assert!(
            profile.key.len() >= 8,
            "expected a decrypted UV Reader secret"
        );
    }

    fn hex_bytes(value: &str) -> Vec<u8> {
        (0..value.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&value[index..index + 2], 16).unwrap())
            .collect()
    }
}
