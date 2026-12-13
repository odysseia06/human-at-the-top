mod common;

use std::fs;
use std::process::Command;

use common::{DIRTY_MARKER, Fixture, HOSTILE_LINE, catch_up_repo, many_files_repo, snapshot};
use hatt::Error;
use hatt::git_reader::{
    BlobRead, BundleLimits, ChangeKind, DiffBundle, FileChange, FileContent, GitOptions, GitReader,
    LineKind, Oid, OmitReason,
};

fn open(path: &std::path::Path) -> GitReader {
    GitReader::open(path, GitOptions::default()).expect("open checkout")
}

fn file<'a>(bundle: &'a DiffBundle, path: &str) -> &'a FileChange {
    bundle
        .files
        .iter()
        .find(|f| f.display_path() == path)
        .unwrap_or_else(|| panic!("{path} not in bundle"))
}

fn added_text(change: &FileChange) -> Vec<String> {
    let FileContent::Text { hunks } = &change.content else {
        panic!(
            "{} is not text: {:?}",
            change.display_path(),
            change.content
        );
    };
    hunks
        .iter()
        .flat_map(|h| &h.lines)
        .filter(|l| l.kind == LineKind::Added)
        .map(|l| l.text.clone())
        .collect()
}

#[test]
fn opens_from_subdirectory_with_canonical_root() {
    let repo = catch_up_repo();
    let git = open(&repo.fx.root.join("src"));
    // Compare canonical forms: Windows adds a `\\?\` prefix to canonical paths.
    assert_eq!(
        fs::canonicalize(git.root()).unwrap(),
        fs::canonicalize(&repo.fx.root).unwrap()
    );
    assert!(git.root().to_string_lossy().contains("my repo"));
}

#[test]
fn refuses_missing_path_and_non_repository() {
    let repo = catch_up_repo();
    let missing = GitReader::open(&repo.fx.root.join("nope"), GitOptions::default());
    assert!(matches!(missing, Err(Error::Input(_))));

    let plain = repo.fx.scratch("not a repo");
    let err = GitReader::open(&plain, GitOptions::default()).unwrap_err();
    assert!(matches!(err, Error::Input(_)), "{err:?}");
}

#[test]
fn reports_missing_git_program() {
    let repo = catch_up_repo();
    let options = GitOptions {
        program: "hatt-no-such-git-binary".into(),
        ..GitOptions::default()
    };
    let err = GitReader::open(&repo.fx.root, options).unwrap_err();
    assert!(matches!(err, Error::Runtime(_)), "{err:?}");
}

#[test]
fn resolves_refs_to_full_ids() {
    let repo = catch_up_repo();
    let git = open(&repo.fx.root);
    assert_eq!(git.resolve_commit("main").unwrap().as_str(), repo.c);
    assert_eq!(git.resolve_commit("HEAD~2").unwrap().as_str(), repo.a);
    assert_eq!(git.resolve_commit(&repo.b[..10]).unwrap().as_str(), repo.b);
    assert!(matches!(
        git.resolve_commit("no-such-branch"),
        Err(Error::Input(_))
    ));
    assert!(matches!(git.resolve_commit(""), Err(Error::Input(_))));
}

#[test]
fn option_looking_revisions_are_not_options() {
    let repo = catch_up_repo();
    let git = open(&repo.fx.root);
    let before = snapshot(&repo.fx.root);
    for rev in ["--output=pwned.txt", "-h", "--all"] {
        assert!(
            matches!(git.resolve_commit(rev), Err(Error::Input(_))),
            "{rev}"
        );
    }
    assert_eq!(before, snapshot(&repo.fx.root));
}

#[test]
fn diverged_and_backwards_ranges_stop_with_instructions() {
    let repo = catch_up_repo();
    let git = open(&repo.fx.root);

    let err = git.resolve_range("side", "main").unwrap_err();
    let Error::Input(msg) = err else {
        panic!("expected input error")
    };
    assert!(msg.contains("not an ancestor"), "{msg}");
    assert!(msg.contains("--base"), "{msg}");

    let err = git.resolve_range(&repo.c, &repo.a).unwrap_err();
    let Error::Input(msg) = err else {
        panic!("expected input error")
    };
    assert!(msg.contains("backwards"), "{msg}");
}

#[test]
fn empty_range_has_no_changes() {
    let repo = catch_up_repo();
    let git = open(&repo.fx.root);
    let range = git.resolve_range(&repo.c, "main").unwrap();
    assert!(range.is_empty());
    let bundle = git.diff_bundle(&range, BundleLimits::default()).unwrap();
    assert!(bundle.commits.is_empty());
    assert!(bundle.files.is_empty());
    assert!(!bundle.is_partial());
}

#[test]
fn bundle_covers_every_kind_of_change() {
    let repo = catch_up_repo();
    let git = open(&repo.fx.root);
    let range = git.resolve_range(&repo.a, &repo.b).unwrap();
    let bundle = git.diff_bundle(&range, BundleLimits::default()).unwrap();

    assert_eq!(bundle.commits.len(), 1);
    assert_eq!(bundle.commits[0].id.as_str(), repo.b);
    assert_eq!(
        bundle.commits[0].subject,
        "Share one date formatter and test it"
    );
    assert!(!bundle.is_partial());

    let mut paths: Vec<&str> = bundle.files.iter().map(|f| f.display_path()).collect();
    paths.sort();
    assert_eq!(
        paths,
        vec![
            "-leading.txt",
            "assets/logo.png",
            "data/latin1.csv",
            "docs/export notes.md",
            "link-to-notes",
            "src/csv/writer.rs",
            "src/date_format.rs",
            "src/old_dates.rs",
            "src/orders_export.rs",
            "src/templates.rs",
            "src/users_export.rs",
            "tests/date_format.rs",
            "vendor/csvlib",
        ]
    );

    let added = file(&bundle, "src/date_format.rs");
    assert_eq!(added.kind, ChangeKind::Added);
    assert!(added.base.is_none());
    assert_eq!(added.added_lines, Some(4));

    let renamed = file(&bundle, "src/csv/writer.rs");
    assert_eq!(renamed.kind, ChangeKind::Renamed);
    assert_eq!(renamed.base.as_ref().unwrap().path, "src/legacy_csv.rs");
    assert!(renamed.similarity.unwrap() >= 50);
    let FileContent::Text { hunks } = &renamed.content else {
        panic!("rename should have a text patch")
    };
    assert_eq!(hunks.len(), 1);
    let removed = hunks[0]
        .lines
        .iter()
        .find(|l| l.kind == LineKind::Removed)
        .unwrap();
    assert_eq!(removed.base_line, Some(10));
    assert_eq!(removed.text, "    fields.join(\",\")");

    let deleted = file(&bundle, "src/old_dates.rs");
    assert_eq!(deleted.kind, ChangeKind::Deleted);
    assert!(deleted.head.is_none());
    let FileContent::Text { hunks } = &deleted.content else {
        panic!("delete should have a text patch")
    };
    assert_eq!(hunks[0].base_span(), Some((1, 3)));
    assert_eq!(hunks[0].head_span(), None);

    let spaced = file(&bundle, "docs/export notes.md");
    assert_eq!(spaced.kind, ChangeKind::Modified);
    assert_eq!(added_text(spaced), vec!["Both exporters use format_date."]);

    let dash = file(&bundle, "-leading.txt");
    assert_eq!(added_text(dash), vec!["second line"]);

    let hostile = file(&bundle, "src/templates.rs");
    let FileContent::Text { hunks } = &hostile.content else {
        panic!("templates.rs should be text")
    };
    assert!(
        hunks
            .iter()
            .flat_map(|h| &h.lines)
            .any(|l| l.text == HOSTILE_LINE),
        "hostile line must come through verbatim"
    );

    let binary = file(&bundle, "assets/logo.png");
    assert_eq!(
        binary.content,
        FileContent::Binary {
            base_size: Some(19),
            head_size: Some(21)
        }
    );
    assert!(binary.has_unrendered_content());

    let latin1 = file(&bundle, "data/latin1.csv");
    assert_eq!(latin1.content, FileContent::Undecodable);
    assert!(latin1.has_unrendered_content());

    let link = file(&bundle, "link-to-notes");
    assert_eq!(
        link.content,
        FileContent::Symlink {
            base_target: None,
            head_target: Some("docs/export notes.md".into())
        }
    );

    let sub = file(&bundle, "vendor/csvlib");
    assert_eq!(
        sub.content,
        FileContent::Submodule {
            base_commit: None,
            head_commit: Some(Oid::parse(&repo.a).unwrap())
        }
    );
    assert!(sub.has_unrendered_content());
}

#[test]
fn bundle_ignores_working_tree_changes() {
    let repo = catch_up_repo();
    let git = open(&repo.fx.root);
    let range = git.resolve_range(&repo.a, &repo.c).unwrap();
    let bundle = git.diff_bundle(&range, BundleLimits::default()).unwrap();
    let orders = file(&bundle, "src/orders_export.rs");
    assert!(added_text(orders).iter().all(|l| !l.contains(DIRTY_MARKER)));
    assert!(added_text(orders).iter().any(|l| l.contains("format_date")));
    assert!(
        bundle
            .files
            .iter()
            .all(|f| f.display_path() != "untracked.txt")
    );
}

#[test]
fn commits_are_newest_first_and_bounded() {
    let repo = catch_up_repo();
    let git = open(&repo.fx.root);
    let range = git.resolve_range(&repo.a, &repo.c).unwrap();
    let (commits, truncated) = git.commits(&range, 10).unwrap();
    let ids: Vec<&str> = commits.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(ids, vec![repo.c.as_str(), repo.b.as_str()]);
    assert!(!truncated);

    let (commits, truncated) = git.commits(&range, 1).unwrap();
    assert_eq!(commits.len(), 1);
    assert!(truncated);
}

#[test]
fn path_limit_keeps_omitted_paths_listed() {
    let (fx, base, head) = many_files_repo(51);
    let git = open(&fx.root);
    let range = git.resolve_range(&base, &head).unwrap();
    let bundle = git.diff_bundle(&range, BundleLimits::default()).unwrap();
    assert_eq!(bundle.files.len(), 51);
    assert!(bundle.is_partial());
    let omitted: Vec<&str> = bundle.omitted().map(|f| f.display_path()).collect();
    assert_eq!(omitted, vec!["files/f050.txt"]);
    assert_eq!(
        bundle.files[50].content,
        FileContent::Omitted {
            reason: OmitReason::PathLimit
        }
    );
}

#[test]
fn patch_budget_omits_the_rest() {
    let (fx, base, head) = many_files_repo(5);
    let git = open(&fx.root);
    let range = git.resolve_range(&base, &head).unwrap();
    // Each file adds one 16-byte line ("line for file N" plus newline).
    let limits = BundleLimits {
        max_patch_bytes: 40,
        ..BundleLimits::default()
    };
    let bundle = git.diff_bundle(&range, limits).unwrap();
    assert!(bundle.is_partial());
    let shown = bundle.files.iter().filter(|f| !f.is_omitted()).count();
    assert_eq!(shown, 2);
    assert!(bundle.patch_bytes <= 40);
    assert!(bundle.files[2..].iter().all(|f| f.content
        == FileContent::Omitted {
            reason: OmitReason::PatchBudget
        }));
}

#[test]
fn tree_entries_and_blobs_come_from_commits() {
    let repo = catch_up_repo();
    let git = open(&repo.fx.root);
    let b = Oid::parse(&repo.b).unwrap();
    let a = Oid::parse(&repo.a).unwrap();

    let entry = git.tree_entry(&b, "docs/export notes.md").unwrap().unwrap();
    assert_eq!(entry.kind, "blob");
    let BlobRead::Complete(bytes) = git.read_blob(&entry.object, 1024).unwrap() else {
        panic!("small blob should be read")
    };
    assert_eq!(
        bytes,
        b"# Export notes\n\nBoth exporters use format_date.\n"
    );
    assert_eq!(git.read_blob(&entry.object, 4).unwrap(), BlobRead::TooLarge);

    // Committed content, not the dirty working tree.
    let orders = git.tree_entry(&b, "src/orders_export.rs").unwrap().unwrap();
    let BlobRead::Complete(bytes) = git.read_blob(&orders.object, 4096).unwrap() else {
        panic!()
    };
    assert!(!String::from_utf8(bytes).unwrap().contains(DIRTY_MARKER));

    assert!(git.tree_entry(&a, "src/date_format.rs").unwrap().is_none());
    assert!(git.tree_entry(&b, "src/legacy_csv.rs").unwrap().is_none());
    assert_eq!(
        git.tree_entry(&b, "src").unwrap().map(|e| e.kind),
        Some("tree".to_owned())
    );
    assert!(git.object_exists(&entry.object).unwrap());
    let missing = Oid::parse("1234567890123456789012345678901234567890").unwrap();
    assert!(!git.object_exists(&missing).unwrap());
}

#[test]
fn repository_config_cannot_run_programs_or_change_output() {
    let repo = catch_up_repo();
    let fx = &repo.fx;
    // Settings a hostile or unusual repository might carry.
    for (key, value) in [
        ("diff.external", "echo EXTERNAL"),
        ("diff.conv.textconv", "echo TEXTCONV"),
        ("core.pager", "echo PAGER"),
        ("diff.noprefix", "true"),
        ("diff.mnemonicPrefix", "true"),
        ("diff.suppressBlankEmpty", "true"),
        ("diff.context", "10"),
        ("diff.algorithm", "patience"),
        ("diff.relative", "true"),
        ("diff.renames", "false"),
        ("color.ui", "always"),
        ("log.showSignature", "true"),
    ] {
        fx.git(&["config", "--local", key, value]);
    }
    fs::write(fx.root.join(".git/info/attributes"), "*.rs diff=conv\n").unwrap();

    let git = open(&fx.root.join("src"));
    let range = git.resolve_range(&repo.a, &repo.b).unwrap();
    let bundle = git.diff_bundle(&range, BundleLimits::default()).unwrap();

    assert_eq!(
        bundle.files.len(),
        13,
        "diff.relative must not narrow the diff"
    );
    let renamed = file(&bundle, "src/csv/writer.rs");
    assert_eq!(renamed.kind, ChangeKind::Renamed);
    let orders = file(&bundle, "src/orders_export.rs");
    let FileContent::Text { hunks } = &orders.content else {
        panic!("orders should be text")
    };
    // Three lines of context, as requested, not ten: the hunk stops at
    // base line 8 of 9.
    assert_eq!(hunks.len(), 1);
    assert_eq!((hunks[0].base_start, hunks[0].base_lines), (1, 8));
    for f in &bundle.files {
        if let FileContent::Text { hunks } = &f.content {
            for line in hunks.iter().flat_map(|h| &h.lines) {
                assert!(!line.text.contains("TEXTCONV"));
                assert!(!line.text.contains("EXTERNAL"));
                assert!(!line.text.contains('\x1b'), "no colour codes");
            }
        }
    }
}

#[test]
fn reading_leaves_the_checkout_untouched() {
    let repo = catch_up_repo();
    let before = snapshot(&repo.fx.root);

    let git = open(&repo.fx.root);
    for (base, head) in [(&repo.a, &repo.b), (&repo.a, &repo.c), (&repo.c, &repo.c)] {
        let range = git.resolve_range(base, head).unwrap();
        git.diff_bundle(&range, BundleLimits::default()).unwrap();
    }
    let _ = git.resolve_range("side", "main");
    let _ = git.resolve_commit("--output=x");

    assert_eq!(before, snapshot(&repo.fx.root));
}

#[test]
fn missing_partial_clone_objects_are_not_fetched() {
    let mut source = Fixture::new();
    source.write("note.txt", "first line\n");
    let base = source.commit("Add note", &[]);
    source.write("note.txt", "changed line\n");
    let head = source.commit("Edit note", &[]);
    let blob = source.git(&["rev-parse", "HEAD:note.txt"]);
    source.git(&["config", "--local", "uploadpack.allowFilter", "true"]);

    let checkout = source.scratch("partial clone");
    let checkout_arg = checkout.to_str().unwrap();
    source.git(&[
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.file.allow=always",
        "clone",
        "--no-local",
        "--no-checkout",
        "--filter=blob:none",
        source.root.to_str().unwrap(),
        checkout_arg,
    ]);
    let missing = source.git(&[
        "-C",
        checkout_arg,
        "rev-list",
        "--objects",
        "--all",
        "--missing=print",
    ]);
    assert!(missing.lines().any(|line| line == format!("?{blob}")));
    let before = snapshot(&checkout);

    // A private Trace2 file is the fetch sentinel. It records fetch subprocess
    // starts even if Hatt's transport restrictions would stop one later.
    let traces = source.scratch("git traces");
    let config = traces.join("gitconfig");
    let trace = traces.join("trace.jsonl");
    source.git(&[
        "config",
        "--file",
        config.to_str().unwrap(),
        "trace2.eventTarget",
        trace.to_str().unwrap(),
    ]);
    let out = Command::new(env!("CARGO_BIN_EXE_hatt"))
        .env("GIT_CONFIG_GLOBAL", &config)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .arg("--state-dir")
        .arg(source.scratch("hatt state"))
        .args([
            "catch-up",
            "--repo",
            checkout_arg,
            "--base",
            &base,
            "--head",
            &head,
        ])
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(!out.status.success(), "catch-up unexpectedly succeeded");
    assert!(
        stderr.contains("required Git objects are not available locally"),
        "{stderr}"
    );

    let events: Vec<serde_json::Value> = fs::read_to_string(trace)
        .expect("Git should write trace events")
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert!(
        events
            .iter()
            .any(|event| event["event"] == "cmd_name" && event["name"] == "diff")
    );
    for event in events {
        assert!(
            !(event["event"] == "cmd_name" && event["name"] == "fetch")
                && !(event["event"] == "child_start"
                    && event["argv"]
                        .as_array()
                        .is_some_and(|args| args.iter().any(|arg| arg == "fetch"))),
            "unexpected fetch attempt: {event}"
        );
    }
    assert_eq!(before, snapshot(&checkout), "partial clone changed");
}
