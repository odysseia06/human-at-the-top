//! Data read from Git: revision ranges, commits, changed files and hunks.

use std::fmt;

use serde::{Deserialize, Serialize};

/// A full object ID (SHA-1 or SHA-256), lowercase hex.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Oid(String);

impl Oid {
    pub fn parse(s: &str) -> Option<Oid> {
        let valid_len = s.len() == 40 || s.len() == 64;
        let valid_chars = s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        (valid_len && valid_chars).then(|| Oid(s.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// A 12-character prefix for display. Never used to look anything up.
    pub fn short(&self) -> &str {
        &self.0[..12]
    }

    /// Git's all-zero ID, used in raw diffs for a missing side.
    pub fn is_null(&self) -> bool {
        self.0.bytes().all(|b| b == b'0')
    }
}

impl fmt::Display for Oid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl TryFrom<String> for Oid {
    type Error = String;
    fn try_from(s: String) -> Result<Self, Self::Error> {
        Oid::parse(&s).ok_or_else(|| format!("not a full object id: {s:?}"))
    }
}

impl From<Oid> for String {
    fn from(oid: Oid) -> String {
        oid.0
    }
}

/// Two resolved commits where `base` is `head` or an ancestor of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Range {
    pub base: Oid,
    pub head: Oid,
}

impl Range {
    /// Base and head are the same commit: there are no committed changes.
    pub fn is_empty(&self) -> bool {
        self.base == self.head
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitInfo {
    pub id: Oid,
    pub parents: Vec<Oid>,
    pub author: String,
    /// Author date, strict ISO 8601 as Git prints it.
    pub date: String,
    pub subject: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
    /// The entry type changed, e.g. a regular file became a symlink.
    TypeChanged,
}

impl ChangeKind {
    /// One-letter code as `git diff --name-status` prints it.
    pub fn letter(self) -> char {
        match self {
            ChangeKind::Added => 'A',
            ChangeKind::Modified => 'M',
            ChangeKind::Deleted => 'D',
            ChangeKind::Renamed => 'R',
            ChangeKind::TypeChanged => 'T',
        }
    }
}

/// One side (base or head) of a changed path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileSide {
    pub path: String,
    /// Octal mode as Git stores it, e.g. `100644`, `120000`, `160000`.
    pub mode: String,
    /// Blob ID, or the commit ID for a submodule.
    pub object: Oid,
}

impl FileSide {
    pub fn is_symlink(&self) -> bool {
        self.mode == "120000"
    }

    pub fn is_submodule(&self) -> bool {
        self.mode == "160000"
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileChange {
    pub kind: ChangeKind,
    /// Rename similarity in percent, for renames.
    pub similarity: Option<u8>,
    /// Missing for an added path.
    pub base: Option<FileSide>,
    /// Missing for a deleted path.
    pub head: Option<FileSide>,
    /// Line counts from `--numstat`; `None` when Git treats the file as binary.
    pub added_lines: Option<u64>,
    pub removed_lines: Option<u64>,
    pub content: FileContent,
}

impl FileChange {
    /// The head path if the file exists at head, else the base path.
    pub fn display_path(&self) -> &str {
        self.head
            .as_ref()
            .or(self.base.as_ref())
            .map(|side| side.path.as_str())
            .unwrap_or("")
    }

    /// Every path this change touches (both for a rename).
    pub fn paths(&self) -> Vec<&str> {
        let mut paths = Vec::new();
        if let Some(base) = &self.base {
            paths.push(base.path.as_str());
        }
        if let Some(head) = &self.head
            && paths.first() != Some(&head.path.as_str())
        {
            paths.push(head.path.as_str());
        }
        paths
    }

    pub fn is_omitted(&self) -> bool {
        matches!(self.content, FileContent::Omitted { .. })
    }

    /// True when the content could not be shown as text. A reader has to
    /// accept that limitation explicitly before marking it understood.
    pub fn has_unrendered_content(&self) -> bool {
        matches!(
            self.content,
            FileContent::Binary { .. }
                | FileContent::Submodule { .. }
                | FileContent::Undecodable
                | FileContent::Unsupported { .. }
                | FileContent::Omitted { .. }
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FileContent {
    /// A text patch. No hunks means only the mode changed (or an exact rename).
    Text { hunks: Vec<Hunk> },
    /// Shown as metadata only.
    Binary {
        base_size: Option<u64>,
        head_size: Option<u64>,
    },
    /// A gitlink: shown as the referenced commits only.
    Submodule {
        base_commit: Option<Oid>,
        head_commit: Option<Oid>,
    },
    /// Link targets as stored in the commit. Never followed.
    Symlink {
        base_target: Option<String>,
        head_target: Option<String>,
    },
    /// The patch is not valid UTF-8.
    Undecodable,
    /// Something hatt cannot represent, with the reason.
    Unsupported { reason: String },
    /// Not read because a limit was reached.
    Omitted { reason: OmitReason },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OmitReason {
    /// More changed paths than `BundleLimits::max_paths`.
    PathLimit,
    /// The decoded patch budget was used up.
    PatchBudget,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hunk {
    pub base_start: u32,
    pub base_lines: u32,
    pub head_start: u32,
    pub head_lines: u32,
    /// The function context Git prints after `@@`, if any.
    pub section: String,
    pub lines: Vec<DiffLine>,
}

impl Hunk {
    /// Inclusive one-based line span on the base side, if it has any lines.
    pub fn base_span(&self) -> Option<(u32, u32)> {
        span(self.base_start, self.base_lines)
    }

    /// Inclusive one-based line span on the head side, if it has any lines.
    pub fn head_span(&self) -> Option<(u32, u32)> {
        span(self.head_start, self.head_lines)
    }
}

fn span(start: u32, count: u32) -> Option<(u32, u32)> {
    (count > 0).then(|| (start, start + count - 1))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LineKind {
    Context,
    Added,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffLine {
    pub kind: LineKind,
    pub base_line: Option<u32>,
    pub head_line: Option<u32>,
    /// The line without its diff marker or trailing newline.
    pub text: String,
    /// Git printed `\ No newline at end of file` after this line.
    pub missing_newline: bool,
}

/// Bounds on how much of a range is read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BundleLimits {
    pub max_paths: usize,
    /// Decoded patch text, summed over all files.
    pub max_patch_bytes: usize,
    pub max_commits: usize,
}

impl Default for BundleLimits {
    fn default() -> Self {
        BundleLimits {
            max_paths: 50,
            max_patch_bytes: 1024 * 1024,
            max_commits: 500,
        }
    }
}

/// Everything read from Git for one range.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffBundle {
    pub range: Range,
    /// `base..head`, newest first.
    pub commits: Vec<CommitInfo>,
    /// More commits exist than `limits.max_commits`.
    pub commits_truncated: bool,
    /// Every changed path between the two snapshots, including omitted ones.
    pub files: Vec<FileChange>,
    /// Decoded patch bytes read.
    pub patch_bytes: usize,
    pub limits: BundleLimits,
}

impl DiffBundle {
    pub fn omitted(&self) -> impl Iterator<Item = &FileChange> {
        self.files.iter().filter(|f| f.is_omitted())
    }

    /// Some changed path was not read because a limit was reached.
    pub fn is_partial(&self) -> bool {
        self.files.iter().any(FileChange::is_omitted)
    }
}

/// An entry from `git ls-tree` for one path at one commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TreeEntry {
    pub mode: String,
    /// `blob`, `tree` or `commit`.
    pub kind: String,
    pub object: Oid,
    pub path: String,
}

/// Result of reading a blob with a size cap.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlobRead {
    Complete(Vec<u8>),
    TooLarge,
}
