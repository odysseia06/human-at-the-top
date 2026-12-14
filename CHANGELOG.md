# Changelog

## Unreleased

### Desktop app

- Manage requests across local Git projects from a shared board. The queue stays active when the window closes to the system tray.
- Assign implementation and review to Claude Code, Codex or a custom agent. Set project-specific file permissions, tool access and usage limits.
- Choose searchable excerpts for long tool replies or ranked search across replies and scoped files. Each agent gets a private session, and the run log reports lookups, indexed content and bytes.
- Choose focused replies to highlight task matches and batch permitted commands. A separate permission lets agents run offline JavaScript on one file or saved result. It defaults to Deny.
- Save decisions and discoveries in an optional session journal. Implementers can pass notes to a repair or the next slice after a merge. Independent reviews stay isolated.
- Inspect model choices and subscription usage. Refreshing the model list leaves approved runs unchanged.
- Discover existing tests from the project sidebar. Inspect assertions and implementation links, run a selected test in isolation, try a reviewed source change and replay saved results across commits.

### Review and merge

- Run a project check and two independent reviews on the same commit. Approve a local fast-forward merge after inspecting the patch.
- Add private notes to plans and diffs, compare versions and choose which comments to include in a revision.
- Retry an interrupted independent review once when the commit and supporting evidence still match.

### After a merge

- Inspect the original request, checks, review rounds and decisions from Catch Up. Record questions against committed lines and resume from a reading checkpoint.
- Record manual playtest results and turn a failure into a follow-up request without losing earlier observations.
