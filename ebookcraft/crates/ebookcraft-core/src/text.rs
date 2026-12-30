use encoding_rs::{GB18030, UTF_16BE, UTF_16LE};

/// Character/line counters for a draft.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TextStats {
    pub chars: usize,
    pub lines: usize,
}

fn strip_bom(text: &str) -> String {
    text.strip_prefix('\u{feff}').unwrap_or(text).to_string()
}

// UTF-16 ASCII/CJK text contains many NUL bytes; UTF-8/GBK plain text almost
// never does. Mirrors UV Reader's shared `decodeText` heuristic.
fn nul_ratio(bytes: &[u8]) -> f32 {
    const SAMPLE: usize = 16 * 1024;
    let total = bytes.len().min(SAMPLE);
    if total == 0 {
        return 0.0;
    }
    let zeros = bytes[..total].iter().filter(|byte| **byte == 0).count();
    zeros as f32 / total as f32
}

fn text_quality(text: &str) -> i64 {
    let mut score = 0_i64;
    for ch in text.chars() {
        let code = ch as u32;
        score += match code {
            0x0a | 0x0d | 0x09 => 1,
            0x20..=0x7e => 2,
            0x4e00..=0x9fff => 3,
            0x3000..=0x303f | 0xff00..=0xffef => 3,
            0x2000..=0x206f => 1,
            0x00..=0x1f | 0xfffd => -6,
            _ => -2,
        };
    }
    score
}

/// Decode a plain-text source file.
///
/// Order: BOM (UTF-8 / UTF-16 LE / UTF-16 BE) → NUL-heavy input tried as both
/// UTF-16 byte orders → strict UTF-8 → GB18030 (common for Chinese `.txt`
/// books) → lossy UTF-8. The result never keeps a leading BOM.
pub fn decode_text_bytes(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        return strip_bom(&String::from_utf8_lossy(&bytes[3..]));
    }
    if bytes.starts_with(&[0xff, 0xfe]) {
        return strip_bom(&UTF_16LE.decode_without_bom_handling(&bytes[2..]).0);
    }
    if bytes.starts_with(&[0xfe, 0xff]) {
        return strip_bom(&UTF_16BE.decode_without_bom_handling(&bytes[2..]).0);
    }
    if nul_ratio(bytes) > 0.05 {
        let le = strip_bom(&UTF_16LE.decode_without_bom_handling(bytes).0);
        let be = strip_bom(&UTF_16BE.decode_without_bom_handling(bytes).0);
        return if text_quality(&le) >= text_quality(&be) {
            le
        } else {
            be
        };
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return strip_bom(text);
    }
    strip_bom(&GB18030.decode_without_bom_handling(bytes).0)
}

/// Count Unicode scalar values excluding `\r`, and lines by `\n`.
///
/// This is intentionally simple: the UI may display "字符" and "行", but the
/// canonical annotation-aware stats come from the annotation scanner once it is
/// ported from the prototype.
pub fn text_stats(text: &str) -> TextStats {
    let chars = text.chars().filter(|character| *character != '\r').count();
    let lines = if text.is_empty() {
        0
    } else {
        text.lines().count()
    };
    TextStats { chars, lines }
}

/// Stable, non-cryptographic content fingerprint (FNV-1a 64-bit).
///
/// Used for "has the draft changed since this version?" checks, not for
/// security. A cryptographic hash can replace it later without changing the
/// storage shape (the value is an opaque string).
pub fn content_hash(text: &str) -> String {
    content_hash_bytes(text.as_bytes())
}

pub fn content_hash_bytes(bytes: &[u8]) -> String {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_unicode_without_carriage_returns() {
        let stats = text_stats("标题\r\n正文\n");
        assert_eq!(stats.chars, 6);
        assert_eq!(stats.lines, 2);
        assert_eq!(text_stats("").lines, 0);
    }

    #[test]
    fn hash_changes_with_content() {
        assert_eq!(content_hash("abc"), content_hash("abc"));
        assert_ne!(content_hash("abc"), content_hash("abd"));
        assert_eq!(content_hash("").len(), 16);
    }

    #[test]
    fn decodes_utf8_bom_utf16_and_gb18030_text_files() {
        let mut utf8_bom = vec![0xef, 0xbb, 0xbf];
        utf8_bom.extend_from_slice("第一章 潮汐\r\n正文".as_bytes());
        assert_eq!(decode_text_bytes(&utf8_bom), "第一章 潮汐\r\n正文");

        let utf16le: Vec<u8> = [0xff, 0xfe]
            .into_iter()
            .chain("第一章".encode_utf16().flat_map(u16::to_le_bytes))
            .collect();
        assert_eq!(decode_text_bytes(&utf16le), "第一章");

        let utf16be: Vec<u8> = [0xfe, 0xff]
            .into_iter()
            .chain("第二章".encode_utf16().flat_map(u16::to_be_bytes))
            .collect();
        assert_eq!(decode_text_bytes(&utf16be), "第二章");

        // UTF-16 without BOM: NUL-heuristic picks the correct byte order.
        let utf16le_no_bom: Vec<u8> = "Hello 世界"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        assert_eq!(decode_text_bytes(&utf16le_no_bom), "Hello 世界");

        let (gb, _, had_errors) = GB18030.encode("中文测试");
        assert!(!had_errors);
        assert_eq!(decode_text_bytes(&gb), "中文测试");
        assert_eq!(decode_text_bytes(&[]), "");
    }
}
