use std::{fmt::Display, path::PathBuf};

use crate::app::error::RuntimeError;

/// Attachment conversion and resolution failure.
#[derive(Debug)]
pub enum ConversionError {
    /// The attachment row's database `filename` column was NULL.
    ///
    /// `transfer_name` (the sender-supplied display name) may still be
    /// populated and is carried here so logs can identify the row.
    UnresolvedPath { transfer_name: Option<String> },
    /// Decrypting an iOS backup file failed.
    DecryptFailed { path: PathBuf, source: RuntimeError },
    /// The resolved attachment path doesn't exist on disk.
    NotFound { path: PathBuf },
    /// The calling app could not make a picture of the video.
    NoVideoStill { path: PathBuf },
}

impl Display for ConversionError {
    fn fmt(&self, fmt: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ConversionError::UnresolvedPath {
                transfer_name: Some(name),
            } => {
                write!(
                    fmt,
                    "Attachment \"{name}\" has no path on disk (filename column is null)"
                )
            }
            ConversionError::UnresolvedPath {
                transfer_name: None,
            } => {
                write!(
                    fmt,
                    "Attachment row has no path on disk (filename column is null)"
                )
            }
            ConversionError::DecryptFailed { path, source } => {
                write!(fmt, "Unable to decrypt {}: {source}", path.display())
            }
            ConversionError::NotFound { path } => {
                write!(
                    fmt,
                    "Attachment not found at specified path: {}",
                    path.display()
                )
            }
            ConversionError::NoVideoStill { path } => {
                write!(fmt, "No picture could be made of {}", path.display())
            }
        }
    }
}

impl std::error::Error for ConversionError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            ConversionError::DecryptFailed { source, .. } => Some(source),
            ConversionError::UnresolvedPath { .. }
            | ConversionError::NotFound { .. }
            | ConversionError::NoVideoStill { .. } => None,
        }
    }
}
