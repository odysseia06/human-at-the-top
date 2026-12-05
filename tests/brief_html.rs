mod common;

use common::{HOSTILE_LINE, catch_up_repo, many_files_repo};
use hatt::brief::{Advance, Brief, BriefMode, Coverage};
use hatt::git_reader::{BundleLimits, GitOptions, GitReader, Oid};
use hatt::render::{self, OpenQuestion, QuestionAnchor, RenderInput, escape};

fn brief_for(root: &std::path::Path, base: &str, head: &str) -> Brief {
    let git = GitReader::open(root, GitOptions::default()).unwrap();
    let range = git.resolve_range(base, head).unwrap();
    let bundle = git.diff_bundle(&range, BundleLimits::default()).unwrap();
    Brief::factual(git.root().to_path_buf(), bundle)
}

fn html(brief: &Brief, questions: &[OpenQuestion]) -> String {
    render::render(&RenderInput {
        brief,
        brief_id: Some("b1"),
        generated_at: "2026-12-05T10:00:00Z",
        questions,
        advance: &Advance::Eligible {
            expected: None,
            rebaseline: false,
        },
        checkpoint: None,
    })
}

/// The page must not load or run anything: no scripts, no remote URLs, and
/// every link points inside the page.
fn assert_inert(page: &str) {
    assert!(!page.to_ascii_lowercase().contains("<script"), "script tag");
    assert!(!page.to_ascii_lowercase().contains("<img"), "img tag");
    assert!(!page.contains("http://") && !page.contains("https://"));
    for (i, _) in page.match_indices("href=\"") {
        let target = &page[i + 6..];
        assert!(target.starts_with('#'), "external link: {}", &target[..40]);
    }
    assert!(page.contains("Content-Security-Policy"));
}

#[test]
fn factual_brief_shows_revisions_paths_and_snippets() {
    let repo = catch_up_repo();
    let brief = brief_for(&repo.fx.root, &repo.a, &repo.b);
    assert_eq!(brief.mode, BriefMode::Factual);
    assert_eq!(brief.coverage(), Coverage::Complete);
    assert_eq!(brief.groups.len(), 13);
    let page = html(&brief, &[]);
    assert_inert(&page);

    // Exact revisions.
    assert!(page.contains(&repo.a));
    assert!(page.contains(&repo.b));
    // Every changed path, escaped.
    for group in &brief.groups {
        for change in &group.changes {
            for path in change.paths() {
                assert!(page.contains(&escape(path)), "{path} missing");
            }
        }
    }
    assert!(page.contains("src/legacy_csv.rs → src/csv/writer.rs"));
    // Line locations a reader can open in another editor.
    assert!(page.contains("head src/date_format.rs:1-4"));
    assert!(page.contains("base src/old_dates.rs:1-3"));
    // The test is shown as source, and nothing claims it ran.
    assert!(page.contains(&escape(
        "    assert_eq!(format_date(2026, 3, 7), \"2026-03-07\");"
    )));
    assert!(page.contains("No tests were run."));
    assert!(!page.contains("passed"));
    // Factual brief does not assert intent.
    assert!(page.contains("Factual brief"));
    assert!(page.contains("Committed changes only."));
    // Unshowable content is explicit.
    assert!(page.contains("Binary file: content not shown. Size 19 → 21 bytes."));
    assert!(page.contains("Content is not valid UTF-8 and is not shown."));
    assert!(page.contains("Submodule: only the referenced commits are shown"));
    assert!(page.contains("--accept-limits"));
    // Group index links to generated IDs.
    assert!(page.contains("href=\"#g1\""));
    assert!(page.contains("id=\"g13\""));
}

#[test]
fn hostile_source_is_rendered_as_text() {
    let repo = catch_up_repo();
    let brief = brief_for(&repo.fx.root, &repo.a, &repo.b);
    let page = html(&brief, &[]);
    assert_inert(&page);
    assert!(!page.contains(HOSTILE_LINE));
    assert!(page.contains(&escape(HOSTILE_LINE)));
    assert!(page.contains("&lt;script&gt;alert(&quot;owned&quot;)&lt;/script&gt;"));
}

#[test]
fn partial_brief_lists_omitted_paths() {
    let (fx, base, head) = many_files_repo(51);
    let brief = brief_for(&fx.root, &base, &head);
    assert_eq!(brief.coverage(), Coverage::Partial);
    assert_eq!(brief.groups.len(), 50);
    let page = html(&brief, &[]);
    assert!(page.contains("Partial coverage:"));
    assert!(page.contains("1 of 51 changed paths were not read"));
    assert!(page.contains("Omitted paths (1)"));
    assert!(page.contains("files/f050.txt"));
    assert!(page.contains("cannot move the"));
}

#[test]
fn empty_range_shows_no_changes_and_keeps_questions() {
    let repo = catch_up_repo();
    let brief = brief_for(&repo.fx.root, &repo.c, &repo.c);
    let question = OpenQuestion {
        id: "q1".into(),
        text: "What about time zones <b>east</b> of UTC?".into(),
        brief_id: "b1".into(),
        group_id: "file-3".into(),
        head: Oid::parse(&repo.b).unwrap(),
        asked_at: "2026-12-04T09:00:00Z".into(),
        anchors: vec![
            QuestionAnchor {
                label: "head src/date_format.rs:1-4".into(),
                available: true,
            },
            QuestionAnchor {
                label: "head src/gone.rs:1-2".into(),
                available: false,
            },
        ],
    };
    let page = html(&brief, &[question]);
    assert_inert(&page);
    assert!(page.contains("No committed changes."));
    assert!(!page.contains("id=\"index\""));
    assert!(page.contains("Open questions (1)"));
    assert!(page.contains("What about time zones &lt;b&gt;east&lt;/b&gt; of UTC?"));
    assert!(page.contains("unavailable"));
    assert!(page.contains(&repo.b));
}
