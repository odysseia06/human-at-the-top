//! Local state in SQLite: checkouts, briefs, groups, marks, questions and
//! checkpoint history.
//!
//! The schema version lives in `PRAGMA user_version`. A database hatt cannot
//! read (corrupt, foreign, or from a newer version) is reported, never reset.
//! Marking (with any checkpoint move) and question transitions each run in one
//! immediate transaction.

use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params,
};

use crate::anchor::PinnedAnchor;
use crate::brief::{Advance, Brief, BriefMode, Coverage, Evidence, GroupAnchor, GroupOrigin};
use crate::draft::DraftClaims;
use crate::error::{Error, Result};
use crate::git_reader::Oid;

pub const SCHEMA_VERSION: i64 = 1;
const DB_FILE: &str = "hatt.sqlite3";
pub const MAX_QUESTION_TEXT: usize = 4000;
pub const MAX_NOTE_TEXT: usize = 4000;

const SCHEMA: &str = "
CREATE TABLE repositories (
    id               INTEGER PRIMARY KEY,
    root             TEXT NOT NULL UNIQUE,
    checkpoint       TEXT,
    checkpoint_brief INTEGER REFERENCES briefs(id),
    checkpoint_at    TEXT,
    created_at       TEXT NOT NULL
);
CREATE TABLE briefs (
    id                  INTEGER PRIMARY KEY,
    repo_id             INTEGER NOT NULL REFERENCES repositories(id),
    base                TEXT NOT NULL,
    head                TEXT NOT NULL,
    mode                TEXT NOT NULL CHECK (mode IN ('factual', 'draft')),
    coverage            TEXT NOT NULL CHECK (coverage IN ('complete', 'partial')),
    advance             TEXT NOT NULL CHECK (advance IN ('eligible', 'rebaseline', 'blocked')),
    expected_checkpoint TEXT,
    blocked_reason      TEXT,
    total_paths         INTEGER NOT NULL,
    omitted_paths       INTEGER NOT NULL,
    html_path           TEXT NOT NULL,
    created_at          TEXT NOT NULL
);
CREATE TABLE groups (
    brief_id   INTEGER NOT NULL REFERENCES briefs(id),
    group_id   TEXT NOT NULL,
    position   INTEGER NOT NULL,
    title      TEXT NOT NULL,
    origin     TEXT NOT NULL,
    has_limits INTEGER NOT NULL CHECK (has_limits IN (0, 1)),
    evidence   TEXT NOT NULL,
    claims     TEXT,
    anchors    TEXT NOT NULL,
    PRIMARY KEY (brief_id, group_id)
);
CREATE TABLE marks (
    brief_id        INTEGER NOT NULL,
    group_id        TEXT NOT NULL,
    accepted_limits INTEGER NOT NULL CHECK (accepted_limits IN (0, 1)),
    marked_at       TEXT NOT NULL,
    PRIMARY KEY (brief_id, group_id),
    FOREIGN KEY (brief_id, group_id) REFERENCES groups(brief_id, group_id)
);
CREATE TABLE questions (
    id              INTEGER PRIMARY KEY,
    repo_id         INTEGER NOT NULL REFERENCES repositories(id),
    brief_id        INTEGER NOT NULL,
    group_id        TEXT NOT NULL,
    text            TEXT NOT NULL,
    anchors         TEXT NOT NULL,
    status          TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
    asked_at        TEXT NOT NULL,
    resolution_note TEXT,
    resolved_at     TEXT,
    FOREIGN KEY (brief_id, group_id) REFERENCES groups(brief_id, group_id),
    CHECK ((status = 'open') = (resolution_note IS NULL))
);
CREATE TABLE checkpoints (
    repo_id  INTEGER NOT NULL REFERENCES repositories(id),
    commit_id TEXT NOT NULL,
    previous TEXT,
    brief_id INTEGER NOT NULL REFERENCES briefs(id),
    moved_at TEXT NOT NULL
);
CREATE INDEX briefs_by_repo ON briefs(repo_id);
CREATE INDEX questions_by_repo ON questions(repo_id, status);
";

pub fn brief_label(id: i64) -> String {
    format!("b{id}")
}

pub fn question_label(id: i64) -> String {
    format!("q{id}")
}

pub fn repo_label(id: i64) -> String {
    format!("r{id}")
}

/// Accepts `b12` or `12` for prefix `b`.
pub fn parse_label(text: &str, prefix: char, what: &str) -> Result<i64> {
    let digits = text.strip_prefix(prefix).unwrap_or(text);
    digits
        .parse::<i64>()
        .ok()
        .filter(|n| *n > 0 && !digits.starts_with('+'))
        .ok_or_else(|| Error::input(format!("{text:?} is not a {what} ID like {prefix}1")))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoRow {
    pub id: i64,
    pub root: String,
    pub checkpoint: Option<Oid>,
    pub checkpoint_brief: Option<i64>,
    pub checkpoint_at: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BriefRow {
    pub id: i64,
    pub repo_id: i64,
    pub base: Oid,
    pub head: Oid,
    pub mode: BriefMode,
    pub coverage: Coverage,
    pub advance: Advance,
    pub total_paths: i64,
    pub omitted_paths: i64,
    pub html_path: PathBuf,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupRow {
    pub brief_id: i64,
    pub group_id: String,
    pub position: i64,
    pub title: String,
    pub origin: String,
    pub has_limits: bool,
    pub evidence: Vec<Evidence>,
    /// The draft's claims, for draft groups.
    pub claims: Option<DraftClaims>,
    /// Draft anchors, without source text.
    pub anchors: Vec<GroupAnchor>,
    pub mark: Option<MarkRow>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarkRow {
    pub accepted_limits: bool,
    pub marked_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuestionRow {
    pub id: i64,
    pub repo_id: i64,
    pub brief_id: i64,
    pub group_id: String,
    /// Base and head of the brief the question was asked on.
    pub origin_base: Oid,
    pub origin_head: Oid,
    pub text: String,
    pub anchors: Vec<PinnedAnchor>,
    pub open: bool,
    pub asked_at: String,
    pub resolution_note: Option<String>,
    pub resolved_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckpointRow {
    pub commit: Oid,
    pub previous: Option<Oid>,
    pub brief_id: i64,
    pub moved_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarkOutcome {
    /// The group was already marked; when.
    pub already_marked_at: Option<String>,
    pub understood: usize,
    pub total: usize,
    pub checkpoint: CheckpointChange,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckpointChange {
    Moved { from: Option<Oid>, to: Oid },
    Unchanged { reason: String },
}

pub struct Store {
    conn: Connection,
    path: PathBuf,
}

impl Store {
    /// Opens the state in `dir`, creating the directory and database if needed.
    pub fn open(dir: &Path) -> Result<Store> {
        std::fs::create_dir_all(dir)
            .map_err(|e| Error::runtime(format!("cannot create {}: {e}", dir.display())))?;
        Self::open_with(dir, true)
    }

    /// Opens existing state, or returns `None` when there is none.
    pub fn open_existing(dir: &Path) -> Result<Option<Store>> {
        if !dir.join(DB_FILE).exists() {
            return Ok(None);
        }
        Self::open_with(dir, false).map(Some)
    }

    fn open_with(dir: &Path, create: bool) -> Result<Store> {
        let path = dir.join(DB_FILE);
        let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        if create {
            flags |= OpenFlags::SQLITE_OPEN_CREATE;
        }
        let unreadable = |e: rusqlite::Error| {
            Error::runtime(format!(
                "cannot read hatt state at {}: {e}. hatt will not reset it; move it aside \
                 or pass another --state-dir.",
                path.display()
            ))
        };
        let conn = Connection::open_with_flags(&path, flags).map_err(unreadable)?;
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(unreadable)?;
        conn.pragma_update(None, "foreign_keys", true)
            .map_err(unreadable)?;
        let check: String = conn
            .query_row("PRAGMA quick_check", [], |r| r.get(0))
            .map_err(unreadable)?;
        if check != "ok" {
            return Err(Error::runtime(format!(
                "hatt state at {} failed an integrity check ({check}). hatt will not reset it.",
                path.display()
            )));
        }
        let mut store = Store { conn, path };
        store.migrate()?;
        Ok(store)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn migrate(&mut self) -> Result<()> {
        let version: i64 = self
            .conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .map_err(db)?;
        match version {
            SCHEMA_VERSION => Ok(()),
            0 => {
                let tables: i64 = self
                    .conn
                    .query_row("SELECT count(*) FROM sqlite_schema", [], |r| r.get(0))
                    .map_err(db)?;
                if tables > 0 {
                    return Err(Error::runtime(format!(
                        "{} is not hatt state (it has tables but no hatt schema version). \
                         hatt will not change it.",
                        self.path.display()
                    )));
                }
                let tx = self.immediate()?;
                tx.execute_batch(SCHEMA).map_err(db)?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)
                    .map_err(db)?;
                tx.commit().map_err(db)
            }
            newer if newer > SCHEMA_VERSION => Err(Error::runtime(format!(
                "hatt state at {} uses schema version {newer}, newer than this build \
                 supports ({SCHEMA_VERSION}). Use a newer hatt.",
                self.path.display()
            ))),
            other => Err(Error::runtime(format!(
                "hatt state at {} has unknown schema version {other}",
                self.path.display()
            ))),
        }
    }

    fn immediate(&mut self) -> Result<Transaction<'_>> {
        self.conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db)
    }

    pub fn repository(&self, root: &str) -> Result<Option<RepoRow>> {
        self.conn
            .query_row(
                "SELECT id, root, checkpoint, checkpoint_brief, checkpoint_at, created_at
                 FROM repositories WHERE root = ?1",
                [root],
                repo_row,
            )
            .optional()
            .map_err(db)
    }

    pub fn repository_by_id(&self, id: i64) -> Result<RepoRow> {
        self.conn
            .query_row(
                "SELECT id, root, checkpoint, checkpoint_brief, checkpoint_at, created_at
                 FROM repositories WHERE id = ?1",
                [id],
                repo_row,
            )
            .map_err(db)
    }

    /// Registers a brief and its groups. `write_html` gets the new brief
    /// label, must write the HTML and return its path; the brief is only
    /// committed after it succeeds, so no registered brief lacks its file.
    pub fn register_brief(
        &mut self,
        root: &str,
        brief: &Brief,
        advance: &Advance,
        now: &str,
        write_html: impl FnOnce(&str) -> Result<PathBuf>,
    ) -> Result<BriefRow> {
        let tx = self.immediate()?;
        tx.execute(
            "INSERT INTO repositories (root, created_at) VALUES (?1, ?2)
             ON CONFLICT(root) DO NOTHING",
            params![root, now],
        )
        .map_err(db)?;
        let repo_id: i64 = tx
            .query_row("SELECT id FROM repositories WHERE root = ?1", [root], |r| {
                r.get(0)
            })
            .map_err(db)?;
        let (advance_kind, expected, reason) = advance_columns(advance);
        tx.execute(
            "INSERT INTO briefs (repo_id, base, head, mode, coverage, advance,
                 expected_checkpoint, blocked_reason, total_paths, omitted_paths,
                 html_path, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, '', ?11)",
            params![
                repo_id,
                brief.range.base.as_str(),
                brief.range.head.as_str(),
                mode_name(brief.mode),
                coverage_name(brief.coverage()),
                advance_kind,
                expected,
                reason,
                brief.total_paths as i64,
                brief.omitted.len() as i64,
                now
            ],
        )
        .map_err(db)?;
        let brief_id = tx.last_insert_rowid();
        for (position, group) in brief.groups.iter().enumerate() {
            let encode = |what: &str, value: std::result::Result<String, serde_json::Error>| {
                value.map_err(|e| Error::runtime(format!("cannot encode {what}: {e}")))
            };
            let evidence = encode("evidence", serde_json::to_string(&group.evidence()))?;
            let anchors = encode("anchors", serde_json::to_string(&group.anchors))?;
            let claims = match &group.origin {
                GroupOrigin::Draft { claims } => {
                    Some(encode("claims", serde_json::to_string(claims))?)
                }
                GroupOrigin::Factual => None,
            };
            tx.execute(
                "INSERT INTO groups (brief_id, group_id, position, title, origin, has_limits,
                     evidence, claims, anchors)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    brief_id,
                    group.id,
                    position as i64,
                    group.title,
                    group.origin.name(),
                    group.has_unrendered_content(),
                    evidence,
                    claims,
                    anchors
                ],
            )
            .map_err(db)?;
        }
        let html_path = write_html(&brief_label(brief_id))?;
        tx.execute(
            "UPDATE briefs SET html_path = ?1 WHERE id = ?2",
            params![html_path.to_string_lossy(), brief_id],
        )
        .map_err(db)?;
        tx.commit().map_err(db)?;
        self.brief(brief_id)?
            .ok_or_else(|| Error::runtime("registered brief vanished"))
    }

    pub fn brief(&self, id: i64) -> Result<Option<BriefRow>> {
        self.conn
            .query_row(&format!("{BRIEF_SELECT} WHERE id = ?1"), [id], brief_row)
            .optional()
            .map_err(db)
    }

    pub fn briefs(&self, repo_id: i64) -> Result<Vec<BriefRow>> {
        let mut stmt = self
            .conn
            .prepare(&format!("{BRIEF_SELECT} WHERE repo_id = ?1 ORDER BY id"))
            .map_err(db)?;
        let rows = stmt.query_map([repo_id], brief_row).map_err(db)?;
        rows.collect::<std::result::Result<_, _>>().map_err(db)
    }

    pub fn latest_brief(&self, repo_id: i64) -> Result<Option<BriefRow>> {
        Ok(self.briefs(repo_id)?.pop())
    }

    pub fn groups(&self, brief_id: i64) -> Result<Vec<GroupRow>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT g.brief_id, g.group_id, g.position, g.title, g.origin, g.has_limits,
                        g.evidence, m.accepted_limits, m.marked_at, g.claims, g.anchors
                 FROM groups g
                 LEFT JOIN marks m ON m.brief_id = g.brief_id AND m.group_id = g.group_id
                 WHERE g.brief_id = ?1 ORDER BY g.position",
            )
            .map_err(db)?;
        let rows = stmt
            .query_map([brief_id], |r| {
                let evidence: String = r.get(6)?;
                let accepted: Option<bool> = r.get(7)?;
                let marked_at: Option<String> = r.get(8)?;
                let claims: Option<String> = r.get(9)?;
                let anchors: String = r.get(10)?;
                Ok(GroupRow {
                    brief_id: r.get(0)?,
                    group_id: r.get(1)?,
                    position: r.get(2)?,
                    title: r.get(3)?,
                    origin: r.get(4)?,
                    has_limits: r.get(5)?,
                    evidence: serde_json::from_str(&evidence).map_err(json_column(6))?,
                    claims: claims
                        .map(|c| serde_json::from_str(&c))
                        .transpose()
                        .map_err(json_column(9))?,
                    anchors: serde_json::from_str(&anchors).map_err(json_column(10))?,
                    mark: marked_at.map(|marked_at| MarkRow {
                        accepted_limits: accepted.unwrap_or(false),
                        marked_at,
                    }),
                })
            })
            .map_err(db)?;
        rows.collect::<std::result::Result<_, _>>().map_err(db)
    }

    /// Marks a group understood and, when that completes an eligible brief,
    /// moves the checkpoint, all in one transaction.
    pub fn mark(
        &mut self,
        brief_id: i64,
        group_id: &str,
        accept_limits: bool,
        now: &str,
    ) -> Result<MarkOutcome> {
        let brief = self
            .brief(brief_id)?
            .ok_or_else(|| Error::input(format!("no brief {}", brief_label(brief_id))))?;
        let tx = self.immediate()?;
        let group: Option<bool> = tx
            .query_row(
                "SELECT has_limits FROM groups WHERE brief_id = ?1 AND group_id = ?2",
                params![brief_id, group_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(db)?;
        let has_limits = group.ok_or_else(|| {
            Error::input(format!(
                "brief {} has no group {group_id:?}",
                brief_label(brief_id)
            ))
        })?;
        if has_limits && !accept_limits {
            return Err(Error::input(format!(
                "group {group_id} has content hatt could not show (binary, submodule or \
                 undecodable). Inspect it with your own tools, then mark it with \
                 --accept-limits to record that you accepted that limit."
            )));
        }
        let already: Option<String> = tx
            .query_row(
                "SELECT marked_at FROM marks WHERE brief_id = ?1 AND group_id = ?2",
                params![brief_id, group_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(db)?;
        if already.is_none() {
            tx.execute(
                "INSERT INTO marks (brief_id, group_id, accepted_limits, marked_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![brief_id, group_id, accept_limits, now],
            )
            .map_err(db)?;
        }
        let total: i64 = tx
            .query_row(
                "SELECT count(*) FROM groups WHERE brief_id = ?1",
                [brief_id],
                |r| r.get(0),
            )
            .map_err(db)?;
        let understood: i64 = tx
            .query_row(
                "SELECT count(*) FROM marks WHERE brief_id = ?1",
                [brief_id],
                |r| r.get(0),
            )
            .map_err(db)?;
        let current: Option<String> = tx
            .query_row(
                "SELECT checkpoint FROM repositories WHERE id = ?1",
                [brief.repo_id],
                |r| r.get(0),
            )
            .map_err(db)?;
        let current = current.as_deref().and_then(Oid::parse);

        let checkpoint = match &brief.advance {
            Advance::Blocked { reason } => CheckpointChange::Unchanged {
                reason: format!("this brief cannot move the checkpoint: {reason}"),
            },
            _ if understood < total => CheckpointChange::Unchanged {
                reason: format!(
                    "{} group(s) of this brief are not marked yet",
                    total - understood
                ),
            },
            Advance::Eligible { .. } if current.as_ref() == Some(&brief.head) => {
                CheckpointChange::Unchanged {
                    reason: "the checkpoint is already at this brief's head".into(),
                }
            }
            Advance::Eligible { expected, .. } if *expected != current => {
                CheckpointChange::Unchanged {
                    reason: format!(
                        "the checkpoint moved after this brief was generated (now {}); an \
                         older brief cannot move it. Run catch-up again.",
                        current
                            .as_ref()
                            .map(|c| c.short().to_owned())
                            .unwrap_or_else(|| "none".into())
                    ),
                }
            }
            Advance::Eligible { .. } => {
                tx.execute(
                    "UPDATE repositories SET checkpoint = ?1, checkpoint_brief = ?2,
                         checkpoint_at = ?3 WHERE id = ?4",
                    params![brief.head.as_str(), brief_id, now, brief.repo_id],
                )
                .map_err(db)?;
                tx.execute(
                    "INSERT INTO checkpoints (repo_id, commit_id, previous, brief_id, moved_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        brief.repo_id,
                        brief.head.as_str(),
                        current.as_ref().map(Oid::as_str),
                        brief_id,
                        now
                    ],
                )
                .map_err(db)?;
                CheckpointChange::Moved {
                    from: current,
                    to: brief.head.clone(),
                }
            }
        };
        tx.commit().map_err(db)?;
        Ok(MarkOutcome {
            already_marked_at: already,
            understood: understood as usize,
            total: total as usize,
            checkpoint,
        })
    }

    pub fn add_question(
        &mut self,
        brief_id: i64,
        group_id: &str,
        text: &str,
        anchors: &[PinnedAnchor],
        now: &str,
    ) -> Result<i64> {
        let text = text.trim();
        if text.is_empty() {
            return Err(Error::input("the question text is empty"));
        }
        if text.chars().count() > MAX_QUESTION_TEXT {
            return Err(Error::input(format!(
                "the question is longer than {MAX_QUESTION_TEXT} characters"
            )));
        }
        let brief = self
            .brief(brief_id)?
            .ok_or_else(|| Error::input(format!("no brief {}", brief_label(brief_id))))?;
        let anchors = serde_json::to_string(anchors)
            .map_err(|e| Error::runtime(format!("cannot encode anchors: {e}")))?;
        let tx = self.immediate()?;
        let exists: bool = tx
            .query_row(
                "SELECT count(*) FROM groups WHERE brief_id = ?1 AND group_id = ?2",
                params![brief_id, group_id],
                |r| r.get::<_, i64>(0),
            )
            .map(|n| n > 0)
            .map_err(db)?;
        if !exists {
            return Err(Error::input(format!(
                "brief {} has no group {group_id:?}",
                brief_label(brief_id)
            )));
        }
        tx.execute(
            "INSERT INTO questions (repo_id, brief_id, group_id, text, anchors, status, asked_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'open', ?6)",
            params![brief.repo_id, brief_id, group_id, text, anchors, now],
        )
        .map_err(db)?;
        let id = tx.last_insert_rowid();
        tx.commit().map_err(db)?;
        Ok(id)
    }

    pub fn resolve_question(&mut self, id: i64, note: &str, now: &str) -> Result<QuestionRow> {
        let note = note.trim();
        if note.is_empty() {
            return Err(Error::input(
                "resolving a question needs a note saying what you found",
            ));
        }
        if note.chars().count() > MAX_NOTE_TEXT {
            return Err(Error::input(format!(
                "the note is longer than {MAX_NOTE_TEXT} characters"
            )));
        }
        let tx = self.immediate()?;
        let status: Option<String> = tx
            .query_row("SELECT status FROM questions WHERE id = ?1", [id], |r| {
                r.get(0)
            })
            .optional()
            .map_err(db)?;
        match status.as_deref() {
            None => {
                return Err(Error::input(format!("no question {}", question_label(id))));
            }
            Some("resolved") => {
                return Err(Error::input(format!(
                    "question {} is already resolved",
                    question_label(id)
                )));
            }
            _ => {}
        }
        tx.execute(
            "UPDATE questions SET status = 'resolved', resolution_note = ?1, resolved_at = ?2
             WHERE id = ?3 AND status = 'open'",
            params![note, now, id],
        )
        .map_err(db)?;
        tx.commit().map_err(db)?;
        self.question(id)?
            .ok_or_else(|| Error::runtime("resolved question vanished"))
    }

    pub fn question(&self, id: i64) -> Result<Option<QuestionRow>> {
        self.conn
            .query_row(
                &format!("{QUESTION_SELECT} WHERE q.id = ?1"),
                [id],
                question_row,
            )
            .optional()
            .map_err(db)
    }

    /// Questions for a checkout, oldest first.
    pub fn questions(&self, repo_id: i64, open_only: bool) -> Result<Vec<QuestionRow>> {
        let filter = if open_only {
            " AND q.status = 'open'"
        } else {
            ""
        };
        let mut stmt = self
            .conn
            .prepare(&format!(
                "{QUESTION_SELECT} WHERE q.repo_id = ?1{filter} ORDER BY q.id"
            ))
            .map_err(db)?;
        let rows = stmt.query_map([repo_id], question_row).map_err(db)?;
        rows.collect::<std::result::Result<_, _>>().map_err(db)
    }

    pub fn checkpoints(&self, repo_id: i64) -> Result<Vec<CheckpointRow>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT commit_id, previous, brief_id, moved_at FROM checkpoints
                 WHERE repo_id = ?1 ORDER BY rowid",
            )
            .map_err(db)?;
        let rows = stmt
            .query_map([repo_id], |r| {
                Ok(CheckpointRow {
                    commit: oid_column(r, 0)?,
                    previous: opt_oid_column(r, 1)?,
                    brief_id: r.get(2)?,
                    moved_at: r.get(3)?,
                })
            })
            .map_err(db)?;
        rows.collect::<std::result::Result<_, _>>().map_err(db)
    }
}

const BRIEF_SELECT: &str = "SELECT id, repo_id, base, head, mode, coverage, advance,
    expected_checkpoint, blocked_reason, total_paths, omitted_paths, html_path, created_at
    FROM briefs";

const QUESTION_SELECT: &str = "SELECT q.id, q.repo_id, q.brief_id, q.group_id, b.base, b.head,
    q.text, q.anchors, q.status, q.asked_at, q.resolution_note, q.resolved_at
    FROM questions q JOIN briefs b ON b.id = q.brief_id";

fn repo_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<RepoRow> {
    Ok(RepoRow {
        id: r.get(0)?,
        root: r.get(1)?,
        checkpoint: opt_oid_column(r, 2)?,
        checkpoint_brief: r.get(3)?,
        checkpoint_at: r.get(4)?,
        created_at: r.get(5)?,
    })
}

fn brief_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<BriefRow> {
    let mode: String = r.get(4)?;
    let coverage: String = r.get(5)?;
    let advance: String = r.get(6)?;
    let expected = opt_oid_column(r, 7)?;
    let reason: Option<String> = r.get(8)?;
    let html: String = r.get(11)?;
    Ok(BriefRow {
        id: r.get(0)?,
        repo_id: r.get(1)?,
        base: oid_column(r, 2)?,
        head: oid_column(r, 3)?,
        mode: if mode == "draft" {
            BriefMode::Draft
        } else {
            BriefMode::Factual
        },
        coverage: if coverage == "partial" {
            Coverage::Partial
        } else {
            Coverage::Complete
        },
        advance: match advance.as_str() {
            "blocked" => Advance::Blocked {
                reason: reason.unwrap_or_default(),
            },
            kind => Advance::Eligible {
                expected,
                rebaseline: kind == "rebaseline",
            },
        },
        total_paths: r.get(9)?,
        omitted_paths: r.get(10)?,
        html_path: PathBuf::from(html),
        created_at: r.get(12)?,
    })
}

fn question_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<QuestionRow> {
    let anchors: String = r.get(7)?;
    let status: String = r.get(8)?;
    Ok(QuestionRow {
        id: r.get(0)?,
        repo_id: r.get(1)?,
        brief_id: r.get(2)?,
        group_id: r.get(3)?,
        origin_base: oid_column(r, 4)?,
        origin_head: oid_column(r, 5)?,
        text: r.get(6)?,
        anchors: serde_json::from_str(&anchors).map_err(json_column(7))?,
        open: status == "open",
        asked_at: r.get(9)?,
        resolution_note: r.get(10)?,
        resolved_at: r.get(11)?,
    })
}

fn advance_columns(advance: &Advance) -> (&'static str, Option<&str>, Option<&str>) {
    match advance {
        Advance::Eligible {
            expected,
            rebaseline,
        } => (
            if *rebaseline {
                "rebaseline"
            } else {
                "eligible"
            },
            expected.as_ref().map(Oid::as_str),
            None,
        ),
        Advance::Blocked { reason } => ("blocked", None, Some(reason.as_str())),
    }
}

pub fn mode_name(mode: BriefMode) -> &'static str {
    match mode {
        BriefMode::Factual => "factual",
        BriefMode::Draft => "draft",
    }
}

pub fn coverage_name(coverage: Coverage) -> &'static str {
    match coverage {
        Coverage::Complete => "complete",
        Coverage::Partial => "partial",
    }
}

fn oid_column(r: &rusqlite::Row<'_>, i: usize) -> rusqlite::Result<Oid> {
    let text: String = r.get(i)?;
    Oid::parse(&text).ok_or_else(|| bad_column(i, format!("not a commit id: {text:?}")))
}

fn opt_oid_column(r: &rusqlite::Row<'_>, i: usize) -> rusqlite::Result<Option<Oid>> {
    let text: Option<String> = r.get(i)?;
    text.map(|t| Oid::parse(&t).ok_or_else(|| bad_column(i, format!("not a commit id: {t:?}"))))
        .transpose()
}

fn json_column(i: usize) -> impl Fn(serde_json::Error) -> rusqlite::Error {
    move |e| bad_column(i, e.to_string())
}

fn bad_column(i: usize, msg: String) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        i,
        rusqlite::types::Type::Text,
        Box::<dyn std::error::Error + Send + Sync>::from(msg),
    )
}

fn db(e: rusqlite::Error) -> Error {
    Error::runtime(format!("hatt state error: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_labels() {
        assert_eq!(parse_label("b12", 'b', "brief").unwrap(), 12);
        assert_eq!(parse_label("7", 'q', "question").unwrap(), 7);
        for bad in ["b", "b0", "b-1", "x3", "b+3", "q1"] {
            assert!(parse_label(bad, 'b', "brief").is_err(), "{bad}");
        }
    }

    #[test]
    fn refuses_foreign_and_newer_databases() {
        let dir = tempfile::tempdir().unwrap();
        let conn = Connection::open(dir.path().join(DB_FILE)).unwrap();
        conn.execute_batch("CREATE TABLE other (x INTEGER);")
            .unwrap();
        drop(conn);
        assert!(matches!(Store::open(dir.path()), Err(Error::Runtime(_))));

        let dir = tempfile::tempdir().unwrap();
        drop(Store::open(dir.path()).unwrap());
        let conn = Connection::open(dir.path().join(DB_FILE)).unwrap();
        conn.pragma_update(None, "user_version", 99).unwrap();
        drop(conn);
        let err = Store::open(dir.path()).err().unwrap();
        assert!(err.message().contains("newer"), "{err}");
    }

    #[test]
    fn refuses_garbage_without_resetting_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DB_FILE);
        std::fs::write(&path, b"this is not sqlite, it is a note to self").unwrap();
        assert!(matches!(Store::open(dir.path()), Err(Error::Runtime(_))));
        assert_eq!(
            std::fs::read(&path).unwrap(),
            b"this is not sqlite, it is a note to self"
        );
    }

    #[test]
    fn open_existing_does_not_create() {
        let dir = tempfile::tempdir().unwrap();
        assert!(Store::open_existing(dir.path()).unwrap().is_none());
        assert!(!dir.path().join(DB_FILE).exists());
    }
}
