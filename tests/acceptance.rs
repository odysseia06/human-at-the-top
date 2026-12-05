//! The offline and read-only acceptance case: the whole workflow, run with an
//! empty environment (no credentials, no home directory), writes only to the
//! state directory and the output paths it was given.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use common::{catch_up_repo, field, sample_draft, snapshot};

const FAKE_TOKEN: &str = "hatt-fake-token-5f3a";

/// Runs hatt with nothing in its environment except what the OS needs to
/// start Git.
fn hatt(state: &Path, args: &[&str]) -> String {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_hatt"));
    cmd.env_clear();
    for key in ["PATH", "SYSTEMROOT", "WINDIR"] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    let out = cmd
        .arg("--state-dir")
        .arg(state)
        .args(args)
        .output()
        .expect("run hatt");
    assert!(
        out.status.success(),
        "hatt {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap()
}

#[test]
fn whole_workflow_is_offline_and_read_only() {
    let repo = catch_up_repo();
    // Credentials hatt must never copy anywhere.
    repo.fx.git(&[
        "remote",
        "add",
        "origin",
        &format!("https://someone:{FAKE_TOKEN}@example.invalid/csv.git"),
    ]);
    let state = repo.fx.scratch("user data/hatt state");
    let outputs = repo.fx.scratch("my reports");
    let draft = repo.fx.scratch("drafts").join("draft A-B.json");
    fs::write(&draft, sample_draft(&repo).to_string()).unwrap();
    let workspace: PathBuf = repo.fx.root.parent().unwrap().to_path_buf();
    let root = repo.fx.root.to_str().unwrap();

    let repo_before = snapshot(&repo.fx.root);
    let all_before = snapshot(&workspace);

    let brief_copy = outputs.join("brief copy.html");
    let out = hatt(
        &state,
        &[
            "catch-up",
            "--repo",
            root,
            "--base",
            &repo.a,
            "--head",
            &repo.b,
            "--draft",
            draft.to_str().unwrap(),
            "--out",
            brief_copy.to_str().unwrap(),
        ],
    );
    let html = field(&out, "html");
    hatt(
        &state,
        &[
            "mark",
            "--brief",
            "b1",
            "--group",
            "csv-date-format",
            "--understood",
        ],
    );
    hatt(
        &state,
        &[
            "question",
            "add",
            "--brief",
            "b1",
            "--group",
            "csv-date-format",
            "--text",
            "Which time zone decides the date?",
        ],
    );
    hatt(
        &state,
        &[
            "catch-up", "--repo", root, "--base", &repo.b, "--head", "main",
        ],
    );
    hatt(&state, &["status", "--repo", root]);
    let export = outputs.join("state export.json");
    hatt(
        &state,
        &["export", "--repo", root, "--out", export.to_str().unwrap()],
    );

    // The checkout is byte-for-byte unchanged, .git included.
    assert_eq!(repo_before, snapshot(&repo.fx.root), "checkout changed");

    // Everything new or changed is in the state directory or a named output.
    let all_after = snapshot(&workspace);
    let state_rel = state.strip_prefix(&workspace).unwrap();
    let allowed = [
        brief_copy.strip_prefix(&workspace).unwrap(),
        export.strip_prefix(&workspace).unwrap(),
    ];
    for (path, bytes) in &all_after {
        if all_before.get(path) == Some(bytes) {
            continue;
        }
        assert!(
            path.starts_with(state_rel) || allowed.contains(&path.as_path()),
            "unexpected write: {}",
            path.display()
        );
    }
    for path in all_before.keys() {
        assert!(all_after.contains_key(path), "deleted: {}", path.display());
    }

    // No credentials or source in the export; no credentials in the brief.
    let export_text = fs::read_to_string(&export).unwrap();
    let brief_text = fs::read_to_string(&html).unwrap();
    assert!(!export_text.contains(FAKE_TOKEN));
    assert!(!brief_text.contains(FAKE_TOKEN));
    assert!(!export_text.contains("format_date(o.year"));
    assert_eq!(fs::read_to_string(&brief_copy).unwrap(), brief_text);
}
