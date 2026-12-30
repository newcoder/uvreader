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

pub const APP_BG: Rgba = hex_color(0xf5f2ec);
pub const PANEL_BG: Rgba = hex_color(0xfbf9f5);
pub const CARD_BG: Rgba = hex_color(0xfffefa);
pub const INK: Rgba = hex_color(0x1f2522);
pub const MUTED: Rgba = hex_color(0x737a73);
pub const FAINT: Rgba = hex_color(0x9ca39b);
pub const LINE: Rgba = hex_color(0xe3ded4);
pub const LINE_STRONG: Rgba = hex_color(0xd3ccc0);
pub const DASH_LINE: Rgba = hex_color(0xcfc7b9);
pub const ACTIVE_BG: Rgba = hex_color(0xeeeae2);
pub const GREEN: Rgba = hex_color(0x2f6b5a);
pub const GREEN_HOVER: Rgba = hex_color(0x275b4c);
pub const GREEN_ACTIVE: Rgba = hex_color(0x214f42);
pub const GREEN_SOFT: Rgba = hex_color(0xe9f1ec);
pub const GREEN_LINE: Rgba = hex_color(0xcfded7);
pub const BLUE: Rgba = hex_color(0x3f6f9e);
pub const BLUE_SOFT: Rgba = hex_color(0xeaf1f8);
pub const AMBER: Rgba = hex_color(0xad6b16);
pub const AMBER_SOFT: Rgba = hex_color(0xfbf0dc);
pub const AMBER_LINE: Rgba = hex_color(0xebd7b7);
pub const RED: Rgba = hex_color(0xb42318);
pub const RED_SOFT: Rgba = hex_color(0xfbe9e7);
pub const RED_LINE: Rgba = hex_color(0xefc7c2);
pub const COVER_WARM: Rgba = hex_color(0x8b5c45);
pub const COVER_BLUE: Rgba = hex_color(0x3e576d);
// Template cover palettes mirror apps/desktop/src/shared/book-styles.js.
pub const COVER_PALETTE_WARM_BG: Rgba = hex_color(0xf3ece1);
pub const COVER_PALETTE_WARM_FG: Rgba = hex_color(0x3a3228);
pub const COVER_PALETTE_WARM_ACCENT: Rgba = hex_color(0xa8895f);
pub const COVER_PALETTE_WARM_SUB: Rgba = hex_color(0x6f6656);
pub const COVER_PALETTE_PAPER_BG: Rgba = hex_color(0xf7f6f3);
pub const COVER_PALETTE_PAPER_FG: Rgba = hex_color(0x1f1f1f);
pub const COVER_PALETTE_PAPER_ACCENT: Rgba = hex_color(0x8a8f98);
pub const COVER_PALETTE_PAPER_SUB: Rgba = hex_color(0x5f6368);
pub const COVER_PALETTE_CELADON_BG: Rgba = hex_color(0xeef3ee);
pub const COVER_PALETTE_CELADON_FG: Rgba = hex_color(0x26312b);
pub const COVER_PALETTE_CELADON_ACCENT: Rgba = hex_color(0x6e9179);
pub const COVER_PALETTE_CELADON_SUB: Rgba = hex_color(0x5b6a5f);
pub const COVER_PALETTE_INK_BG: Rgba = hex_color(0x14161a);
pub const COVER_PALETTE_INK_FG: Rgba = hex_color(0xece7dd);
pub const COVER_PALETTE_INK_ACCENT: Rgba = hex_color(0xd8b26a);
pub const COVER_PALETTE_INK_SUB: Rgba = hex_color(0x9aa0a6);
pub const WHITE: Rgba = hex_color(0xffffff);
pub const PANE_SOURCE_BG: Rgba = hex_color(0xf0ece4);
pub const PANE_BOOK_BG: Rgba = hex_color(0xebe7df);
pub const EDITOR_BG: Rgba = hex_color(0xfdfbf7);
pub const WARN_ROW_BG: Rgba = hex_color(0xfdf7ea);
pub const SHIMMER_BASE: Rgba = hex_color(0xeee8dc);
pub const SHIMMER_LIGHT: Rgba = hex_color(0xf8f3e9);
pub const BBOX_BORDER: Rgba = hex_color(0xd4483b);
pub const BBOX_FILL: Rgba = Rgba {
    r: 1.0,
    g: 0.83,
    b: 0.25,
    a: 0.22,
};
pub const BBOX_MUTED_BORDER: Rgba = Rgba {
    r: 0x3f as f32 / 255.0,
    g: 0x6f as f32 / 255.0,
    b: 0x9e as f32 / 255.0,
    a: 0.85,
};
pub const BBOX_MUTED_FILL: Rgba = Rgba {
    r: 0x3f as f32 / 255.0,
    g: 0x6f as f32 / 255.0,
    b: 0x9e as f32 / 255.0,
    a: 0.10,
};
