//! Design tokens. This is the only module that should contain raw hex colors.

use gpui_kit::Rgba;

pub(crate) const fn hex_color(hex: u32) -> Rgba {
    let bytes = hex.to_be_bytes();
    Rgba {
        r: bytes[1] as f32 / 255.0,
        g: bytes[2] as f32 / 255.0,
        b: bytes[3] as f32 / 255.0,
        a: 1.0,
    }
}

pub const APP_BG: Rgba = hex_color(0xf6f3ec);
pub const PANEL_BG: Rgba = hex_color(0xfbf9f4);
pub const CARD_BG: Rgba = hex_color(0xffffff);
pub const INK: Rgba = hex_color(0x2b2a26);
pub const MUTED: Rgba = hex_color(0x6d675b);
pub const FAINT: Rgba = hex_color(0x8a8578);
pub const LINE: Rgba = hex_color(0xe3dccd);
pub const GREEN: Rgba = hex_color(0x2f6b4f);
pub const GREEN_SOFT: Rgba = hex_color(0xeaf0e9);
pub const GREEN_LINE: Rgba = hex_color(0xc9d9cd);
pub const AMBER: Rgba = hex_color(0xa3641a);
pub const AMBER_SOFT: Rgba = hex_color(0xfff4e5);
pub const AMBER_LINE: Rgba = hex_color(0xefd7b5);
pub const RED: Rgba = hex_color(0xb0442f);
pub const RED_SOFT: Rgba = hex_color(0xfbeeea);
pub const RED_LINE: Rgba = hex_color(0xe3b8ad);
pub const WHITE: Rgba = hex_color(0xffffff);
