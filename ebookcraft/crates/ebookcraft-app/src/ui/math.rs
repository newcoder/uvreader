//! Lightweight math layout for the paper preview.
//!
//! Converts a practical LaTeX subset or MathML into a small layout tree and
//! renders it with GPUI flex primitives (fractions, roots, scripts, accents)
//! instead of collapsing formulas to one plain-text line.

use gpui_kit::component::label::Label;
use gpui_kit::{AnyElement, IntoElement, ParentElement, Rgba, Styled, div, px};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum MathNode {
    Row(Vec<MathNode>),
    Text(String),
    Frac(Box<MathNode>, Box<MathNode>),
    Sqrt(Box<MathNode>),
    Sup(Box<MathNode>, Box<MathNode>),
    Sub(Box<MathNode>, Box<MathNode>),
    SubSup(Box<MathNode>, Box<MathNode>, Box<MathNode>),
    Accent(Box<MathNode>, char),
    Matrix(Vec<Vec<MathNode>>),
    Delimited {
        open: String,
        close: String,
        inner: Box<MathNode>,
    },
    /// Horizontal space in hundredths of an em.
    Space(u8),
    Newline,
}

impl MathNode {
    pub(crate) fn row(nodes: Vec<MathNode>) -> Self {
        let mut output = Vec::with_capacity(nodes.len());
        for node in nodes {
            match node {
                MathNode::Row(inner) => output.extend(inner),
                MathNode::Text(text) if text.is_empty() => {}
                MathNode::Space(0) => {}
                other => output.push(other),
            }
        }
        match output.len() {
            0 => MathNode::Row(Vec::new()),
            1 => output.pop().unwrap_or(MathNode::Row(Vec::new())),
            _ => MathNode::Row(output),
        }
    }

    pub(crate) fn empty() -> Self {
        MathNode::Row(Vec::new())
    }

    pub(crate) fn is_empty(&self) -> bool {
        match self {
            MathNode::Row(items) => items.iter().all(MathNode::is_empty),
            MathNode::Text(text) => text.trim().is_empty(),
            MathNode::Newline => true,
            _ => false,
        }
    }
}

pub(crate) fn parse_latex(input: &str) -> MathNode {
    let mut parser = LatexParser {
        chars: input.chars().collect(),
        pos: 0,
    };
    MathNode::row(parser.parse_sequence(None))
}

struct LatexParser {
    chars: Vec<char>,
    pos: usize,
}

impl LatexParser {
    fn peek(&self) -> Option<char> {
        self.chars.get(self.pos).copied()
    }

    fn bump(&mut self) -> Option<char> {
        let ch = self.peek()?;
        self.pos += 1;
        Some(ch)
    }

    fn skip_spaces(&mut self) {
        while matches!(self.peek(), Some(ch) if ch.is_whitespace()) {
            self.pos += 1;
        }
    }

    fn parse_sequence(&mut self, stop: Option<char>) -> Vec<MathNode> {
        let mut nodes = Vec::new();
        loop {
            self.skip_spaces();
            let Some(ch) = self.peek() else {
                break;
            };
            if Some(ch) == stop {
                self.pos += 1;
                break;
            }
            if ch == '}' {
                self.pos += 1;
                continue;
            }
            let base = self.parse_primary();
            nodes.push(self.parse_scripts(base));
        }
        nodes
    }

    fn parse_primary(&mut self) -> MathNode {
        self.skip_spaces();
        let Some(ch) = self.bump() else {
            return MathNode::empty();
        };
        match ch {
            '{' => MathNode::row(self.parse_sequence(Some('}'))),
            '&' => MathNode::Space(60),
            '~' => MathNode::Space(35),
            '\\' => self.parse_command(),
            '\'' => MathNode::Text("′".to_string()),
            '}' => MathNode::empty(),
            _ => {
                let mut text = String::new();
                text.push(ch);
                while let Some(next) = self.peek() {
                    if next.is_whitespace()
                        || matches!(next, '\\' | '{' | '}' | '^' | '_' | '&' | '~' | '\'')
                    {
                        break;
                    }
                    text.push(next);
                    self.pos += 1;
                }
                MathNode::Text(normalize_plain(&text))
            }
        }
    }

    fn parse_argument(&mut self) -> MathNode {
        self.skip_spaces();
        match self.peek() {
            Some('{') => {
                self.pos += 1;
                MathNode::row(self.parse_sequence(Some('}')))
            }
            Some('\\') => {
                self.pos += 1;
                self.parse_command()
            }
            Some(ch) => {
                self.pos += 1;
                MathNode::Text(ch.to_string())
            }
            None => MathNode::empty(),
        }
    }

    fn parse_scripts(&mut self, mut base: MathNode) -> MathNode {
        let mut sup: Option<MathNode> = None;
        let mut sub: Option<MathNode> = None;
        let mut primes = 0usize;
        loop {
            self.skip_spaces();
            match self.peek() {
                Some('^') => {
                    self.pos += 1;
                    let arg = self.parse_argument();
                    if let Some(previous) = sup.replace(arg) {
                        base = MathNode::Sup(Box::new(base), Box::new(previous));
                    }
                }
                Some('_') => {
                    self.pos += 1;
                    let arg = self.parse_argument();
                    if let Some(previous) = sub.replace(arg) {
                        base = MathNode::Sub(Box::new(base), Box::new(previous));
                    }
                }
                Some('\'') => {
                    self.pos += 1;
                    primes += 1;
                }
                _ => break,
            }
        }
        if primes > 0 {
            let prime = MathNode::Text("′".repeat(primes));
            sup = Some(match sup.take() {
                Some(existing) => MathNode::row(vec![existing, prime]),
                None => prime,
            });
        }
        match (sub, sup) {
            (Some(sub), Some(sup)) => {
                MathNode::SubSup(Box::new(base), Box::new(sub), Box::new(sup))
            }
            (None, Some(sup)) => MathNode::Sup(Box::new(base), Box::new(sup)),
            (Some(sub), None) => MathNode::Sub(Box::new(base), Box::new(sub)),
            (None, None) => base,
        }
    }

    fn parse_command(&mut self) -> MathNode {
        let Some(first) = self.bump() else {
            return MathNode::empty();
        };
        if first.is_ascii_alphabetic() {
            let mut name = String::new();
            name.push(first);
            while let Some(ch) = self.peek() {
                if ch.is_ascii_alphabetic() {
                    name.push(ch);
                    self.pos += 1;
                } else {
                    break;
                }
            }
            return self.parse_named_command(&name);
        }
        match first {
            '\\' => MathNode::Newline,
            ',' => MathNode::Space(18),
            ';' => MathNode::Space(28),
            ':' => MathNode::Space(22),
            '!' => MathNode::Space(0),
            ' ' => MathNode::Space(35),
            '{' => MathNode::Text("{".to_string()),
            '}' => MathNode::Text("}".to_string()),
            '|' => MathNode::Text("‖".to_string()),
            '%' => MathNode::Text("%".to_string()),
            '_' => MathNode::Text("_".to_string()),
            '&' => MathNode::Text("&".to_string()),
            '#' => MathNode::Text("#".to_string()),
            '$' => MathNode::Text("$".to_string()),
            other => MathNode::Text(other.to_string()),
        }
    }

    fn parse_named_command(&mut self, name: &str) -> MathNode {
        if matches!(name, "frac" | "dfrac" | "tfrac" | "cfrac") {
            let numerator = self.parse_argument();
            let denominator = self.parse_argument();
            return MathNode::Frac(Box::new(numerator), Box::new(denominator));
        }
        if name == "sqrt" {
            self.skip_spaces();
            if self.peek() == Some('[') {
                self.pos += 1;
                while let Some(ch) = self.bump() {
                    if ch == ']' {
                        break;
                    }
                }
            }
            return MathNode::Sqrt(Box::new(self.parse_argument()));
        }
        if name == "begin" {
            let environment = self.read_raw_group();
            if environment == "array" {
                let _ = self.read_raw_group();
            }
            return self.parse_environment(&environment);
        }
        if name == "end" {
            let _ = self.read_raw_group();
            return MathNode::empty();
        }
        if name == "tag" {
            let raw = self.read_raw_group();
            return if raw.trim().is_empty() {
                MathNode::empty()
            } else {
                MathNode::row(vec![
                    MathNode::Space(100),
                    MathNode::Text(format!("({})", raw.trim())),
                ])
            };
        }
        if matches!(
            name,
            "left" | "right" | "middle" | "big" | "Big" | "bigg" | "Bigg"
        ) {
            let delimiter = self.read_delimiter();
            return if delimiter.is_empty() {
                MathNode::empty()
            } else {
                MathNode::Text(delimiter)
            };
        }
        if let Some(combining) = accent_combining(name) {
            let argument = self.parse_argument();
            return if name == "underline" {
                argument
            } else {
                MathNode::Accent(Box::new(argument), combining)
            };
        }
        if matches!(
            name,
            "text"
                | "textrm"
                | "texttt"
                | "textsf"
                | "textbf"
                | "textit"
                | "mathrm"
                | "mathbf"
                | "mathit"
                | "mathsf"
                | "mathtt"
                | "mathcal"
                | "mathbb"
                | "operatorname"
                | "mbox"
        ) {
            let raw = self.read_raw_group();
            let text = if name == "mathbb" {
                raw.chars()
                    .map(|ch| match ch {
                        'R' => 'ℝ',
                        'N' => 'ℕ',
                        'Z' => 'ℤ',
                        'Q' => 'ℚ',
                        'C' => 'ℂ',
                        'P' => 'ℙ',
                        'H' => 'ℍ',
                        other => other,
                    })
                    .collect()
            } else {
                raw
            };
            return MathNode::Text(text);
        }
        if matches!(
            name,
            "label"
                | "nonumber"
                | "notag"
                | "limits"
                | "nolimits"
                | "displaystyle"
                | "textstyle"
                | "scriptstyle"
                | "scriptscriptstyle"
        ) {
            if name == "label" {
                let _ = self.read_raw_group();
            }
            return MathNode::empty();
        }
        match name {
            "quad" => return MathNode::Space(100),
            "qquad" => return MathNode::Space(200),
            "enspace" => return MathNode::Space(50),
            "thinspace" | "nobreakspace" => return MathNode::Space(18),
            "hspace" => {
                let _ = self.read_raw_group();
                return MathNode::Space(50);
            }
            "mod" => return MathNode::Text(" mod ".to_string()),
            "pmod" => {
                let raw = self.read_raw_group();
                return MathNode::row(vec![
                    MathNode::Space(60),
                    MathNode::Text(format!("(mod {})", raw.trim())),
                ]);
            }
            _ => {}
        }
        if let Some(symbol) = symbol_for_command(name) {
            return MathNode::Text(symbol.to_string());
        }
        MathNode::Text(name.to_string())
    }

    fn starts_with_end_environment(&self) -> bool {
        if self.chars.get(self.pos) != Some(&'\\') {
            return false;
        }
        let expected = ['e', 'n', 'd'];
        if expected
            .iter()
            .enumerate()
            .any(|(offset, ch)| self.chars.get(self.pos + 1 + offset) != Some(ch))
        {
            return false;
        }
        !matches!(self.chars.get(self.pos + 4), Some(ch) if ch.is_ascii_alphabetic())
    }

    fn parse_environment(&mut self, environment: &str) -> MathNode {
        let mut rows: Vec<Vec<MathNode>> = vec![Vec::new()];
        let mut cell: Vec<MathNode> = Vec::new();
        while self.pos < self.chars.len() {
            self.skip_spaces();
            if self.pos >= self.chars.len() {
                break;
            }
            if self.starts_with_end_environment() {
                self.pos += 4;
                let _ = self.read_raw_group();
                break;
            }
            let ch = self.chars[self.pos];
            if ch == '\\' && self.chars.get(self.pos + 1) == Some(&'\\') {
                self.pos += 2;
                if let Some(current_row) = rows.last_mut() {
                    current_row.push(MathNode::row(cell));
                }
                cell = Vec::new();
                rows.push(Vec::new());
                self.skip_spaces();
                if self.peek() == Some('[') {
                    self.pos += 1;
                    while let Some(next) = self.bump() {
                        if next == ']' {
                            break;
                        }
                    }
                }
                continue;
            }
            if ch == '&' {
                self.pos += 1;
                if let Some(current_row) = rows.last_mut() {
                    current_row.push(MathNode::row(cell));
                }
                cell = Vec::new();
                continue;
            }
            let base = self.parse_primary();
            cell.push(self.parse_scripts(base));
        }
        let has_cells = rows.last().is_some_and(|row| !row.is_empty());
        if (has_cells || !cell.is_empty())
            && let Some(current_row) = rows.last_mut()
        {
            current_row.push(MathNode::row(cell));
        }
        while rows.last().is_some_and(Vec::is_empty) {
            rows.pop();
        }
        if rows.is_empty() {
            return MathNode::empty();
        }
        let matrix = MathNode::Matrix(rows);
        match environment {
            "pmatrix" => MathNode::Delimited {
                open: "(".to_string(),
                close: ")".to_string(),
                inner: Box::new(matrix),
            },
            "bmatrix" => MathNode::Delimited {
                open: "[".to_string(),
                close: "]".to_string(),
                inner: Box::new(matrix),
            },
            "Bmatrix" => MathNode::Delimited {
                open: "{".to_string(),
                close: "}".to_string(),
                inner: Box::new(matrix),
            },
            "vmatrix" => MathNode::Delimited {
                open: "|".to_string(),
                close: "|".to_string(),
                inner: Box::new(matrix),
            },
            "Vmatrix" => MathNode::Delimited {
                open: "‖".to_string(),
                close: "‖".to_string(),
                inner: Box::new(matrix),
            },
            "cases" => MathNode::Delimited {
                open: "{".to_string(),
                close: String::new(),
                inner: Box::new(matrix),
            },
            _ => matrix,
        }
    }

    fn read_raw_group(&mut self) -> String {
        self.skip_spaces();
        if self.peek() != Some('{') {
            return self.bump().map(String::from).unwrap_or_default();
        }
        self.pos += 1;
        let mut depth = 1usize;
        let mut raw = String::new();
        while let Some(ch) = self.bump() {
            match ch {
                '{' => {
                    depth += 1;
                    raw.push(ch);
                }
                '}' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        break;
                    }
                    raw.push(ch);
                }
                other => raw.push(other),
            }
        }
        simplify_text_markup(&raw)
    }

    fn read_delimiter(&mut self) -> String {
        self.skip_spaces();
        match self.bump() {
            Some('\\') => match self.peek() {
                Some(ch) if ch.is_ascii_alphabetic() => {
                    let mut name = String::new();
                    while let Some(next) = self.peek() {
                        if next.is_ascii_alphabetic() {
                            name.push(next);
                            self.pos += 1;
                        } else {
                            break;
                        }
                    }
                    match name.as_str() {
                        "langle" => "⟨".to_string(),
                        "rangle" => "⟩".to_string(),
                        "lvert" | "rvert" | "vert" => "|".to_string(),
                        "lVert" | "rVert" | "Vert" => "‖".to_string(),
                        "lceil" => "⌈".to_string(),
                        "rceil" => "⌉".to_string(),
                        "lfloor" => "⌊".to_string(),
                        "rfloor" => "⌋".to_string(),
                        other => symbol_for_command(other)
                            .map(str::to_string)
                            .unwrap_or_else(|| other.to_string()),
                    }
                }
                Some(ch) => {
                    self.pos += 1;
                    match ch {
                        '{' => "{".to_string(),
                        '}' => "}".to_string(),
                        '|' => "‖".to_string(),
                        other => other.to_string(),
                    }
                }
                None => String::new(),
            },
            Some('.') | None => String::new(),
            Some(ch) => ch.to_string(),
        }
    }
}

fn accent_combining(name: &str) -> Option<char> {
    match name {
        "hat" | "widehat" => Some('\u{0302}'),
        "bar" | "overline" | "underline" => Some('\u{0305}'),
        "tilde" | "widetilde" => Some('\u{0303}'),
        "vec" => Some('\u{20d7}'),
        "dot" => Some('\u{0307}'),
        "ddot" => Some('\u{0308}'),
        "check" => Some('\u{030c}'),
        "acute" => Some('\u{0301}'),
        "grave" => Some('\u{0300}'),
        "breve" => Some('\u{0306}'),
        _ => None,
    }
}

fn normalize_plain(text: &str) -> String {
    text.replace("--", "–").replace("---", "—")
}

fn simplify_text_markup(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    let mut output = String::new();
    let mut index = 0usize;
    while index < chars.len() {
        let ch = chars[index];
        if ch == '\\' && index + 1 < chars.len() {
            let next = chars[index + 1];
            if next.is_ascii_alphabetic() {
                let mut name = String::new();
                let mut cursor = index + 1;
                while cursor < chars.len() && chars[cursor].is_ascii_alphabetic() {
                    name.push(chars[cursor]);
                    cursor += 1;
                }
                if !matches!(name.as_str(), "text" | "mathrm") {
                    if let Some(symbol) = symbol_for_command(&name) {
                        output.push_str(symbol);
                    } else {
                        output.push_str(&name);
                    }
                }
                index = cursor;
                continue;
            }
            match next {
                ',' | ';' | ':' | ' ' => output.push(' '),
                '\\' => output.push('\n'),
                '{' => output.push('{'),
                '}' => output.push('}'),
                '%' => output.push('%'),
                '_' => output.push('_'),
                '&' => output.push('&'),
                '#' => output.push('#'),
                '$' => output.push('$'),
                other => output.push(other),
            }
            index += 2;
            continue;
        }
        if ch != '{' && ch != '}' {
            output.push(ch);
        }
        index += 1;
    }
    output
}

fn symbol_for_command(name: &str) -> Option<&'static str> {
    Some(match name {
        "alpha" => "α",
        "beta" => "β",
        "gamma" => "γ",
        "delta" => "δ",
        "epsilon" | "varepsilon" => "ε",
        "zeta" => "ζ",
        "eta" => "η",
        "theta" | "vartheta" => "θ",
        "iota" => "ι",
        "kappa" | "varkappa" => "κ",
        "lambda" => "λ",
        "mu" => "μ",
        "nu" => "ν",
        "xi" => "ξ",
        "omicron" => "ο",
        "pi" | "varpi" => "π",
        "rho" | "varrho" => "ρ",
        "sigma" | "varsigma" => "σ",
        "tau" => "τ",
        "upsilon" => "υ",
        "phi" | "varphi" => "φ",
        "chi" => "χ",
        "psi" => "ψ",
        "omega" => "ω",
        "Gamma" => "Γ",
        "Delta" => "Δ",
        "Theta" => "Θ",
        "Lambda" => "Λ",
        "Xi" => "Ξ",
        "Pi" => "Π",
        "Sigma" => "Σ",
        "Upsilon" => "Υ",
        "Phi" => "Φ",
        "Psi" => "Ψ",
        "Omega" => "Ω",
        "sum" => "∑",
        "prod" => "∏",
        "coprod" => "∐",
        "int" => "∫",
        "iint" => "∬",
        "iiint" => "∭",
        "oint" => "∮",
        "partial" => "∂",
        "nabla" => "∇",
        "forall" => "∀",
        "exists" => "∃",
        "nexists" => "∄",
        "emptyset" | "varnothing" => "∅",
        "in" => "∈",
        "notin" => "∉",
        "ni" => "∋",
        "subset" => "⊂",
        "supset" => "⊃",
        "subseteq" => "⊆",
        "supseteq" => "⊇",
        "cup" => "∪",
        "cap" => "∩",
        "setminus" => "∖",
        "to" | "rightarrow" => "→",
        "leftarrow" | "gets" => "←",
        "leftrightarrow" => "↔",
        "Rightarrow" | "implies" => "⇒",
        "Leftarrow" => "⇐",
        "Leftrightarrow" | "iff" => "⇔",
        "mapsto" => "↦",
        "uparrow" => "↑",
        "downarrow" => "↓",
        "equiv" => "≡",
        "sim" => "∼",
        "simeq" | "cong" => "≅",
        "propto" => "∝",
        "ll" => "≪",
        "gg" => "≫",
        "le" | "leq" => "≤",
        "ge" | "geq" => "≥",
        "ne" | "neq" => "≠",
        "approx" => "≈",
        "asymp" => "≍",
        "pm" => "±",
        "mp" => "∓",
        "times" => "×",
        "div" => "÷",
        "cdot" => "⋅",
        "ast" => "∗",
        "star" => "⋆",
        "circ" | "degree" => "°",
        "bullet" => "•",
        "oplus" => "⊕",
        "otimes" => "⊗",
        "wedge" | "land" => "∧",
        "vee" | "lor" => "∨",
        "neg" | "lnot" => "¬",
        "angle" => "∠",
        "perp" => "⊥",
        "parallel" => "∥",
        "triangle" => "△",
        "square" => "□",
        "cdots" => "⋯",
        "ldots" | "dots" => "…",
        "vdots" => "⋮",
        "ddots" => "⋱",
        "prime" => "′",
        "hbar" => "ℏ",
        "ell" => "ℓ",
        "Re" => "ℜ",
        "Im" => "ℑ",
        "aleph" => "ℵ",
        "infty" => "∞",
        "langle" => "⟨",
        "rangle" => "⟩",
        "lceil" => "⌈",
        "rceil" => "⌉",
        "lfloor" => "⌊",
        "rfloor" => "⌋",
        "cos" => "cos",
        "sin" => "sin",
        "tan" => "tan",
        "cot" => "cot",
        "sec" => "sec",
        "csc" => "csc",
        "arcsin" => "arcsin",
        "arccos" => "arccos",
        "arctan" => "arctan",
        "sinh" => "sinh",
        "cosh" => "cosh",
        "tanh" => "tanh",
        "log" => "log",
        "ln" => "ln",
        "lg" => "lg",
        "exp" => "exp",
        "lim" => "lim",
        "max" => "max",
        "min" => "min",
        "sup" => "sup",
        "inf" => "inf",
        "det" => "det",
        "dim" => "dim",
        "ker" => "ker",
        "deg" => "deg",
        "gcd" => "gcd",
        "arg" => "arg",
        _ => return None,
    })
}

pub(crate) fn render_math(node: &MathNode, size: f32, color: Rgba) -> AnyElement {
    match node {
        MathNode::Row(items) => render_row(items, size, color),
        MathNode::Text(text) => Label::new(text.clone())
            .text_size(px(size))
            .line_height(px(size * 1.35))
            .font_family("Cambria Math")
            .text_color(color)
            .into_any_element(),
        MathNode::Space(percent) => div()
            .w(px(size * (*percent as f32) / 100.0))
            .h(px(1.0))
            .into_any_element(),
        MathNode::Newline => div().w_full().h(px(0.0)).into_any_element(),
        MathNode::Frac(numerator, denominator) => div()
            .flex()
            .flex_col()
            .items_center()
            .px(px(1.5))
            .child(
                div()
                    .border_b_1()
                    .border_color(color)
                    .px(px(3.0))
                    .pb(px(1.0))
                    .child(render_math(numerator, size * 0.82, color)),
            )
            .child(div().px(px(3.0)).pt(px(1.5)).child(render_math(
                denominator,
                size * 0.82,
                color,
            )))
            .into_any_element(),
        MathNode::Sqrt(inner) => div()
            .flex()
            .items_center()
            .child(
                Label::new("√")
                    .text_size(px(size * 1.05))
                    .font_family("Cambria Math")
                    .text_color(color),
            )
            .child(
                div()
                    .border_t_1()
                    .border_color(color)
                    .pt(px(1.0))
                    .pl(px(3.0))
                    .child(render_math(inner, size, color)),
            )
            .into_any_element(),
        MathNode::Sup(base, sup) => render_script(base, Some(sup), None, size, color),
        MathNode::Sub(base, sub) => render_script(base, None, Some(sub), size, color),
        MathNode::SubSup(base, sub, sup) => render_script(base, Some(sup), Some(sub), size, color),
        MathNode::Matrix(rows) => div()
            .flex()
            .flex_col()
            .items_center()
            .gap(px(3.0))
            .children(rows.iter().map(|row| {
                div()
                    .flex()
                    .items_center()
                    .justify_center()
                    .gap(px(size * 0.9))
                    .children(row.iter().map(|cell| render_math(cell, size, color)))
                    .into_any_element()
            }))
            .into_any_element(),
        MathNode::Delimited { open, close, inner } => {
            let delimiter_size = size * 1.55;
            let mut row = div()
                .flex()
                .items_center()
                .child(
                    Label::new(open.clone())
                        .text_size(px(delimiter_size))
                        .font_family("Cambria Math")
                        .text_color(color),
                )
                .child(render_math(inner, size, color));
            if !close.is_empty() {
                row = row.child(
                    Label::new(close.clone())
                        .text_size(px(delimiter_size))
                        .font_family("Cambria Math")
                        .text_color(color),
                );
            }
            row.into_any_element()
        }
        MathNode::Accent(inner, combining) => match inner.as_ref() {
            MathNode::Text(text) => Label::new(format!("{text}{combining}"))
                .text_size(px(size))
                .line_height(px(size * 1.35))
                .font_family("Cambria Math")
                .text_color(color)
                .into_any_element(),
            other => div()
                .flex()
                .items_center()
                .child(render_math(other, size, color))
                .child(
                    Label::new(combining.to_string())
                        .text_size(px(size))
                        .font_family("Cambria Math")
                        .text_color(color),
                )
                .into_any_element(),
        },
    }
}

fn render_row(items: &[MathNode], size: f32, color: Rgba) -> AnyElement {
    if let Some(index) = items
        .iter()
        .position(|item| matches!(item, MathNode::Newline))
    {
        let before = &items[..index];
        let after = &items[index + 1..];
        let mut column = div().flex().flex_col().items_center().gap(px(4.0));
        if !before.is_empty() {
            column = column.child(render_row(before, size, color));
        }
        if !after.is_empty() {
            column = column.child(render_row(after, size, color));
        }
        return column.into_any_element();
    }
    div()
        .flex()
        .items_center()
        .flex_wrap()
        .children(items.iter().map(|item| render_math(item, size, color)))
        .into_any_element()
}

fn render_script(
    base: &MathNode,
    sup: Option<&MathNode>,
    sub: Option<&MathNode>,
    size: f32,
    color: Rgba,
) -> AnyElement {
    let base_element = render_math(base, size, color);
    let script_size = (size * 0.62).max(7.0);
    match (sup, sub) {
        (Some(sup), Some(sub)) => div()
            .flex()
            .items_center()
            .child(base_element)
            .child(
                div()
                    .flex()
                    .flex_col()
                    .items_start()
                    .child(div().mt(px(-script_size * 0.5)).child(render_math(
                        sup,
                        script_size,
                        color,
                    )))
                    .child(div().mt(px(-script_size * 0.1)).child(render_math(
                        sub,
                        script_size,
                        color,
                    ))),
            )
            .into_any_element(),
        (Some(sup), None) => div()
            .flex()
            .items_start()
            .child(base_element)
            .child(
                div()
                    .mt(px(-script_size * 0.45))
                    .child(render_math(sup, script_size, color)),
            )
            .into_any_element(),
        (None, Some(sub)) => div()
            .flex()
            .items_start()
            .child(base_element)
            .child(
                div()
                    .mt(px(size * 0.42))
                    .child(render_math(sub, script_size, color)),
            )
            .into_any_element(),
        (None, None) => base_element,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn contains(node: &MathNode, check: &impl Fn(&MathNode) -> bool) -> bool {
        if check(node) {
            return true;
        }
        match node {
            MathNode::Row(items) => items.iter().any(|item| contains(item, check)),
            MathNode::Frac(left, right) => contains(left, check) || contains(right, check),
            MathNode::Sqrt(inner) => contains(inner, check),
            MathNode::Sup(base, sup) | MathNode::Sub(base, sup) => {
                contains(base, check) || contains(sup, check)
            }
            MathNode::SubSup(base, sub, sup) => {
                contains(base, check) || contains(sub, check) || contains(sup, check)
            }
            MathNode::Accent(inner, _) => contains(inner, check),
            MathNode::Matrix(rows) => rows.iter().flatten().any(|cell| contains(cell, check)),
            MathNode::Delimited { inner, .. } => contains(inner, check),
            MathNode::Text(_) | MathNode::Space(_) | MathNode::Newline => false,
        }
    }

    fn plain(node: &MathNode) -> String {
        match node {
            MathNode::Row(items) => items.iter().map(plain).collect(),
            MathNode::Text(text) => text.clone(),
            MathNode::Frac(left, right) => format!("({}/{})", plain(left), plain(right)),
            MathNode::Sqrt(inner) => format!("√({})", plain(inner)),
            MathNode::Sup(base, sup) => format!("{}^{}", plain(base), plain(sup)),
            MathNode::Sub(base, sub) => format!("{}_{}", plain(base), plain(sub)),
            MathNode::SubSup(base, sub, sup) => {
                format!("{}_{}^{}", plain(base), plain(sub), plain(sup))
            }
            MathNode::Accent(inner, combining) => format!("{}{combining}", plain(inner)),
            MathNode::Matrix(rows) => rows
                .iter()
                .map(|row| row.iter().map(plain).collect::<Vec<_>>().join(" "))
                .collect::<Vec<_>>()
                .join("\n"),
            MathNode::Delimited { open, close, inner } => {
                format!("{open}{}{close}", plain(inner))
            }
            MathNode::Space(_) => " ".to_string(),
            MathNode::Newline => "\n".to_string(),
        }
    }

    #[test]
    fn parses_fractions_roots_and_scripts() {
        let node = parse_latex("\\frac{a+b}{\\sqrt{x_1^2}}");
        assert!(matches!(node, MathNode::Frac(..)));
        assert!(contains(&node, &|item| matches!(item, MathNode::Sqrt(_))));
        assert!(contains(&node, &|item| matches!(
            item,
            MathNode::SubSup(..)
        )));
        assert!(plain(&node).contains("√("));
    }

    #[test]
    fn parses_symbols_text_and_limits() {
        let node = parse_latex("\\sum_{i=1}^{n} \\alpha_i \\le \\frac{\\text{速度}}{t}");
        assert!(contains(&node, &|item| matches!(
            item,
            MathNode::SubSup(..)
        )));
        assert!(contains(&node, &|item| matches!(item, MathNode::Frac(..))));
        let text = plain(&node);
        assert!(text.contains("∑"));
        assert!(text.contains("α"));
        assert!(text.contains("≤"));
        assert!(text.contains("速度"));
        assert!(
            matches!(parse_latex("\\text{纯文本}"), MathNode::Text(value) if value == "纯文本")
        );
    }

    #[test]
    fn parses_accents_delimiters_and_aligned_rows() {
        let node = parse_latex(
            "\\left( \\hat{x} \\right) = \\begin{aligned} a &= b \\\\ c &= d \\end{aligned}",
        );
        assert!(contains(&node, &|item| matches!(
            item,
            MathNode::Accent(..)
        )));
        assert!(contains(&node, &|item| matches!(item, MathNode::Matrix(_))));
        let text = plain(&node);
        assert!(text.contains('('));
        assert!(text.contains(')'));
        assert!(text.contains('\n'));
    }

    #[test]
    fn parses_matrices_cases_and_array_columns() {
        let matrix = parse_latex("\\begin{matrix} a & b \\\\ c & d \\end{matrix}");
        if let MathNode::Matrix(rows) = &matrix {
            assert_eq!(rows.len(), 2);
            assert_eq!(rows[0].len(), 2);
            assert_eq!(rows[1].len(), 2);
            assert_eq!(plain(&rows[0][1]), "b");
        } else {
            panic!("matrix should become a Matrix node: {matrix:?}");
        }
        let pmatrix = parse_latex("\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}");
        assert!(matches!(
            pmatrix,
            MathNode::Delimited { ref open, ref close, .. }
                if open == "(" && close == ")"
        ));
        let cases = parse_latex("\\begin{cases} x & x>0 \\\\ -x & x\\le 0 \\end{cases}");
        assert!(matches!(
            cases,
            MathNode::Delimited { ref open, ref close, .. }
                if open == "{" && close.is_empty()
        ));
        let array = parse_latex("\\begin{array}{cc} a & b \\\\ c & d \\end{array}");
        assert!(matches!(array, MathNode::Matrix(ref rows) if rows.len() == 2));
        assert_eq!(plain(&array).lines().count(), 2);
    }

    #[test]
    fn empty_or_malformed_input_stays_safe() {
        assert!(parse_latex("").is_empty());
        let broken = parse_latex("\\frac{a");
        assert!(!broken.is_empty());
        let stray = parse_latex("} x ^ {2}");
        assert!(!stray.is_empty());
    }
}
