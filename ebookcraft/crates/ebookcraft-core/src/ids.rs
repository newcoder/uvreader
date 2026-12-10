use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use thiserror::Error;

const MAX_ID_LEN: usize = 80;

/// Error returned when parsing a typed ID.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("invalid id {value:?}: {reason}")]
pub struct IdError {
    pub value: String,
    pub reason: String,
}

fn validate_id(prefix: &str, value: &str) -> Result<(), IdError> {
    let fail = |reason: &str| {
        Err(IdError {
            value: value.to_string(),
            reason: reason.to_string(),
        })
    };
    if value.len() > MAX_ID_LEN {
        return fail("too long");
    }
    let Some(rest) = value.strip_prefix(prefix) else {
        return fail("wrong prefix");
    };
    if rest.is_empty() {
        return fail("missing suffix");
    }
    // IDs become directory names and JSON keys. Keep the alphabet to ASCII
    // lower-case letters, digits, '-' and '_' so no value can traverse paths.
    if !rest.bytes().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-' || byte == b'_'
    }) {
        return fail("only lowercase ASCII letters, digits, '-' and '_' are allowed");
    }
    Ok(())
}

macro_rules! prefixed_id {
    ($name:ident, $prefix:literal) => {
        #[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
        pub struct $name(String);

        impl $name {
            /// Generate a new random ID with the type prefix.
            #[allow(clippy::new_without_default)]
            pub fn new() -> Self {
                Self(format!("{}{}", $prefix, uuid::Uuid::new_v4().simple()))
            }

            /// Parse an ID with the expected prefix and restricted alphabet.
            pub fn parse(value: impl Into<String>) -> Result<Self, IdError> {
                let value = value.into();
                validate_id($prefix, &value)?;
                Ok(Self(value))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }

            pub fn into_string(self) -> String {
                self.0
            }
        }

        impl Default for $name {
            fn default() -> Self {
                Self::new()
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str(&self.0)
            }
        }

        impl FromStr for $name {
            type Err = IdError;

            fn from_str(value: &str) -> Result<Self, Self::Err> {
                Self::parse(value)
            }
        }

        impl Serialize for $name {
            fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
            where
                S: Serializer,
            {
                serializer.serialize_str(&self.0)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
            where
                D: Deserializer<'de>,
            {
                let value = String::deserialize(deserializer)?;
                Self::parse(value).map_err(serde::de::Error::custom)
            }
        }
    };
}

prefixed_id!(ProjectId, "prj_");
prefixed_id!(VersionId, "ver_");
prefixed_id!(TaskId, "tsk_");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_prefixed_ids() {
        let id = ProjectId::new();
        assert!(id.as_str().starts_with("prj_"));
        assert_eq!(id.as_str().len(), 4 + 32);
        assert!(ProjectId::from_str(id.as_str()).is_ok());
    }

    #[test]
    fn rejects_wrong_prefix_and_path_characters() {
        assert!(ProjectId::from_str("tsk_abc").is_err());
        assert!(ProjectId::from_str("prj_").is_err());
        assert!(ProjectId::from_str("prj_../evil").is_err());
        assert!(ProjectId::from_str("prj_a/b").is_err());
        assert!(ProjectId::from_str("prj_A").is_err());
        assert!(ProjectId::from_str("prj_ok-1_2").is_ok());
    }
}
