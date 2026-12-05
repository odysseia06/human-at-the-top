//! Renders a brief as one self-contained, offline HTML file.
//!
//! Every piece of text that did not come from this file's own string literals
//! (paths, commit subjects, author names, source lines, question text, IDs)
//! goes through [`escape`]. The page has no scripts, loads nothing remote,
//! and only links to anchors inside itself; a Content-Security-Policy meta tag
//! enforces that in browsers that honour it.

use std::fmt::{self, Write};

use crate::brief::{Advance, Brief, BriefMode, Coverage, Group, GroupAnchor, GroupOrigin};
use crate::draft::{AnchorKind, DraftClaims};
use crate::git_reader::{FileChange, FileContent, Hunk, LineKind, Oid, OmitReason};

/// A question still open for this checkout, as shown in a brief.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenQuestion {
    pub id: String,
    pub text: String,
    /// Brief and group the question was asked on.
    pub brief_id: String,
    pub group_id: String,
    /// Head commit of that brief.
    pub head: Oid,
    pub asked_at: String,
    pub anchors: Vec<QuestionAnchor>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuestionAnchor {
    /// Human-readable location, e.g. `head src/export.rs:12-19 @ <id>`.
    pub label: String,
    /// The referenced commit and path still exist in the checkout.
    pub available: bool,
}

pub struct RenderInput<'a> {
    pub brief: &'a Brief,
    /// `None` before the brief is registered.
    pub brief_id: Option<&'a str>,
    /// UTC timestamp, RFC 3339.
    pub generated_at: &'a str,
    pub questions: &'a [OpenQuestion],
    /// Whether marking this brief fully understood can move the checkpoint.
    pub advance: &'a Advance,
    /// The checkout's checkpoint when the brief was generated.
    pub checkpoint: Option<&'a Oid>,
}

/// Escapes text for HTML element content and quoted attribute values.
/// Control characters become visible symbols and invisible bidirectional or
/// zero-width characters become `[U+XXXX]`, so source cannot hide or reorder
/// what the reader sees.
pub fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    escape_into(&mut out, text).expect("writing to a String cannot fail");
    out
}

fn escape_into(out: &mut impl Write, text: &str) -> fmt::Result {
    for ch in text.chars() {
        match ch {
            '&' => out.write_str("&amp;")?,
            '<' => out.write_str("&lt;")?,
            '>' => out.write_str("&gt;")?,
            '"' => out.write_str("&quot;")?,
            '\'' => out.write_str("&#39;")?,
            '\t' | '\n' => out.write_char(ch)?,
            c if (c as u32) < 0x20 => {
                out.write_char(char::from_u32(0x2400 + c as u32).unwrap_or('\u{FFFD}'))?
            }
            '\u{7F}' => out.write_char('\u{2421}')?,
            c if is_hidden(c) => write!(out, "[U+{:04X}]", c as u32)?,
            c => out.write_char(c)?,
        }
    }
    Ok(())
}

/// Characters that are invisible or reorder text when displayed.
fn is_hidden(c: char) -> bool {
    matches!(c,
        '\u{80}'..='\u{9F}'
        | '\u{061C}'
        | '\u{200B}'..='\u{200F}'
        | '\u{2028}'..='\u{202E}'
        | '\u{2060}'..='\u{2069}'
        | '\u{FEFF}'
    )
}

/// Display adapter that escapes on the way out.
struct E<'a>(&'a str);

impl fmt::Display for E<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        escape_into(f, self.0)
    }
}

pub fn render(input: &RenderInput<'_>) -> String {
    let mut out = String::with_capacity(64 * 1024);
    Page {
        input,
        out: &mut out,
    }
    .write()
    .expect("writing to a String cannot fail");
    out
}

struct Page<'a, 'o> {
    input: &'a RenderInput<'a>,
    out: &'o mut String,
}

impl Page<'_, '_> {
    fn write(&mut self) -> fmt::Result {
        let brief = self.input.brief;
        let repo_name = brief
            .checkout
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| brief.checkout.display().to_string());
        write!(
            self.out,
            "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n\
             <meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; \
             style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">\n\
             <meta name=\"referrer\" content=\"no-referrer\">\n\
             <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
             <title>Catch Up · {} · {}..{}</title>\n<style>{STYLE}</style>\n</head>\n<body>\n",
            E(&repo_name),
            brief.range.base.short(),
            brief.range.head.short(),
        )?;
        self.header(&repo_name)?;
        self.questions()?;
        if !brief.is_empty() {
            self.index()?;
            self.commits()?;
            for (i, group) in brief.groups.iter().enumerate() {
                self.group(i, group)?;
            }
            self.omitted()?;
        }
        write!(
            self.out,
            "<footer>Generated by hatt {} at {}. This file is a snapshot: it loads nothing \
             from the network and does not change when questions or marks change later; \
             run catch-up again for a current view.</footer>\n</body>\n</html>\n",
            env!("CARGO_PKG_VERSION"),
            E(self.input.generated_at),
        )
    }

    fn header(&mut self, repo_name: &str) -> fmt::Result {
        let brief = self.input.brief;
        let (mode_class, mode_label) = match brief.mode {
            BriefMode::Factual => ("factual", "Factual brief"),
            BriefMode::Draft => ("draft", "Brief with draft groups"),
        };
        write!(
            self.out,
            "<header>\n<h1>Catch Up · {}</h1>\n<p class=\"mode {mode_class}\">{mode_label}</p>\n<dl class=\"facts\">\n",
            E(repo_name)
        )?;
        let id = self.input.brief_id.unwrap_or("not registered");
        self.fact("Brief", id)?;
        self.fact("Checkout", &brief.checkout.display().to_string())?;
        self.fact("Base", brief.range.base.as_str())?;
        self.fact("Head", brief.range.head.as_str())?;
        self.fact("Generated", self.input.generated_at)?;
        let checkpoint = self
            .input
            .checkpoint
            .map(|c| c.to_string())
            .unwrap_or_else(|| "none yet".into());
        self.fact("Checkpoint", &checkpoint)?;
        if !brief.is_empty() {
            let more = if brief.commits_truncated { "+" } else { "" };
            self.fact("Commits", &format!("{}{more}", brief.commits.len()))?;
            self.fact(
                "Changed paths",
                &format!(
                    "{} ({} shown, {} omitted)",
                    brief.total_paths,
                    brief.total_paths - brief.omitted.len(),
                    brief.omitted.len()
                ),
            )?;
            let coverage = match brief.coverage() {
                Coverage::Complete => "Complete",
                Coverage::Partial => "Partial",
            };
            self.fact("Coverage", coverage)?;
        }
        self.out.push_str("</dl>\n<ul class=\"notices\">\n");

        self.notice(
            "",
            "<strong>Committed changes only.</strong> The working tree, staged changes and \
             untracked files were ignored.",
        )?;
        if brief.is_empty() {
            self.notice(
                "empty",
                "<strong>No committed changes.</strong> Base and head are the same commit. \
                 Open questions are listed below.",
            )?;
        }
        match brief.mode {
            BriefMode::Factual => self.notice(
                "",
                "<strong>Factual:</strong> built from Git alone. It shows what changed, not \
                 why, and makes no claim about intent or behavior.",
            )?,
            BriefMode::Draft => self.notice(
                "draft",
                "<strong>Includes draft groups</strong> imported from a file a person or an \
                 assistant wrote. Each draft claim is labelled human-supplied, inferred or \
                 unknown. hatt verified where each anchor points, not what the draft says \
                 about it. Paths no draft group covers are listed as factual groups.",
            )?,
        }
        self.notice(
            "",
            "<strong>No tests were run.</strong> A test shown here was read, not run.",
        )?;
        let advance = match self.input.advance {
            Advance::Eligible { expected: None, .. } => {
                "This checkout has no checkpoint yet. Marking every group understood sets \
                  it to this brief&#39;s head."
                    .to_owned()
            }
            Advance::Eligible {
                expected: Some(old),
                rebaseline: true,
            } => format!(
                "<strong>New baseline.</strong> The checkpoint <code>{}</code> is not in \
                 head&#39;s history (it was rewritten or diverged), and you chose this base \
                 instead. Marking every group understood moves the checkpoint to head.",
                old.short()
            ),
            Advance::Eligible { .. } => "This brief starts at the checkpoint. Marking every \
                 group understood moves the checkpoint to head."
                .to_owned(),
            Advance::Blocked { reason } => format!(
                "<strong>This brief cannot move the checkpoint:</strong> {}.",
                E(reason)
            ),
        };
        self.notice(
            "",
            &format!("{advance} Understood is not approval to merge."),
        )?;
        if brief.coverage() == Coverage::Partial {
            let limits = &brief.limits;
            let text = format!(
                "<strong>Partial coverage:</strong> {} of {} changed paths were not read \
                 (limits: {} paths or {} KiB of patch text). They are listed under \
                 <a href=\"#omitted\">Omitted paths</a>. A partial brief cannot move the \
                 checkpoint.",
                brief.omitted.len(),
                brief.total_paths,
                limits.max_paths,
                limits.max_patch_bytes / 1024
            );
            self.notice("warn", &text)?;
        }
        if brief.commits_truncated {
            let text = format!(
                "Only the newest {} commits are listed. The file changes below still cover \
                 the whole range.",
                brief.commits.len()
            );
            self.notice("", &text)?;
        }
        let limited = brief
            .groups
            .iter()
            .filter(|g| g.has_unrendered_content())
            .count();
        if limited > 0 {
            let text = format!(
                "<strong>{limited} group(s) contain content that could not be shown</strong> \
                 (binary, submodule or undecodable). Marking one understood requires \
                 <code>--accept-limits</code>."
            );
            self.notice("warn", &text)?;
        }
        self.out.push_str("</ul>\n</header>\n");
        Ok(())
    }

    fn fact(&mut self, label: &str, value: &str) -> fmt::Result {
        writeln!(
            self.out,
            "<dt>{}</dt><dd><code>{}</code></dd>",
            E(label),
            E(value)
        )
    }

    /// `html` must be markup written in this file, never outside text.
    fn notice(&mut self, class: &str, html: &str) -> fmt::Result {
        writeln!(self.out, "<li class=\"{class}\">{html}</li>")
    }

    fn questions(&mut self) -> fmt::Result {
        let questions = self.input.questions;
        write!(
            self.out,
            "<section id=\"questions\">\n<h2>Open questions ({})</h2>\n",
            questions.len()
        )?;
        if questions.is_empty() {
            self.out
                .push_str("<p class=\"muted\">No open questions for this checkout.</p>\n");
        } else {
            self.out.push_str("<ol class=\"questions\">\n");
            for q in questions {
                write!(
                    self.out,
                    "<li><p class=\"qtext\">{}</p>\n<p class=\"meta\"><code>{}</code> · asked \
                     {} on brief <code>{}</code>, group <code>{}</code>, head <code>{}</code></p>\n",
                    E(&q.text),
                    E(&q.id),
                    E(&q.asked_at),
                    E(&q.brief_id),
                    E(&q.group_id),
                    q.head,
                )?;
                if !q.anchors.is_empty() {
                    self.out.push_str("<ul class=\"qanchors\">");
                    for anchor in &q.anchors {
                        let status = if anchor.available {
                            ""
                        } else {
                            " <span class=\"badge warn\">unavailable</span>"
                        };
                        write!(
                            self.out,
                            "<li><code>{}</code>{status}</li>",
                            E(&anchor.label)
                        )?;
                    }
                    self.out.push_str("</ul>\n");
                }
                writeln!(
                    self.out,
                    "<p class=\"cmd\">Resolve: <code>hatt question resolve --id {} --note \"…\"</code></p></li>",
                    E(&q.id)
                )?;
            }
            self.out.push_str("</ol>\n");
        }
        self.out.push_str("</section>\n");
        Ok(())
    }

    fn index(&mut self) -> fmt::Result {
        let groups = &self.input.brief.groups;
        write!(
            self.out,
            "<nav id=\"index\">\n<h2>Groups ({})</h2>\n",
            groups.len()
        )?;
        if groups.is_empty() {
            self.out
                .push_str("<p class=\"muted\">No changed paths could be read.</p>\n</nav>\n");
            return Ok(());
        }
        self.out.push_str(
            "<table class=\"index\">\n<thead><tr><th>Group</th><th>What</th><th>Paths</th>\
             <th class=\"num\">+</th><th class=\"num\">−</th></tr></thead>\n<tbody>\n",
        );
        for (i, group) in groups.iter().enumerate() {
            let (added, removed) = line_totals(group);
            let mut badge = String::new();
            if let GroupOrigin::Draft { claims } = &group.origin {
                write!(
                    badge,
                    " <span class=\"badge claim\">draft · {}</span>",
                    claims.certainty.label()
                )?;
            }
            if group.has_unrendered_content() {
                badge.push_str(" <span class=\"badge warn\">content not shown</span>");
            }
            let paths: Vec<String> = group
                .changes
                .iter()
                .map(|c| format!("{} {}", c.kind.letter(), path_label(c)))
                .collect();
            writeln!(
                self.out,
                "<tr><td><a href=\"#{}\"><code>{}</code></a></td><td>{}{badge}</td>\
                 <td><code>{}</code></td><td class=\"num add\">{}</td><td class=\"num del\">{}</td></tr>",
                html_id(i),
                E(&group.id),
                E(&group.title),
                E(&paths.join("\n")),
                added,
                removed,
            )?;
        }
        self.out.push_str("</tbody>\n</table>\n</nav>\n");
        Ok(())
    }

    fn commits(&mut self) -> fmt::Result {
        let brief = self.input.brief;
        write!(
            self.out,
            "<section id=\"commits\">\n<h2>Commits in <code>{}..{}</code></h2>\n\
             <table class=\"commits\">\n<tbody>\n",
            brief.range.base.short(),
            brief.range.head.short()
        )?;
        for c in &brief.commits {
            writeln!(
                self.out,
                "<tr><td><code>{}</code></td><td>{}</td><td>{}</td><td>{}</td></tr>",
                c.id,
                E(&c.date),
                E(&c.author),
                E(&c.subject)
            )?;
        }
        self.out.push_str("</tbody>\n</table>\n</section>\n");
        Ok(())
    }

    fn group(&mut self, index: usize, group: &Group) -> fmt::Result {
        write!(
            self.out,
            "<section class=\"group\" id=\"{}\">\n<h2><code class=\"gid\">{}</code> {}</h2>\n",
            html_id(index),
            E(&group.id),
            E(&group.title)
        )?;
        match &group.origin {
            GroupOrigin::Factual => self.out.push_str(
                "<p class=\"origin\">Factual group: one changed path, described from Git only.</p>\n",
            ),
            GroupOrigin::Draft { claims } => self.claims(claims)?,
        }
        if !group.anchors.is_empty() {
            self.walkthrough(index, &group.anchors)?;
            self.out
                .push_str("<h3 class=\"part\">Changed paths in this group</h3>\n");
        }
        for change in &group.changes {
            self.change(change)?;
        }
        let accept = if group.has_unrendered_content() {
            " --accept-limits"
        } else {
            ""
        };
        let brief_id = self.input.brief_id.unwrap_or("ID");
        write!(
            self.out,
            "<p class=\"cmd\">Mark understood: <code>hatt mark --brief {} --group {} --understood{accept}</code>\
             <br>Ask: <code>hatt question add --brief {} --group {} --text \"…\"</code></p>\n\
             <p class=\"top\"><a href=\"#index\">Back to groups</a></p>\n</section>\n",
            E(brief_id),
            E(&group.id),
            E(brief_id),
            E(&group.id),
        )
    }

    fn claims(&mut self, claims: &DraftClaims) -> fmt::Result {
        let label = claims.certainty.label();
        write!(
            self.out,
            "<p class=\"claim-label\"><span class=\"badge claim\">Draft claim · {label}</span></p>\n\
             <p class=\"origin\">From an imported draft, not from hatt. hatt checked that every \
             anchor exists at its commit and that a code anchor touches the change. It did not \
             check this description.</p>\n"
        )?;
        if claims.before.is_some() || claims.after.is_some() {
            self.out.push_str("<dl class=\"claims\">\n");
            if let Some(before) = &claims.before {
                writeln!(self.out, "<dt>Before</dt><dd>{}</dd>", E(before))?;
            }
            if let Some(after) = &claims.after {
                writeln!(self.out, "<dt>After</dt><dd>{}</dd>", E(after))?;
            }
            self.out.push_str("</dl>\n");
        }
        if let Some(r) = &claims.rationale {
            let source = match r.source.as_deref().map(str::trim) {
                Some(source) if !source.is_empty() => format!(
                    "Source (as written in the draft, not checked): <code>{}</code>",
                    E(source)
                ),
                _ => "Source: unknown".to_owned(),
            };
            write!(
                self.out,
                "<div class=\"rationale\"><p><strong>Why</strong> <span class=\"badge claim\">{}</span></p>\n\
                 <p>{}</p>\n<p class=\"meta\">{source}</p></div>\n",
                r.certainty.label(),
                E(&r.text)
            )?;
        }
        Ok(())
    }

    fn walkthrough(&mut self, index: usize, anchors: &[GroupAnchor]) -> fmt::Result {
        let group_html = html_id(index);
        self.out
            .push_str("<h3 class=\"part\">Walkthrough</h3>\n<ol class=\"walk\">\n");
        for (j, a) in anchors.iter().enumerate() {
            writeln!(
                self.out,
                "<li><a href=\"#{group_html}-a{}\">{} · <code>{} {}:{}-{}</code></a></li>",
                j + 1,
                anchor_kind_label(a.kind),
                a.side.name(),
                E(&a.path),
                a.start_line,
                a.end_line
            )?;
        }
        self.out.push_str("</ol>\n");
        for (j, a) in anchors.iter().enumerate() {
            let place = if a.touches_change {
                "<span class=\"badge\">in the change</span>"
            } else {
                "<span class=\"badge\">outside the changed lines</span>"
            };
            let kind = match a.kind {
                AnchorKind::Code => "<span class=\"badge\">code</span>",
                AnchorKind::Test => "<span class=\"badge test\">test · read, not run</span>",
            };
            write!(
                self.out,
                "<div class=\"hunk anchor\" id=\"{group_html}-a{}\">\n<p class=\"hunk-head\">{kind} {place} \
                 <code>{} {}:{}-{} @ {}</code></p>\n<table class=\"code\">\n<colgroup><col class=\"ln\">\
                 <col></colgroup>\n<tbody>\n",
                j + 1,
                a.side.name(),
                E(&a.path),
                a.start_line,
                a.end_line,
                a.commit
            )?;
            for (k, line) in a.snippet.iter().enumerate() {
                writeln!(
                    self.out,
                    "<tr><td class=\"ln\">{}</td><td class=\"src\">{}</td></tr>",
                    a.start_line as usize + k,
                    E(line)
                )?;
            }
            let shown = a.snippet.len() as u32;
            let wanted = a.end_line - a.start_line + 1;
            if shown < wanted {
                writeln!(
                    self.out,
                    "<tr class=\"note\"><td></td><td class=\"src\">(lines {}-{} not shown here; \
                     open {} at that commit)</td></tr>",
                    a.start_line + shown,
                    a.end_line,
                    E(&a.path)
                )?;
            }
            self.out.push_str("</tbody>\n</table>\n</div>\n");
        }
        Ok(())
    }

    fn change(&mut self, change: &FileChange) -> fmt::Result {
        let range = &self.input.brief.range;
        write!(
            self.out,
            "<div class=\"change\">\n<h3><span class=\"kind\">{}</span> <code>{}</code></h3>\n<dl class=\"sides\">\n",
            change.kind.letter(),
            E(&path_label(change)),
        )?;
        if let Some(base) = &change.base {
            writeln!(
                self.out,
                "<dt>base</dt><dd><code>{}</code> mode {} at <code>{}</code></dd>",
                E(&base.path),
                E(&base.mode),
                range.base
            )?;
        }
        if let Some(head) = &change.head {
            writeln!(
                self.out,
                "<dt>head</dt><dd><code>{}</code> mode {} at <code>{}</code></dd>",
                E(&head.path),
                E(&head.mode),
                range.head
            )?;
        }
        if let Some(similarity) = change.similarity {
            writeln!(self.out, "<dt>similarity</dt><dd>{similarity}%</dd>")?;
        }
        self.out.push_str("</dl>\n");

        match &change.content {
            FileContent::Text { hunks } if hunks.is_empty() => self.out.push_str(
                "<p class=\"muted\">No content change: only the mode or the path changed.</p>\n",
            ),
            FileContent::Text { hunks } => {
                for hunk in hunks {
                    self.hunk(change, hunk)?;
                }
            }
            FileContent::Binary {
                base_size,
                head_size,
            } => {
                let text = format!(
                    "Binary file: content not shown. Size {} → {} bytes.",
                    size_label(*base_size),
                    size_label(*head_size)
                );
                self.limit(&text)?;
            }
            FileContent::Submodule {
                base_commit,
                head_commit,
            } => {
                let label = |c: &Option<Oid>| {
                    c.as_ref()
                        .map(|c| c.to_string())
                        .unwrap_or_else(|| "none".into())
                };
                let text = format!(
                    "Submodule: only the referenced commits are shown, not their content. {} → {}.",
                    label(base_commit),
                    label(head_commit)
                );
                self.limit(&text)?;
            }
            FileContent::Symlink {
                base_target,
                head_target,
            } => {
                let label = |t: &Option<String>| t.clone().unwrap_or_else(|| "none".into());
                writeln!(
                    self.out,
                    "<p class=\"meta\">Symbolic link, not followed. Target <code>{}</code> → <code>{}</code>.</p>",
                    E(&label(base_target)),
                    E(&label(head_target))
                )?;
            }
            FileContent::Undecodable => {
                self.limit("Content is not valid UTF-8 and is not shown.")?;
            }
            FileContent::Unsupported { reason } => {
                self.limit(&format!("Content not shown: {reason}."))?;
            }
            FileContent::Omitted { reason } => {
                self.limit(&format!("Not read: {}.", omit_label(*reason)))?;
            }
        }
        self.out.push_str("</div>\n");
        Ok(())
    }

    fn limit(&mut self, text: &str) -> fmt::Result {
        writeln!(self.out, "<p class=\"limit\">{}</p>", E(text))
    }

    fn hunk(&mut self, change: &FileChange, hunk: &Hunk) -> fmt::Result {
        let mut location = Vec::new();
        if let (Some(base), Some((start, end))) = (&change.base, hunk.base_span()) {
            location.push(format!("base {}:{start}-{end}", base.path));
        }
        if let (Some(head), Some((start, end))) = (&change.head, hunk.head_span()) {
            location.push(format!("head {}:{start}-{end}", head.path));
        }
        write!(
            self.out,
            "<div class=\"hunk\">\n<p class=\"hunk-head\"><code>{}</code>",
            E(&location.join("  →  "))
        )?;
        if !hunk.section.is_empty() {
            write!(
                self.out,
                " <span class=\"section\">{}</span>",
                E(&hunk.section)
            )?;
        }
        self.out.push_str(
            "</p>\n<table class=\"code\">\n<colgroup><col class=\"ln\"><col class=\"ln\">\
             <col class=\"mk\"><col></colgroup>\n<tbody>\n",
        );
        for line in &hunk.lines {
            let (class, marker) = match line.kind {
                LineKind::Context => ("ctx", " "),
                LineKind::Added => ("add", "+"),
                LineKind::Removed => ("del", "−"),
            };
            let number = |n: Option<u32>| n.map(|n| n.to_string()).unwrap_or_default();
            writeln!(
                self.out,
                "<tr class=\"{class}\"><td class=\"ln\">{}</td><td class=\"ln\">{}</td>\
                 <td class=\"mk\">{marker}</td><td class=\"src\">{}</td></tr>",
                number(line.base_line),
                number(line.head_line),
                E(&line.text),
            )?;
            if line.missing_newline {
                self.out.push_str(
                    "<tr class=\"note\"><td></td><td></td><td></td>\
                     <td class=\"src\">(no newline at end of file)</td></tr>\n",
                );
            }
        }
        self.out.push_str("</tbody>\n</table>\n</div>\n");
        Ok(())
    }

    fn omitted(&mut self) -> fmt::Result {
        let omitted = &self.input.brief.omitted;
        if omitted.is_empty() {
            return Ok(());
        }
        write!(
            self.out,
            "<section id=\"omitted\">\n<h2>Omitted paths ({})</h2>\n\
             <p>These paths changed but were not read, so they are not in any group and this \
             brief cannot move the checkpoint. Inspect them with your own tools, or catch up \
             over a smaller range.</p>\n<ul>\n",
            omitted.len()
        )?;
        for change in omitted {
            let reason = match change.content {
                FileContent::Omitted { reason } => omit_label(reason),
                _ => "not read",
            };
            writeln!(
                self.out,
                "<li><span class=\"kind\">{}</span> <code>{}</code> <span class=\"muted\">{}</span></li>",
                change.kind.letter(),
                E(&path_label(change)),
                E(reason)
            )?;
        }
        self.out.push_str("</ul>\n</section>\n");
        Ok(())
    }
}

/// HTML IDs are generated from positions, never from names in the input.
fn html_id(index: usize) -> String {
    format!("g{}", index + 1)
}

fn path_label(change: &FileChange) -> String {
    match (&change.base, &change.head) {
        (Some(base), Some(head)) if base.path != head.path => {
            format!("{} → {}", base.path, head.path)
        }
        _ => change.display_path().to_owned(),
    }
}

fn line_totals(group: &Group) -> (String, String) {
    let sum = |f: fn(&FileChange) -> Option<u64>| -> String {
        let counts: Option<u64> = group.changes.iter().map(f).sum();
        counts.map(|n| n.to_string()).unwrap_or_else(|| "–".into())
    };
    (sum(|c| c.added_lines), sum(|c| c.removed_lines))
}

fn anchor_kind_label(kind: AnchorKind) -> &'static str {
    match kind {
        AnchorKind::Code => "code",
        AnchorKind::Test => "test (read, not run)",
    }
}

fn size_label(size: Option<u64>) -> String {
    size.map(|s| s.to_string()).unwrap_or_else(|| "none".into())
}

fn omit_label(reason: OmitReason) -> &'static str {
    match reason {
        OmitReason::PathLimit => "over the changed-path limit",
        OmitReason::PatchBudget => "over the patch-size limit",
    }
}

const STYLE: &str = r#"
:root { color-scheme: light dark; --fg:#1f2328; --muted:#59636e; --bg:#fff; --panel:#f6f8fa;
  --line:#d1d9e0; --add:#dafbe1; --del:#ffebe9; --warn:#fff8c5; --warnline:#d4a72c; --accent:#0969da;
  --claim:#fbefff; --claimline:#8250df; }
@media (prefers-color-scheme: dark) { :root { --fg:#e6edf3; --muted:#9198a1; --bg:#0d1117;
  --panel:#151b23; --line:#3d444d; --add:#12361f; --del:#3c1618; --warn:#3b2e0a; --warnline:#9e6a03; --accent:#4493f8;
  --claim:#2a1d3d; --claimline:#ab7df8; } }
* { box-sizing: border-box; }
body { margin: 0 auto; max-width: 1100px; padding: 24px; font: 15px/1.5 system-ui, sans-serif;
  color: var(--fg); background: var(--bg); }
h1 { font-size: 1.6em; margin: 0 0 4px; } h2 { font-size: 1.25em; margin: 0 0 12px; }
h3 { font-size: 1em; margin: 16px 0 6px; }
code, .src { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; }
a { color: var(--accent); }
section, nav, header { margin: 0 0 28px; }
.mode { display: inline-block; margin: 0 0 12px; padding: 2px 10px; border-radius: 999px;
  border: 1px solid var(--line); font-weight: 600; font-size: 13px; }
.facts { display: grid; grid-template-columns: max-content 1fr; gap: 2px 16px; margin: 0 0 12px; }
.facts dt { color: var(--muted); } .facts dd { margin: 0; overflow-wrap: anywhere; }
.notices { list-style: none; padding: 0; margin: 0; }
.notices li { padding: 6px 10px; margin: 0 0 6px; border-left: 3px solid var(--line); background: var(--panel); }
.notices li.warn, .limit { border-left: 3px solid var(--warnline); background: var(--warn); }
.notices li.empty { border-left-color: var(--accent); }
.limit { padding: 6px 10px; margin: 6px 0; }
.muted, .meta, .origin { color: var(--muted); }
table { border-collapse: collapse; width: 100%; }
.index td, .index th, .commits td { padding: 4px 8px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
.index td code { white-space: pre-wrap; }
.num { text-align: right; } .num.add { color: #1a7f37; } .num.del { color: #cf222e; }
.group { border-top: 2px solid var(--line); padding-top: 16px; }
.gid { padding: 1px 6px; border-radius: 4px; background: var(--panel); border: 1px solid var(--line); }
.kind { display: inline-block; min-width: 1.6em; text-align: center; font-weight: 700;
  border: 1px solid var(--line); border-radius: 4px; font-family: ui-monospace, monospace; }
.sides { display: grid; grid-template-columns: max-content 1fr; gap: 0 12px; margin: 0 0 8px; color: var(--muted); }
.sides dd { margin: 0; overflow-wrap: anywhere; }
.hunk { border: 1px solid var(--line); border-radius: 6px; margin: 8px 0; overflow-x: auto; }
.hunk-head { margin: 0; padding: 4px 8px; background: var(--panel); border-bottom: 1px solid var(--line); }
.section { color: var(--muted); font-family: ui-monospace, monospace; font-size: 13px; }
.code col.ln { width: 4.5em; } .code col.mk { width: 1.5em; }
.code td { padding: 0 6px; vertical-align: top; }
.code .ln { color: var(--muted); text-align: right; user-select: none; font-family: ui-monospace, monospace; font-size: 12px; }
.code .mk { user-select: none; font-family: ui-monospace, monospace; }
.code .src { white-space: pre-wrap; overflow-wrap: anywhere; }
.code tr.add { background: var(--add); } .code tr.del { background: var(--del); }
.code tr.note .src { color: var(--muted); font-style: italic; }
.badge { font-size: 12px; padding: 0 6px; border-radius: 999px; border: 1px solid var(--line); }
.badge.warn { background: var(--warn); border-color: var(--warnline); }
.badge.claim { background: var(--claim); border-color: var(--claimline); }
.badge.test { border-style: dashed; }
.notices li.draft { border-left-color: var(--claimline); }
.claim-label { margin: 0 0 4px; }
.claims { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 8px 0;
  padding: 8px 10px; border-left: 3px solid var(--claimline); background: var(--panel); }
.claims dt { font-weight: 600; } .claims dd { margin: 0; white-space: pre-wrap; }
.rationale { padding: 6px 10px; border-left: 3px solid var(--claimline); background: var(--panel); margin: 8px 0; }
.rationale p { margin: 2px 0; white-space: pre-wrap; }
.part { margin-top: 18px; }
.walk { margin: 4px 0 8px; }
.questions li { margin: 0 0 12px; } .qtext { margin: 0; font-weight: 600; white-space: pre-wrap; }
.qanchors { margin: 4px 0; } .meta { margin: 2px 0; }
.cmd { color: var(--muted); font-size: 13px; }
.top { font-size: 13px; }
footer { color: var(--muted); font-size: 13px; border-top: 1px solid var(--line); padding-top: 12px; }
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_markup_and_quotes() {
        assert_eq!(
            escape(r#"<a href="x" onclick='y'>&amp;</a>"#),
            "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;amp;&lt;/a&gt;"
        );
    }

    #[test]
    fn makes_control_and_bidi_characters_visible() {
        assert_eq!(escape("a\u{1b}[31mb"), "a\u{241b}[31mb");
        assert_eq!(escape("x\r"), "x\u{240d}");
        assert_eq!(escape("tab\there\n"), "tab\there\n");
        assert_eq!(escape("if admin\u{202E} {"), "if admin[U+202E] {");
        assert_eq!(escape("zero\u{200B}width"), "zero[U+200B]width");
        assert_eq!(escape("\u{7f}"), "\u{2421}");
    }

    #[test]
    fn leaves_ordinary_unicode_alone() {
        assert_eq!(escape("café → 日本"), "café → 日本");
    }
}
