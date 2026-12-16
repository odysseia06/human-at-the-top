# Contributing to Human at the Top

You can help by reproducing a bug, correcting the [user guide](docs/guide.md), adding a regression test or changing the app. For a larger change, an [issue](https://github.com/odysseia06/human-at-the-top/issues) describing the problem and proposed behavior can help settle the scope before implementation.

| I want to… | Start here |
| --- | --- |
| Report a bug or request a feature | [Support and reporting](SUPPORT.md) |
| Report a possible security problem | [Private reporting instructions](SECURITY.md) |
| Fix documentation | [Updating the feature index](docs/development.md#updating-the-feature-index) |
| Work on the interface | [Product brief](PRODUCT.md) and [design guide](DESIGN.md) |
| Find the code behind a feature | [Repository map](AGENTS.md#where-to-work) |

## Run an isolated workspace

Create a branch from the revision you want to change. If you need a fork, clone it first. The desktop source tree contains `package.json`, `desk/` and `desktop/`.

The desktop development build requires Windows 11 or Linux. Install the [build prerequisites](docs/guide.md#setup-and-updates). Documentation checks only need Node.js 24 or later and npm.

Use a separate terminal session from the repository root. This creates a fresh state directory under your temporary folder. The setting applies to commands launched from that session.

```powershell
$env:HATT_HOME = Join-Path ([System.IO.Path]::GetTempPath()) ("hatt-dev-" + [guid]::NewGuid())
npm run web
```

On Linux, use the equivalent shell commands.

```sh
export HATT_HOME="$(mktemp -d)"
npm run web
```

Open `http://127.0.0.1:4317`. Connect a disposable Git repository with at least one commit and a configured author identity. When work is idle, run `npm stop` from the repository root in a second terminal. For a different port, set `HATT_PORT` in both sessions.

`HATT_HOME` separates HATT’s state. It does not isolate repositories you connect or prevent use of an installed provider account. Use synthetic data and the test fixtures when a real model call is unnecessary.

For desktop changes, stop the web server first. Quit an existing desktop instance from the tray when idle. Run `npm start` to refresh the package if needed and launch it. Use `npm run desktop:build` for an explicit build without launching the app.

## Prepare a change

1. Identify the behavior to preserve. For a bug, capture the failing case in a test when practical.
2. Keep the change focused. For a new action, check both the UI and the worker that authorizes it. For stored data, check reopening an existing workspace.
3. Run the [relevant checks](docs/development.md#build-and-test). For UI work, inspect the affected screen and include a redacted screenshot when it clarifies the change.
4. Update the guide if behavior changed. Run `npm run docs:sync` and include any resulting README changes. Summarize changes that affect existing users under [Unreleased](CHANGELOG.md#unreleased).

## Submit a pull request

Open a pull request against the branch you started from. Explain the problem, what changed and how you verified it. Link the related issue if one exists. Identify any skipped checks and call out changes to permissions, local data, provider usage or Git behavior.

Review your diff and attachments for prompts, account details, private paths and repository content. If you used a coding agent, review its output and make sure you can explain the change. [Agent instructions](AGENTS.md) describe the project’s implementation constraints.

Please follow the [code of conduct](CODE_OF_CONDUCT.md). HATT is distributed under [GPL-3.0-only](LICENSE).
