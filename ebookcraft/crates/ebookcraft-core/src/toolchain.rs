//! Safe, persistable external-tool paths for the workshop toolbox.
//!
//! Paths only: engine tokens, MinerU credentials and AI keys never live here.

use serde::{Deserialize, Serialize};

use crate::error::ModelError;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ToolchainSettings {
    #[serde(skip_serializing_if = "String::is_empty")]
    pub calibre_path: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub docvortex_path: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub python_path: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub ocr_sidecar_exe: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub ocr_sidecar_dir: String,
}

impl ToolchainSettings {
    pub fn normalized(mut self) -> Self {
        for field in [
            &mut self.calibre_path,
            &mut self.docvortex_path,
            &mut self.python_path,
            &mut self.ocr_sidecar_exe,
            &mut self.ocr_sidecar_dir,
        ] {
            *field = field.trim().to_string();
        }
        self
    }

    pub fn validate(&self) -> Result<(), ModelError> {
        for (label, value) in [
            ("Calibre 路径", &self.calibre_path),
            ("DocVortex 路径", &self.docvortex_path),
            ("Python 路径", &self.python_path),
            ("OCR 程序路径", &self.ocr_sidecar_exe),
            ("OCR 目录路径", &self.ocr_sidecar_dir),
        ] {
            if value.chars().count() > 1024 {
                return Err(ModelError::InvalidSource(format!("{label}过长")));
            }
            if value.chars().any(char::is_control) {
                return Err(ModelError::InvalidSource(format!("{label}包含控制字符")));
            }
        }
        Ok(())
    }
}
