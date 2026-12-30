# Changelog

## Unreleased

### Desktop app

- Preview the GitHub destination, outgoing history, addresses and touched paths for a reviewed commit. Copy a PR description with local test counts and check GitHub visibility, PR head and CI on demand.
- Compare two behaviors in **Board → Explore**, record a playtest question and choose which option to turn into an inbox request.
- Track a saved agent instruction version in **Learning → Workflow trials**. Check which shipped requests used it, inspect mixed assignments and see where session evidence is missing.
- Open **Catch Up → Return brief** to see your last recorded decision, changes and evidence since your checkpoint, and the oldest open question with its original references.
- Link an approved criterion to a named test, manual observation, playtest or remaining gap. See earlier evidence with its original commit in **Tests**, **Playtests**, **Review & merge** and **Catch Up**.
- See Node test counts and named results in a request’s **Tests**, **Review & merge** and the saved **Catch Up** check. Empty and all-skipped runs are flagged separately from unknown counts.
- Build and run the desktop app on Linux. Agents, checks and scripts use Codex's Linux sandbox. Go and Rust test runs need Docker there.
- Keep a rotating local log of starts, stage and check durations, errors and unexpected exits. Run `npm run --silent inspect` for a read-only JSON report on the app or one request.
- Run `npm start` to refresh the desktop package automatically when source files change or packaged files are missing.
- Manage requests across local Git projects from a shared board. The queue stays active when the window closes to the system tray.
- Assign implementation and review to Claude Code, Codex or a custom agent. Set project-specific file permissions, tool access and usage limits.
- Choose **Full tools** per agent type to give Claude Code and Codex their own shell, search and edit tools inside the session sandbox. HATT does not approve each command, edits still pass the import checks and every merge needs your approval. The default **Strict** mode keeps HATT's scoped tools. Full is unavailable on Windows until it is verified there.
- Give each Claude Code and Codex session a copy of the login without its refresh token. Commands in a session can read an access token that expires, or a Codex API key, but cannot renew the login. Codex sessions no longer reach `auth.openai.com`. An expired Claude Code sign-in stops the session before launch.
- Run the project's installed Rust and Node toolchains offline in the local sandbox for checks, the Codex shell and Full sessions.
- Leave untracked files that the project's ignore rules exclude, such as build output, out of the import.
- Choose searchable excerpts for long tool replies or ranked search across replies and scoped files. Each agent gets a private session, and the run log reports lookups, indexed content and bytes.
- Profiles default to focused replies with ranked search and batching of permitted commands. Offline data scripts require approval for each request by default.
- Keep decisions and discoveries for the current session by default. Implementers can opt into passing notes to a repair or the next slice after a merge. Independent reviews stay isolated.
- Inspect model choices and subscription usage. Refreshing the model list leaves approved runs unchanged.
- Discover existing tests from the project sidebar. Inspect assertions and implementation links, run a selected test in isolation, try a reviewed source change and replay saved results across commits.

### Review and merge

- Discard a late merge preview if you switch requests while the full patch is loading.
- Compare the latest patch with the commit you asked to revise in **Reviews → Since my revision**. See your original feedback, changes in other files and the check and verdicts for the current commit.
- Preview a weekly Markdown review in Learning and save counts and trial verdicts outside Git repositories. Existing notes stay untouched.
- Track one workflow trial in Learning. Compare earlier and new requests, mark repeated corrections and record a verdict without changing agent settings.
- Link owner revisions about the same requirement in Learning. Two distinct requests unlock a local instruction or regression check with links to the evidence.
- Preview and import selected Claude Code and Codex session logs in Learning. Compare input counts and usage coverage by source, link matching Codex turn and message IDs, and remove an imported source locally.
- Optionally label why you request a revision. Learning shows the last seven days of owner revisions and links to the affected requests.
- Run a project check and two independent reviews on the same commit. Approve a local fast-forward merge after inspecting the patch.
- See when a check timed out, was stopped by a signal or could not run. The run stops before the reviews and no repair is requested, because the patch has no result.
- Add private notes to plans and diffs, compare versions and choose which comments to include in a revision.
- Retry an interrupted independent review once when the commit and supporting evidence still match.

### After a merge

- Inspect the original request, checks, review rounds and decisions from Catch Up. Record questions against committed lines and resume from a reading checkpoint.
- Record manual playtest results and turn a failure into a follow-up request without losing earlier observations.
