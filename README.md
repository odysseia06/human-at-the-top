# Human at the Top

HATT is a desktop app for managing coding agents across local Git projects. One board shows what’s running, which decisions need your input and which changes are ready to merge.

You approve the plan and assign work to Claude Code, Codex or a custom agent. HATT keeps each change in a separate Git clone. Two agents review the same commit independently, and you decide whether to merge it.

**Availability** · The current development build runs on Windows 11 and Linux. Build it from source.

[Getting started](#getting-started) · [User guide](docs/guide.md) · [Data and permissions](#data-and-permissions)

## Features

<!-- feature-index:start -->

| Area | What you can do |
| --- | --- |
| [Projects and planning](docs/guide.md#projects-and-planning) | Track work across repositories, define acceptance criteria and approve plans. |
| [Agents and permissions](docs/guide.md#agents-and-permissions) | Choose providers and roles, restrict file and tool access and set spending limits. |
| [Project tests](docs/guide.md#project-tests) | Find existing tests, inspect their assertions and check whether a selected test catches a specific change. |
| [Checks and review](docs/guide.md#checks-and-review) | Inspect check results, compare independent reviews and request changes on specific lines. |
| [Merging and playtests](docs/guide.md#merging-and-playtests) | Approve a local merge, record manual test results and open follow-up requests. |
| [Catch Up](docs/guide.md#catch-up) | Trace a commit to the original request, review decisions and outstanding questions. |
| [Usage and results](docs/guide.md#usage-and-results) | Compare agent outcomes, review session costs and track subscription limits. |

<details>
<summary>Browse 36 guide topics</summary>

- **Projects and planning** · [Connect a project](docs/guide.md#connect-a-project) · [Work board](docs/guide.md#work-board) · [Explore alternatives](docs/guide.md#explore-alternatives) · [Run a request](docs/guide.md#run-a-request) · [Project queues](docs/guide.md#project-queues)
- **Agents and permissions** · [Assign agents](docs/guide.md#assign-agents) · [Model selection](docs/guide.md#model-selection) · [Claude Code and Codex sessions](docs/guide.md#claude-code-and-codex-sessions) · [Run controls](docs/guide.md#run-controls) · [Session continuity](docs/guide.md#session-continuity) · [Searchable tool replies](docs/guide.md#searchable-tool-replies) · [Custom agents](docs/guide.md#custom-agents)
- **Project tests** · [Discover existing tests](docs/guide.md#discover-existing-tests) · [Run one test](docs/guide.md#run-one-test) · [Try a controlled change](docs/guide.md#try-a-controlled-change) · [Replay a result](docs/guide.md#replay-a-result)
- **Checks and review** · [Project checks](docs/guide.md#project-checks) · [Criterion evidence](docs/guide.md#criterion-evidence) · [Notes and revisions](docs/guide.md#notes-and-revisions) · [Review and recovery](docs/guide.md#review-and-recovery) · [Interrupted reviews](docs/guide.md#interrupted-reviews)
- **Merging and playtests** · [Merge locally](docs/guide.md#merge-locally) · [GitHub handoff](docs/guide.md#github-handoff) · [Record a playtest](docs/guide.md#record-a-playtest)
- **Catch Up** · [Return to a project](docs/guide.md#return-to-a-project) · [Inspect a merged change](docs/guide.md#inspect-a-merged-change) · [Compare revisions](docs/guide.md#compare-revisions) · [Questions and reading progress](docs/guide.md#questions-and-reading-progress)
- **Usage and results** · [Run log](docs/guide.md#run-log) · [App log and inspection](docs/guide.md#app-log-and-inspection) · [Learn from results](docs/guide.md#learn-from-results) · [Link recurring corrections](docs/guide.md#link-recurring-corrections) · [Try a workflow change](docs/guide.md#try-a-workflow-change) · [Export a workflow review](docs/guide.md#export-a-workflow-review) · [Import local sessions](docs/guide.md#import-local-sessions) · [Monitor subscriptions](docs/guide.md#monitor-subscriptions)

</details>

<!-- feature-index:end -->

## Getting started

Check the [build requirements](docs/guide.md#setup-and-updates), then run this command from the repository root. The first launch builds the desktop app.

```sh
npm start
```

1. Choose **Connect project** and select a trusted local Git repository with at least one commit.
2. Set up your providers in **Agents → Connections**. HATT uses a separate Codex login and your existing Claude Code login.
3. In **Project defaults**, assign agents to roles and set a check for each patch, such as `["node","--test"]`.
4. Choose **New request**, describe the change and review the plan before approving it.

## Data and permissions

You control which files and tools each agent can use. HATT stores project history, prompts and tool output in `~/.hatt-desk` by default. Agent requests can send code, notes and prompts to your chosen providers. Usage charges may apply.

Merges require your approval and fast-forward the local branch. HATT never pushes to a remote. [Read about data storage and access](docs/guide.md#data-and-trust).

## Project

[Support](SUPPORT.md) · [Contributing](CONTRIBUTING.md) · [Development](docs/development.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [GPL-3.0-only](LICENSE)
