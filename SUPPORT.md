# Getting help with HATT

Start with the [user guide](docs/guide.md) or [search existing issues](https://github.com/odysseia06/human-at-the-top/issues). If the problem involves unintended access, disclosure or an unauthorized action, follow the [security reporting instructions](SECURITY.md) before sharing details.

## Common problems

| Symptom | What to check |
| --- | --- |
| The desktop still shows an older build | Closing the window leaves HATT in the tray. When work is idle, choose **Quit HATT**, then follow [Setup and updates](docs/guide.md#setup-and-updates). |
| The workspace is already open | The desktop and the development server lock the same data directory. Return to the running instance or close it when idle. Leave the lock database intact. |
| A request is waiting | Check **Decisions** for a pending permission or review. Check the [project queue](docs/guide.md#project-queues) for a pause or an earlier request awaiting merge. |
| An agent cannot start | Run **Agents → Run controls → Test sandbox**. Check [the provider connection](docs/guide.md#claude-code-and-codex-sessions) and the executable on your PATH. |
| A check timed out, was stopped or could not run | The patch has no check result. See [Project checks](docs/guide.md#project-checks) for the cause and next step. |
| HATT stopped unexpectedly | Restart it, then read the [app log](docs/guide.md#app-log-and-inspection). |
| The merge is blocked | Review the check and both verdicts for the exact commit. Compare the target branch and working tree with the [merge requirements](docs/guide.md#merge-locally). |
| The second review stopped | See [Interrupted reviews](docs/guide.md#interrupted-reviews) before starting over. A completed objection needs a decision or a revision. |

## Open a public issue

Choose a [report form](https://github.com/odysseia06/human-at-the-top/issues/new/choose). Include the smallest steps that reproduce the issue, the expected and observed results, your OS and the HATT build or commit. For a source checkout, `git rev-parse --short HEAD` identifies the revision.

When available, **Inspect diagnostic** shows a short report. Read it before sharing any excerpt. Automatic redaction can miss private details. Remove account names, paths, URLs, source, prompts and credentials. Never attach the workspace directory, a database, a full run log or the app log files.

For a feature request, describe the task, what gets in the way and what a successful outcome would look like. A concrete example from a disposable project is useful.
