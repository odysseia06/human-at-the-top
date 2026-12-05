//! Turning a diff bundle into a brief: behavior groups with their evidence.
//!
//! Without a draft every changed path becomes one factual group. Factual
//! groups describe what Git recorded and nothing else: no intent, rationale or
//! test outcome is inferred.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::anchor::{PinnedAnchor, Side};
use crate::draft::{AnchorKind, DraftClaims, ValidGroup};
use crate::git_reader::{
    BundleLimits, ChangeKind, CommitInfo, DiffBundle, FileChange, FileContent, FileSide, Oid, Range,
};

/// Most default anchors a question copies from its group.
const MAX_QUESTION_ANCHORS: usize = 12;

/// Prefix of generated group IDs. Draft group IDs may not use it.
pub const FACTUAL_GROUP_PREFIX: &str = "file-";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BriefMode {
    /// Built from Git alone.
    Factual,
    /// Includes behavior groups from an imported draft.
    Draft,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Coverage {
    Complete,
    /// Some changed paths were not read; the checkpoint cannot advance.
    Partial,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Brief {
    /// Canonical worktree root.
    pub checkout: PathBuf,
    pub range: Range,
    pub mode: BriefMode,
    pub commits: Vec<CommitInfo>,
    pub commits_truncated: bool,
    pub groups: Vec<Group>,
    /// Changed paths that were not read because a limit was reached.
    pub omitted: Vec<FileChange>,
    /// Count of every changed path, read or not.
    pub total_paths: usize,
    pub limits: BundleLimits,
}

impl Brief {
    /// Draft groups first, in the draft's order, then one factual group for
    /// every read path no draft group covers.
    pub fn with_draft(checkout: PathBuf, bundle: DiffBundle, draft: Vec<ValidGroup>) -> Brief {
        let covered: std::collections::HashSet<usize> = draft
            .iter()
            .flat_map(|g| g.changes.iter().copied())
            .collect();
        let mut groups: Vec<Group> = draft
            .into_iter()
            .map(|g| Group {
                changes: g.changes.iter().map(|&i| bundle.files[i].clone()).collect(),
                id: g.id,
                title: g.title,
                origin: GroupOrigin::Draft { claims: g.claims },
                anchors: g.anchors,
            })
            .collect();
        let factual = bundle
            .files
            .iter()
            .enumerate()
            .filter(|(i, f)| !f.is_omitted() && !covered.contains(i))
            .enumerate()
            .map(|(n, (_, f))| Group::factual(n + 1, f.clone()));
        groups.extend(factual);
        let mut brief = Brief::factual(checkout, bundle);
        brief.mode = BriefMode::Draft;
        brief.groups = groups;
        brief
    }

    /// One factual group per changed path that was read.
    pub fn factual(checkout: PathBuf, bundle: DiffBundle) -> Brief {
        let total_paths = bundle.files.len();
        let (omitted, read): (Vec<_>, Vec<_>) =
            bundle.files.into_iter().partition(FileChange::is_omitted);
        let groups = read
            .into_iter()
            .enumerate()
            .map(|(i, change)| Group::factual(i + 1, change))
            .collect();
        Brief {
            checkout,
            range: bundle.range,
            mode: BriefMode::Factual,
            commits: bundle.commits,
            commits_truncated: bundle.commits_truncated,
            groups,
            omitted,
            total_paths,
            limits: bundle.limits,
        }
    }

    pub fn coverage(&self) -> Coverage {
        if self.omitted.is_empty() {
            Coverage::Complete
        } else {
            Coverage::Partial
        }
    }

    /// Base and head are the same commit.
    pub fn is_empty(&self) -> bool {
        self.range.is_empty()
    }

    pub fn group(&self, id: &str) -> Option<&Group> {
        self.groups.iter().find(|g| g.id == id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Group {
    /// The ID a person types: `file-3`, or a draft's own ID.
    pub id: String,
    pub title: String,
    pub origin: GroupOrigin,
    /// The changed paths this group covers, with their hunks.
    pub changes: Vec<FileChange>,
    /// Walkthrough anchors from a draft, in the draft's order.
    pub anchors: Vec<GroupAnchor>,
}

/// A verified draft anchor. The location was checked; the claim was not.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GroupAnchor {
    pub side: Side,
    pub commit: Oid,
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub kind: AnchorKind,
    /// The lines overlap a changed hunk of one of the group's paths.
    pub touches_change: bool,
    /// Source lines for display, at most `draft::MAX_SNIPPET_LINES`. Never
    /// stored or exported.
    #[serde(skip)]
    pub snippet: Vec<String>,
}

impl GroupAnchor {
    pub fn pinned(&self) -> PinnedAnchor {
        PinnedAnchor {
            side: self.side,
            commit: self.commit.clone(),
            path: self.path.clone(),
            lines: Some((self.start_line, self.end_line)),
        }
    }
}

impl Group {
    fn factual(number: usize, change: FileChange) -> Group {
        Group {
            id: format!("{FACTUAL_GROUP_PREFIX}{number}"),
            title: factual_title(&change),
            origin: GroupOrigin::Factual,
            changes: vec![change],
            anchors: Vec::new(),
        }
    }

    /// Paths, sides and hunk spans of this group, without any source text.
    pub fn evidence(&self) -> Vec<Evidence> {
        self.changes.iter().map(Evidence::from_change).collect()
    }

    /// Part of this group could not be shown. Marking it understood needs an
    /// explicit acceptance of that limit.
    pub fn has_unrendered_content(&self) -> bool {
        self.changes.iter().any(FileChange::has_unrendered_content)
    }
}

/// Whether marking a brief fully understood may move the checkout's
/// checkpoint. Decided when the brief is generated and checked again when the
/// last group is marked.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Advance {
    /// Moves the checkpoint to head, provided the checkpoint is still
    /// `expected` (`None`: the checkout had no checkpoint yet).
    Eligible {
        expected: Option<Oid>,
        /// History was rewritten and the person chose this base as the new
        /// baseline in place of `expected`.
        rebaseline: bool,
    },
    /// Readable, but cannot move the checkpoint.
    Blocked { reason: String },
}

/// What a group covers, stored with marks and exported: paths, objects and
/// hunk spans only, never source text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Evidence {
    pub kind: ChangeKind,
    pub base: Option<FileSide>,
    pub head: Option<FileSide>,
    pub added_lines: Option<u64>,
    pub removed_lines: Option<u64>,
    /// `text`, `binary`, `submodule`, `symlink`, `undecodable`, `unsupported`, `omitted`.
    pub content: String,
    pub hunks: Vec<HunkSpan>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct HunkSpan {
    pub base_start: u32,
    pub base_lines: u32,
    pub head_start: u32,
    pub head_lines: u32,
}

impl Evidence {
    pub fn from_change(change: &FileChange) -> Evidence {
        let (content, hunks) = match &change.content {
            FileContent::Text { hunks } => (
                "text",
                hunks
                    .iter()
                    .map(|h| HunkSpan {
                        base_start: h.base_start,
                        base_lines: h.base_lines,
                        head_start: h.head_start,
                        head_lines: h.head_lines,
                    })
                    .collect(),
            ),
            FileContent::Binary { .. } => ("binary", vec![]),
            FileContent::Submodule { .. } => ("submodule", vec![]),
            FileContent::Symlink { .. } => ("symlink", vec![]),
            FileContent::Undecodable => ("undecodable", vec![]),
            FileContent::Unsupported { .. } => ("unsupported", vec![]),
            FileContent::Omitted { .. } => ("omitted", vec![]),
        };
        Evidence {
            kind: change.kind,
            base: change.base.clone(),
            head: change.head.clone(),
            added_lines: change.added_lines,
            removed_lines: change.removed_lines,
            content: content.to_owned(),
            hunks,
        }
    }

    pub fn display_path(&self) -> &str {
        self.head
            .as_ref()
            .or(self.base.as_ref())
            .map(|s| s.path.as_str())
            .unwrap_or("")
    }
}

/// Anchors a question copies from its group: the draft's anchors if it has
/// any, else each hunk on head (or base when the head side has no lines), or
/// the whole file when there are no hunks.
pub fn default_anchors(
    range: &Range,
    evidence: &[Evidence],
    group_anchors: &[GroupAnchor],
) -> Vec<PinnedAnchor> {
    if !group_anchors.is_empty() {
        return group_anchors
            .iter()
            .take(MAX_QUESTION_ANCHORS)
            .map(GroupAnchor::pinned)
            .collect();
    }
    let mut anchors = Vec::new();
    for ev in evidence {
        let pin = |side: Side, file: &FileSide, lines: Option<(u32, u32)>| PinnedAnchor {
            side,
            commit: side.commit(range).clone(),
            path: file.path.clone(),
            lines,
        };
        if ev.hunks.is_empty() {
            if let Some(head) = &ev.head {
                anchors.push(pin(Side::Head, head, None));
            } else if let Some(base) = &ev.base {
                anchors.push(pin(Side::Base, base, None));
            }
            continue;
        }
        for h in &ev.hunks {
            match (&ev.head, &ev.base) {
                (Some(head), _) if h.head_lines > 0 => anchors.push(pin(
                    Side::Head,
                    head,
                    Some((h.head_start, h.head_start + h.head_lines - 1)),
                )),
                (_, Some(base)) if h.base_lines > 0 => anchors.push(pin(
                    Side::Base,
                    base,
                    Some((h.base_start, h.base_start + h.base_lines - 1)),
                )),
                _ => {}
            }
        }
    }
    anchors.truncate(MAX_QUESTION_ANCHORS);
    anchors
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum GroupOrigin {
    /// One changed path, described only by what Git recorded.
    Factual,
    /// From an imported draft; the claims carry their own certainty label.
    Draft { claims: DraftClaims },
}

impl GroupOrigin {
    pub fn name(&self) -> &'static str {
        match self {
            GroupOrigin::Factual => "factual",
            GroupOrigin::Draft { .. } => "draft",
        }
    }
}

fn factual_title(change: &FileChange) -> String {
    let path = change.display_path();
    match (change.kind, &change.base) {
        (ChangeKind::Renamed, Some(base)) => format!("Renamed {} to {path}", base.path),
        (ChangeKind::Added, _) => format!("Added {path}"),
        (ChangeKind::Deleted, _) => format!("Deleted {path}"),
        (ChangeKind::TypeChanged, _) => format!("Changed the type of {path}"),
        _ => match change.content {
            FileContent::Text { ref hunks } if hunks.is_empty() => {
                format!("Changed the mode of {path}")
            }
            _ => format!("Modified {path}"),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_reader::{FileSide, Oid, OmitReason};

    fn oid(c: char) -> Oid {
        Oid::parse(&c.to_string().repeat(40)).unwrap()
    }

    fn side(path: &str) -> Option<FileSide> {
        Some(FileSide {
            path: path.into(),
            mode: "100644".into(),
            object: oid('1'),
        })
    }

    fn change(kind: ChangeKind, base: &str, head: &str, content: FileContent) -> FileChange {
        FileChange {
            kind,
            similarity: None,
            base: (!base.is_empty()).then(|| side(base)).flatten(),
            head: (!head.is_empty()).then(|| side(head)).flatten(),
            added_lines: Some(1),
            removed_lines: Some(0),
            content,
        }
    }

    fn text() -> FileContent {
        FileContent::Text { hunks: vec![] }
    }

    fn bundle(files: Vec<FileChange>) -> DiffBundle {
        DiffBundle {
            range: Range {
                base: oid('a'),
                head: oid('b'),
            },
            commits: vec![],
            commits_truncated: false,
            files,
            patch_bytes: 0,
            limits: BundleLimits::default(),
        }
    }

    #[test]
    fn one_group_per_read_path_and_omitted_kept_apart() {
        let brief = Brief::factual(
            PathBuf::from("/repo"),
            bundle(vec![
                change(ChangeKind::Added, "", "a.rs", text()),
                change(
                    ChangeKind::Modified,
                    "b.rs",
                    "b.rs",
                    FileContent::Omitted {
                        reason: OmitReason::PathLimit,
                    },
                ),
                change(ChangeKind::Renamed, "old.rs", "new.rs", text()),
            ]),
        );
        let ids: Vec<&str> = brief.groups.iter().map(|g| g.id.as_str()).collect();
        assert_eq!(ids, vec!["file-1", "file-2"]);
        assert_eq!(brief.groups[1].title, "Renamed old.rs to new.rs");
        assert_eq!(brief.omitted.len(), 1);
        assert_eq!(brief.total_paths, 3);
        assert_eq!(brief.coverage(), Coverage::Partial);
        assert_eq!(brief.mode, BriefMode::Factual);
    }

    #[test]
    fn limits_are_flagged_per_group() {
        let brief = Brief::factual(
            PathBuf::from("/repo"),
            bundle(vec![
                change(
                    ChangeKind::Modified,
                    "logo.png",
                    "logo.png",
                    FileContent::Binary {
                        base_size: Some(1),
                        head_size: Some(2),
                    },
                ),
                change(ChangeKind::Deleted, "gone.rs", "", text()),
            ]),
        );
        assert!(brief.groups[0].has_unrendered_content());
        assert!(!brief.groups[1].has_unrendered_content());
        assert_eq!(brief.groups[1].title, "Deleted gone.rs");
        assert_eq!(brief.coverage(), Coverage::Complete);
    }
}
