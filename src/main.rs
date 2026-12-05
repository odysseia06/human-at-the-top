use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};

use hatt::Result;
use hatt::app::{self, Context};
use hatt::brief::Advance;
use hatt::store::{self, CheckpointChange};

/// Catch up on committed changes in a local Git checkout. Offline and read-only.
#[derive(Debug, Parser)]
#[command(name = "hatt", version)]
struct Cli {
    /// Directory for hatt's local state (default: the platform user-data directory).
    #[arg(long, global = true, value_name = "DIR")]
    state_dir: Option<PathBuf>,

    #[command(subcommand)]
    command: Cmd,
}

#[derive(Debug, Subcommand)]
enum Cmd {
    /// Generate a brief for the committed changes between two revisions.
    CatchUp {
        /// Any directory inside the Git checkout.
        #[arg(long, value_name = "PATH")]
        repo: PathBuf,
        /// Revision you last understood. Required until the checkout has a checkpoint.
        #[arg(long, value_name = "REV")]
        base: Option<String>,
        /// Revision to catch up to.
        #[arg(long, value_name = "REV")]
        head: String,
        /// Optional JSON draft with behavior groups and anchors.
        #[arg(long, value_name = "FILE")]
        draft: Option<PathBuf>,
        /// Also write the HTML brief here. Refuses to overwrite an existing file.
        #[arg(long, value_name = "FILE")]
        out: Option<PathBuf>,
    },
    /// Mark one group of a brief as understood.
    Mark {
        #[arg(long, value_name = "ID")]
        brief: String,
        #[arg(long, value_name = "ID")]
        group: String,
        #[arg(long, required = true)]
        understood: bool,
        /// Accept that part of this group could not be shown (binary, submodule, undecodable).
        #[arg(long)]
        accept_limits: bool,
    },
    /// Save or resolve a question.
    Question {
        #[command(subcommand)]
        action: QuestionCmd,
    },
    /// Show the checkpoint, latest brief, outstanding groups and open questions.
    Status {
        #[arg(long, value_name = "PATH")]
        repo: PathBuf,
    },
    /// Write schema-versioned JSON with marks and question history.
    Export {
        #[arg(long, value_name = "PATH")]
        repo: PathBuf,
        #[arg(long, value_name = "FILE")]
        out: PathBuf,
    },
}

#[derive(Debug, Subcommand)]
enum QuestionCmd {
    /// Save an open question on a group of a brief.
    Add {
        #[arg(long, value_name = "ID")]
        brief: String,
        #[arg(long, value_name = "ID")]
        group: String,
        #[arg(long, value_name = "TEXT")]
        text: String,
        /// Pin a specific spot: SIDE:PATH:START-END, e.g. head:src/export.rs:12-19.
        #[arg(long = "anchor", value_name = "ANCHOR")]
        anchors: Vec<String>,
    },
    /// Resolve an open question with a note.
    Resolve {
        #[arg(long, value_name = "ID")]
        id: String,
        #[arg(long, value_name = "TEXT")]
        note: String,
    },
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match run(cli) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("hatt: {err}");
            ExitCode::from(err.exit_code())
        }
    }
}

fn run(cli: Cli) -> Result<()> {
    let ctx = Context::new(cli.state_dir.as_deref())?;
    match cli.command {
        Cmd::CatchUp {
            repo,
            base,
            head,
            draft,
            out,
        } => {
            let report = app::catch_up(
                &ctx,
                &repo,
                base.as_deref(),
                &head,
                draft.as_deref(),
                out.as_deref(),
            )?;
            let b = &report.brief;
            println!("brief     {}", report.label);
            println!("html      {}", b.html_path.display());
            if let Some(out) = &report.out {
                println!("copy      {}", out.display());
            }
            println!("range     {}..{}", b.base, b.head);
            println!("mode      {}", store::mode_name(b.mode));
            if report.empty {
                println!("result    No committed changes.");
            } else {
                println!(
                    "coverage  {}: {} group(s), {} omitted path(s)",
                    store::coverage_name(b.coverage),
                    report.groups,
                    report.omitted
                );
            }
            println!("questions {} open", report.open_questions);
            match &b.advance {
                Advance::Eligible { .. } if !report.empty => println!(
                    "next      mark each group understood: hatt mark --brief {} --group ID --understood",
                    report.label
                ),
                Advance::Eligible { .. } => {}
                Advance::Blocked { reason } => {
                    println!("advance   this brief cannot move the checkpoint: {reason}")
                }
            }
            Ok(())
        }
        Cmd::Mark {
            brief,
            group,
            understood: _,
            accept_limits,
        } => {
            let (row, outcome) = app::mark(&ctx, &brief, &group, accept_limits)?;
            let label = store::brief_label(row.id);
            match &outcome.already_marked_at {
                Some(at) => println!("{group} on {label} was already marked understood at {at}"),
                None => println!(
                    "marked    {group} on {label} understood (head {})",
                    row.head.short()
                ),
            }
            println!(
                "progress  {}/{} group(s) of {label} understood",
                outcome.understood, outcome.total
            );
            match &outcome.checkpoint {
                CheckpointChange::Moved { from, to } => println!(
                    "checkpoint moved {} -> {to}",
                    from.as_ref()
                        .map(|f| f.short().to_owned())
                        .unwrap_or_else(|| "none".into())
                ),
                CheckpointChange::Unchanged { reason } => {
                    println!("checkpoint unchanged: {reason}")
                }
            }
            println!("Understood is not approval to merge.");
            Ok(())
        }
        Cmd::Question {
            action:
                QuestionCmd::Add {
                    brief,
                    group,
                    text,
                    anchors,
                },
        } => {
            let (id, pinned) = app::question_add(&ctx, &brief, &group, &text, &anchors)?;
            println!("question  {id} saved (open)");
            for anchor in pinned {
                println!("anchor    {anchor}");
            }
            Ok(())
        }
        Cmd::Question {
            action: QuestionCmd::Resolve { id, note },
        } => {
            let q = app::question_resolve(&ctx, &id, &note)?;
            println!(
                "question  {} resolved at {}",
                store::question_label(q.id),
                q.resolved_at.unwrap_or_default()
            );
            Ok(())
        }
        Cmd::Status { repo } => {
            print!("{}", app::status(&ctx, &repo)?);
            Ok(())
        }
        Cmd::Export { repo, out } => {
            let summary = app::export(&ctx, &repo, &out)?;
            println!("export    {}", out.display());
            println!(
                "contents  {} brief(s), {} question(s); no source text",
                summary.briefs, summary.questions
            );
            Ok(())
        }
    }
}
