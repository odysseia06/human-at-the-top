mod common;

use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use common::{catch_up_repo, snapshot};

fn hatt(state: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_hatt"))
        .arg("--state-dir")
        .arg(state)
        .args(args)
        .output()
        .expect("run hatt")
}

fn stdout(out: &Output) -> String {
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn stderr(out: &Output) -> String {
    String::from_utf8_lossy(&out.stderr).into_owned()
}

/// The value printed after `label` on its own line.
fn field(out: &Output, label: &str) -> String {
    stdout(out)
        .lines()
        .find_map(|l| l.strip_prefix(label))
        .map(|v| v.trim().to_owned())
        .unwrap_or_else(|| panic!("no {label} in {}", stdout(out)))
}

#[test]
fn catch_up_writes_the_brief_into_state_only() {
    let repo = catch_up_repo();
    let state = repo.fx.scratch("state dir");
    let root = repo.fx.root.to_str().unwrap();
    let before = snapshot(&repo.fx.root);

    let out = hatt(
        &state,
        &[
            "catch-up", "--repo", root, "--base", &repo.a, "--head", "main",
        ],
    );
    assert!(out.status.success(), "{}", stderr(&out));
    let html_path = field(&out, "html");
    assert!(Path::new(&html_path).starts_with(&state));
    let page = fs::read_to_string(&html_path).unwrap();
    assert!(page.contains(&repo.c));
    assert!(page.contains("Factual brief"));
    assert!(field(&out, "coverage").starts_with("complete"));

    assert_eq!(before, snapshot(&repo.fx.root), "checkout changed");
    // Only the brief, no temporary files.
    let files: Vec<_> = fs::read_dir(state.join("briefs")).unwrap().collect();
    assert_eq!(files.len(), 1);
}

#[test]
fn out_copy_never_overwrites() {
    let repo = catch_up_repo();
    let state = repo.fx.scratch("state");
    let outdir = repo.fx.scratch("reports dir");
    let out_path = outdir.join("my brief.html");
    let root = repo.fx.root.to_str().unwrap();
    let args = [
        "catch-up",
        "--repo",
        root,
        "--base",
        &repo.a,
        "--head",
        &repo.b,
        "--out",
        out_path.to_str().unwrap(),
    ];

    let out = hatt(&state, &args);
    assert!(out.status.success(), "{}", stderr(&out));
    let copy = fs::read_to_string(&out_path).unwrap();
    assert_eq!(copy, fs::read_to_string(field(&out, "html")).unwrap());

    fs::write(&out_path, "my own notes").unwrap();
    let again = hatt(&state, &args);
    assert_eq!(again.status.code(), Some(2));
    assert!(stderr(&again).contains("refusing to overwrite"));
    assert_eq!(fs::read_to_string(&out_path).unwrap(), "my own notes");

    let missing_dir = outdir.join("nope").join("x.html");
    let mut bad_args = args;
    bad_args[8] = missing_dir.to_str().unwrap();
    assert_eq!(hatt(&state, &bad_args).status.code(), Some(2));
}

#[test]
fn state_dir_inside_checkout_is_refused() {
    let repo = catch_up_repo();
    let before = snapshot(&repo.fx.root);
    let state = repo.fx.root.join(".hatt-state");
    let out = hatt(
        &state,
        &[
            "catch-up",
            "--repo",
            repo.fx.root.to_str().unwrap(),
            "--base",
            &repo.a,
            "--head",
            &repo.b,
        ],
    );
    assert_eq!(out.status.code(), Some(2));
    assert!(stderr(&out).contains("inside the checkout"));
    assert_eq!(before, snapshot(&repo.fx.root));
}

#[test]
fn empty_range_succeeds_with_no_changes() {
    let repo = catch_up_repo();
    let state = repo.fx.scratch("state");
    let out = hatt(
        &state,
        &[
            "catch-up",
            "--repo",
            repo.fx.root.to_str().unwrap(),
            "--base",
            "main",
            "--head",
            &repo.c,
        ],
    );
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(field(&out, "result"), "No committed changes.");
    let page = fs::read_to_string(field(&out, "html")).unwrap();
    assert!(page.contains("No committed changes."));
}

#[test]
fn bad_input_exits_with_2() {
    let repo = catch_up_repo();
    let state = repo.fx.scratch("state");
    let root = repo.fx.root.to_str().unwrap();
    let plain = repo.fx.scratch("plain dir");

    let cases: Vec<(Vec<&str>, &str)> = vec![
        (
            vec![
                "catch-up", "--repo", root, "--base", "nope", "--head", "main",
            ],
            "does not name a commit",
        ),
        (
            vec![
                "catch-up", "--repo", root, "--base", "side", "--head", "main",
            ],
            "not an ancestor",
        ),
        (
            vec!["catch-up", "--repo", root, "--head", "main"],
            "needs --base REV",
        ),
        (
            vec![
                "catch-up",
                "--repo",
                plain.to_str().unwrap(),
                "--base",
                "a",
                "--head",
                "b",
            ],
            "not inside a Git working tree",
        ),
        (vec!["catch-up", "--repo", root], "--head"),
        (
            vec!["mark", "--brief", "b1", "--group", "file-1"],
            "--understood",
        ),
    ];
    for (args, expected) in cases {
        let out = hatt(&state, &args);
        assert_eq!(out.status.code(), Some(2), "{args:?}: {}", stderr(&out));
        assert!(
            stderr(&out).contains(expected),
            "{args:?}: {}",
            stderr(&out)
        );
    }
    // Nothing was written for failed runs.
    assert!(!state.join("briefs").exists());
}

#[test]
fn catch_up_and_export_refuse_checkout_outputs_before_creating_state() {
    let repo = catch_up_repo();
    let state = repo.fx.scratch("state parent").join("not yet created");
    let report_dir = repo.fx.scratch("my repo reports");
    let before = snapshot(&repo.fx.root);
    let canonical = fs::canonicalize(&repo.fx.root).unwrap();
    let root = repo.fx.root.to_str().unwrap();

    for dir in [&repo.fx.root, &canonical] {
        let html = dir.join("brief.html");
        let json = dir.join("export.json");
        assert_checked_output_refused(
            &state,
            &[
                "catch-up", "--repo", root, "--base", &repo.a, "--head", &repo.b,
            ],
            &html,
        );
        assert_checked_output_refused(&state, &["export", "--repo", root], &json);
    }
    assert!(!state.exists());

    let html = report_dir.join("brief.html");
    let json = report_dir.join("export.json");
    let catch_up = hatt(
        &state,
        &[
            "catch-up",
            "--repo",
            root,
            "--base",
            &repo.a,
            "--head",
            &repo.b,
            "--out",
            html.to_str().unwrap(),
        ],
    );
    assert!(catch_up.status.success(), "{}", stderr(&catch_up));
    assert!(html.is_file());

    let export_args = ["export", "--repo", root, "--out", json.to_str().unwrap()];
    let export = hatt(&state, &export_args);
    assert!(export.status.success(), "{}", stderr(&export));
    let original = fs::read(&json).unwrap();
    let again = hatt(&state, &export_args);
    assert_eq!(again.status.code(), Some(2), "{}", stderr(&again));
    assert!(stderr(&again).contains("refusing to overwrite"));
    assert_eq!(fs::read(&json).unwrap(), original);
    assert_eq!(before, snapshot(&repo.fx.root));
}

#[cfg(any(unix, windows))]
#[test]
fn state_and_outputs_refuse_redirected_paths_into_checkout() {
    let repo = catch_up_repo();
    let state = repo.fx.scratch("external state").join("not yet created");
    let alias = repo.fx.scratch("alias parent").join("repo alias");
    if !redirected_directory(&repo.fx.root, &alias) {
        return;
    }

    let before = snapshot(&repo.fx.root);
    let root = repo.fx.root.to_str().unwrap();
    let catch_up = [
        "catch-up", "--repo", root, "--base", &repo.a, "--head", &repo.b,
    ];
    let out = hatt(&alias.join("missing state"), &catch_up);
    assert_eq!(out.status.code(), Some(2), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("inside the checkout"),
        "{}",
        stderr(&out)
    );
    assert_checked_output_refused(&state, &catch_up, &alias.join("brief.html"));
    assert_checked_output_refused(
        &state,
        &["export", "--repo", root],
        &alias.join("export.json"),
    );
    assert!(!state.exists());

    let existing = repo.fx.scratch("existing state");
    assert!(redirected_directory(
        &repo.fx.root,
        &existing.join("briefs")
    ));
    let out = hatt(&existing, &catch_up);
    assert_eq!(out.status.code(), Some(2), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("inside the checkout"),
        "{}",
        stderr(&out)
    );
    assert_eq!(fs::read_dir(existing).unwrap().count(), 1);
    assert_eq!(before, snapshot(&repo.fx.root));
}

#[cfg(any(unix, windows))]
fn redirected_directory(target: &Path, alias: &Path) -> bool {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, alias).unwrap();
    #[cfg(windows)]
    {
        let junction = Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "New-Item -ItemType Junction -Path $Env:HATT_TEST_LINK -Target $Env:HATT_TEST_TARGET -ErrorAction Stop",
            ])
            .env("HATT_TEST_LINK", alias)
            .env("HATT_TEST_TARGET", target)
            .output()
            .expect("run PowerShell");
        if !junction.status.success() {
            eprintln!("skipping junction test: {}", stderr(&junction));
            return false;
        }
    }
    true
}

fn assert_checked_output_refused(state: &Path, args: &[&str], path: &Path) {
    let mut args = args.to_vec();
    args.extend(["--out", path.to_str().unwrap()]);
    let out = hatt(state, &args);
    assert_eq!(out.status.code(), Some(2), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("inside the checkout"),
        "{}",
        stderr(&out)
    );
    assert!(!path.exists());
}
