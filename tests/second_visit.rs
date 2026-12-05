//! The review-and-return flow, run as separate `hatt` processes against one
//! state directory, the way a person would over several days.

mod common;

use std::fs;

use common::{
    CatchUpRepo, HOSTILE_LINE, Hatt, catch_up_repo, field, many_files_repo, short, snapshot,
};

fn setup() -> (CatchUpRepo, Hatt) {
    let repo = catch_up_repo();
    let hatt = Hatt::new(&repo.fx.root, repo.fx.scratch("state dir"));
    (repo, hatt)
}

#[test]
fn review_and_return_after_a_follow_up_commit() {
    let (repo, hatt) = setup();
    let before = snapshot(&repo.fx.root);

    // Day 1: first catch-up needs an explicit base.
    let err = hatt.fails(2, &["catch-up", "--repo", hatt.root(), "--head", "main"]);
    assert!(err.contains("needs --base"), "{err}");
    let out = hatt.catch_up(Some(&repo.a), &repo.b);
    assert_eq!(field(&out, "brief"), "b1");
    assert_eq!(field(&out, "questions"), "0 open");

    // Understand the formatter, and ask about time zones.
    let formatter = hatt.group_for("src/date_format.rs");
    let out = hatt.mark("b1", &formatter, false);
    assert!(field(&out, "progress").starts_with("1/13"), "{out}");
    assert!(out.contains("checkpoint unchanged: 12 group(s)"), "{out}");
    let out = hatt.ok(&[
        "question",
        "add",
        "--brief",
        "b1",
        "--group",
        &formatter,
        "--text",
        "Which time zone decides the date for an order placed just before midnight?",
    ]);
    assert_eq!(field(&out, "question"), "q1 saved (open)");
    assert!(out.contains(&format!("head src/date_format.rs:1-4 @ {}", repo.b)));

    // A binary group cannot be marked without accepting the limit.
    let logo = hatt.group_for("assets/logo.png");
    let err = hatt.fails(
        2,
        &["mark", "--brief", "b1", "--group", &logo, "--understood"],
    );
    assert!(err.contains("--accept-limits"), "{err}");
    assert!(hatt.outstanding().iter().any(|(id, _, _)| *id == logo));

    // Mark the rest; the last one sets the first checkpoint.
    let out = hatt.mark_all("b1");
    assert!(
        out.contains(&format!("checkpoint moved none -> {}", repo.b)),
        "{out}"
    );
    assert!(
        hatt.status()
            .contains(&format!("checkpoint  {} (set by b1", repo.b))
    );

    // Re-marking is idempotent.
    let out = hatt.mark("b1", &formatter, false);
    assert!(out.contains("was already marked understood"), "{out}");
    assert!(out.contains("13/13"));
    assert!(out.contains("checkpoint unchanged"));

    // Day 2, fresh process: catch up from the checkpoint without --base.
    let out = hatt.catch_up(None, "main");
    assert_eq!(field(&out, "brief"), "b2");
    assert_eq!(field(&out, "range"), format!("{}..{}", repo.b, repo.c));
    assert_eq!(field(&out, "questions"), "1 open");
    let page = fs::read_to_string(field(&out, "html")).unwrap();
    assert!(page.contains("Open questions (1)"));
    assert!(page.contains("Which time zone decides the date"));
    assert!(page.contains(&format!("head <code>{}</code>", repo.b)));
    assert!(page.contains("This brief starts at the checkpoint."));

    // Old marks do not carry over to the new brief's groups.
    let outstanding = hatt.outstanding();
    assert_eq!(outstanding.len(), 2, "{outstanding:?}");
    let status = hatt.status();
    assert!(status.contains("0/2 group(s) understood"), "{status}");
    assert!(status.contains("q1    Which time zone"), "{status}");
    assert!(
        status.contains(&format!("(head {})", short(&repo.b))),
        "{status}"
    );

    // Re-reading an older range is allowed but cannot move the checkpoint.
    let out = hatt.catch_up(Some(&repo.a), &repo.b);
    assert_eq!(field(&out, "brief"), "b3");
    assert!(
        field(&out, "advance").contains("would not move forward"),
        "{out}"
    );
    let out = hatt.mark_all("b3");
    assert!(
        out.contains("checkpoint unchanged: this brief cannot move"),
        "{out}"
    );
    assert!(hatt.status().contains(&format!("checkpoint  {}", repo.b)));

    // Finish b2: the checkpoint moves to C.
    let out = hatt.catch_up(None, "main");
    assert_eq!(field(&out, "brief"), "b4");
    let out = hatt.mark_all("b4");
    assert!(
        out.contains(&format!(
            "checkpoint moved {} -> {}",
            short(&repo.b),
            repo.c
        )),
        "{out}"
    );

    // b2 covered the same range; completing it now changes nothing.
    let out = hatt.mark("b2", "file-1", false);
    assert!(out.contains("checkpoint unchanged: 1 group(s)"), "{out}");
    let out = hatt.mark("b2", "file-2", false);
    assert!(out.contains("already at this brief's head"), "{out}");

    // The first brief is complete too, but cannot move the checkpoint back.
    let out = hatt.mark("b1", &formatter, false);
    assert!(
        out.contains("checkpoint moved after this brief was generated"),
        "{out}"
    );
    assert!(hatt.status().contains(&format!("checkpoint  {}", repo.c)));

    // Day 3: nothing new. The question is still there.
    let out = hatt.catch_up(None, "main");
    assert_eq!(field(&out, "result"), "No committed changes.");
    assert_eq!(field(&out, "questions"), "1 open");
    let page = fs::read_to_string(field(&out, "html")).unwrap();
    assert!(page.contains("No committed changes."));
    assert!(page.contains("Which time zone decides the date"));

    // Resolve it explicitly.
    let err = hatt.fails(2, &["question", "resolve", "--id", "q1", "--note", "  "]);
    assert!(err.contains("needs a note"), "{err}");
    let out = hatt.ok(&[
        "question",
        "resolve",
        "--id",
        "q1",
        "--note",
        "format_timestamp converts to UTC first (src/date_format.rs:6-11).",
    ]);
    assert!(out.contains("q1 resolved"), "{out}");
    hatt.fails(2, &["question", "resolve", "--id", "q1", "--note", "again"]);
    hatt.fails(2, &["question", "resolve", "--id", "q9", "--note", "x"]);
    assert!(hatt.status().contains("Open questions (0)"));

    assert_eq!(before, snapshot(&repo.fx.root), "checkout changed");
}

#[test]
fn partial_brief_cannot_advance() {
    let (fx, base, head) = many_files_repo(51);
    let hatt = Hatt::new(&fx.root, fx.scratch("state"));
    let out = hatt.catch_up(Some(&base), &head);
    assert!(field(&out, "coverage").starts_with("partial: 50 group(s), 1 omitted"));
    assert!(field(&out, "advance").contains("coverage is partial"));
    let out = hatt.mark_all("b1");
    assert!(out.contains("50/50"), "{out}");
    assert!(
        out.contains("checkpoint unchanged: this brief cannot move"),
        "{out}"
    );
    assert!(hatt.status().contains("checkpoint  none yet"));
}

#[test]
fn rewritten_history_needs_an_explicit_baseline() {
    let (mut repo, hatt) = setup();
    hatt.catch_up(Some(&repo.a), &repo.c);
    let out = hatt.mark_all("b1");
    assert!(out.contains(&format!("-> {}", repo.c)), "{out}");

    // Rewrite C: same tree, new commit on top of B, then drop the old one.
    let tree = format!("{}^{{tree}}", repo.c);
    let rewritten = repo.fx.git(&[
        "commit-tree",
        &tree,
        "-p",
        &repo.b,
        "-m",
        "Format timestamps in UTC (amended)",
    ]);
    repo.fx.git(&["update-ref", "refs/heads/main", &rewritten]);
    let _ = &mut repo;

    let err = hatt.fails(2, &["catch-up", "--repo", hatt.root(), "--head", "main"]);
    assert!(err.contains("not an ancestor"), "{err}");
    assert!(err.contains("--base"), "{err}");
    assert!(err.contains("will not choose a merge base"), "{err}");
    assert!(hatt.status().contains(&format!("checkpoint  {}", repo.c)));

    // Choosing B as the new baseline is explicit, so it may move the checkpoint.
    let out = hatt.catch_up(Some(&repo.b), "main");
    assert_eq!(field(&out, "brief"), "b2");
    let page = fs::read_to_string(field(&out, "html")).unwrap();
    assert!(page.contains("New baseline."));
    assert!(
        hatt.status()
            .contains("new baseline after rewritten history")
    );
    let out = hatt.mark_all("b2");
    assert!(
        out.contains(&format!(
            "checkpoint moved {} -> {rewritten}",
            short(&repo.c)
        )),
        "{out}"
    );
}

#[test]
fn question_anchors_are_checked_and_survive_lost_commits() {
    let (repo, hatt) = setup();
    hatt.catch_up(Some(&repo.a), &repo.c);
    let formatter = hatt.group_for("src/date_format.rs");
    let add = |anchor: &str| {
        hatt.run(&[
            "question", "add", "--brief", "b1", "--group", &formatter, "--text", "Why UTC?",
            "--anchor", anchor,
        ])
    };
    for bad in [
        "head:src/date_format.rs:1-99",
        "base:src/date_format.rs:1-2",
        "head:missing.rs:1-1",
        "head:src:1-1",
        "middle:src/date_format.rs:1-2",
    ] {
        let out = add(bad);
        assert_eq!(out.status.code(), Some(2), "{bad}");
    }
    assert!(hatt.status().contains("Open questions (0)"));

    let out = add("head:src/date_format.rs:6-11");
    assert!(out.status.success());
    let stdout = String::from_utf8(out.stdout).unwrap();
    assert!(stdout.contains(&format!(
        "anchor    head src/date_format.rs:6-11 @ {}",
        repo.c
    )));

    // A question on a deleted path keeps its base-side anchor.
    let deleted = hatt.group_for("src/old_dates.rs");
    let out = hatt.ok(&[
        "question",
        "add",
        "--brief",
        "b1",
        "--group",
        &deleted,
        "--text",
        "Who used legacy_date?",
    ]);
    assert!(
        out.contains(&format!("base src/old_dates.rs:1-3 @ {}", repo.a)),
        "{out}"
    );

    // Rewrite history and prune C so the first question's anchor is gone.
    let tree = format!("{}^{{tree}}", repo.c);
    let rewritten = repo
        .fx
        .git(&["commit-tree", &tree, "-p", &repo.b, "-m", "Amended"]);
    repo.fx.git(&["update-ref", "refs/heads/main", &rewritten]);
    repo.fx.git(&["reflog", "expire", "--expire=now", "--all"]);
    repo.fx.git(&["gc", "-q", "--prune=now"]);

    let status = hatt.status();
    assert!(status.contains("Open questions (2)"), "{status}");
    assert!(status.contains("[unavailable]"), "{status}");
    let out = hatt.catch_up(Some(&repo.b), "main");
    let page = fs::read_to_string(field(&out, "html")).unwrap();
    assert!(page.contains("Why UTC?"));
    assert!(page.contains("Who used legacy_date?"));
    assert!(page.contains("unavailable"));
}

#[test]
fn export_has_history_but_no_source() {
    let (repo, hatt) = setup();
    hatt.catch_up(Some(&repo.a), &repo.b);
    let formatter = hatt.group_for("src/date_format.rs");
    hatt.mark("b1", &formatter, false);
    hatt.ok(&[
        "question",
        "add",
        "--brief",
        "b1",
        "--group",
        &formatter,
        "--text",
        "Near midnight?",
    ]);
    hatt.ok(&[
        "question",
        "resolve",
        "--id",
        "q1",
        "--note",
        "Handled in C.",
    ]);
    hatt.ok(&[
        "question",
        "add",
        "--brief",
        "b1",
        "--group",
        &formatter,
        "--text",
        "Leap seconds?",
    ]);

    let out_path = repo.fx.scratch("exports").join("state export.json");
    let out_str = out_path.to_str().unwrap();
    hatt.ok(&["export", "--repo", hatt.root(), "--out", out_str]);
    let text = fs::read_to_string(&out_path).unwrap();
    let doc: serde_json::Value = serde_json::from_str(&text).unwrap();

    assert_eq!(doc["schema"], "hatt-export");
    assert_eq!(doc["schema_version"], 1);
    assert_eq!(doc["contains_source"], false);
    let briefs = doc["briefs"].as_array().unwrap();
    assert_eq!(briefs.len(), 1);
    assert_eq!(briefs[0]["base"], repo.a.as_str());
    assert_eq!(briefs[0]["head"], repo.b.as_str());
    let groups = briefs[0]["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 13);
    let marked: Vec<_> = groups
        .iter()
        .filter(|g| !g["understood"].is_null())
        .collect();
    assert_eq!(marked.len(), 1);
    assert_eq!(marked[0]["id"], formatter.as_str());
    let questions = doc["questions"].as_array().unwrap();
    assert_eq!(questions.len(), 2);
    assert_eq!(questions[0]["status"], "resolved");
    assert_eq!(questions[0]["resolution"]["note"], "Handled in C.");
    assert_eq!(questions[1]["status"], "open");
    assert_eq!(questions[1]["origin_head"], repo.b.as_str());

    // No source text and nothing secret-looking.
    for needle in [
        "format!(",
        "pub fn",
        "export_orders",
        HOSTILE_LINE,
        "author@example.invalid",
        "Fixture Author",
    ] {
        assert!(!text.contains(needle), "export contains {needle:?}");
    }

    // Never overwrites.
    let err = hatt.fails(2, &["export", "--repo", hatt.root(), "--out", out_str]);
    assert!(err.contains("refusing to overwrite"));
}

#[test]
fn unreadable_state_is_reported_not_reset() {
    let (repo, hatt) = setup();
    hatt.catch_up(Some(&repo.a), &repo.b);
    let db = hatt.state.join("hatt.sqlite3");
    fs::write(&db, b"not a database any more").unwrap();
    let err = hatt.fails(1, &["status", "--repo", hatt.root()]);
    assert!(err.contains("will not reset"), "{err}");
    let err = hatt.fails(
        1,
        &[
            "catch-up",
            "--repo",
            hatt.root(),
            "--base",
            &repo.a,
            "--head",
            "main",
        ],
    );
    assert!(err.contains("will not reset"), "{err}");
    assert_eq!(fs::read(&db).unwrap(), b"not a database any more");
}

#[test]
fn failed_catch_up_registers_nothing() {
    let (repo, hatt) = setup();
    hatt.fails(
        2,
        &[
            "catch-up",
            "--repo",
            hatt.root(),
            "--base",
            "no-such-rev",
            "--head",
            "main",
        ],
    );
    hatt.fails(
        2,
        &[
            "catch-up",
            "--repo",
            hatt.root(),
            "--base",
            "side",
            "--head",
            "main",
        ],
    );
    let status = hatt.status();
    assert!(
        status.contains("No hatt state for this checkout yet"),
        "{status}"
    );
    hatt.fails(
        2,
        &["mark", "--brief", "b1", "--group", "file-1", "--understood"],
    );
    let _ = repo;
}

#[test]
fn status_without_state_creates_nothing() {
    let (_repo, hatt) = setup();
    let out = hatt.status();
    assert!(out.contains("No hatt state"));
    assert!(!hatt.state.join("hatt.sqlite3").exists());
}
