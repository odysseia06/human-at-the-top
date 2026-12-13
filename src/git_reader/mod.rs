//! Read-only access to one Git checkout through the installed Git CLI.
//!
//! Every Git call goes through [`GitReader::git`], which only accepts the
//! subcommands in [`Sub`], passes arguments as a list (never through a shell),
//! scrubs environment variables that could redirect Git, disables pagers,
//! colour, external diff tools, text converters, replace refs, lazy fetches and
//! network transports, and bounds both run time and output size.
//!
//! Hatt never reads the working tree: everything comes from committed objects.

mod model;
mod parse;
mod runner;

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

pub use model::*;

use crate::error::{Error, Result};
use parse::{NumstatEntry, PatchContent, RawEntry};
use runner::{RunLimits, RunOutcome};

/// The Git subcommands hatt may run. Nothing else can be spelled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Sub {
    Version,
    RevParse,
    MergeBase,
    Log,
    Diff,
    CatFile,
    LsTree,
}

impl Sub {
    fn name(self) -> &'static str {
        match self {
            Sub::Version => "--version",
            Sub::RevParse => "rev-parse",
            Sub::MergeBase => "merge-base",
            Sub::Log => "log",
            Sub::Diff => "diff",
            Sub::CatFile => "cat-file",
            Sub::LsTree => "ls-tree",
        }
    }
}

/// Settings passed with `-c` on every call. They override repository and user
/// configuration that could run programs, reach the network or change output.
const CONFIG_OVERRIDES: &[&str] = &[
    "core.fsmonitor=false",
    "core.quotepath=off",
    "core.pager=cat",
    "protocol.allow=never",
    "diff.noprefix=false",
    "diff.mnemonicPrefix=false",
    "diff.suppressBlankEmpty=false",
    "log.showSignature=false",
    "color.ui=never",
];

/// Diff options shared by every `git diff` call.
const DIFF_OPTIONS: &[&str] = &[
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-relative",
    "--ignore-submodules=none",
    "-M",
];

/// Environment variables passed through to Git. Every other `GIT_*`
/// variable is removed so it cannot point Git at another repository, index,
/// object store, config injection or helper program.
const PASSTHROUGH_GIT_ENV: &[&str] = &[
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_CONFIG_SYSTEM",
    "GIT_EXEC_PATH",
    "GIT_CEILING_DIRECTORIES",
];

/// Patch output is decoded text plus headers; allow this much beyond the budget.
const PATCH_HEADER_SLACK: usize = 64 * 1024;
const SYMLINK_TARGET_MAX: usize = 4096;
// v2.45.1 checks GIT_NO_LAZY_FETCH before starting a promisor fetch.
// Use one conservative floor, including for ordinary clones, so safety does
// not depend on whether repository configuration changes after opening.
const MIN_OFFLINE_GIT: (u32, u32, u32) = (2, 45, 1);

#[derive(Debug, Clone)]
pub struct GitOptions {
    /// The Git program; `git` found on `PATH` by default.
    pub program: OsString,
    pub timeout: Duration,
    /// Cap on stdout of commands that list paths or commits.
    pub max_listing_bytes: usize,
}

impl Default for GitOptions {
    fn default() -> Self {
        GitOptions {
            program: OsString::from("git"),
            timeout: Duration::from_secs(30),
            max_listing_bytes: 16 * 1024 * 1024,
        }
    }
}

/// A handle on one checkout, identified by its canonical worktree root.
#[derive(Debug, Clone)]
pub struct GitReader {
    root: PathBuf,
    options: GitOptions,
}

impl GitReader {
    /// Opens the checkout containing `path`, which may be any directory inside
    /// the worktree. Bare repositories are refused.
    pub fn open(path: &Path, options: GitOptions) -> Result<GitReader> {
        let meta = fs::metadata(path)
            .map_err(|e| Error::input(format!("cannot open {}: {e}", path.display())))?;
        if !meta.is_dir() {
            return Err(Error::input(format!(
                "{} is not a directory",
                path.display()
            )));
        }
        let dir = canonical(path)?;
        let probe = GitReader {
            root: dir.clone(),
            options,
        };
        probe.require_offline_git()?;
        let top = match probe.run(Sub::RevParse, &["--show-toplevel"], None)? {
            Finished {
                success: true,
                stdout,
                ..
            } => stdout,
            Finished { stderr, .. } => {
                return Err(Error::input(format!(
                    "{} is not inside a Git working tree: {}",
                    dir.display(),
                    first_line(&stderr)
                )));
            }
        };
        let top = String::from_utf8(top)
            .map_err(|_| Error::runtime("Git printed a worktree path that is not UTF-8"))?;
        let top = top.trim_end_matches(['\n', '\r']);
        if top.is_empty() {
            return Err(Error::input(format!(
                "{} is not inside a Git working tree",
                dir.display()
            )));
        }
        Ok(GitReader {
            root: canonical(Path::new(top))?,
            options: probe.options,
        })
    }

    fn require_offline_git(&self) -> Result<()> {
        let version = self.checked(Sub::Version, &[], Some(1024))?;
        if supported_git(&version) {
            return Ok(());
        }
        let (major, minor, patch) = MIN_OFFLINE_GIT;
        Err(Error::input(format!(
            "hatt requires Git {major}.{minor}.{patch} or newer to guarantee offline reads; found {}",
            first_line(&version)
        )))
    }

    /// Canonical absolute path of the worktree root.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Resolves a user-supplied revision to a full commit ID.
    pub fn resolve_commit(&self, rev: &str) -> Result<Oid> {
        if rev.trim().is_empty() {
            return Err(Error::input("an empty revision was given"));
        }
        let spec = format!("{rev}^{{commit}}");
        let out = self.run(
            Sub::RevParse,
            &["--verify", "--quiet", "--end-of-options", &spec],
            None,
        )?;
        let not_found = || {
            Error::input(format!(
                "`{rev}` does not name a commit in {}",
                self.root.display()
            ))
        };
        match out {
            Finished {
                success: true,
                stdout,
                ..
            } => {
                let text = String::from_utf8_lossy(&stdout);
                Oid::parse(text.trim()).ok_or_else(not_found)
            }
            Finished { .. } => Err(not_found()),
        }
    }

    /// Whether `ancestor` is `descendant` or one of its ancestors.
    pub fn is_ancestor(&self, ancestor: &Oid, descendant: &Oid) -> Result<bool> {
        let out = self.run(
            Sub::MergeBase,
            &["--is-ancestor", ancestor.as_str(), descendant.as_str()],
            None,
        )?;
        match out {
            Finished { success: true, .. } => Ok(true),
            Finished {
                code: Some(1),
                stderr,
                ..
            } if stderr.is_empty() => Ok(false),
            Finished { stderr, .. } => Err(Error::runtime(format!(
                "git merge-base failed: {}",
                first_line(&stderr)
            ))),
        }
    }

    /// Resolves both revisions and checks that `base` is an ancestor of
    /// `head`. Never picks a merge base on the caller's behalf.
    pub fn resolve_range(&self, base: &str, head: &str) -> Result<Range> {
        let base_id = self.resolve_commit(base)?;
        let head_id = self.resolve_commit(head)?;
        self.check_range(base_id, head_id)
    }

    /// Like [`resolve_range`](Self::resolve_range) for IDs already resolved.
    pub fn check_range(&self, base: Oid, head: Oid) -> Result<Range> {
        if base == head || self.is_ancestor(&base, &head)? {
            return Ok(Range { base, head });
        }
        if self.is_ancestor(&head, &base)? {
            return Err(Error::input(format!(
                "head {} is behind base {}: the range would go backwards. \
                 Pass a later --head or an earlier --base.",
                head.short(),
                base.short()
            )));
        }
        Err(Error::input(format!(
            "base {} is not an ancestor of head {}. History was rewritten or the two \
             revisions are on diverged lines, and hatt will not choose a merge base for you. \
             Pick a baseline that head contains (see `git log --oneline {}`) and pass it \
             with --base.",
            base.short(),
            head.short(),
            head.short()
        )))
    }

    /// Commits in `base..head`, newest first, at most `max` of them. The flag
    /// says whether more exist.
    pub fn commits(&self, range: &Range, max: usize) -> Result<(Vec<CommitInfo>, bool)> {
        if range.is_empty() {
            return Ok((Vec::new(), false));
        }
        let spec = format!("{}..{}", range.base, range.head);
        let max_count = format!("--max-count={}", max.saturating_add(1));
        let out = self.checked(
            Sub::Log,
            &[
                "--topo-order",
                "--no-decorate",
                "--no-color",
                "--no-show-signature",
                "--no-mailmap",
                "-z",
                parse::LOG_FORMAT,
                &max_count,
                &spec,
                "--",
            ],
            None,
        )?;
        let mut commits = parse::parse_log(&out).map_err(git_output_error)?;
        let truncated = commits.len() > max;
        commits.truncate(max);
        Ok((commits, truncated))
    }

    /// Reads the range: commits, every changed path, and as much patch text as
    /// the limits allow. Paths past a limit stay listed as omitted.
    pub fn diff_bundle(&self, range: &Range, limits: BundleLimits) -> Result<DiffBundle> {
        let mut bundle = DiffBundle {
            range: range.clone(),
            commits: Vec::new(),
            commits_truncated: false,
            files: Vec::new(),
            patch_bytes: 0,
            limits,
        };
        if range.is_empty() {
            return Ok(bundle);
        }
        let (commits, truncated) = self.commits(range, limits.max_commits)?;
        bundle.commits = commits;
        bundle.commits_truncated = truncated;

        let raw =
            parse::parse_raw(&self.diff_listing("--raw", range)?).map_err(git_output_error)?;
        let numstat = self.diff_listing("--numstat", range)?;
        let numstat = parse::parse_numstat(&numstat).map_err(git_output_error)?;
        let counts: HashMap<(Vec<u8>, Option<Vec<u8>>), NumstatEntry> = numstat
            .into_iter()
            .map(|e| ((e.path.clone(), e.dest_path.clone()), e))
            .collect();

        let mut budget_spent = false;
        for (index, entry) in raw.into_iter().enumerate() {
            let count = counts.get(&(entry.path.clone(), entry.dest_path.clone()));
            let mut change = file_change(&entry, count);
            if matches!(change.content, FileContent::Unsupported { .. }) {
                bundle.files.push(change);
                continue;
            }
            change.content = if index >= limits.max_paths {
                FileContent::Omitted {
                    reason: OmitReason::PathLimit,
                }
            } else if budget_spent {
                FileContent::Omitted {
                    reason: OmitReason::PatchBudget,
                }
            } else {
                let remaining = limits.max_patch_bytes - bundle.patch_bytes;
                match self.read_content(range, &change, remaining)? {
                    Some((content, used)) => {
                        bundle.patch_bytes += used;
                        content
                    }
                    None => {
                        budget_spent = true;
                        FileContent::Omitted {
                            reason: OmitReason::PatchBudget,
                        }
                    }
                }
            };
            bundle.files.push(change);
        }
        Ok(bundle)
    }

    /// The entry for `path` at `commit`, if the path exists there.
    pub fn tree_entry(&self, commit: &Oid, path: &str) -> Result<Option<TreeEntry>> {
        if path.is_empty() {
            return Ok(None);
        }
        let out = self.checked(
            Sub::LsTree,
            &["-z", "--full-tree", commit.as_str(), "--", path],
            None,
        )?;
        let entries = parse::parse_ls_tree(&out).map_err(git_output_error)?;
        Ok(entries.into_iter().find(|e| e.path == path))
    }

    /// Size in bytes of an object.
    pub fn object_size(&self, object: &Oid) -> Result<u64> {
        let out = self.checked(Sub::CatFile, &["-s", object.as_str()], None)?;
        String::from_utf8_lossy(&out)
            .trim()
            .parse()
            .map_err(|_| Error::runtime("git cat-file printed an unexpected size"))
    }

    /// Whether the object exists in this repository.
    pub fn object_exists(&self, object: &Oid) -> Result<bool> {
        let Finished { success, .. } = self.run(Sub::CatFile, &["-e", object.as_str()], None)?;
        Ok(success)
    }

    /// Reads a blob, up to `max` bytes.
    pub fn read_blob(&self, blob: &Oid, max: usize) -> Result<BlobRead> {
        match self.run_bounded(Sub::CatFile, &["blob", blob.as_str()], max)? {
            Some(Finished {
                success: true,
                stdout,
                ..
            }) => Ok(BlobRead::Complete(stdout)),
            Some(Finished { stderr, .. }) => Err(Error::runtime(format!(
                "git cat-file failed: {}",
                first_line(&stderr)
            ))),
            None => Ok(BlobRead::TooLarge),
        }
    }

    /// `git diff --raw` or `--numstat` for the whole range.
    fn diff_listing(&self, format: &str, range: &Range) -> Result<Vec<u8>> {
        let mut args: Vec<&str> = vec![format, "-z", "--no-abbrev"];
        args.extend_from_slice(DIFF_OPTIONS);
        args.extend_from_slice(&[range.base.as_str(), range.head.as_str(), "--"]);
        self.checked(Sub::Diff, &args, None)
    }

    /// Reads one file's content. `None` means its patch does not fit in
    /// `remaining` decoded bytes.
    fn read_content(
        &self,
        range: &Range,
        change: &FileChange,
        remaining: usize,
    ) -> Result<Option<(FileContent, usize)>> {
        let sides = [change.base.as_ref(), change.head.as_ref()];
        if sides.iter().flatten().any(|s| s.is_submodule()) {
            let commit = |side: Option<&FileSide>| {
                side.filter(|s| s.is_submodule()).map(|s| s.object.clone())
            };
            return Ok(Some((
                FileContent::Submodule {
                    base_commit: commit(sides[0]),
                    head_commit: commit(sides[1]),
                },
                0,
            )));
        }
        if sides.iter().flatten().any(|s| s.is_symlink()) {
            let target = |side: Option<&FileSide>| -> Result<Option<String>> {
                let Some(side) = side.filter(|s| s.is_symlink()) else {
                    return Ok(None);
                };
                Ok(Some(
                    match self.read_blob(&side.object, SYMLINK_TARGET_MAX)? {
                        BlobRead::Complete(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
                        BlobRead::TooLarge => "(target too long to show)".to_owned(),
                    },
                ))
            };
            return Ok(Some((
                FileContent::Symlink {
                    base_target: target(sides[0])?,
                    head_target: target(sides[1])?,
                },
                0,
            )));
        }
        if change.added_lines.is_none() {
            return Ok(Some((self.binary_content(change)?, 0)));
        }

        let mut args: Vec<&str> = vec![
            "-p",
            "-U3",
            "--inter-hunk-context=0",
            "--diff-algorithm=myers",
            "--src-prefix=a/",
            "--dst-prefix=b/",
        ];
        args.extend_from_slice(DIFF_OPTIONS);
        args.extend_from_slice(&[range.base.as_str(), range.head.as_str(), "--"]);
        args.extend(change.paths());
        let cap = remaining + PATCH_HEADER_SLACK;
        let Some(out) = self.run_bounded(Sub::Diff, &args, cap)? else {
            return Ok(None);
        };
        let stdout = match out {
            Finished {
                success: true,
                stdout,
                ..
            } => stdout,
            Finished { stderr, .. } => {
                return Err(Error::runtime(format!(
                    "git diff failed for {}: {}",
                    change.display_path(),
                    first_line(&stderr)
                )));
            }
        };
        Ok(match parse::parse_patch(&stdout) {
            Ok(PatchContent::Text {
                hunks,
                decoded_bytes,
            }) => {
                if decoded_bytes > remaining {
                    None
                } else {
                    Some((FileContent::Text { hunks }, decoded_bytes))
                }
            }
            Ok(PatchContent::Binary) => Some((self.binary_content(change)?, 0)),
            Ok(PatchContent::Undecodable) => Some((FileContent::Undecodable, 0)),
            Err(reason) => Some((
                FileContent::Unsupported {
                    reason: format!("could not read the patch: {reason}"),
                },
                0,
            )),
        })
    }

    fn binary_content(&self, change: &FileChange) -> Result<FileContent> {
        let size = |side: &Option<FileSide>| -> Result<Option<u64>> {
            side.as_ref()
                .map(|s| self.object_size(&s.object))
                .transpose()
        };
        Ok(FileContent::Binary {
            base_size: size(&change.base)?,
            head_size: size(&change.head)?,
        })
    }

    /// Runs Git and requires success; returns stdout.
    fn checked(&self, sub: Sub, args: &[&str], cap: Option<usize>) -> Result<Vec<u8>> {
        match self.run(sub, args, cap)? {
            Finished {
                success: true,
                stdout,
                ..
            } => Ok(stdout),
            Finished { stderr, .. } => Err(Error::runtime(format!(
                "git {} failed: {}",
                sub.name(),
                first_line(&stderr)
            ))),
        }
    }

    /// Runs Git; a timeout or an oversized listing is a runtime error.
    fn run(&self, sub: Sub, args: &[&str], cap: Option<usize>) -> Result<Finished> {
        let cap = cap.unwrap_or(self.options.max_listing_bytes);
        self.run_bounded(sub, args, cap)?.ok_or_else(|| {
            Error::runtime(format!(
                "git {} produced more than {cap} bytes of output; hatt stopped reading it",
                sub.name()
            ))
        })
    }

    /// Runs Git; `None` when stdout exceeded `cap`.
    fn run_bounded(&self, sub: Sub, args: &[&str], cap: usize) -> Result<Option<Finished>> {
        let cmd = self.command(sub, args);
        let limits = RunLimits {
            timeout: self.options.timeout,
            max_stdout: cap,
        };
        let outcome = runner::run(cmd, limits).map_err(|e| {
            Error::runtime(format!(
                "could not run {}: {e}. Is Git installed and on PATH?",
                self.options.program.to_string_lossy()
            ))
        })?;
        match outcome {
            RunOutcome::Finished {
                status,
                stdout,
                stderr,
            } => {
                // A missing anchor intentionally remains an ordinary false
                // result from `cat-file -e`; reads that require its contents
                // should instead explain why they cannot finish offline.
                if !status.success()
                    && !(sub == Sub::CatFile && args.first() == Some(&"-e"))
                    && String::from_utf8_lossy(&stderr)
                        .lines()
                        .any(|line| line.starts_with("warning: lazy fetching disabled;"))
                {
                    return Err(Error::runtime(
                        "required Git objects are not available locally; hatt does not fetch \
                         missing objects. Use a checkout with the required history and file contents.",
                    ));
                }
                Ok(Some(Finished {
                    success: status.success(),
                    code: status.code(),
                    stdout,
                    stderr,
                }))
            }
            RunOutcome::OutputTooLarge => Ok(None),
            RunOutcome::TimedOut => Err(Error::runtime(format!(
                "git {} did not finish within {} seconds",
                sub.name(),
                self.options.timeout.as_secs()
            ))),
        }
    }

    fn command(&self, sub: Sub, args: &[&str]) -> Command {
        let mut cmd = Command::new(&self.options.program);
        cmd.current_dir(&self.root);
        for (key, _) in std::env::vars_os() {
            if scrub_env(&key) {
                cmd.env_remove(key);
            }
        }
        cmd.env("LC_ALL", "C")
            .env("GIT_ALLOW_PROTOCOL", "")
            .env("GIT_PAGER", "cat")
            .env("PAGER", "cat")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "never")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_LITERAL_PATHSPECS", "1");
        cmd.arg("--no-pager");
        for setting in CONFIG_OVERRIDES {
            cmd.arg("-c").arg(setting);
        }
        cmd.arg(sub.name()).args(args);
        cmd
    }
}

/// Exit status and output of a finished Git call.
#[derive(Debug)]
struct Finished {
    success: bool,
    code: Option<i32>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

fn supported_git(stdout: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(stdout) else {
        return false;
    };
    let Some(version) = text
        .strip_prefix("git version ")
        .and_then(|s| s.split_whitespace().next())
    else {
        return false;
    };
    // Git for Windows adds `.windows.N`; Apple Git adds a separate label.
    let release = match version.split_once(".windows.") {
        Some((release, build)) if build.parse::<u32>().is_ok() => release,
        Some(_) => return false,
        None => version,
    };
    let mut parts = release.split('.');
    let parse = |part: Option<&str>| part.and_then(|p| p.parse::<u32>().ok());
    let (Some(major), Some(minor), Some(patch), None) = (
        parse(parts.next()),
        parse(parts.next()),
        parse(parts.next()),
        parts.next(),
    ) else {
        return false;
    };
    (major, minor, patch) >= MIN_OFFLINE_GIT
}

fn scrub_env(key: &OsStr) -> bool {
    let Some(key) = key.to_str() else {
        return false;
    };
    let upper = key.to_ascii_uppercase();
    upper.starts_with("GIT_") && !PASSTHROUGH_GIT_ENV.contains(&upper.as_str())
}

/// Builds the change record from raw and numstat output. A path that is not
/// UTF-8 gets `Unsupported` content; any other gets an empty placeholder.
fn file_change(entry: &RawEntry, count: Option<&NumstatEntry>) -> FileChange {
    let kind = match entry.status {
        b'A' => ChangeKind::Added,
        b'D' => ChangeKind::Deleted,
        b'R' => ChangeKind::Renamed,
        b'T' => ChangeKind::TypeChanged,
        _ => ChangeKind::Modified,
    };
    let base_path = &entry.path;
    let head_path = entry.dest_path.as_ref().unwrap_or(&entry.path);
    let decoded = (
        String::from_utf8(base_path.clone()),
        String::from_utf8(head_path.clone()),
    );
    let mut change = FileChange {
        kind,
        similarity: entry.score.filter(|_| kind == ChangeKind::Renamed),
        base: None,
        head: None,
        added_lines: count.and_then(|c| c.added),
        removed_lines: count.and_then(|c| c.removed),
        content: FileContent::Text { hunks: Vec::new() },
    };
    let side = |path: String, mode: &str, object: &Oid| {
        (!object.is_null() || mode != "000000").then(|| FileSide {
            path,
            mode: mode.to_owned(),
            object: object.clone(),
        })
    };
    let (base_text, head_text, decodable) = match decoded {
        (Ok(b), Ok(h)) => (b, h, true),
        (b, h) => (
            b.unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()),
            h.unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()),
            false,
        ),
    };
    if kind != ChangeKind::Added {
        change.base = side(base_text, &entry.base_mode, &entry.base_object);
    }
    if kind != ChangeKind::Deleted {
        change.head = side(head_text, &entry.head_mode, &entry.head_object);
    }
    if !decodable {
        change.content = FileContent::Unsupported {
            reason: "the path is not valid UTF-8".to_owned(),
        };
    }
    change
}

fn canonical(path: &Path) -> Result<PathBuf> {
    let canonical = fs::canonicalize(path)
        .map_err(|e| Error::input(format!("cannot resolve {}: {e}", path.display())))?;
    Ok(strip_verbatim(canonical))
}

/// On Windows, `canonicalize` returns `\\?\C:\...`. Git and people expect the
/// plain form; keep the verbatim form only when there is no plain equivalent.
fn strip_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            if rest.as_bytes().get(1) == Some(&b':') {
                return PathBuf::from(rest);
            }
        }
    }
    path
}

fn first_line(stderr: &[u8]) -> String {
    let text = String::from_utf8_lossy(stderr);
    let line = text.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
    if line.is_empty() {
        "no error message".to_owned()
    } else {
        line.trim().to_owned()
    }
}

fn git_output_error(reason: String) -> Error {
    Error::runtime(format!("unexpected Git output: {reason}"))
}

#[cfg(test)]
mod tests {
    use super::supported_git;

    #[test]
    fn offline_git_floor_rejects_old_and_unknown_versions() {
        for stdout in [
            "git version 2.31.0",
            "git version 2.45.0.windows.1",
            "git version 2.45.1-rc0",
            "git version unknown",
            "2.56.0",
        ] {
            assert!(!supported_git(stdout.as_bytes()), "{stdout}");
        }
        for stdout in [
            "git version 2.45.1\n",
            "git version 2.56.0.windows.1\r\n",
            "git version 2.50.1 (Apple Git-161)",
        ] {
            assert!(supported_git(stdout.as_bytes()), "{stdout}");
        }
    }
}
