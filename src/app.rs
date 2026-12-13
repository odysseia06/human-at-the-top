//! The CLI commands, as functions: each reads Git and state, does one thing,
//! and returns what `main` prints.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::json;

use crate::anchor::{self, PinnedAnchor, Side};
use crate::brief::{self, Advance, Brief};
use crate::draft::{self, CachedLines};
use crate::error::{Error, Result};
use crate::git_reader::{BundleLimits, GitOptions, GitReader, Oid, Range};
use crate::output::{self, Overwrite};
use crate::render::{self, OpenQuestion, QuestionAnchor, RenderInput};
use crate::store::{
    self, BriefRow, MarkOutcome, QuestionRow, RepoRow, Store, brief_label, question_label,
    repo_label,
};

pub const EXPORT_SCHEMA_VERSION: u32 = 1;

pub struct Context {
    pub state_dir: PathBuf,
    pub git: GitOptions,
}

impl Context {
    pub fn new(state_dir: Option<&Path>) -> Result<Context> {
        Ok(Context {
            state_dir: output::state_dir(state_dir)?,
            git: GitOptions::default(),
        })
    }

    fn open_git(&self, repo: &Path) -> Result<GitReader> {
        let git = GitReader::open(repo, self.git.clone())?;
        output::ensure_outside_checkout(&self.state_dir, git.root())?;
        Ok(git)
    }

    fn existing_store(&self) -> Result<Store> {
        Store::open_existing(&self.state_dir)?.ok_or_else(|| {
            Error::input(format!(
                "no hatt state in {}; run catch-up first",
                self.state_dir.display()
            ))
        })
    }
}

fn root_key(git: &GitReader) -> String {
    git.root().to_string_lossy().into_owned()
}

pub struct CatchUpReport {
    pub brief: BriefRow,
    pub label: String,
    pub out: Option<PathBuf>,
    pub groups: usize,
    pub omitted: usize,
    pub open_questions: usize,
    pub empty: bool,
}

pub fn catch_up(
    ctx: &Context,
    repo: &Path,
    base: Option<&str>,
    head: &str,
    draft_path: Option<&Path>,
    out: Option<&Path>,
) -> Result<CatchUpReport> {
    let git = ctx.open_git(repo)?;
    if let Some(out) = out {
        output::check_checkout_output(out, git.root())?;
    }
    let briefs_dir = ctx.state_dir.join("briefs");
    output::ensure_outside_checkout(&briefs_dir, git.root())?;
    let draft = draft_path.map(draft::read).transpose()?;
    // Read state without creating it: a failed run leaves no trace.
    let existing = Store::open_existing(&ctx.state_dir)?;
    let root = root_key(&git);
    let known = match &existing {
        Some(store) => store.repository(&root)?,
        None => None,
    };
    let checkpoint = known.as_ref().and_then(|r| r.checkpoint.clone());

    let (range, advance) = choose_range(&git, base, head, checkpoint.as_ref())?;
    let bundle = git.diff_bundle(&range, BundleLimits::default())?;
    let brief = match &draft {
        None => Brief::factual(git.root().to_path_buf(), bundle),
        Some(draft) => {
            if range.is_empty() {
                return Err(Error::input(
                    "the range has no committed changes, so a draft has nothing to describe; \
                     run catch-up without --draft",
                ));
            }
            let mut lines = CachedLines::new(|side: Side, path: &str| {
                anchor::read_text_lines(&git, side.commit(&range), path)
            });
            let groups = draft::validate(draft, &range, &bundle.files, &mut lines)?;
            Brief::with_draft(git.root().to_path_buf(), bundle, groups)
        }
    };
    let advance = if brief.is_empty() {
        Advance::Blocked {
            reason: "there are no committed changes in this range".into(),
        }
    } else if brief.coverage() == brief::Coverage::Partial {
        Advance::Blocked {
            reason: "coverage is partial: some changed paths were not read".into(),
        }
    } else {
        advance
    };

    let questions = match (&existing, &known) {
        (Some(store), Some(repo)) => store.questions(repo.id, true)?,
        _ => Vec::new(),
    };
    drop(existing);
    let mut store = Store::open(&ctx.state_dir)?;
    let question_views: Vec<OpenQuestion> =
        questions.iter().map(|q| question_view(&git, q)).collect();

    let now = output::now_utc();
    fs::create_dir_all(&briefs_dir)
        .map_err(|e| Error::runtime(format!("cannot create {}: {e}", briefs_dir.display())))?;
    let row = store.register_brief(&root, &brief, &advance, &now, |label| {
        let html = render::render(&RenderInput {
            brief: &brief,
            brief_id: Some(label),
            generated_at: &now,
            questions: &question_views,
            advance: &advance,
            checkpoint: checkpoint.as_ref(),
        });
        let path = briefs_dir.join(format!("{label}.html"));
        // The state copy may replace an orphan left by an earlier crash.
        output::write_atomic(&path, html.as_bytes(), Overwrite::Replace)?;
        if let Some(out) = out {
            output::write_atomic(out, html.as_bytes(), Overwrite::Refuse)?;
        }
        Ok(path)
    })?;
    Ok(CatchUpReport {
        label: brief_label(row.id),
        brief: row,
        out: out.map(Path::to_path_buf),
        groups: brief.groups.len(),
        omitted: brief.omitted.len(),
        open_questions: question_views.len(),
        empty: brief.is_empty(),
    })
}

/// Picks the range and decides whether its brief may move the checkpoint.
fn choose_range(
    git: &GitReader,
    base: Option<&str>,
    head: &str,
    checkpoint: Option<&Oid>,
) -> Result<(Range, Advance)> {
    let head_id = git.resolve_commit(head)?;
    match (base, checkpoint) {
        (None, None) => Err(Error::input(
            "this checkout has no checkpoint yet, so the first catch-up needs --base REV: \
             the last revision you understood",
        )),
        (None, Some(cp)) => {
            if !git.object_exists(cp)? {
                return Err(Error::input(format!(
                    "the checkpoint {cp} no longer exists in this checkout (history was \
                     rewritten or pruned). hatt will not guess a replacement: pass \
                     --base REV with a revision that head contains to choose a new baseline."
                )));
            }
            let range = git.check_range(cp.clone(), head_id).map_err(|e| {
                Error::input(format!(
                    "cannot catch up from the checkpoint {}: {}",
                    cp.short(),
                    e.message()
                ))
            })?;
            let advance = Advance::Eligible {
                expected: Some(cp.clone()),
                rebaseline: false,
            };
            Ok((range, advance))
        }
        (Some(base), checkpoint) => {
            let base_id = git.resolve_commit(base)?;
            let range = git.check_range(base_id, head_id)?;
            let advance = match checkpoint {
                None => Advance::Eligible {
                    expected: None,
                    rebaseline: false,
                },
                Some(cp) if *cp == range.base => Advance::Eligible {
                    expected: Some(cp.clone()),
                    rebaseline: false,
                },
                Some(cp) => {
                    let gone = !git.object_exists(cp)?;
                    if gone
                        || (!git.is_ancestor(cp, &range.head)?
                            && !git.is_ancestor(&range.head, cp)?)
                    {
                        Advance::Eligible {
                            expected: Some(cp.clone()),
                            rebaseline: true,
                        }
                    } else if git.is_ancestor(&range.head, cp)? {
                        Advance::Blocked {
                            reason: format!(
                                "head is not after the checkpoint {}, so it would not move \
                                 forward",
                                cp.short()
                            ),
                        }
                    } else {
                        Advance::Blocked {
                            reason: format!(
                                "its base is not the checkpoint {}; catch up from the \
                                 checkpoint to move it",
                                cp.short()
                            ),
                        }
                    }
                }
            };
            Ok((range, advance))
        }
    }
}

fn question_view(git: &GitReader, q: &QuestionRow) -> OpenQuestion {
    OpenQuestion {
        id: question_label(q.id),
        text: q.text.clone(),
        brief_id: brief_label(q.brief_id),
        group_id: q.group_id.clone(),
        head: q.origin_head.clone(),
        asked_at: q.asked_at.clone(),
        anchors: q
            .anchors
            .iter()
            .map(|a| QuestionAnchor {
                label: a.to_string(),
                available: a.is_available(git),
            })
            .collect(),
    }
}

pub fn mark(
    ctx: &Context,
    brief: &str,
    group: &str,
    accept_limits: bool,
) -> Result<(BriefRow, MarkOutcome)> {
    let id = store::parse_label(brief, 'b', "brief")?;
    let mut store = ctx.existing_store()?;
    let outcome = store.mark(id, group, accept_limits, &output::now_utc())?;
    let row = store
        .brief(id)?
        .ok_or_else(|| Error::runtime("brief vanished"))?;
    Ok((row, outcome))
}

pub fn question_add(
    ctx: &Context,
    brief: &str,
    group: &str,
    text: &str,
    anchor_args: &[String],
) -> Result<(String, Vec<PinnedAnchor>)> {
    let id = store::parse_label(brief, 'b', "brief")?;
    let mut store = ctx.existing_store()?;
    let row = store
        .brief(id)?
        .ok_or_else(|| Error::input(format!("no brief {}", brief_label(id))))?;
    let groups = store.groups(id)?;
    let group_row = groups
        .iter()
        .find(|g| g.group_id == group)
        .ok_or_else(|| Error::input(format!("brief {} has no group {group:?}", brief_label(id))))?;
    let range = Range {
        base: row.base.clone(),
        head: row.head.clone(),
    };
    let anchors = if anchor_args.is_empty() {
        brief::default_anchors(&range, &group_row.evidence, &group_row.anchors)
    } else {
        let repo = store.repository_by_id(row.repo_id)?;
        let git = GitReader::open(Path::new(&repo.root), ctx.git.clone())?;
        let mut anchors = Vec::new();
        for arg in anchor_args {
            let (side, path, start, end) = anchor::parse_anchor_arg(arg)?;
            let commit = side.commit(&range).clone();
            if let Err(reason) = anchor::check_location(&git, &commit, &path, start, end)? {
                return Err(Error::input(format!("bad --anchor {arg:?}: {reason}")));
            }
            anchors.push(PinnedAnchor {
                side,
                commit,
                path,
                lines: Some((start, end)),
            });
        }
        anchors
    };
    let qid = store.add_question(id, group, text, &anchors, &output::now_utc())?;
    Ok((question_label(qid), anchors))
}

pub fn question_resolve(ctx: &Context, id: &str, note: &str) -> Result<QuestionRow> {
    let qid = store::parse_label(id, 'q', "question")?;
    let mut store = ctx.existing_store()?;
    store.resolve_question(qid, note, &output::now_utc())
}

/// State for this checkout, if hatt has any.
fn load_repo_state(ctx: &Context, git: &GitReader) -> Result<Option<(Store, RepoRow)>> {
    let Some(store) = Store::open_existing(&ctx.state_dir)? else {
        return Ok(None);
    };
    let row = store.repository(&root_key(git))?;
    Ok(row.map(|r| (store, r)))
}

pub fn status(ctx: &Context, repo: &Path) -> Result<String> {
    let git = ctx.open_git(repo)?;
    let state = load_repo_state(ctx, &git)?;
    let mut out = String::new();
    let line = |out: &mut String, label: &str, value: &str| {
        out.push_str(&format!("{label:<12}{value}\n"));
    };
    line(&mut out, "checkout", &git.root().display().to_string());
    let Some((store, repo)) = state else {
        out.push_str("No hatt state for this checkout yet. Run catch-up with --base to start.\n");
        return Ok(out);
    };
    line(&mut out, "state", &repo_label(repo.id));
    match (&repo.checkpoint, repo.checkpoint_brief, &repo.checkpoint_at) {
        (Some(cp), Some(b), Some(at)) => line(
            &mut out,
            "checkpoint",
            &format!("{cp} (set by {} at {at})", brief_label(b)),
        ),
        _ => line(&mut out, "checkpoint", "none yet"),
    }
    match store.latest_brief(repo.id)? {
        None => line(&mut out, "latest", "no briefs yet"),
        Some(brief) => {
            let groups = store.groups(brief.id)?;
            let understood = groups.iter().filter(|g| g.mark.is_some()).count();
            line(
                &mut out,
                "latest",
                &format!(
                    "{} {}..{} {}, {}, {understood}/{} group(s) understood",
                    brief_label(brief.id),
                    brief.base.short(),
                    brief.head.short(),
                    store::mode_name(brief.mode),
                    store::coverage_name(brief.coverage),
                    groups.len()
                ),
            );
            line(&mut out, "html", &brief.html_path.display().to_string());
            line(&mut out, "advance", &advance_text(&brief.advance));
            let outstanding: Vec<_> = groups.iter().filter(|g| g.mark.is_none()).collect();
            out.push_str(&format!("\nOutstanding groups ({}):\n", outstanding.len()));
            for g in outstanding {
                let limits = if g.has_limits {
                    "  [content not shown: needs --accept-limits]"
                } else {
                    ""
                };
                out.push_str(&format!("  {:<10} {}{limits}\n", g.group_id, g.title));
            }
        }
    }
    let questions = store.questions(repo.id, true)?;
    out.push_str(&format!("\nOpen questions ({}):\n", questions.len()));
    for q in &questions {
        out.push_str(&format!(
            "  {:<5} {}\n        asked {} on {} {} (head {})\n",
            question_label(q.id),
            q.text,
            q.asked_at,
            brief_label(q.brief_id),
            q.group_id,
            q.origin_head.short()
        ));
        for a in &q.anchors {
            let note = if a.is_available(&git) {
                ""
            } else {
                "  [unavailable]"
            };
            out.push_str(&format!("        {a}{note}\n"));
        }
    }
    out.push_str("\nUnderstood is not approval to merge.\n");
    Ok(out)
}

fn advance_text(advance: &Advance) -> String {
    match advance {
        Advance::Eligible {
            expected: None, ..
        } => "can set the first checkpoint once every group is marked".into(),
        Advance::Eligible {
            rebaseline: true, ..
        } => "new baseline after rewritten history: can move the checkpoint once every group is marked".into(),
        Advance::Eligible { .. } => "can move the checkpoint once every group is marked".into(),
        Advance::Blocked { reason } => format!("cannot move the checkpoint: {reason}"),
    }
}

pub struct ExportSummary {
    pub briefs: usize,
    pub questions: usize,
}

pub fn export(ctx: &Context, repo: &Path, out: &Path) -> Result<ExportSummary> {
    let git = ctx.open_git(repo)?;
    output::check_checkout_output(out, git.root())?;
    let Some((store, repo)) = load_repo_state(ctx, &git)? else {
        return Err(Error::input(format!(
            "no hatt state for {}; nothing to export",
            git.root().display()
        )));
    };
    let briefs = store.briefs(repo.id)?;
    let mut brief_values = Vec::new();
    for b in &briefs {
        let groups = store.groups(b.id)?;
        let advance = match &b.advance {
            Advance::Eligible {
                expected,
                rebaseline,
            } => json!({
                "eligible": true,
                "expected_checkpoint": expected,
                "rebaseline": rebaseline,
            }),
            Advance::Blocked { reason } => json!({ "eligible": false, "reason": reason }),
        };
        brief_values.push(json!({
            "id": brief_label(b.id),
            "base": b.base,
            "head": b.head,
            "mode": store::mode_name(b.mode),
            "coverage": store::coverage_name(b.coverage),
            "total_paths": b.total_paths,
            "omitted_paths": b.omitted_paths,
            "advance": advance,
            "created_at": b.created_at,
            "groups": groups.iter().map(|g| json!({
                "id": g.group_id,
                "title": g.title,
                "origin": g.origin,
                "claims": g.claims,
                "anchors": g.anchors,
                "content_not_shown": g.has_limits,
                "evidence": g.evidence,
                "understood": g.mark.as_ref().map(|m| json!({
                    "marked_at": m.marked_at,
                    "accepted_limits": m.accepted_limits,
                })),
            })).collect::<Vec<_>>(),
        }));
    }
    let questions = store.questions(repo.id, false)?;
    let question_values: Vec<_> = questions
        .iter()
        .map(|q| {
            json!({
                "id": question_label(q.id),
                "brief": brief_label(q.brief_id),
                "group": q.group_id,
                "origin_base": q.origin_base,
                "origin_head": q.origin_head,
                "text": q.text,
                "anchors": q.anchors,
                "status": if q.open { "open" } else { "resolved" },
                "asked_at": q.asked_at,
                "resolution": q.resolution_note.as_ref().map(|note| json!({
                    "note": note,
                    "resolved_at": q.resolved_at,
                })),
            })
        })
        .collect();
    let checkpoints: Vec<_> = store
        .checkpoints(repo.id)?
        .into_iter()
        .map(|c| {
            json!({
                "commit": c.commit,
                "previous": c.previous,
                "brief": brief_label(c.brief_id),
                "moved_at": c.moved_at,
            })
        })
        .collect();
    let doc = json!({
        "schema": "hatt-export",
        "schema_version": EXPORT_SCHEMA_VERSION,
        "tool_version": env!("CARGO_PKG_VERSION"),
        "exported_at": output::now_utc(),
        "contains_source": false,
        "checkout": {
            "id": repo_label(repo.id),
            "root": repo.root,
            "created_at": repo.created_at,
            "checkpoint": repo.checkpoint,
        },
        "checkpoint_history": checkpoints,
        "briefs": brief_values,
        "questions": question_values,
    });
    let mut text = serde_json::to_string_pretty(&doc)
        .map_err(|e| Error::runtime(format!("cannot encode export: {e}")))?;
    text.push('\n');
    output::write_atomic(out, text.as_bytes(), Overwrite::Refuse)?;
    Ok(ExportSummary {
        briefs: briefs.len(),
        questions: questions.len(),
    })
}
