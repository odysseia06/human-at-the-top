//! Anchors: locations in a committed file, pinned to one side of a range.

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::git_reader::{BlobRead, GitReader, Oid, Range};

/// Largest blob hatt reads to check an anchor's line range.
const MAX_ANCHOR_BLOB: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Side {
    Base,
    Head,
}

impl Side {
    pub fn name(self) -> &'static str {
        match self {
            Side::Base => "base",
            Side::Head => "head",
        }
    }

    pub fn commit(self, range: &Range) -> &Oid {
        match self {
            Side::Base => &range.base,
            Side::Head => &range.head,
        }
    }
}

/// A location pinned to a full commit ID. Used for question anchors, which
/// must stay meaningful after the range they came from is gone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PinnedAnchor {
    pub side: Side,
    pub commit: Oid,
    pub path: String,
    /// Inclusive one-based lines; `None` for a whole file.
    pub lines: Option<(u32, u32)>,
}

impl fmt::Display for PinnedAnchor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} {}", self.side.name(), self.path)?;
        if let Some((start, end)) = self.lines {
            write!(f, ":{start}-{end}")?;
        }
        write!(f, " @ {}", self.commit)
    }
}

impl PinnedAnchor {
    /// The commit and path still exist as a file in this checkout.
    pub fn is_available(&self, git: &GitReader) -> bool {
        matches!(git.object_exists(&self.commit), Ok(true))
            && matches!(
                git.tree_entry(&self.commit, &self.path),
                Ok(Some(entry)) if entry.kind == "blob"
            )
    }
}

/// Parses `SIDE:PATH:START-END` (the path may contain colons).
pub fn parse_anchor_arg(arg: &str) -> Result<(Side, String, u32, u32)> {
    let bad = |why: &str| {
        Error::input(format!(
            "bad --anchor {arg:?}: {why}; expected SIDE:PATH:START-END, e.g. head:src/export.rs:12-19"
        ))
    };
    let (side, rest) = arg.split_once(':').ok_or_else(|| bad("no side"))?;
    let side = match side {
        "base" => Side::Base,
        "head" => Side::Head,
        _ => return Err(bad("side must be base or head")),
    };
    let (path, lines) = rest.rsplit_once(':').ok_or_else(|| bad("no line range"))?;
    if path.is_empty() {
        return Err(bad("empty path"));
    }
    let (start, end) = lines.split_once('-').unwrap_or((lines, lines));
    let start: u32 = start.parse().map_err(|_| bad("lines must be numbers"))?;
    let end: u32 = end.parse().map_err(|_| bad("lines must be numbers"))?;
    if start == 0 || end < start {
        return Err(bad("lines are one-based and START must not exceed END"));
    }
    Ok((side, path.to_owned(), start, end))
}

/// Checks that `path` is a text file at `commit` with at least `end` lines.
/// The inner error is a reason suitable for a validation message.
pub fn check_location(
    git: &GitReader,
    commit: &Oid,
    path: &str,
    start: u32,
    end: u32,
) -> Result<std::result::Result<(), String>> {
    Ok(read_text_lines(git, commit, path)?
        .and_then(|lines| check_lines(lines.len(), path, commit, start, end)))
}

/// The lines of a committed text file, or why it cannot be anchored.
pub fn read_text_lines(
    git: &GitReader,
    commit: &Oid,
    path: &str,
) -> Result<std::result::Result<Vec<String>, String>> {
    let Some(entry) = git.tree_entry(commit, path)? else {
        return Ok(Err(format!("{path} does not exist at {}", commit.short())));
    };
    if entry.kind != "blob" || entry.mode == "120000" {
        return Ok(Err(format!(
            "{path} is not a regular file at {}",
            commit.short()
        )));
    }
    let bytes = match git.read_blob(&entry.object, MAX_ANCHOR_BLOB)? {
        BlobRead::Complete(bytes) => bytes,
        BlobRead::TooLarge => {
            return Ok(Err(format!("{path} is too large to anchor")));
        }
    };
    if bytes.contains(&0) {
        return Ok(Err(format!("{path} is binary at {}", commit.short())));
    }
    match String::from_utf8(bytes) {
        Ok(text) => Ok(Ok(split_lines(&text))),
        Err(_) => Ok(Err(format!(
            "{path} is not UTF-8 text at {}",
            commit.short()
        ))),
    }
}

/// Checks a one-based inclusive line range against a file's line count.
pub fn check_lines(
    line_count: usize,
    path: &str,
    commit: &Oid,
    start: u32,
    end: u32,
) -> std::result::Result<(), String> {
    if start == 0 || end < start {
        return Err(format!("lines {start}-{end} are not a one-based range"));
    }
    if end as usize > line_count {
        return Err(format!(
            "{path} has {line_count} lines at {}, so lines {start}-{end} are out of range",
            commit.short()
        ));
    }
    Ok(())
}

fn split_lines(text: &str) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let text = text.strip_suffix('\n').unwrap_or(text);
    text.split('\n').map(str::to_owned).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_anchor_args() {
        assert_eq!(
            parse_anchor_arg("head:src/a b.rs:12-19").unwrap(),
            (Side::Head, "src/a b.rs".into(), 12, 19)
        );
        assert_eq!(
            parse_anchor_arg("base:c:/odd:name.rs:7").unwrap(),
            (Side::Base, "c:/odd:name.rs".into(), 7, 7)
        );
        for bad in [
            "src/a.rs:1-2",
            "left:a.rs:1-2",
            "head:a.rs",
            "head:a.rs:0-2",
            "head:a.rs:5-2",
            "head::1-2",
        ] {
            assert!(parse_anchor_arg(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn splits_lines_with_and_without_final_newline() {
        assert!(split_lines("").is_empty());
        assert_eq!(split_lines("a\nb\n"), vec!["a", "b"]);
        assert_eq!(split_lines("a\nb"), vec!["a", "b"]);
        assert_eq!(split_lines("\n"), vec![""]);
    }

    #[test]
    fn checks_line_ranges() {
        let commit = Oid::parse(&"a".repeat(40)).unwrap();
        assert!(check_lines(5, "x", &commit, 1, 5).is_ok());
        assert!(check_lines(5, "x", &commit, 2, 6).is_err());
        assert!(check_lines(5, "x", &commit, 0, 1).is_err());
        assert!(check_lines(5, "x", &commit, 3, 2).is_err());
    }
}
