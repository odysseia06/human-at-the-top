//! Importing a draft: a valid one adds labelled behavior groups with verified
//! anchors; an invalid one is rejected with specific errors and leaves no state.

mod common;

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use common::{CatchUpRepo, Hatt, anchor, catch_up_repo, field, sample_draft, snapshot};
use hatt::render::escape;

fn setup() -> (CatchUpRepo, Hatt) {
    let repo = catch_up_repo();
    let hatt = Hatt::new(&repo.fx.root, repo.fx.scratch("state"));
    (repo, hatt)
}

/// The sample draft, with a hostile title on the second group.
fn valid_draft(repo: &CatchUpRepo) -> Value {
    let mut d = sample_draft(repo);
    d["groups"][1]["title"] =
        json!("join() now ends rows with a newline <script>alert(1)</script>");
    d
}

fn write_draft(repo: &CatchUpRepo, name: &str, draft: &Value) -> PathBuf {
    let path = repo.fx.scratch("drafts").join(name);
    fs::write(&path, serde_json::to_vec_pretty(draft).unwrap()).unwrap();
    path
}

fn catch_up_with(hatt: &Hatt, repo: &CatchUpRepo, draft: &Path) -> std::process::Output {
    hatt.run(&[
        "catch-up",
        "--repo",
        hatt.root(),
        "--base",
        &repo.a,
        "--head",
        &repo.b,
        "--draft",
        draft.to_str().unwrap(),
    ])
}

#[test]
fn valid_draft_adds_labelled_groups_and_keeps_the_rest_factual() {
    let (repo, hatt) = setup();
    let before = snapshot(&repo.fx.root);
    let draft = write_draft(&repo, "good draft.json", &valid_draft(&repo));
    let out = catch_up_with(&hatt, &repo, &draft);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8(out.stdout).unwrap();
    assert_eq!(field(&stdout, "mode"), "draft");
    // 2 draft groups + 8 factual groups for the paths the draft leaves out.
    assert!(
        field(&stdout, "coverage").starts_with("complete: 10 group(s)"),
        "{stdout}"
    );

    let page = fs::read_to_string(field(&stdout, "html")).unwrap();
    assert!(!page.to_ascii_lowercase().contains("<script"));
    assert!(!page.contains("href=\"http"));
    for needle in [
        "Brief with draft groups",
        "Includes draft groups",
        "Draft claim · inferred",
        "Draft claim · unknown",
        "Orders printed day/month/year; users printed year-month-day.",
        "Both exporters call format_date, which prints YYYY-MM-DD.",
        "Walkthrough",
        "href=\"#g1-a1\"",
        "id=\"g1-a3\"",
        "test · read, not run",
        "in the change",
        "Source (as written in the draft, not checked): <code>https://example.invalid/review/7</code>",
        "No tests were run.",
        "Factual group: one changed path",
        "docs/export notes.md",
        "It did not check this description.",
    ] {
        assert!(page.contains(needle), "missing {needle:?}");
    }
    // The reader can follow both anchors to the code and the test.
    assert!(page.contains(&escape(
        "        let date = format_date(o.year, o.month, o.day);"
    )));
    assert!(page.contains(&escape(
        "    assert_eq!(format_date(2026, 3, 7), \"2026-03-07\");"
    )));
    assert!(page.contains(&format!("head src/orders_export.rs:6-6 @ {}", repo.b)));
    assert!(page.contains(&format!("base src/legacy_csv.rs:10-10 @ {}", repo.a)));
    assert!(page.contains(&escape(
        "join() now ends rows with a newline <script>alert(1)</script>"
    )));

    // Draft group IDs work with mark and question; questions copy the draft anchors.
    let out = hatt.mark("b1", "csv-date-format", false);
    assert!(out.contains("1/10"), "{out}");
    let out = hatt.ok(&[
        "question",
        "add",
        "--brief",
        "b1",
        "--group",
        "csv-date-format",
        "--text",
        "Time zones?",
    ]);
    assert!(out.contains(&format!(
        "anchor    head src/orders_export.rs:6-6 @ {}",
        repo.b
    )));
    assert!(out.contains(&format!(
        "anchor    head tests/date_format.rs:3-6 @ {}",
        repo.b
    )));

    // Completing a draft brief moves the checkpoint like any complete brief.
    let out = hatt.mark_all("b1");
    assert!(
        out.contains(&format!("checkpoint moved none -> {}", repo.b)),
        "{out}"
    );

    // Export keeps claims and anchor locations, never source lines.
    let export = repo.fx.scratch("exports").join("x.json");
    hatt.ok(&[
        "export",
        "--repo",
        hatt.root(),
        "--out",
        export.to_str().unwrap(),
    ]);
    let text = fs::read_to_string(&export).unwrap();
    let doc: Value = serde_json::from_str(&text).unwrap();
    let group = &doc["briefs"][0]["groups"][0];
    assert_eq!(group["id"], "csv-date-format");
    assert_eq!(group["claims"]["certainty"], "inferred");
    assert_eq!(group["anchors"][2]["kind"], "test");
    assert_eq!(group["anchors"][0]["touches_change"], true);
    assert!(!text.contains("format_date(o.year"));
    assert!(!text.contains("snippet"));

    assert_eq!(before, snapshot(&repo.fx.root));
}

#[test]
fn invalid_drafts_are_rejected_without_state() {
    let (repo, hatt) = setup();
    let good = valid_draft(&repo);
    let edit = |f: &dyn Fn(&mut Value)| {
        let mut d = good.clone();
        f(&mut d);
        d
    };

    let cases: Vec<(&str, Value, &str)> = vec![
        (
            "wrong head",
            edit(&|d| d["head_sha"] = json!(repo.a)),
            "head_sha",
        ),
        (
            "short sha",
            edit(&|d| d["base_sha"] = json!(&repo.a[..12])),
            "pinned to full commit IDs",
        ),
        (
            "missing file",
            edit(&|d| d["groups"][0]["anchors"][1] = anchor("head", "src/nope.rs", 1, 2, "code")),
            "src/nope.rs does not exist at",
        ),
        (
            "out of range",
            edit(&|d| {
                d["groups"][0]["anchors"][1] = anchor("head", "src/date_format.rs", 2, 40, "code")
            }),
            "has 4 lines at",
        ),
        (
            "deleted file on head",
            edit(&|d| {
                d["groups"][1]["anchors"][0] = anchor("head", "src/legacy_csv.rs", 10, 10, "code")
            }),
            "src/legacy_csv.rs does not exist at",
        ),
        (
            "no anchor in the change",
            edit(&|d| {
                d["groups"][0]["anchors"] = json!([
                    anchor("head", "src/orders_export.rs", 10, 10, "code"),
                    anchor("head", "tests/date_format.rs", 3, 6, "test")
                ])
            }),
            "no code anchor intersects",
        ),
        (
            "unchanged path",
            edit(&|d| d["groups"][0]["changed_paths"][0] = json!("src/never_existed.rs")),
            "is not changed in this range",
        ),
        (
            "unknown key",
            edit(&|d| d["groups"][0]["confidence"] = json!(0.9)),
            "unknown field `confidence`",
        ),
        (
            "bad certainty",
            edit(&|d| d["groups"][0]["certainty"] = json!("certain")),
            "unknown variant `certain`",
        ),
        (
            "unsourced rationale",
            edit(&|d| d["groups"][0]["rationale"]["source"] = Value::Null),
            "rationale needs a source",
        ),
        (
            "path-like id",
            edit(&|d| d["groups"][0]["id"] = json!("../../etc")),
            "id must be",
        ),
    ];

    for (name, draft, needle) in cases {
        let path = write_draft(&repo, &format!("{name}.json"), &draft);
        let out = catch_up_with(&hatt, &repo, &path);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert_eq!(out.status.code(), Some(2), "{name}: {stderr}");
        assert!(
            stderr.contains(needle),
            "{name}: expected {needle:?} in {stderr}"
        );
    }

    // Not JSON, too large, and missing.
    let drafts = repo.fx.scratch("drafts");
    fs::write(drafts.join("broken.json"), "{ not json").unwrap();
    fs::write(drafts.join("huge.json"), vec![b' '; 300 * 1024]).unwrap();
    for (name, needle) in [
        ("broken.json", "is invalid"),
        ("huge.json", "too large"),
        ("missing.json", "cannot read draft"),
    ] {
        let out = catch_up_with(&hatt, &repo, &drafts.join(name));
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert_eq!(out.status.code(), Some(2), "{name}: {stderr}");
        assert!(stderr.contains(needle), "{name}: {stderr}");
    }

    // Nothing was registered or written.
    assert!(!hatt.state.join("hatt.sqlite3").exists());
    assert!(!hatt.state.join("briefs").exists());

    // Rerunning without the draft gives a factual brief.
    let out = hatt.catch_up(Some(&repo.a), &repo.b);
    assert_eq!(field(&out, "mode"), "factual");
    assert_eq!(field(&out, "brief"), "b1");
}

#[test]
fn several_problems_are_reported_together() {
    let (repo, hatt) = setup();
    let mut d = valid_draft(&repo);
    d["groups"][0]["anchors"][0] = anchor("head", "src/orders_export.rs", 6, 60, "code");
    d["groups"][1]["id"] = json!("csv-date-format");
    let path = write_draft(&repo, "two problems.json", &d);
    let stderr = hatt.fails(
        2,
        &[
            "catch-up",
            "--repo",
            hatt.root(),
            "--base",
            &repo.a,
            "--head",
            &repo.b,
            "--draft",
            path.to_str().unwrap(),
        ],
    );
    assert!(
        stderr.contains("groups[0] \"csv-date-format\" anchors[0]"),
        "{stderr}"
    );
    assert!(
        stderr.contains("groups[1] \"csv-date-format\": duplicate group id"),
        "{stderr}"
    );
    assert!(stderr.contains("run catch-up without --draft"), "{stderr}");
}

#[test]
fn draft_on_an_empty_range_is_refused() {
    let (repo, hatt) = setup();
    let mut d = valid_draft(&repo);
    d["base_sha"] = json!(repo.b);
    let path = write_draft(&repo, "empty.json", &d);
    let stderr = hatt.fails(
        2,
        &[
            "catch-up",
            "--repo",
            hatt.root(),
            "--base",
            &repo.b,
            "--head",
            &repo.b,
            "--draft",
            path.to_str().unwrap(),
        ],
    );
    assert!(stderr.contains("no committed changes"), "{stderr}");
}
