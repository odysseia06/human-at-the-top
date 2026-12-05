//! Invented fixture repositories, shared by the integration tests and the
//! `demo` example.
//!
//! Test fixtures live in their own temporary directory whose path contains
//! spaces. The helpers here may write to fixture repos; hatt itself never does.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{Value, json};
use tempfile::TempDir;

pub struct Fixture {
    /// Holds the Git config file and, for test fixtures, the repository.
    _dir: TempDir,
    pub root: PathBuf,
    /// Empty config file used as Git's global config, so the developer's own
    /// settings do not leak into fixture setup.
    config: PathBuf,
    clock: u32,
}

impl Fixture {
    pub fn new() -> Fixture {
        let dir = tempfile::Builder::new()
            .prefix("hatt fixture ")
            .tempdir()
            .expect("temp dir");
        let root = dir.path().join("my repo");
        fs::create_dir_all(&root).unwrap();
        let config = dir.path().join("empty gitconfig");
        fs::write(&config, "").unwrap();
        let fx = Fixture {
            _dir: dir,
            root,
            config,
            clock: 0,
        };
        fx.git(&["init", "-q", "-b", "main"]);
        fx
    }

    /// A fixture at `root`, which must not exist yet. It is not removed.
    pub fn at(root: &Path) -> Fixture {
        assert!(!root.exists(), "{} already exists", root.display());
        fs::create_dir_all(root).unwrap();
        let dir = tempfile::Builder::new()
            .prefix("hatt fixture config ")
            .tempdir()
            .expect("temp dir");
        let config = dir.path().join("empty gitconfig");
        fs::write(&config, "").unwrap();
        let fx = Fixture {
            _dir: dir,
            root: root.to_path_buf(),
            config,
            clock: 0,
        };
        fx.git(&["init", "-q", "-b", "main"]);
        fx
    }

    /// A sibling directory inside the same temp dir, for state or output.
    pub fn scratch(&self, name: &str) -> PathBuf {
        let path = self._dir.path().join(name);
        fs::create_dir_all(&path).unwrap();
        path
    }

    pub fn git(&self, args: &[&str]) -> String {
        let out = self.git_cmd(args).output().expect("run git");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim_end().to_owned()
    }

    fn git_cmd(&self, args: &[&str]) -> Command {
        let mut cmd = Command::new("git");
        cmd.current_dir(&self.root);
        for (key, _) in std::env::vars_os() {
            if key
                .to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("GIT_")
            {
                cmd.env_remove(key);
            }
        }
        let date = format!("2026-01-{:02}T10:00:00+00:00", self.clock + 1);
        cmd.env("GIT_CONFIG_GLOBAL", &self.config)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "Fixture Author")
            .env("GIT_AUTHOR_EMAIL", "author@example.invalid")
            .env("GIT_COMMITTER_NAME", "Fixture Author")
            .env("GIT_COMMITTER_EMAIL", "author@example.invalid")
            .env("GIT_AUTHOR_DATE", &date)
            .env("GIT_COMMITTER_DATE", &date)
            .args(["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
            .args(args);
        cmd
    }

    pub fn write(&self, rel: &str, contents: impl AsRef<[u8]>) {
        let path = self.root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }

    pub fn remove(&self, rel: &str) {
        fs::remove_file(self.root.join(rel)).unwrap();
    }

    /// Stages `paths` (all changes when empty) and commits; returns the full ID.
    pub fn commit(&mut self, message: &str, paths: &[&str]) -> String {
        if paths.is_empty() {
            self.git(&["add", "-A"]);
        } else {
            let mut args = vec!["add", "-A", "--"];
            args.extend_from_slice(paths);
            self.git(&args);
        }
        self.commit_staged(message)
    }

    pub fn commit_staged(&mut self, message: &str) -> String {
        self.git(&["commit", "-q", "--allow-empty", "-m", message]);
        self.clock += 1;
        self.git(&["rev-parse", "HEAD"])
    }

    /// Stages a symlink entry without creating a symlink on disk.
    pub fn stage_symlink(&self, rel: &str, target: &str) {
        let blob = self.hash_object(target.as_bytes());
        self.git(&[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("120000,{blob},{rel}"),
        ]);
    }

    /// Stages a submodule entry (gitlink) without a nested repository.
    pub fn stage_gitlink(&self, rel: &str, commit: &str) {
        self.git(&[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{commit},{rel}"),
        ]);
    }

    fn hash_object(&self, bytes: &[u8]) -> String {
        let tmp = self._dir.path().join("hash-object input");
        fs::write(&tmp, bytes).unwrap();
        self.git(&["hash-object", "-w", "--", tmp.to_str().unwrap()])
    }

    /// A commit on a separate branch that `main` does not contain.
    pub fn side_commit(&mut self, parent: &str, branch: &str) -> String {
        let tree = format!("{parent}^{{tree}}");
        let id = self.git(&["commit-tree", &tree, "-p", parent, "-m", "Side line"]);
        self.git(&["update-ref", &format!("refs/heads/{branch}"), &id]);
        id
    }
}

/// The catch-up fixture: two CSV exporters at A, a shared formatter and a test
/// at B (plus renames, deletes and unusual files), and a date-handling change
/// at C. `side` is a commit that diverges from main at A.
pub struct CatchUpRepo {
    pub fx: Fixture,
    pub a: String,
    pub b: String,
    pub c: String,
    pub side: String,
}

pub const HOSTILE_LINE: &str =
    r#"// </pre></code><script>alert("owned")</script><img src=x onerror="alert(1)"> &amp; {{x}}"#;

pub const DIRTY_MARKER: &str = "UNCOMMITTED WORKTREE EDIT";

pub fn catch_up_repo() -> CatchUpRepo {
    build_catch_up_repo(Fixture::new())
}

pub fn build_catch_up_repo(mut fx: Fixture) -> CatchUpRepo {
    // A: two exporters with their own date formats.
    fx.write(
        "src/orders_export.rs",
        "pub fn export_orders(orders: &[Order]) -> String {\n    \
         let mut out = String::from(\"id,placed_at,total\\n\");\n    \
         for o in orders {\n        \
         // Orders print day/month/year.\n        \
         let date = format!(\"{:02}/{:02}/{}\", o.day, o.month, o.year);\n        \
         out.push_str(&format!(\"{},{},{}\\n\", o.id, date, o.total));\n    \
         }\n    out\n}\n",
    );
    fx.write(
        "src/users_export.rs",
        "pub fn export_users(users: &[User]) -> String {\n    \
         let mut out = String::from(\"id,joined_at\\n\");\n    \
         for u in users {\n        \
         // Users print year-month-day.\n        \
         let date = format!(\"{}-{:02}-{:02}\", u.year, u.month, u.day);\n        \
         out.push_str(&format!(\"{},{}\\n\", u.id, date));\n    \
         }\n    out\n}\n",
    );
    fx.write(
        "src/legacy_csv.rs",
        "pub fn quote(field: &str) -> String {\n    \
         if field.contains(',') || field.contains('\"') {\n        \
         format!(\"\\\"{}\\\"\", field.replace('\"', \"\\\"\\\"\"))\n    \
         } else {\n        field.to_string()\n    }\n}\n\n\
         pub fn join(fields: &[String]) -> String {\n    fields.join(\",\")\n}\n",
    );
    fx.write(
        "src/old_dates.rs",
        "pub fn legacy_date(d: u32, m: u32, y: u32) -> String {\n    format!(\"{d}.{m}.{y}\")\n}\n",
    );
    fx.write(
        "docs/export notes.md",
        "# Export notes\n\nDates differ between exporters.\n",
    );
    fx.write(
        "src/templates.rs",
        format!("// Header template\n{HOSTILE_LINE}\npub const HEADER: &str = \"id\";\n"),
    );
    fx.write("-leading.txt", "dash first\n");
    fx.write(
        "assets/logo.png",
        b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\x01\x02",
    );
    fx.write("data/latin1.csv", b"name\ncaf\xe9\n");
    let a = fx.commit("Add order and user CSV exporters", &[]);

    // B: shared formatter, test, rename, delete and unusual files.
    fx.write(
        "src/date_format.rs",
        "/// Formats a calendar date as YYYY-MM-DD.\n\
         pub fn format_date(year: u32, month: u32, day: u32) -> String {\n    \
         format!(\"{year}-{month:02}-{day:02}\")\n}\n",
    );
    fx.write(
        "src/orders_export.rs",
        "use crate::date_format::format_date;\n\n\
         pub fn export_orders(orders: &[Order]) -> String {\n    \
         let mut out = String::from(\"id,placed_at,total\\n\");\n    \
         for o in orders {\n        \
         let date = format_date(o.year, o.month, o.day);\n        \
         out.push_str(&format!(\"{},{},{}\\n\", o.id, date, o.total));\n    \
         }\n    out\n}\n",
    );
    fx.write(
        "src/users_export.rs",
        "use crate::date_format::format_date;\n\n\
         pub fn export_users(users: &[User]) -> String {\n    \
         let mut out = String::from(\"id,joined_at\\n\");\n    \
         for u in users {\n        \
         let date = format_date(u.year, u.month, u.day);\n        \
         out.push_str(&format!(\"{},{}\\n\", u.id, date));\n    \
         }\n    out\n}\n",
    );
    fx.write(
        "tests/date_format.rs",
        "use exporters::date_format::format_date;\n\n\
         #[test]\nfn pads_month_and_day() {\n    \
         assert_eq!(format_date(2026, 3, 7), \"2026-03-07\");\n}\n",
    );
    fx.remove("src/legacy_csv.rs");
    fx.write(
        "src/csv/writer.rs",
        "pub fn quote(field: &str) -> String {\n    \
         if field.contains(',') || field.contains('\"') {\n        \
         format!(\"\\\"{}\\\"\", field.replace('\"', \"\\\"\\\"\"))\n    \
         } else {\n        field.to_string()\n    }\n}\n\n\
         pub fn join(fields: &[String]) -> String {\n    fields.join(\",\") + \"\\n\"\n}\n",
    );
    fx.remove("src/old_dates.rs");
    fx.write(
        "docs/export notes.md",
        "# Export notes\n\nBoth exporters use format_date.\n",
    );
    fx.write(
        "src/templates.rs",
        format!("// Header template\n{HOSTILE_LINE}\npub const HEADER: &str = \"id,date\";\n"),
    );
    fx.write("-leading.txt", "dash first\nsecond line\n");
    fx.write(
        "assets/logo.png",
        b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\x01\x02\x03\x04",
    );
    fx.write("data/latin1.csv", b"name\ncaf\xe9\nna\xefve\n");
    fx.git(&["add", "-A"]);
    fx.stage_symlink("link-to-notes", "docs/export notes.md");
    fx.stage_gitlink("vendor/csvlib", &a);
    let b = fx.commit_staged("Share one date formatter and test it");

    // C: date handling near midnight.
    fx.write(
        "src/date_format.rs",
        "/// Formats a calendar date as YYYY-MM-DD.\n\
         pub fn format_date(year: u32, month: u32, day: u32) -> String {\n    \
         format!(\"{year}-{month:02}-{day:02}\")\n}\n\n\
         /// Converts a UTC timestamp to a date before formatting, so times\n\
         /// just before midnight do not shift to the next day.\n\
         pub fn format_timestamp(ts: Timestamp) -> String {\n    \
         let d = ts.to_utc_date();\n    \
         format_date(d.year, d.month, d.day)\n}\n",
    );
    fx.write(
        "tests/date_format.rs",
        "use exporters::date_format::{format_date, format_timestamp};\n\n\
         #[test]\nfn pads_month_and_day() {\n    \
         assert_eq!(format_date(2026, 3, 7), \"2026-03-07\");\n}\n\n\
         #[test]\nfn keeps_date_near_midnight() {\n    \
         assert_eq!(format_timestamp(ts(\"2026-03-07T23:59:59Z\")), \"2026-03-07\");\n}\n",
    );
    let c = fx.commit(
        "Format timestamps in UTC near midnight",
        &["src/date_format.rs", "tests/date_format.rs"],
    );

    let side = fx.side_commit(&a, "side");

    // Uncommitted work hatt must ignore.
    fx.write(
        "src/orders_export.rs",
        format!("// {DIRTY_MARKER}\n").as_bytes(),
    );
    fx.write("untracked.txt", "not committed\n");

    CatchUpRepo { fx, a, b, c, side }
}

/// A repository whose second commit adds `n` small files.
pub fn many_files_repo(n: usize) -> (Fixture, String, String) {
    let mut fx = Fixture::new();
    fx.write("README.md", "start\n");
    let base = fx.commit("Start", &[]);
    for i in 0..n {
        fx.write(
            &format!("files/f{i:03}.txt"),
            format!("line for file {i}\n"),
        );
    }
    let head = fx.commit("Add many files", &[]);
    (fx, base, head)
}

/// Every file under `root`, `.git` included, with its bytes. Equal snapshots
/// mean status, refs, index and tracked content are all unchanged.
pub fn snapshot(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut files = BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir).unwrap() {
            let entry = entry.unwrap();
            let kind = entry.file_type().unwrap();
            let path = entry.path();
            if kind.is_dir() {
                stack.push(path);
            } else {
                let rel = path.strip_prefix(root).unwrap().to_path_buf();
                let bytes = if kind.is_symlink() {
                    fs::read_link(&path)
                        .unwrap()
                        .to_string_lossy()
                        .into_owned()
                        .into_bytes()
                } else {
                    fs::read(&path).unwrap()
                };
                files.insert(rel, bytes);
            }
        }
    }
    files
}

pub fn anchor(side: &str, path: &str, start: u32, end: u32, kind: &str) -> Value {
    json!({"side": side, "path": path, "start_line": start, "end_line": end, "kind": kind})
}

/// A valid draft for A..B: the shared date formatter (with its test) and the
/// CSV writer rename. Other changed paths are left to factual groups.
pub fn sample_draft(repo: &CatchUpRepo) -> Value {
    json!({
        "schema_version": 1,
        "base_sha": repo.a,
        "head_sha": repo.b,
        "groups": [
            {
                "id": "csv-date-format",
                "title": "CSV dates use a single format",
                "before": "Orders printed day/month/year; users printed year-month-day.",
                "after": "Both exporters call format_date, which prints YYYY-MM-DD.",
                "certainty": "inferred",
                "changed_paths": [
                    "src/date_format.rs",
                    "src/orders_export.rs",
                    "src/users_export.rs",
                    "tests/date_format.rs"
                ],
                "anchors": [
                    anchor("head", "src/orders_export.rs", 6, 6, "code"),
                    anchor("head", "src/date_format.rs", 2, 4, "code"),
                    anchor("head", "tests/date_format.rs", 3, 6, "test")
                ],
                "rationale": {
                    "text": "Reviewers asked for one format across exports.",
                    "source": "https://example.invalid/review/7",
                    "certainty": "human-supplied"
                }
            },
            {
                "id": "csv-join-newline",
                "title": "join() now ends rows with a newline",
                "certainty": "unknown",
                "changed_paths": ["src/legacy_csv.rs"],
                "anchors": [
                    anchor("base", "src/legacy_csv.rs", 10, 10, "code"),
                    anchor("head", "src/csv/writer.rs", 10, 10, "code")
                ]
            }
        ]
    })
}
