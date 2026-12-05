//! Optional drafts: behavior groups with code and test anchors, written by a
//! person or an external assistant and imported with `catch-up --draft`.
//!
//! Validation is pure: it checks the draft against the diff bundle and reads
//! committed files only through the [`Lines`] trait. It checks structure and
//! locations (the range, the changed paths, each anchor's file and lines, and
//! that a code anchor touches the change), never whether the narrative is true.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::anchor::Side;
use crate::brief::{FACTUAL_GROUP_PREFIX, GroupAnchor};
use crate::error::{Error, Result};
use crate::git_reader::{FileChange, FileContent, Range};

pub const MAX_DRAFT_BYTES: u64 = 256 * 1024;
pub const MAX_GROUPS: usize = 100;
pub const MAX_PATHS_PER_GROUP: usize = 50;
pub const MAX_ANCHORS_PER_GROUP: usize = 20;
pub const MAX_ID_CHARS: usize = 64;
pub const MAX_TITLE_CHARS: usize = 200;
pub const MAX_TEXT_CHARS: usize = 2000;
/// Lines of an anchor shown in the brief; longer anchors are cut with a note.
pub const MAX_SNIPPET_LINES: usize = 80;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    pub schema_version: u32,
    pub base_sha: String,
    pub head_sha: String,
    pub groups: Vec<DraftGroup>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DraftGroup {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub before: Option<String>,
    #[serde(default)]
    pub after: Option<String>,
    pub certainty: Certainty,
    pub changed_paths: Vec<String>,
    pub anchors: Vec<DraftAnchor>,
    #[serde(default)]
    pub rationale: Option<Rationale>,
}

/// How a claim is known.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Certainty {
    /// Written or confirmed by a person.
    HumanSupplied,
    /// Read off the code, by a person or an assistant.
    Inferred,
    Unknown,
}

impl Certainty {
    pub fn label(self) -> &'static str {
        match self {
            Certainty::HumanSupplied => "human-supplied",
            Certainty::Inferred => "inferred",
            Certainty::Unknown => "unknown",
        }
    }
}

/// Why a design was chosen. Shown only with a source, or marked unknown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rationale {
    pub text: String,
    /// Where the reason is recorded: an issue, a review comment, a decision.
    /// Shown as plain text, never as a link.
    #[serde(default)]
    pub source: Option<String>,
    pub certainty: Certainty,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnchorKind {
    Code,
    /// A test the walkthrough points to. Read, not run; not a coverage claim.
    Test,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DraftAnchor {
    pub side: Side,
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub kind: AnchorKind,
}

/// The draft's claims for one group, stored and rendered with their label.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftClaims {
    pub certainty: Certainty,
    pub before: Option<String>,
    pub after: Option<String>,
    pub rationale: Option<Rationale>,
}

/// A draft group that passed validation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidGroup {
    pub id: String,
    pub title: String,
    pub claims: DraftClaims,
    /// Indexes into the bundle's file list.
    pub changes: Vec<usize>,
    pub anchors: Vec<GroupAnchor>,
}

/// Committed file contents, by side and path.
pub trait Lines {
    /// The file's lines, or a reason it cannot be anchored.
    fn lines(&mut self, side: Side, path: &str)
    -> Result<std::result::Result<Vec<String>, String>>;
}

/// Reads and parses a draft file, refusing anything over [`MAX_DRAFT_BYTES`].
pub fn read(path: &Path) -> Result<Draft> {
    let cannot =
        |e: std::io::Error| Error::input(format!("cannot read draft {}: {e}", path.display()));
    let meta = std::fs::metadata(path).map_err(cannot)?;
    if !meta.is_file() {
        return Err(Error::input(format!(
            "draft {} is not a file",
            path.display()
        )));
    }
    if meta.len() > MAX_DRAFT_BYTES {
        return Err(Error::input(format!(
            "draft {} is too large ({} bytes; the limit is {MAX_DRAFT_BYTES})",
            path.display(),
            meta.len()
        )));
    }
    let bytes = std::fs::read(path).map_err(cannot)?;
    parse(&bytes).map_err(|e| Error::input(format!("draft {} is invalid: {e}", path.display())))
}

/// Parses draft JSON. Unknown keys and wrong types are errors.
pub fn parse(bytes: &[u8]) -> Result<Draft> {
    if bytes.len() as u64 > MAX_DRAFT_BYTES {
        return Err(Error::input(format!(
            "the draft is larger than {MAX_DRAFT_BYTES} bytes"
        )));
    }
    let draft: Draft = serde_json::from_slice(bytes).map_err(|e| Error::input(e.to_string()))?;
    if draft.schema_version != 1 {
        return Err(Error::input(format!(
            "schema_version {} is not supported; this build reads schema_version 1",
            draft.schema_version
        )));
    }
    Ok(draft)
}

/// Checks a draft against the range and its changed files. Every problem is
/// reported at once, as an input error.
pub fn validate(
    draft: &Draft,
    range: &Range,
    files: &[FileChange],
    lines: &mut dyn Lines,
) -> Result<Vec<ValidGroup>> {
    let mut errors = Vec::new();
    if draft.base_sha != range.base.as_str() {
        errors.push(format!(
            "base_sha {:?} does not match the resolved base {}; drafts are pinned to full commit IDs",
            draft.base_sha, range.base
        ));
    }
    if draft.head_sha != range.head.as_str() {
        errors.push(format!(
            "head_sha {:?} does not match the resolved head {}; drafts are pinned to full commit IDs",
            draft.head_sha, range.head
        ));
    }
    if draft.groups.is_empty() {
        errors.push("the draft has no groups".into());
    }
    if draft.groups.len() > MAX_GROUPS {
        errors.push(format!(
            "the draft has {} groups; the limit is {MAX_GROUPS}",
            draft.groups.len()
        ));
    }
    if !errors.is_empty() {
        return Err(report(errors));
    }

    let mut seen_ids = HashSet::new();
    let mut groups = Vec::new();
    for (i, group) in draft.groups.iter().enumerate() {
        let at = format!("groups[{i}] {:?}", group.id);
        let before = errors.len();
        check_group_text(group, &at, &mut seen_ids, &mut errors);
        let changes = match_changed_paths(group, files, &at, &mut errors);
        let anchors = check_anchors(group, range, files, &changes, lines, &at, &mut errors)?;
        if errors.len() == before {
            groups.push(ValidGroup {
                id: group.id.clone(),
                title: group.title.trim().to_owned(),
                claims: DraftClaims {
                    certainty: group.certainty,
                    before: non_empty(&group.before),
                    after: non_empty(&group.after),
                    rationale: group.rationale.clone(),
                },
                changes,
                anchors,
            });
        }
    }
    if errors.is_empty() {
        Ok(groups)
    } else {
        Err(report(errors))
    }
}

fn report(errors: Vec<String>) -> Error {
    let mut msg = String::from("the draft is invalid:");
    for e in &errors {
        msg.push_str("\n  - ");
        msg.push_str(e);
    }
    msg.push_str(
        "\nFix the draft, or run catch-up without --draft for a factual brief. No brief was created.",
    );
    Error::input(msg)
}

fn non_empty(text: &Option<String>) -> Option<String> {
    text.as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
}

fn check_group_text(
    group: &DraftGroup,
    at: &str,
    seen_ids: &mut HashSet<String>,
    errors: &mut Vec<String>,
) {
    let id = &group.id;
    let id_ok = !id.is_empty()
        && id.chars().count() <= MAX_ID_CHARS
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
        && id.as_bytes()[0].is_ascii_alphanumeric();
    if !id_ok {
        errors.push(format!(
            "{at}: id must be 1-{MAX_ID_CHARS} lowercase letters, digits, '-' or '_', starting with a letter or digit"
        ));
    } else if id.starts_with(FACTUAL_GROUP_PREFIX) {
        errors.push(format!(
            "{at}: ids starting with {FACTUAL_GROUP_PREFIX:?} are reserved for factual groups"
        ));
    }
    if !seen_ids.insert(id.clone()) {
        errors.push(format!("{at}: duplicate group id"));
    }
    let mut text = |field: &str, value: &str, max: usize, required: bool| {
        if required && value.trim().is_empty() {
            errors.push(format!("{at}: {field} is empty"));
        }
        if value.chars().count() > max {
            errors.push(format!("{at}: {field} is longer than {max} characters"));
        }
    };
    text("title", &group.title, MAX_TITLE_CHARS, true);
    if let Some(before) = &group.before {
        text("before", before, MAX_TEXT_CHARS, false);
    }
    if let Some(after) = &group.after {
        text("after", after, MAX_TEXT_CHARS, false);
    }
    if let Some(r) = &group.rationale {
        text("rationale.text", &r.text, MAX_TEXT_CHARS, true);
        let source = r.source.as_deref().map(str::trim).unwrap_or("");
        text("rationale.source", source, MAX_TITLE_CHARS, false);
        if source.is_empty() && r.certainty != Certainty::Unknown {
            errors.push(format!(
                "{at}: rationale needs a source (an issue, review or decision record) or \
                 certainty \"unknown\""
            ));
        }
    }
}

fn match_changed_paths(
    group: &DraftGroup,
    files: &[FileChange],
    at: &str,
    errors: &mut Vec<String>,
) -> Vec<usize> {
    if group.changed_paths.is_empty() {
        errors.push(format!(
            "{at}: changed_paths is empty; name at least one changed path"
        ));
    }
    if group.changed_paths.len() > MAX_PATHS_PER_GROUP {
        errors.push(format!(
            "{at}: more than {MAX_PATHS_PER_GROUP} changed_paths"
        ));
    }
    let mut indexes = Vec::new();
    for path in &group.changed_paths {
        let found = files
            .iter()
            .position(|f| f.paths().contains(&path.as_str()));
        match found {
            None => errors.push(format!("{at}: {path:?} is not changed in this range")),
            Some(i) if files[i].is_omitted() => errors.push(format!(
                "{at}: {path:?} was not read because a size limit was reached, so it cannot be \
                 part of a draft group"
            )),
            Some(i) if indexes.contains(&i) => {
                errors.push(format!("{at}: {path:?} is listed twice in changed_paths"))
            }
            Some(i) => indexes.push(i),
        }
    }
    indexes
}

fn check_anchors(
    group: &DraftGroup,
    range: &Range,
    files: &[FileChange],
    changes: &[usize],
    lines: &mut dyn Lines,
    at: &str,
    errors: &mut Vec<String>,
) -> Result<Vec<GroupAnchor>> {
    if group.anchors.len() > MAX_ANCHORS_PER_GROUP {
        errors.push(format!("{at}: more than {MAX_ANCHORS_PER_GROUP} anchors"));
        return Ok(Vec::new());
    }
    let mut anchors = Vec::new();
    let mut code_on_change = false;
    for (j, a) in group.anchors.iter().enumerate() {
        let where_ = format!(
            "{at} anchors[{j}] ({} {}:{}-{})",
            a.side.name(),
            a.path,
            a.start_line,
            a.end_line
        );
        if a.start_line == 0 || a.end_line < a.start_line {
            errors.push(format!(
                "{where_}: lines are one-based and start_line must not exceed end_line"
            ));
            continue;
        }
        let file_lines = match lines.lines(a.side, &a.path)? {
            Ok(file_lines) => file_lines,
            Err(reason) => {
                errors.push(format!("{where_}: {reason}"));
                continue;
            }
        };
        let commit = a.side.commit(range);
        if let Err(reason) =
            crate::anchor::check_lines(file_lines.len(), &a.path, commit, a.start_line, a.end_line)
        {
            errors.push(format!("{where_}: {reason}"));
            continue;
        }
        let touches = changes
            .iter()
            .any(|&i| touches_change(&files[i], a.side, &a.path, a.start_line, a.end_line));
        if touches && a.kind == AnchorKind::Code {
            code_on_change = true;
        }
        let first = a.start_line as usize - 1;
        let last = (a.end_line as usize).min(first + MAX_SNIPPET_LINES);
        anchors.push(GroupAnchor {
            side: a.side,
            commit: commit.clone(),
            path: a.path.clone(),
            start_line: a.start_line,
            end_line: a.end_line,
            kind: a.kind,
            touches_change: touches,
            snippet: file_lines[first..last].to_vec(),
        });
    }
    if !code_on_change && !group.anchors.is_empty() && anchors.len() == group.anchors.len() {
        errors.push(format!(
            "{at}: no code anchor intersects a changed hunk of its changed_paths on the anchor's \
             side; cite at least one (use side \"base\" for removed lines and deleted files)"
        ));
    }
    if group.anchors.is_empty() {
        errors.push(format!(
            "{at}: anchors is empty; cite at least one code anchor in the change"
        ));
    }
    Ok(anchors)
}

/// The anchor's lines overlap a hunk of `change` on the anchor's side.
fn touches_change(change: &FileChange, side: Side, path: &str, start: u32, end: u32) -> bool {
    let side_file = match side {
        Side::Base => change.base.as_ref(),
        Side::Head => change.head.as_ref(),
    };
    if side_file.is_none_or(|f| f.path != path) {
        return false;
    }
    let FileContent::Text { hunks } = &change.content else {
        return false;
    };
    hunks.iter().any(|h| {
        let span = match side {
            Side::Base => h.base_span(),
            Side::Head => h.head_span(),
        };
        span.is_some_and(|(s, e)| start <= e && s <= end)
    })
}

/// Line access backed by a closure, with a cache per side and path.
pub struct CachedLines<F> {
    fetch: F,
    cache: HashMap<(Side, String), std::result::Result<Vec<String>, String>>,
}

impl<F> CachedLines<F>
where
    F: FnMut(Side, &str) -> Result<std::result::Result<Vec<String>, String>>,
{
    pub fn new(fetch: F) -> Self {
        CachedLines {
            fetch,
            cache: HashMap::new(),
        }
    }
}

impl<F> Lines for CachedLines<F>
where
    F: FnMut(Side, &str) -> Result<std::result::Result<Vec<String>, String>>,
{
    fn lines(
        &mut self,
        side: Side,
        path: &str,
    ) -> Result<std::result::Result<Vec<String>, String>> {
        let key = (side, path.to_owned());
        if let Some(hit) = self.cache.get(&key) {
            return Ok(hit.clone());
        }
        let value = (self.fetch)(side, path)?;
        self.cache.insert(key, value.clone());
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_reader::{ChangeKind, DiffLine, FileSide, Hunk, LineKind, Oid};

    fn oid(c: char) -> Oid {
        Oid::parse(&c.to_string().repeat(40)).unwrap()
    }

    fn range() -> Range {
        Range {
            base: oid('a'),
            head: oid('b'),
        }
    }

    fn side(path: &str) -> Option<FileSide> {
        Some(FileSide {
            path: path.into(),
            mode: "100644".into(),
            object: oid('1'),
        })
    }

    /// `src/fmt.rs` modified at head lines 5-6; `src/old.rs` deleted (base 1-3).
    fn files() -> Vec<FileChange> {
        let hunk = |bs, bl, hs, hl| Hunk {
            base_start: bs,
            base_lines: bl,
            head_start: hs,
            head_lines: hl,
            section: String::new(),
            lines: vec![DiffLine {
                kind: LineKind::Added,
                base_line: None,
                head_line: Some(hs),
                text: "x".into(),
                missing_newline: false,
            }],
        };
        vec![
            FileChange {
                kind: ChangeKind::Modified,
                similarity: None,
                base: side("src/fmt.rs"),
                head: side("src/fmt.rs"),
                added_lines: Some(2),
                removed_lines: Some(0),
                content: FileContent::Text {
                    hunks: vec![hunk(5, 0, 5, 2)],
                },
            },
            FileChange {
                kind: ChangeKind::Deleted,
                similarity: None,
                base: side("src/old.rs"),
                head: None,
                added_lines: Some(0),
                removed_lines: Some(3),
                content: FileContent::Text {
                    hunks: vec![hunk(1, 3, 0, 0)],
                },
            },
        ]
    }

    struct Fake;
    impl Lines for Fake {
        fn lines(
            &mut self,
            side: Side,
            path: &str,
        ) -> Result<std::result::Result<Vec<String>, String>> {
            let n = match (side, path) {
                (Side::Head, "src/fmt.rs") => 10,
                (Side::Base, "src/fmt.rs") => 8,
                (Side::Base, "src/old.rs") => 3,
                (Side::Head, "tests/fmt.rs") => 20,
                (Side::Head, "src/caller.rs") => 30,
                _ => return Ok(Err(format!("{path} does not exist"))),
            };
            Ok(Ok((1..=n).map(|i| format!("line {i}")).collect()))
        }
    }

    fn draft(groups: serde_json::Value) -> Draft {
        parse(
            serde_json::json!({
                "schema_version": 1,
                "base_sha": "a".repeat(40),
                "head_sha": "b".repeat(40),
                "groups": groups,
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap()
    }

    fn group(anchors: serde_json::Value) -> serde_json::Value {
        serde_json::json!({
            "id": "fmt-change",
            "title": "Formatter pads dates",
            "certainty": "inferred",
            "changed_paths": ["src/fmt.rs"],
            "anchors": anchors,
        })
    }

    fn anchor(side: &str, path: &str, s: u32, e: u32, kind: &str) -> serde_json::Value {
        serde_json::json!({"side": side, "path": path, "start_line": s, "end_line": e, "kind": kind})
    }

    fn errors(d: &Draft) -> String {
        validate(d, &range(), &files(), &mut Fake)
            .unwrap_err()
            .message()
            .to_owned()
    }

    #[test]
    fn accepts_code_test_and_context_anchors() {
        let d = draft(serde_json::json!([group(serde_json::json!([
            anchor("head", "src/fmt.rs", 4, 6, "code"),
            anchor("head", "tests/fmt.rs", 2, 9, "test"),
            anchor("head", "src/caller.rs", 10, 12, "code"),
        ]))]));
        let groups = validate(&d, &range(), &files(), &mut Fake).unwrap();
        assert_eq!(groups.len(), 1);
        let g = &groups[0];
        assert_eq!(g.changes, vec![0]);
        assert!(g.anchors[0].touches_change);
        assert!(!g.anchors[1].touches_change);
        assert!(!g.anchors[2].touches_change);
        assert_eq!(g.anchors[0].snippet, vec!["line 4", "line 5", "line 6"]);
        assert_eq!(g.anchors[0].commit, oid('b'));
    }

    #[test]
    fn deleted_files_anchor_on_base() {
        let mut g = group(serde_json::json!([anchor(
            "base",
            "src/old.rs",
            1,
            3,
            "code"
        )]));
        g["changed_paths"] = serde_json::json!(["src/old.rs"]);
        let d = draft(serde_json::json!([g.clone()]));
        assert!(validate(&d, &range(), &files(), &mut Fake).is_ok());

        g["anchors"] = serde_json::json!([anchor("head", "src/old.rs", 1, 3, "code")]);
        let msg = errors(&draft(serde_json::json!([g])));
        assert!(msg.contains("src/old.rs does not exist"), "{msg}");
    }

    #[test]
    fn requires_a_code_anchor_in_the_change() {
        let only_context = group(serde_json::json!([anchor(
            "head",
            "src/fmt.rs",
            1,
            2,
            "code"
        )]));
        assert!(errors(&draft(serde_json::json!([only_context]))).contains("intersects"));

        let only_test = group(serde_json::json!([anchor(
            "head",
            "src/fmt.rs",
            5,
            6,
            "test"
        )]));
        assert!(errors(&draft(serde_json::json!([only_test]))).contains("intersects"));

        let none = group(serde_json::json!([]));
        assert!(errors(&draft(serde_json::json!([none]))).contains("anchors is empty"));
    }

    #[test]
    fn reports_every_problem_with_its_location() {
        let mut bad = group(serde_json::json!([
            anchor("head", "src/fmt.rs", 5, 99, "code"),
            anchor("head", "nope.rs", 1, 1, "code"),
        ]));
        bad["id"] = serde_json::json!("Bad ID");
        bad["changed_paths"] = serde_json::json!(["src/fmt.rs", "src/unchanged.rs", "src/fmt.rs"]);
        let mut dup = group(serde_json::json!([anchor(
            "head",
            "src/fmt.rs",
            5,
            5,
            "code"
        )]));
        dup["id"] = serde_json::json!("file-2");
        let msg = errors(&draft(serde_json::json!([bad, dup.clone(), dup])));
        for needle in [
            "groups[0] \"Bad ID\": id must be",
            "\"src/unchanged.rs\" is not changed",
            "listed twice",
            "anchors[0] (head src/fmt.rs:5-99)",
            "out of range",
            "anchors[1] (head nope.rs:1-1): nope.rs does not exist",
            "reserved for factual groups",
            "groups[2] \"file-2\": duplicate group id",
            "No brief was created",
        ] {
            assert!(msg.contains(needle), "missing {needle:?} in:\n{msg}");
        }
    }

    #[test]
    fn pins_to_full_ids() {
        let mut d = draft(serde_json::json!([group(serde_json::json!([anchor(
            "head",
            "src/fmt.rs",
            5,
            5,
            "code"
        )]))]));
        d.head_sha = "b".repeat(12);
        d.base_sha = "c".repeat(40);
        let msg = errors(&d);
        assert!(msg.contains("head_sha"), "{msg}");
        assert!(msg.contains("base_sha"), "{msg}");
    }

    #[test]
    fn rationale_needs_a_source_or_unknown() {
        let mut g = group(serde_json::json!([anchor(
            "head",
            "src/fmt.rs",
            5,
            5,
            "code"
        )]));
        g["rationale"] = serde_json::json!({"text": "Faster.", "certainty": "inferred"});
        assert!(
            errors(&draft(serde_json::json!([g.clone()]))).contains("rationale needs a source")
        );
        g["rationale"] = serde_json::json!({"text": "Faster.", "certainty": "unknown"});
        assert!(
            validate(
                &draft(serde_json::json!([g.clone()])),
                &range(),
                &files(),
                &mut Fake
            )
            .is_ok()
        );
        g["rationale"] = serde_json::json!({"text": "Faster.", "source": "Review on PR 12", "certainty": "human-supplied"});
        assert!(
            validate(
                &draft(serde_json::json!([g])),
                &range(),
                &files(),
                &mut Fake
            )
            .is_ok()
        );
    }

    #[test]
    fn parse_rejects_unknown_keys_versions_and_size() {
        let base = serde_json::json!({
            "schema_version": 1, "base_sha": "a", "head_sha": "b", "groups": [], "extra": true
        });
        let err = parse(base.to_string().as_bytes()).unwrap_err();
        assert!(err.message().contains("unknown field `extra`"), "{err}");

        let v2 = serde_json::json!({"schema_version": 2, "base_sha": "a", "head_sha": "b", "groups": []});
        assert!(
            parse(v2.to_string().as_bytes())
                .unwrap_err()
                .message()
                .contains("schema_version 2")
        );

        let bad_certainty = serde_json::json!({"schema_version": 1, "base_sha": "a", "head_sha": "b",
            "groups": [{"id": "x", "title": "t", "certainty": "sure", "changed_paths": [], "anchors": []}]});
        assert!(parse(bad_certainty.to_string().as_bytes()).is_err());

        let huge = vec![b' '; MAX_DRAFT_BYTES as usize + 1];
        assert!(parse(&huge).unwrap_err().message().contains("larger than"));
    }

    #[test]
    fn long_anchors_are_cut_for_display() {
        struct Long;
        impl Lines for Long {
            fn lines(
                &mut self,
                _: Side,
                _: &str,
            ) -> Result<std::result::Result<Vec<String>, String>> {
                Ok(Ok((1..=500).map(|i| i.to_string()).collect()))
            }
        }
        let d = draft(serde_json::json!([group(serde_json::json!([anchor(
            "head",
            "src/fmt.rs",
            1,
            400,
            "code"
        )]))]));
        let groups = validate(&d, &range(), &files(), &mut Long).unwrap();
        assert_eq!(groups[0].anchors[0].snippet.len(), MAX_SNIPPET_LINES);
    }
}
