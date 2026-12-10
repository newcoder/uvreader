//! Explicit schema versions and a small migration chain.
//!
//! First release policy: every persisted record carries `schemaVersion`.
//! A record with a **higher** version than this binary supports must be
//! rejected; a lower version is upgraded only when a registered [`Migration`]
//! exists. There is no implicit "try to deserialize anyway".

use serde_json::Value;
use thiserror::Error;

pub const WORKSPACE_SCHEMA: u32 = 1;
pub const PROJECT_SCHEMA: u32 = 1;
pub const VERSION_SCHEMA: u32 = 1;
pub const TASK_SCHEMA: u32 = 1;
pub const SOURCE_MAP_SCHEMA: u32 = 1;

pub const WORKSPACE_KIND: &str = "workspace";
pub const PROJECT_KIND: &str = "project";
pub const VERSION_KIND: &str = "version";
pub const TASK_KIND: &str = "task";
pub const SOURCE_MAP_KIND: &str = "source-map";

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum SchemaError {
    #[error("{kind} JSON is missing schemaVersion")]
    Missing { kind: &'static str },
    #[error("{kind} schema {found} is newer than supported {supported}")]
    Future {
        kind: &'static str,
        found: u32,
        supported: u32,
    },
    #[error("no migration path for {kind} from schema {from} to {to}")]
    NoMigration {
        kind: &'static str,
        from: u32,
        to: u32,
    },
    #[error("migration for {kind} {from}->{to} produced schema {produced} instead of {to}")]
    BadMigration {
        kind: &'static str,
        from: u32,
        to: u32,
        produced: u32,
    },
    #[error("migration chain for {kind} is too long or loops at schema {version}")]
    Loop { kind: &'static str, version: u32 },
}

/// One step in a schema migration chain.
#[derive(Clone, Copy)]
pub struct Migration {
    pub from: u32,
    pub to: u32,
    pub apply: fn(Value) -> Result<Value, SchemaError>,
}

fn schema_version(value: &Value, kind: &'static str) -> Result<u32, SchemaError> {
    let raw = value
        .get("schemaVersion")
        .ok_or(SchemaError::Missing { kind })?;
    let number = raw.as_u64().ok_or(SchemaError::Missing { kind })?;
    u32::try_from(number).map_err(|_| SchemaError::Missing { kind })
}

/// Check an already-parsed record against the current schema version.
pub fn ensure_current(kind: &'static str, found: u32, current: u32) -> Result<(), SchemaError> {
    if found == current {
        Ok(())
    } else if found > current {
        Err(SchemaError::Future {
            kind,
            found,
            supported: current,
        })
    } else {
        Err(SchemaError::NoMigration {
            kind,
            from: found,
            to: current,
        })
    }
}

/// Upgrade a JSON record to `target` using the supplied chain.
///
/// The chain may contain unrelated steps; the function walks from the record's
/// current version to the target and fails if a step is missing, loops, or
/// produces an unexpected version.
pub fn apply_migrations(
    kind: &'static str,
    mut value: Value,
    target: u32,
    migrations: &[Migration],
) -> Result<Value, SchemaError> {
    let mut version = schema_version(&value, kind)?;
    if version == target {
        return Ok(value);
    }
    if version > target {
        return Err(SchemaError::Future {
            kind,
            found: version,
            supported: target,
        });
    }

    let mut steps = 0u32;
    while version != target {
        let Some(migration) = migrations.iter().find(|item| item.from == version) else {
            return Err(SchemaError::NoMigration {
                kind,
                from: version,
                to: target,
            });
        };
        if migration.to != version + 1 {
            return Err(SchemaError::NoMigration {
                kind,
                from: version,
                to: migration.to,
            });
        }
        value = (migration.apply)(value)?;
        let produced = schema_version(&value, kind)?;
        if produced != migration.to {
            return Err(SchemaError::BadMigration {
                kind,
                from: version,
                to: migration.to,
                produced,
            });
        }
        version = produced;
        steps += 1;
        if steps > 64 {
            return Err(SchemaError::Loop { kind, version });
        }
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn step_zero_to_one(mut value: Value) -> Result<Value, SchemaError> {
        value["name"] = value["title"].take();
        value["schemaVersion"] = json!(1);
        Ok(value)
    }

    fn step_one_to_two(mut value: Value) -> Result<Value, SchemaError> {
        value["kind"] = json!("extract");
        value["schemaVersion"] = json!(2);
        Ok(value)
    }

    #[test]
    fn rejects_missing_and_future_versions() {
        assert_eq!(
            apply_migrations("project", json!({}), 1, &[]),
            Err(SchemaError::Missing { kind: "project" })
        );
        assert_eq!(
            apply_migrations("project", json!({ "schemaVersion": 2 }), 1, &[]),
            Err(SchemaError::Future {
                kind: "project",
                found: 2,
                supported: 1
            })
        );
    }

    #[test]
    fn walks_the_migration_chain() {
        let migrations = [
            Migration {
                from: 0,
                to: 1,
                apply: step_zero_to_one,
            },
            Migration {
                from: 1,
                to: 2,
                apply: step_one_to_two,
            },
        ];
        let value = apply_migrations(
            "project",
            json!({ "schemaVersion": 0, "title": "旧项目" }),
            2,
            &migrations,
        )
        .unwrap();
        assert_eq!(value["name"], "旧项目");
        assert_eq!(value["schemaVersion"], 2);
        assert_eq!(value["kind"], "extract");
    }

    #[test]
    fn reports_missing_or_bad_migration() {
        assert_eq!(
            apply_migrations("project", json!({ "schemaVersion": 0 }), 1, &[]),
            Err(SchemaError::NoMigration {
                kind: "project",
                from: 0,
                to: 1
            })
        );

        fn liar(mut value: Value) -> Result<Value, SchemaError> {
            value["schemaVersion"] = json!(9);
            Ok(value)
        }
        let migrations = [Migration {
            from: 0,
            to: 1,
            apply: liar,
        }];
        assert_eq!(
            apply_migrations("project", json!({ "schemaVersion": 0 }), 1, &migrations),
            Err(SchemaError::BadMigration {
                kind: "project",
                from: 0,
                to: 1,
                produced: 9
            })
        );
    }
}
