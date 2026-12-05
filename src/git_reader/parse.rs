//! Parsers for Git's machine-readable output. Pure functions, no processes.

use super::model::{CommitInfo, DiffLine, Hunk, LineKind, Oid, TreeEntry};

/// One record of `git diff --raw -z --no-abbrev`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RawEntry {
    pub base_mode: String,
    pub head_mode: String,
    pub base_object: Oid,
    pub head_object: Oid,
    pub status: u8,
    pub score: Option<u8>,
    /// The only path, or the source path of a rename.
    pub path: Vec<u8>,
    /// The destination path of a rename or copy.
    pub dest_path: Option<Vec<u8>>,
}

pub(crate) fn parse_raw(bytes: &[u8]) -> Result<Vec<RawEntry>, String> {
    let mut fields = split_nul(bytes);
    let mut entries = Vec::new();
    while let Some(meta) = fields.next() {
        let meta = std::str::from_utf8(meta).map_err(|_| "raw diff header is not UTF-8")?;
        let meta = meta
            .strip_prefix(':')
            .ok_or_else(|| format!("unexpected raw diff record {meta:?}"))?;
        let parts: Vec<&str> = meta.split(' ').collect();
        let [base_mode, head_mode, base_object, head_object, status] = parts[..] else {
            return Err(format!("unexpected raw diff record {meta:?}"));
        };
        let oid = |s: &str| Oid::parse(s).ok_or_else(|| format!("bad object id {s:?}"));
        let status_byte = *status.as_bytes().first().ok_or("empty raw diff status")?;
        let score = match &status[1..] {
            "" => None,
            digits => Some(
                digits
                    .parse::<u8>()
                    .map_err(|_| format!("bad raw diff score {status:?}"))?,
            ),
        };
        let path = fields
            .next()
            .ok_or("raw diff record without a path")?
            .to_vec();
        let dest_path = match status_byte {
            b'R' | b'C' => Some(
                fields
                    .next()
                    .ok_or("rename without a destination path")?
                    .to_vec(),
            ),
            b'A' | b'D' | b'M' | b'T' => None,
            other => return Err(format!("unsupported raw diff status {:?}", other as char)),
        };
        entries.push(RawEntry {
            base_mode: base_mode.to_owned(),
            head_mode: head_mode.to_owned(),
            base_object: oid(base_object)?,
            head_object: oid(head_object)?,
            status: status_byte,
            score,
            path,
            dest_path,
        });
    }
    Ok(entries)
}

/// One record of `git diff --numstat -z`. Counts are `None` for binary files.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NumstatEntry {
    pub added: Option<u64>,
    pub removed: Option<u64>,
    pub path: Vec<u8>,
    pub dest_path: Option<Vec<u8>>,
}

pub(crate) fn parse_numstat(bytes: &[u8]) -> Result<Vec<NumstatEntry>, String> {
    let mut fields = split_nul(bytes);
    let mut entries = Vec::new();
    while let Some(record) = fields.next() {
        let mut parts = record.splitn(3, |&b| b == b'\t');
        let (Some(added), Some(removed), Some(path)) = (parts.next(), parts.next(), parts.next())
        else {
            return Err("unexpected numstat record".into());
        };
        let count = |field: &[u8]| -> Result<Option<u64>, String> {
            if field == b"-" {
                return Ok(None);
            }
            std::str::from_utf8(field)
                .ok()
                .and_then(|s| s.parse().ok())
                .map(Some)
                .ok_or_else(|| "bad numstat count".to_string())
        };
        let (path, dest_path) = if path.is_empty() {
            let from = fields.next().ok_or("numstat rename without source")?;
            let to = fields.next().ok_or("numstat rename without destination")?;
            (from.to_vec(), Some(to.to_vec()))
        } else {
            (path.to_vec(), None)
        };
        entries.push(NumstatEntry {
            added: count(added)?,
            removed: count(removed)?,
            path,
            dest_path,
        });
    }
    Ok(entries)
}

/// The `--format` used for `git log`; fields split by `\x1f`, records by NUL.
pub(crate) const LOG_FORMAT: &str = "--format=%H%x1f%P%x1f%an%x1f%aI%x1f%s";

pub(crate) fn parse_log(bytes: &[u8]) -> Result<Vec<CommitInfo>, String> {
    let mut commits = Vec::new();
    for record in split_nul(bytes) {
        // `log -z` may leave the newline that separates records.
        let record = String::from_utf8_lossy(record);
        let record = record.trim_matches('\n');
        if record.is_empty() {
            continue;
        }
        let parts: Vec<&str> = record.split('\x1f').collect();
        let [id, parents, author, date, subject] = parts[..] else {
            return Err(format!("unexpected log record {record:?}"));
        };
        let id = Oid::parse(id).ok_or_else(|| format!("bad commit id {id:?}"))?;
        let parents = parents
            .split(' ')
            .filter(|p| !p.is_empty())
            .map(|p| Oid::parse(p).ok_or_else(|| format!("bad parent id {p:?}")))
            .collect::<Result<_, _>>()?;
        commits.push(CommitInfo {
            id,
            parents,
            author: author.to_owned(),
            date: date.to_owned(),
            subject: subject.to_owned(),
        });
    }
    Ok(commits)
}

pub(crate) fn parse_ls_tree(bytes: &[u8]) -> Result<Vec<TreeEntry>, String> {
    let mut entries = Vec::new();
    for record in split_nul(bytes) {
        let tab = record
            .iter()
            .position(|&b| b == b'\t')
            .ok_or("ls-tree record without a tab")?;
        let meta = std::str::from_utf8(&record[..tab]).map_err(|_| "ls-tree header not UTF-8")?;
        let path = String::from_utf8(record[tab + 1..].to_vec())
            .map_err(|_| "ls-tree path is not UTF-8")?;
        let parts: Vec<&str> = meta.split(' ').collect();
        let [mode, kind, object] = parts[..] else {
            return Err(format!("unexpected ls-tree record {meta:?}"));
        };
        entries.push(TreeEntry {
            mode: mode.to_owned(),
            kind: kind.to_owned(),
            object: Oid::parse(object).ok_or_else(|| format!("bad object id {object:?}"))?,
            path,
        });
    }
    Ok(entries)
}

/// What a single-file patch contained.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PatchContent {
    Text {
        hunks: Vec<Hunk>,
        /// Decoded bytes of hunk lines, counted against the patch budget.
        decoded_bytes: usize,
    },
    Binary,
    Undecodable,
}

/// Parses the patch for exactly one file pair. Errors when the output holds
/// more than one file or is malformed.
pub(crate) fn parse_patch(bytes: &[u8]) -> Result<PatchContent, String> {
    let mut lines = split_lines(bytes).peekable();
    let mut hunks: Vec<Hunk> = Vec::new();
    let mut decoded_bytes = 0usize;
    let mut seen_file_header = false;

    while let Some(line) = lines.next() {
        if line.starts_with(b"diff --git ") || line.starts_with(b"diff --cc ") {
            if seen_file_header {
                return Err("patch output covers more than one file".into());
            }
            seen_file_header = true;
            continue;
        }
        if hunks.is_empty() && (line.starts_with(b"Binary files ") || line == b"GIT binary patch") {
            return Ok(PatchContent::Binary);
        }
        if !line.starts_with(b"@@ ") {
            // Extended headers: index, mode, rename, ---/+++ lines.
            continue;
        }
        let Ok(header) = std::str::from_utf8(line) else {
            return Ok(PatchContent::Undecodable);
        };
        let mut hunk = parse_hunk_header(header)?;
        let (mut base_left, mut head_left) = (hunk.base_lines, hunk.head_lines);
        let (mut base_no, mut head_no) = (hunk.base_start, hunk.head_start);
        while base_left > 0 || head_left > 0 || lines.peek().is_some_and(|l| l.starts_with(b"\\")) {
            let Some(body) = lines.next() else {
                return Err("patch ended inside a hunk".into());
            };
            let (marker, rest) = match body.split_first() {
                Some((m, rest)) => (*m, rest),
                None => return Err("empty line inside a hunk".into()),
            };
            if marker == b'\\' {
                if let Some(last) = hunk.lines.last_mut() {
                    last.missing_newline = true;
                }
                continue;
            }
            let Ok(text) = std::str::from_utf8(rest) else {
                return Ok(PatchContent::Undecodable);
            };
            let (kind, base_line, head_line) = match marker {
                b' ' if base_left > 0 && head_left > 0 => {
                    base_left -= 1;
                    head_left -= 1;
                    base_no += 1;
                    head_no += 1;
                    (LineKind::Context, Some(base_no - 1), Some(head_no - 1))
                }
                b'-' if base_left > 0 => {
                    base_left -= 1;
                    base_no += 1;
                    (LineKind::Removed, Some(base_no - 1), None)
                }
                b'+' if head_left > 0 => {
                    head_left -= 1;
                    head_no += 1;
                    (LineKind::Added, None, Some(head_no - 1))
                }
                _ => return Err(format!("unexpected line in hunk {header:?}")),
            };
            decoded_bytes += text.len() + 1;
            hunk.lines.push(DiffLine {
                kind,
                base_line,
                head_line,
                text: text.to_owned(),
                missing_newline: false,
            });
        }
        hunks.push(hunk);
    }
    Ok(PatchContent::Text {
        hunks,
        decoded_bytes,
    })
}

/// Parses `@@ -a[,b] +c[,d] @@[ section]`.
fn parse_hunk_header(header: &str) -> Result<Hunk, String> {
    let bad = || format!("bad hunk header {header:?}");
    let rest = header.strip_prefix("@@ -").ok_or_else(bad)?;
    let (ranges, section) = rest.split_once(" @@").ok_or_else(bad)?;
    let (base, head) = ranges.split_once(" +").ok_or_else(bad)?;
    let range = |s: &str| -> Result<(u32, u32), String> {
        let (start, count) = s.split_once(',').unwrap_or((s, "1"));
        Ok((
            start.parse().map_err(|_| bad())?,
            count.parse().map_err(|_| bad())?,
        ))
    };
    let (base_start, base_lines) = range(base)?;
    let (head_start, head_lines) = range(head)?;
    Ok(Hunk {
        base_start,
        base_lines,
        head_start,
        head_lines,
        section: section.strip_prefix(' ').unwrap_or(section).to_owned(),
        lines: Vec::new(),
    })
}

fn split_nul(bytes: &[u8]) -> impl Iterator<Item = &[u8]> {
    let bytes = bytes.strip_suffix(b"\0").unwrap_or(bytes);
    bytes
        .split(|&b| b == 0)
        .filter(|f| !bytes.is_empty() || !f.is_empty())
}

fn split_lines(bytes: &[u8]) -> impl Iterator<Item = &[u8]> {
    let bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    let empty = bytes.is_empty();
    bytes.split(|&b| b == b'\n').filter(move |_| !empty)
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "1111111111111111111111111111111111111111";
    const B: &str = "2222222222222222222222222222222222222222";
    const Z: &str = "0000000000000000000000000000000000000000";

    #[test]
    fn raw_handles_plain_rename_and_paths_with_spaces() {
        let out = format!(
            ":100644 100644 {A} {B} M\0src/a b.rs\0:100644 100644 {A} {B} R087\0old.rs\0new dir/new.rs\0:000000 100644 {Z} {B} A\0-leading\0"
        );
        let entries = parse_raw(out.as_bytes()).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].path, b"src/a b.rs");
        assert_eq!(entries[0].status, b'M');
        assert_eq!(entries[1].score, Some(87));
        assert_eq!(entries[1].path, b"old.rs");
        assert_eq!(
            entries[1].dest_path.as_deref(),
            Some(&b"new dir/new.rs"[..])
        );
        assert!(entries[2].base_object.is_null());
        assert_eq!(entries[2].path, b"-leading");
    }

    #[test]
    fn raw_empty_output_has_no_entries() {
        assert!(parse_raw(b"").unwrap().is_empty());
    }

    #[test]
    fn raw_rejects_garbage() {
        assert!(parse_raw(b"hello\0").is_err());
    }

    #[test]
    fn numstat_handles_binary_and_rename() {
        let out = b"3\t1\tsrc/a.rs\0-\t-\tlogo.png\x002\t0\t\0old.rs\0new.rs\0";
        let entries = parse_numstat(out).unwrap();
        assert_eq!(entries[0].added, Some(3));
        assert_eq!(entries[1].added, None);
        assert_eq!(entries[1].path, b"logo.png");
        assert_eq!(entries[2].path, b"old.rs");
        assert_eq!(entries[2].dest_path.as_deref(), Some(&b"new.rs"[..]));
    }

    #[test]
    fn log_parses_records() {
        let out = format!(
            "{A}\x1f{B}\x1fAda\x1f2026-01-02T03:04:05+00:00\x1fFix: a\x1fb\0\n{B}\x1f\x1fBo\x1f2026-01-01T00:00:00+00:00\x1fRoot\0"
        );
        let commits = parse_log(out.as_bytes());
        // A subject containing the separator is rejected rather than misread.
        assert!(commits.is_err());

        let out = format!(
            "{A}\x1f{B}\x1fAda\x1f2026-01-02T03:04:05+00:00\x1fFix it\0\n{B}\x1f\x1fBo\x1f2026-01-01T00:00:00+00:00\x1fRoot\0"
        );
        let commits = parse_log(out.as_bytes()).unwrap();
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0].parents.len(), 1);
        assert!(commits[1].parents.is_empty());
        assert_eq!(commits[1].subject, "Root");
    }

    #[test]
    fn ls_tree_parses_entry() {
        let out = format!("100644 blob {A}\tdir/a file.rs\0");
        let entries = parse_ls_tree(out.as_bytes()).unwrap();
        assert_eq!(entries[0].path, "dir/a file.rs");
        assert_eq!(entries[0].kind, "blob");
    }

    #[test]
    fn patch_tracks_line_numbers() {
        let patch = b"diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -2,3 +2,4 @@ fn main() {\n keep\n-old\n+new\n+more\n \n";
        let PatchContent::Text {
            hunks,
            decoded_bytes,
        } = parse_patch(patch).unwrap()
        else {
            panic!("expected text");
        };
        assert_eq!(hunks.len(), 1);
        let h = &hunks[0];
        assert_eq!(h.section, "fn main() {");
        assert_eq!(h.base_span(), Some((2, 4)));
        assert_eq!(h.head_span(), Some((2, 5)));
        let kinds: Vec<_> = h
            .lines
            .iter()
            .map(|l| (l.kind, l.base_line, l.head_line))
            .collect();
        assert_eq!(
            kinds,
            vec![
                (LineKind::Context, Some(2), Some(2)),
                (LineKind::Removed, Some(3), None),
                (LineKind::Added, None, Some(3)),
                (LineKind::Added, None, Some(4)),
                (LineKind::Context, Some(4), Some(5)),
            ]
        );
        assert_eq!(h.lines[4].text, "");
        assert_eq!(decoded_bytes, "keep\nold\nnew\nmore\n\n".len());
    }

    #[test]
    fn patch_handles_counts_omitted_and_missing_newline() {
        let patch =
            b"@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n";
        let PatchContent::Text { hunks, .. } = parse_patch(patch).unwrap() else {
            panic!("expected text");
        };
        assert!(hunks[0].lines[0].missing_newline);
        assert!(hunks[0].lines[1].missing_newline);
    }

    #[test]
    fn patch_for_new_file_has_no_base_span() {
        let patch = b"@@ -0,0 +1,2 @@\n+a\n+b\n";
        let PatchContent::Text { hunks, .. } = parse_patch(patch).unwrap() else {
            panic!("expected text");
        };
        assert_eq!(hunks[0].base_span(), None);
        assert_eq!(hunks[0].head_span(), Some((1, 2)));
    }

    #[test]
    fn patch_keeps_markup_and_crlf_verbatim() {
        let patch = b"@@ -0,0 +1 @@\n+<script>alert(1)</script>\r\n";
        let PatchContent::Text { hunks, .. } = parse_patch(patch).unwrap() else {
            panic!("expected text");
        };
        assert_eq!(hunks[0].lines[0].text, "<script>alert(1)</script>\r");
    }

    #[test]
    fn patch_detects_binary_and_undecodable() {
        assert_eq!(
            parse_patch(b"diff --git a/x b/x\nBinary files a/x and b/x differ\n").unwrap(),
            PatchContent::Binary
        );
        assert_eq!(
            parse_patch(b"@@ -0,0 +1 @@\n+caf\xe9\n").unwrap(),
            PatchContent::Undecodable
        );
    }

    #[test]
    fn patch_rejects_two_files_and_truncation() {
        assert!(
            parse_patch(b"diff --git a/x b/x\n@@ -0,0 +1 @@\n+a\ndiff --git a/y b/y\n").is_err()
        );
        assert!(parse_patch(b"@@ -0,0 +1,2 @@\n+a\n").is_err());
    }

    #[test]
    fn empty_patch_is_text_without_hunks() {
        assert_eq!(
            parse_patch(b"").unwrap(),
            PatchContent::Text {
                hunks: vec![],
                decoded_bytes: 0
            }
        );
    }
}
