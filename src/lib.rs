//! Human-at-the-Top: catch up on committed changes in a local Git checkout.
//!
//! M0 is offline and read-only. Modules:
//! - [`git_reader`]: bounded, read-only Git access and the diff bundle.
//! - [`anchor`]: locations pinned to a side of a range.
//! - [`brief`]: behavior groups and their evidence.
//! - [`draft`]: optional draft import and validation.
//! - [`render`]: the self-contained HTML brief.
//! - [`output`]: state locations, atomic writes and timestamps.
//! - [`store`]: SQLite state: briefs, marks, questions, checkpoints.
//! - [`app`]: the CLI commands as functions.

pub mod anchor;
pub mod app;
pub mod brief;
pub mod draft;
pub mod error;
pub mod git_reader;
pub mod output;
pub mod render;
pub mod store;

pub use error::{Error, Result};
