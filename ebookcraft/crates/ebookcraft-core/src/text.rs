/// Character/line counters for a draft.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TextStats {
    pub chars: usize,
    pub lines: usize,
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
}
