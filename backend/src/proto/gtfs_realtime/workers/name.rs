use std::{fmt, str::FromStr};

use serde::Serialize;

const MAX_LEN: usize = 64;

/// Display name of a realtime worker.
///
/// Names contain 1 to 64 visible ASCII characters or spaces, with no space at
/// the start or end. This keeps them valid as HTTP header values.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct WorkerName(String);

impl WorkerName {
    /// Returns the machine hostname if it is a valid name.
    pub fn from_machine() -> Option<Self> {
        whoami::hostname().ok()?.parse().ok()
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl FromStr for WorkerName {
    type Err = &'static str;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        let valid = (1..=MAX_LEN).contains(&value.len())
            && value
                .bytes()
                .all(|byte| byte.is_ascii_graphic() || byte == b' ')
            && !value.starts_with(' ')
            && !value.ends_with(' ');
        if valid {
            Ok(Self(value.to_owned()))
        } else {
            Err("Worker name must be 1 to 64 visible ASCII characters or inner spaces")
        }
    }
}

impl fmt::Display for WorkerName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
