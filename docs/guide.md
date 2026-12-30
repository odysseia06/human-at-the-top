# HATT user guide

[README](../README.md) · [Setup and updates](#setup-and-updates) · [Feature index](../README.md#features) · [Data and trust](#data-and-trust)

## Setup and updates

HATT builds from source on Windows 11 and Linux. On Windows, [check for MXC support](https://learn.chatgpt.com/docs/windows/windows-sandbox#mxc-compatibility) first. The Linux sandbox needs unprivileged user namespaces, which some distributions restrict. Install these tools.

- [Git](https://git-scm.com/downloads) 2.45.1+ and [Node.js](https://nodejs.org/en/download) 24+ with npm
- Tauri prerequisites for [Windows](https://v2.tauri.app/start/prerequisites/#windows) (Rust via rustup, C++ Build Tools and WebView2) or [Linux](https://v2.tauri.app/start/prerequisites/#linux) (Rust via rustup, a C compiler and WebKitGTK 4.1)
- The [standalone Codex CLI](https://github.com/openai/codex#installing-and-running-codex-cli) on your `PATH`. HATT uses its sandbox for all agents, including Claude Code, and for checks outside Docker.

The repository pins Rust 1.100.1 in `rust-toolchain.toml`. From the repository root, run `npm start` to build and launch HATT. The local package is unsigned and has no installer. Use **Agents → Run controls → Test sandbox** to check local file restrictions without a subscription.

`npm start` checks the desktop, worker, interface and reader sources before launch. It reuses the current package or rebuilds it when inputs change or packaged files are missing. If an older copy is running, choose **Quit HATT** in the tray when it is idle, then run `npm start` again. A failed build stops the launch. Use `npm run desktop:build` to rebuild without launching.

You can also launch `target/HATT/HATT.exe` directly, or `target/HATT/HATT` on Linux, to skip the source check. Keep its `runtime` folder next to it. Closing the window keeps the queue running in the system tray. Click the tray icon or open HATT again to return. On Linux, use **Open** in the tray menu. Background notifications announce decisions and permission requests without including project data.

<!-- features:start -->

## Projects and planning

Track work across repositories, define acceptance criteria and approve plans.

### Connect a project

Configure a Git identity before running a real project. **Connect project** accepts a trusted local checkout with at least one commit. **Start a new project instead** creates a new folder and an empty initial commit on `main`.

In **All projects**, **Browse vault** reads project overviews in `Projects/Software` and `Projects/Game-Dev` and suggests nearby Git folders for you to check. It connects nothing automatically. Set `HATT_PROJECTS` to change the parent directory for checkout suggestions. Set `HATT_VAULT` to your vault root if it is outside the default sibling `obsidian/everything-vault` folder.

If you keep project notes in Obsidian, select the folder for this project. Import Markdown when capturing a request or export a draft to `Plans/`. HATT refuses to overwrite existing notes.

### Work board

**All projects** shows pending decisions and permissions, active work, recent merges, open questions and subscription usage across connected projects.

**Board** groups requests by stage. Select a project in the sidebar or view all projects together. Filter by request type or drag cards within a column to change the display order. This leaves the execution order unchanged.

- **Changes** shows the diff. The **Tests** tab inside a request highlights likely test additions and shows the recorded check output for the selected commit. Use [Tests in the sidebar](#project-tests) to explore the whole checkout.
- **Routes** and **Timeline** show agent sessions, review rounds and timing. Select a linked author in **Discussion** or **Reviews** to inspect a specific call.
- **Review & merge** opens the final diff for approval. After merging, open **Request & plan** to inspect the commit in **Catch Up**.

### Explore alternatives

In a connected project, open **Board → Explore → New exploration**. Give the decision a title, describe two possible behaviors and write the question a playtest should answer. Add observations now or edit the notes later.

Compare the options side by side. Choose one and optionally record why. You can change your choice, **Set aside** the comparison or resume it later. Editing the title, question or either behavior clears the choice and reason. Editing only the notes keeps them.

**Create request** previews the title and chosen behavior. Confirm to create one **Feature** in the inbox. Open **View exploration** in **Request & plan** to revisit the read-only comparison. The unused option, question, notes and reason stay in Explore.

Exploring and choosing do not call agents, add work to the queue or count as failed attempts in **Learning**. The new request follows the usual planning and approval steps.

### Run a request

Start with **New request**. Draft with the orchestrator, discuss revisions or write the design and acceptance criteria yourself. Approve the exact plan and run settings. HATT calls each independently reviewable part of a request a *slice*. Each approved slice gets a separate checkout from the target branch. Only committed content is cloned, so uncommitted changes and ignored dependencies are absent.

One orchestrator follows a request from planning through routing, review and reconciliation. Each slice gets an implementer and reviewer who keep their names and portraits for revisions. Every session starts fresh with separate usage and log entries. A name already active elsewhere gets a substitute.

### Project queues

Per project, one implementation slice runs at a time. **Pause** holds the next step after an in-flight call finishes. **Drain** holds the next slice. **Cancel** requests termination and keeps the checkout. On restart, interrupted work requires inspection and queued work pauses. Separate projects can progress concurrently.

## Agents and permissions

Choose providers and roles, restrict file and tool access and set spending limits.

### Assign agents

1. In **Agents → Agent types**, edit or duplicate instructions. Start with the orchestrator, implementer, reviewer or code analyst. Additional presets cover bug fixes, tests, reliability review and onboarding. Types are reusable across projects. A type’s base role determines its permitted stage.
2. In **Connections**, select a model next to its harness and choose **Set up**. Check the name, model and effort, then save the connection. Choose **Sign in to Codex** to open the official browser flow. Sign in to Claude through your regular Claude Code installation. Routing notes help the orchestrator choose a connection.
3. In **Project defaults**, choose each pairing. For implementation and independent review, **Let orchestrator pick** limits automatic choices to the checked connections and types with the right base role. Both choices are made in one additional call per slice. Invalid choices stop the run. Picks hold for repairs. Approval captures the current instructions and settings.
4. Use **Spawn agent** to request a one-off report or give an implementer a single slice. Pick an **Agent name** to preview the portrait or leave it on **Automatic**. If your pick is in use when the run starts, HATT chooses an available name. Read-only tasks can run concurrently and be cancelled individually. An implementation goes through checks, two independent verdicts and human merge.

### Model selection

Opening **Agents → Connections** queries the installed harnesses. HATT caches each list in memory for one hour. **Refresh models** checks both immediately and marks additions since the previous check in this session. If a refresh fails, HATT labels the previous list and leaves saved connections intact. **Add connection → Model → Enter a model ID** also works when discovery is unavailable. Custom programs use manual IDs and are never executed for discovery.

- Codex supplies models, effort settings and suggested upgrades through [model/list](https://learn.chatgpt.com/docs/app-server). Before sign-in, the list previews the CLI's bundled choices in a temporary profile. After sign-in HATT queries its own account. **Review upgrade** opens an editable proposal when the recommended model is listed.
- Claude Code supplies [model metadata](https://code.claude.com/docs/en/agent-sdk/typescript) during initialization in an empty sandbox. Select a pinned version to use its exact ID or **follow latest** to let Claude Code resolve the family alias each session.
- **Harness default** leaves that argument to the CLI. Model discovery sends no task or project data and does not verify that a particular model request will succeed. A refresh never changes assignments. Use **Edit** to update a saved connection for future approvals. Approved runs keep the original settings, including any aliases that can resolve to newer models.

### Claude Code and Codex sessions

HATT starts the CLI inside a fresh local sandbox for every assignment, including existing profiles. It uses MXC on Windows and Codex's bubblewrap sandbox on Linux. It grants minimal runtime access, private scratch space, the CLI and a scoped copy of approved files. Only implementation sessions can write that copy. There is no fallback to running an agent directly on the host. The harness manages its conversation, tool use and error recovery. HATT manages time, usage checks, Git, independent reviews and merge approval. A later revision starts a new session with the same agent identity.

Built-in harnesses use the [managed network proxy](https://developers.openai.com/codex/permissions/) with a separate domain list per provider. [Windows MXC permits host loopback](https://developers.openai.com/codex/windows/) in this mode, including other local services besides HATT's tool endpoint. On Linux, each session has its own loopback. HATT's tool endpoint listens on a random private loopback address, the only local address the proxy lets a session reach. Host services that listen only on 127.0.0.1 stay out of reach, but a service that listens on all interfaces is reachable at that address too. Treat local services and the installed CLIs as trusted. HATT's approved web tool is a separate, host-mediated capability. Offline commands, custom programs and project checks receive neither the provider login nor the provider proxy.

- [Claude Code](https://code.claude.com/docs/en/cli-reference) gets a private copy of your Claude sign-in for each session. HATT reads `.credentials.json` in `CLAUDE_CONFIG_DIR`, or `~/.claude` when that is not set, and copies only the access token, its expiry, scopes and plan details into a configuration folder inside the session's temporary folder. The refresh token and any other saved logins stay out of the copy, the copy is discarded when the session ends, and the original file is never changed. HATT stops with an error if it does not recognize the file, and never follows a link in place of `.credentials.json` itself. The folder may be a link. If the access token has expired or expires within five minutes, the session stops before Claude Code starts. A session cannot refresh the token, so one that expires during a session ends it with Claude Code's authentication error. Refresh expired credentials through Claude Code outside HATT, then start a fresh run. HATT cannot refresh the Claude login itself, so a queue left running stops starting Claude Code sessions once that token expires, until you open Claude Code. Restricted mode allows Read, Glob and Grep. Implementers also get Write and Edit. In Strict [tools mode](#tools-mode) there is no shell. Full tools adds Bash, PowerShell on Windows, and the tools that follow and stop background commands. Web access, delegation, settings, hooks and plugins stay off in both modes.
- [Codex](https://developers.openai.com/codex/noninteractive/) uses ephemeral sessions and HATT's separate login in `codex-account/`. HATT never copies the regular Codex login. Each session, and each sign-in, model list or usage check, gets a fresh private `CODEX_HOME` that holds only a copy of that login. A session's copy leaves out the refresh token. Codex requires the field, so it holds a placeholder that cannot refresh anything, and sessions cannot reach Codex's sign-in host `auth.openai.com`. A ChatGPT login's copy also leaves out an API key stored beside its tokens. A login that uses an API key has nothing that expires sooner to offer, so the session's copy holds the key itself. HATT stops with an error if it does not support the login's format, which a newer Codex may have written. Signing in again does not change that format. A session's copy is discarded when the session ends, so nothing a session writes reaches the stored login or later runs. Before a Codex session starts, HATT refreshes the login on your computer if it could expire during that session, once for sessions that start together. HATT stores a refreshed login only from these runs outside the sandbox, and only for the same account with a later token. If the refresh fails, the stored login stays unchanged and sessions start while it is still valid. Otherwise, sign in again. If the access token still expires during a session, or the provider rejects it, the session ends with a message saying so. Start a fresh run, or sign in again if it fails again. Cancelling a session or reaching its time limit stops its wait for a refresh at once. A refresh that other sessions are waiting for continues. Sign in once before approving a run that includes a Codex connection or candidate. The login and usage reader run as local account utilities with fixed arguments and no project context.
- In Strict, Codex uses scoped file tools. **Agents → Run controls → Environment → Codex shell outside Docker** adds a shell tool beyond the configured command list, with PowerShell on Windows and Bash on Linux. Each call runs in a separate offline sandbox with the same toolchain profiles as [project checks](#project-checks). It shares the disposable workspace, read-only for non-workers. Shell state and build output reset after each call. Full tools replaces this option with Codex's own shell and patch tools.
- In Full tools, the harness runs its own commands inside the session sandbox, which also holds the provider connection. HATT prepares the same toolchain profiles as for [project checks](#project-checks) once for the whole session. Commands can write only the workspace copy, and only for implementers, plus a private scratch folder for build output and caches. HATT's MCP command tool and batching are not offered. Each native tool use, such as a command, search or edit, counts as one tool call.
- A short-lived local MCP server exposes applicable tools for approved Docker tests, setup, configured services, fixed web pages and scoped file actions. Docker profiles always disable the host shell. Project commands in Docker operate on a snapshot of the proposal. The required check runs again on the committed patch.
- HATT excludes Git metadata, common credential paths and local harness configuration directories from the working copy. The copy is limited to 256 MiB. Worker imports accept UTF-8 files up to 1 MiB each and 16 MiB combined before and after. In either tools mode, untracked files that the project's ignore rules exclude, such as build output, are not imported. Those rules are the proposal's `.gitignore` files and the clone's `.git/info/exclude`, not your global excludes. Tracked files are never skipped. HATT validates scope, verifies that the original files still match and collects any requested file approvals before copying edits into the isolated clone. Failed sessions discard the temporary copy. Inspect the approved scope for secrets before starting.
- Run log records the tools mode, observed tools and terminal usage. Tool counts come from CLI events and MCP requests. HATT can stop an over-budget session after a built-in tool starts. A provider may report token and cost totals only at the end, so a session can exceed a limit. HATT checks totals before importing edits. Context figures describe the launch prompt. The harness controls subsequent compaction. Older text-only sessions remain in the log.

### Run controls

Open **Agents → Run controls**. Each project has its own settings per agent type. In **Project defaults** or the confirmation dialog, expand **Run controls** to reuse an environment, permission profile, context policy or budget from another type with the same base role. In automatic mode a chosen type brings its own settings unless you pinned a component. Expand the candidates to inspect their limits before approval.

| Environment | What the app does |
| --- | --- |
| Read-only snapshot | Reads eligible files from the current checkout. Available for planning, reviews and explanations. |
| Git clone | Applies approved edits in a clone. The project check runs on a fresh scoped copy inside the offline local sandbox. |
| Docker checks | Applies approved edits in the clone. Runs allowed commands, stdio MCP tools and the project check in disposable offline containers with a scoped source copy. |

Use **Test Docker** to run a diagnostic with the local `node:24.17.0-bookworm-slim` image. Set the image for your project in **Environment**. It must be installed locally and include `/bin/sh`, `cp` and your build tools. Pin an image digest for repeatability. The app resolves an image ID at run time and never pulls an image or falls back to a host command. The container runs as UID 1000 with limited CPU, memory and processes. A read-only snapshot excludes Git metadata and common credential files. Commands run on a writable temporary copy. Only edits through the app reach Git. Use an image containing dependencies for the required check.

**Permissions** lets you allow, deny or ask for individual capabilities. A pending request appears in **Decisions** and above the current project page. The timer keeps running. Approval applies to that request only. Project reads cover the listed scope for one session. Edits require implementation scope. Agent selection requires an approved pool. The app owns Git operations and every merge needs human approval.

- Use exact repository-relative file or folder paths with forward slashes. Exclusions win. Read-only snapshots may include uncommitted and untracked, non-ignored files. Ensure allowed files, imported notes and discussion contain no secrets. A review stops if the patch touches excluded files.
- Configure exact test and offline setup argument arrays, one per line, for Docker tools. A setup command repeats before subsequent agent tests in that session. The mandatory project check starts fresh and uses the command in **Project defaults**. Use a prepared Docker image for checks needing extra toolchains or package caches.
- Web access uses exact owner-entered HTTPS pages, fetched by the host without redirects or cookies. There is no general network access inside containers. Each allowed MCP entry names an exact tool and a command in the local image, e.g. `{"tool":"lookup","command":["node","/opt/docs.mjs"]}`. The client supports stdio protocol `2025-06-18`.

**Context** controls product and architecture excerpts, related issues, discussion, file lists and tool results. The app estimates tokens from UTF-8 bytes divided by four. It preserves the required task and patch, favors recent results when compacting and stops if the required content cannot fit. The window and reserved output describe the app's prompt allocation. Providers can add their own tokens. The run log retains the latest assembled prompt and a summary of sources.

**Budget** sets wall time, concurrency, tool calls, repair rounds, input, output, cumulative tokens and USD. The orchestrator's request limits include prior planning, assignment, workers, reviews, repairs, retries and subsequent slices. Usage ceilings are checked between replies and can be exceeded by one call. An active limit stops the run if its metric is unavailable. Zero token and USD limits leave those metrics uncapped. Configure USD per million input and output tokens on connections for estimates when provider cost is absent. Claude also receives the remaining USD allowance. A subscription bill may differ.

#### Tools mode

**Tools** under **Environment** decides how a Claude Code or Codex session works. Strict is available everywhere. Full tools runs on Linux and stays unavailable on Windows until it has been verified there, as described below.

| Mode | What the agent gets |
| --- | --- |
| **Strict** (default) | HATT's scoped tools. Claude Code reads, searches and, for implementers, edits with its own file tools. Codex uses HATT's file tools and the optional Codex shell. Docker tests, setup and web pages follow **Permissions**. |
| **Full tools** | The harness's own shell, search and edit tools inside the session sandbox. HATT does not approve each command, including tests and installs. **Run tests** and **Install dependencies** cover HATT's Docker tools only and do not limit these commands. Edits still pass the import checks, the project check runs on a fresh copy of the committed patch and every merge needs your approval. |

Full tools applies to Claude Code and Codex outside Docker. Docker profiles and custom CLIs always run Strict. A session gets no tools at all with a limit of zero tool calls, or while the orchestrator selects agents. When you switch to Full and the tool call limit is still the default 24, HATT raises it to 200 and says so. Switching back to Strict keeps the raised limit. Change it under **Budget**. The confirmation dialog, **Run controls** and **Run log** show the mode. Profiles saved before this choice existed stay Strict.

Consider what a Full session can reach before choosing it.

- Commands in the session can read the session's copy of that harness's login: an access token that expires, without the refresh token, or the API key when HATT's Codex login uses one. The login cannot be renewed from the session.
- General downloads fail, and so do installs that need one. The provider's own domains stay reachable, so a command could send data there.
- On Linux, host services that listen only on 127.0.0.1 are out of reach, but a service listening on all interfaces is reachable.
- Edits stay in the disposable workspace until HATT imports them. Reviewers, orchestrators and analysts get a read-only workspace.

On Windows, Full tools is unavailable until it has been verified there, because the Windows sandbox still lets a session reach every service on 127.0.0.1, including HATT's own. The option is disabled with that reason. A profile already saved as Full stays visible and can be changed. Its runs stop with the same reason. They never fall back to Strict.

### Session continuity

Open **Agents → Run controls**, choose the agent type and edit **Context window**. Set **Session continuity** and select **Save context**. This setting works with any tool reply mode. The agent needs at least one tool call.

| Mode | What the agent can recover |
| --- | --- |
| **Off** | No journal. |
| **This session** (default) | Short decisions, discoveries, file activity, failures and active result IDs from this invocation. The journal expires when the invocation ends. |
| **Implementation handoff** | The same features plus an eligible previous implementer’s notes and file activity. Only implementer types offer this setting. |

For example, an implementer can record where a fallback setting is defined. A repair can use that note to find the file again. Each explicit save or lookup costs one tool call. When HATT compacts a custom CLI’s history, it can restore relevant notes within the available context budget. Native agents can request notes. If Claude Code reports compaction, HATT can include a reminder with the next successful HATT tool reply.

**Handoffs** follow one approved request. HATT looks only at the preceding worker on the same patch during a repair, or the final worker from the immediately preceding slice after you merge it. The starting commit, branch, approved plan, agent type, connection and profile must match. A fresh retry starts a new chain. Excluding discussion or selecting private revision notes disables handoff. Routing, reconciliation and both independent reviews always run without a journal.

**Run log** shows journal activity and any retained handoff entries. HATT keeps those entries locally with the run. It does not automatically forward earlier prompts, tool output, scripts, result IDs or review findings. Agents write their own notes, so treat them as leads and verify them against current files. Keep sensitive information out of notes. Text included in prompts or responses can remain in the run log even in **This session** mode.

### Searchable tool replies

Open **Agents → Run controls**, select an agent type and edit **Context window**. Choose a mode under **Large tool replies** and select **Save context**. The setting applies to future sessions. Set a budget of at least two tool calls to enable any search mode.

| Mode | When to use it | What the agent gets |
| --- | --- | --- |
| **Inline** | The agent needs most of the text or has very few calls. | The usual tool reply. |
| **Searchable excerpts** | The agent needs a few lines from one long report. | Opening and closing lines with an ID for exact phrase searches and paging. HATT keeps up to 128 KiB in memory and leaves replies with oversized lines inline. |
| **Ranked search** | The agent needs to connect evidence across several replies or files. | Excerpts plus a temporary search index for this session. HATT ranks passages by relevance and returns the source, line and a short snippet. |
| **Focused replies** (default) | The agent needs to find a task-specific detail or compare command results. | Ranked search plus a matching passage in each eligible preview when HATT finds one. The agent can also group permitted commands. |

Profiles use these defaults for settings you have left unspecified. Saved choices take precedence. For short tasks, the instructions and tool descriptions can cost more context than the preview saves. Choose **Inline** and **Off** when you rarely need lookups or notes.

For example, an agent investigating a failed build can add a configuration file to its index and search for the same setting across the file and captured build output. Each file added, search or page request costs one tool call. Adding a file requires an exact path in the agent’s approved scope. Files must be UTF-8 text up to 1 MiB each.

- All search modes handle HATT file lists, searches, approved web pages, offline shell commands and Docker tests or setup. Small results stay inline, as do replies when the store is full or no call remains for a lookup.
- Ranked search and Focused replies also index small replies and the text returned by HATT file reads. Only Focused replies can shorten reads and index plain text from approved MCP tools. Structured and mixed-media MCP responses, edits and tools handled directly by the provider CLI stay outside the index.
- A lookup searches captured text. A shortened line may omit the original match. Open the file at the reported line to check. Indexing a file saves a snapshot, so add it again after edits to search the new version.
- A failed command stays failed. Native sessions can search captured diagnostics from failed commands. Custom command failures still stop the run. The required project check runs separately on the committed change.
- Ranked search and Focused replies accept up to 8 MiB of text per session. The private SQLite database can use temporary disk space. HATT discards the store on completion or cancellation. A retry or another reviewer cannot retrieve earlier results. Text included in prompts and replies can still appear in the run log.

**Focused replies** uses words from the current task or a short phrase supplied by the agent. For example, a task about a language fallback can surface the matching line from the middle of a long report. The snippet costs no extra call. It can miss a synonym, so the agent can still inspect the original or search for other terms.

Native sessions can group two to four permitted sandbox commands or approved Docker tests. HATT checks the whole list and available budget before starting. Each attempted operation costs one call and keeps its own approval rules. The first failure or denial stops the batch. Earlier successful edits in the staged workspace remain subject to import checks. Leave a spare call to inspect output. With that spare call, HATT can capture up to 256 KiB per shell command, Docker test or setup command.

**Run data scripts** is a separate permission under **Agents → Run controls → Permissions**. The default, **Ask me**, lets you review the input name and exact JavaScript before each run. Choose **Deny** to disable scripts or **Allow** to permit scripts for that profile. The agent also needs Focused replies. For example, a script can count errors by category in a large report and print just the totals.

HATT passes one listed UTF-8 file or saved result of up to 1 MiB into a fresh offline local sandbox or the selected Docker image. The script receives no project mount. Docker needs an image with a compatible Node.js runtime. An unavailable sandbox stops the operation. Scripts have 15 seconds and a 20,000-byte output limit. The script and its printed output can appear in run history. These settings do not change the scope of other tools or the required project check.

### Custom agents

Choose **Custom CLI or local model runner** for a trusted self-contained executable that accepts the prompt on standard input. Custom programs run in the offline local sandbox with an empty working directory. For an interpreter, HATT can grant read access to one absolute JS, Python or PowerShell script as the first argument. Programs needing a remote API, local model server or access to a user profile will fail. Never put credentials in the arguments or prompts.

See the [custom command protocol](development.md#custom-command-protocol) for arguments, tool calls and response formats.

## Project tests

Find existing tests, inspect their assertions and check whether a selected test catches a specific change.

### Discover existing tests

Select a connected project, open **Tests** in the sidebar and choose **Discover tests**. You can do this before creating a request. Discovery reads the working tree without loading project code or contacting an agent. It captures eligible tracked changes and untracked files as well as committed files.

Filter by file, suite, framework or test name. Select a test to see its declaration and captured assertions. Follow **Implementation links** to inspect the source. HATT infers these links from imports and calls. A link tells you where to look. Only a run can provide evidence of what executed.

Discovery recognizes common JavaScript, TypeScript, Python, Go and Rust declarations. Generated names, conditional registrations and unusual test helpers can be missed or disabled. Check the discovery notices. A snapshot is limited to 30,000 candidate paths and 64 MiB of UTF-8 text, with at most 1 MiB per file. Large source files can be captured without being indexed. Discovery lists up to 5,000 tests.

The implementer’s file scope applies. Ignored untracked files, dependency directories such as `node_modules` and `.venv`, links and common credential paths are excluded. Keep secrets outside the permitted files. **Discover again** refreshes the capture after edits or a new commit.

### Run one test

Choose **Run selected**. HATT runs a copy of the captured files in the implementer’s offline environment. The test framework can load project configuration, hooks and setup code. Use trusted projects. HATT checks the selected test’s identity and reports skipped, additional or ambiguous executions separately from a pass. A selected run has no effect on the required project check or merge approval.

| Test | Execution requirements |
| --- | --- |
| Node.js `node:test` | The bundled Node runtime in the local sandbox or a prepared Node Docker image. |
| Vitest | A prepared environment with Vitest 3–5 and dependencies resolvable from the source copy. For Docker, dependencies can live at `/node_modules` above `/work`. |
| pytest and unittest | A usable isolated Python interpreter with dependencies installed. Use a Docker image with `python3` if the Windows launcher or Python packages are unavailable in the local sandbox. |
| Go | A top-level test in a captured module with an installed Go toolchain. Go runs offline with CGO disabled. Vendor any external dependencies. Linux requires a Docker image with Go. |
| Rust | A standard `#[test]` in a Cargo library, binary or integration test. Use the installed default rustup toolchain and linker in Windows MXC or a local Linux Rust image with vendored dependencies. Linux requires the Docker image. |
| Other recognized tests, including Jest | Inspect captured code and assertions. Configure the [project check](#project-checks) for suite execution. |

Set the implementer’s environment and permissions in **Agents → Run controls**. HATT uses an installed Docker image by ID for the whole experiment. It never downloads packages during a test or falls back to the host. Missing tools and dependencies appear in the recorded result.

For Rust, choose **Discover again** if you captured the project before Cargo support was added. Keep the workspace and package manifests, source modules and lockfile in scope. Windows MXC can copy checksum-verified crates.io archives for packages listed in the captured `Cargo.lock` from the local sparse cache. It uses a fresh Cargo home. Both environments support a relative vendor directory configured in `.cargo/config.toml`. Other Cargo settings, custom test harnesses, ignored tests, expected panics and ambiguous module paths can prevent execution. Cargo can run build scripts and procedural macros inside the isolated copy.

### Try a controlled change

1. Select an assertion and choose **Experiment**. Choose an implementation file. Use a literal that occurs exactly once and provide its replacement. The test stays fixed.
2. Choose **Review change** and inspect the proposed edit. For example, change the status returned for an unpaid invoice from `403` to `200`.
3. Choose **Run experiment**. HATT runs the selected test on the original capture, a copy with the change and a fresh copy of the original. Each phase gets an equal share of the smaller of the project limit, implementer time limit and five minutes. **Cancel** stops the sequence.

**Change detected** requires a passing control, a failure at the selected assertion and a passing restoration. **Change missed** means the test passed in all three copies. Both findings apply only to that test and change. A failed control stops the experiment. An unrelated failure, invalid change or missing result cannot establish detection.

For Rust, select a direct `assert!`, `assert_eq!` or `assert_ne!`. HATT can verify a plain `assert!` with its default message or a fixed message. A formatted message such as `"{value}"` makes that assertion unavailable for experiments. Edit one implementation function body or constant initializer. If tests share the file, edit only code before the test section and keep the tests on their original lines. HATT checks Cargo’s build records for the test and edited source. A failure must match the selected test, source path, line and column. A compiled file alone cannot show that the test reached the edited line.

### Replay a result

Choose **View result** or open **Run history**. Inspect the captured test and implementation, reviewed change, phase output and any recorded expected and actual values. Replay verifies the saved evidence and starts no runner. Older snapshots remain available after changes to the checkout or a restart. HATT flags stale captures, damaged evidence and interrupted work.

Captured source and test output are local application data in `desk.sqlite`. A new scan replaces an unused snapshot. Snapshots with run history are retained. Include the database in backups and protect it as you would the source.

## Checks and review

Inspect check results, compare independent reviews and request changes on specific lines.

### Project checks

Configure one required check as a JSON argument list, for example `["cargo","test","--locked"]` or `["node","--test"]`. Use a native executable on PATH or an absolute path. There is no implicit shell. A failed required check blocks the merge. With no check configured, the owner must explicitly accept that gap.

| Result | What happened | What HATT does |
| --- | --- | --- |
| **Passed** | The command finished with exit code 0. | Continues to the reviews. |
| **Failed** | The command finished with another exit code. | Continues to the reviews, which can request a repair. |
| **Timed out** | The command exceeded the run's time limit. | Stops the run before the reviews. No repair is requested. |
| **Stopped** | Something outside HATT, such as a memory limit, ended the command with a signal after it started. | Stops the run before the reviews. No repair is requested. |
| **Could not run** | The sandbox, Docker or the command itself was unavailable. | Stops the run before the reviews. No repair is requested. |

The last three say nothing about the patch and still block the merge. Fix the cause, then choose **Start fresh run**. The previous checkout stays available for inspection.

Open the request’s **Tests** tab or **Review & merge** to see what the required command reported for that commit. HATT reads Node test runner summaries in spec and TAP output. Each report lists passes, failures and skips, plus cancellations and to-do tests when present. Expand **Reported names** to inspect individual outcomes. HATT keeps up to 40 names per check when they agree with the totals. After merging, find the same results in the saved check in **Catch Up**.

A successful command can run zero tests or skip every test. HATT flags both cases. Node can also count a whole file as passing when a filter matches no test in it. Check the reported names before relying on a pass. Source lines in **Tests** show where a test was added and cannot prove that it ran.

When the spec reporter includes suites, HATT shows the totals and omits individual names because suite and test lines can look identical. To include explicit types, configure Node’s TAP reporter, for example `["node","--test","--test-reporter=tap"]`.

HATT reads the captured output before shortening the saved log. If the capture itself was cut short, the summary is incomplete or unrecognized, or the record predates test reports, counts stay unknown. Build and lint commands remain valid. Test counts are informational and leave merge requirements unchanged.

The local sandbox hides your home folder and has no network. HATT adds read-only toolchain profiles for the project:

- **Rust**, when a `Cargo.toml` is in the file scope. HATT asks rustup 1.28 or newer on your computer which toolchain the project selects, including `rust-toolchain.toml` and `rustup override`, and never installs a toolchain, component or target. Only a toolchain inside rustup's own toolchains folder is used. Cargo gets a fresh home with checksum-verified crates from your local Cargo cache for each captured `Cargo.lock`, and builds outside the working copy. Your `~/.cargo` folder, its configuration and credentials stay hidden. If a crate is missing from the cache, including one the patch adds, the check could not run. Run `cargo fetch` for the project on your computer, then start a fresh run. Projects with a `Cargo.toml` still run other checks when no Rust toolchain is available. If such a check then fails because it cannot find Cargo, it could not run.
- **Node**, when the project has a `package.json` or the check runs Node or npm. The sandbox can read the `node` program from your PATH and its global `node_modules`, also when installed with nvm, fnm or volta, but not the folder around them or the rest of your home folder. `node`, `npm` and `npx` are on the check's PATH. On Windows, HATT starts npm and npx with `node.exe` and their JavaScript entry. pnpm and Yarn are not supported there, and HATT does not start `.cmd` scripts. An ignored `node_modules` folder beside a `package.json` in your project appears in the copy with read access only. On Linux, a check cannot change or delete it. HATT skips a `node_modules` that resolves outside the project and notes it when the check fails. Tools that write into `node_modules`, for example caches, fail.

A [Full tools](#tools-mode) session gets the same profiles once for its whole run, so the agent's own builds and tests use your installed toolchains offline. HATT still runs the required check on a fresh copy, whatever the agent's runs showed.

Dependencies come only from what you installed. Packages the patch adds are missing until you install them in your project. Workspace links from `node_modules` to the project's own packages, as npm, Yarn and pnpm workspaces create, do not resolve in the copy, because HATT never makes your project folder readable.

On Linux, a check can reach servers it starts on its own loopback, but not other services on your computer. Use Docker checks with a prepared image for projects that need other files from your home folder or a network.

HATT commits the patch, runs the check and asks the orchestrator and reviewer to assess the same commit independently. Neither sees the other’s verdict. Each repair requires a fresh check and both reviews.

HATT groups duplicate findings and allows up to two automatic repair rounds. Repeated findings, disputed changes, invalid replies, a patch over 90 KB or the repair limit bring the work back to you.

### Criterion evidence

Write one acceptance criterion per line when preparing a slice. Each nonblank line gets its own row. Once a patch is ready for review or blocked, open **Tests → Criterion evidence**. Choose **Link evidence** beside a criterion and select a named test that passed or failed on this commit, describe an observation with its tested build, or record what still needs checking. Whole-file results, skipped tests and ambiguous names are excluded. A passing command never links a criterion automatically.

Each row shows your current selection. **Replace evidence** keeps the previous selection in **Earlier evidence**. A new patch, check or run also moves the old record into history with its original commit. **Request & plan** keeps older records when their original rows are unavailable. The **Review & merge** preview shows the evidence alongside the full patch. Open gaps do not change merge requirements.

After merge, use **Playtests** to update the links for a slice. You can also link an existing playtest result for that slice and commit. Retesting or splitting the playtest moves the linked observation into history until you select a current result. **Catch Up** shows the evidence for the merged slice. Recording a link does not create a playtest, mark a criterion as satisfied or change the approved plan.

### Notes and revisions

1. On **Request & plan** or **Changes**, select a line number, optionally select the last line of a range, then choose **Add private note**. Save notes locally. **Mark version read** sets the baseline for **Compare with last read**. Approval marks that plan read. Notes retain their original excerpt after a change. Confirm any reattachment yourself.
2. Select the notes to include in **Discuss & revise**, **Give a decision** or **Request revision**. You can choose a **Revision reason** for Learning. The reason stays local and is excluded from agent prompts. A requested revision withdraws merge readiness, spends a repair round and requires new checks and both verdicts. Selected comments go only to the planner drafting the plan or the worker revising the patch. The local run log can retain prompts. A follow-up puts the note in a new inbox request.

HATT checks the target branch, target commit and reviewed checkout before accepting a revision and again when it starts. If they change while the revision waits in the queue, the decision still counts once. Inspect the checkout and start a fresh run.

Open **Reviews → Since my revision** to compare the commit you asked to revise with the latest commit in the same run. The comparison includes later automatic repairs. Asking for another revision moves the starting point to that reviewed commit. A fresh run starts a separate history.

Review your guidance, the original wording of each note you sent, and the current check and verdicts. When you sent line notes, expand **Changed files without a selected note** to inspect other files touched by the revision. You decide whether each concern was addressed. This read-only view never updates notes or approves a merge.

Choose **Full patch** for the complete change from the original base and to add notes. **Review & merge** always shows the full patch. If a comparison is unavailable or truncated, HATT says so.

### Review and recovery

In **Project defaults**, enter one approved architecture rule per line. **Reviews** records findings against the commit, who raised them, the evidence and how each round ended.

- Concrete defects and violations of a quoted project rule can go to repair within the configured limit. A repeated finding without new evidence stops the loop.
- A technical dispute can rerun the configured check on the same commit. If the result changes, no check is configured or the defect cannot be reproduced, HATT stops for you. A failing check alone cannot identify the cause.
- Product choices and architecture claims without a matching rule come to you. **Give a decision** can request another revision in the existing checkout while a repair round remains. The revised commit must pass checks and both reviews. Merge remains a human action.

**Board**, **Decisions** and **All projects** explain what is waiting. Tool permissions appear separately. Provider limits are observations, with source and time when known. They never switch connections or authorize spending. **Inspect diagnostic** previews a short local report. Review the text for anything sensitive before creating the linked inbox request. Redaction is best effort.

### Interrupted reviews

If the independent reviewer failed before returning a verdict, **Retry independent review** can keep the passed check and first verdict. It starts one new reviewer session. A valid objection still goes through the ordinary repair or decision path. Reviewers work independently and only you can merge.

HATT rechecks both Git checkouts, the approved scope and review inputs, the original team, isolation, login and remaining budget. A refusal before dispatch requires another click. An uncertain live session, old run without saved evidence, missing check or changed patch requires inspection or a fresh run. Restarted queues stay paused.

After an interrupted automatic repair, **Start fresh run** keeps the old checkout for inspection and starts from the current target. With the same implementer type, connection, file scope and check, the worker gets the orchestrator’s last repair instructions unless discussion is excluded. You can leave guidance blank. The reviewers get an independent view of the new patch.

## Merging and playtests

Approve a local merge, record manual test results and open follow-up requests.

### Merge locally

Choose **Review & merge** for the final diff. Review the check output and both verdicts for the commit, then choose **Merge locally**.

HATT verifies the clean target branch and worker head again, then fast-forwards locally. Switching requests while the preview loads invalidates that preview. Open **Review & merge** again on the intended request. HATT never pushes a branch or opens a PR. A changed target requires a new run. Remote checks have no effect on local approval.

### GitHub handoff

Choose **GitHub handoff** beside **Review & merge**, or open **Request & plan** and choose it on a merged slice. The preview uses the exact reviewed commit and its saved check. A newer local HEAD can contain more work.

The preview starts offline. Inspect the `origin` push destination, commits, author and committer addresses and paths touched across those commits, including files later removed. The cached target branch can be stale. If HATT cannot compare that base locally, it labels the reviewed range separately. Inspection covers up to 100 commits per range and requires the Git objects locally. Check the full diff and history yourself before sharing.

**Check GitHub** uses an authenticated [GitHub CLI](https://cli.github.com/manual/gh_api) to read visibility and the target branch on GitHub.com. This requires one supported HTTPS or SSH origin push URL without embedded credentials. Enter a PR number to include the PR state, base, head and up to 50 checks. A different head or unavailable CI cannot confirm the reviewed commit. These results are a snapshot. HATT does not evaluate branch protection.

Edit the **PR description** and choose **Copy description**. The initial text includes the reviewed commit and local check summary with skips when known. Write your own public summary. HATT leaves out request text, logs, test names, addresses and paths. Closing the dialog discards edits. Publish separately when ready.

### Record a playtest

Each merged slice adds its approved criterion to **Playtests**. Split a combined criterion if needed. A pass or failure records the tested build, steps and observed result. A failure in a connected project links to an inbox follow-up. Retesting keeps earlier observations. The optional final-merge checkbox lists pending playtests in **All projects**.

## Catch Up

Trace a commit to the original request, review decisions and outstanding questions.

### Return to a project

Open **Catch Up → Return brief** for the last recorded owner decision and the oldest open question. Decisions include approvals, revisions, retries of runs or independent reviews, stopping work on a request, closing or reopening it and merges. Older projects may only have records for merges and revisions. **Original brief** takes you back to the question’s context.

With a reading checkpoint, see the latest two commit subjects through local `HEAD`. When HATT can match a complete shipped slice, it shows one example with an approved criterion and any linked result or gap. Partial and unmatched changes are counted separately. A missing checkpoint or unverifiable range leaves the comparison unavailable.

Expand **Code** or **Test** to inspect a committed diff from that slice, or from the checkpoint range when no complete slice matches. HATT picks one example of each by filename and limits each excerpt to 16,000 bytes. Source alone cannot tell you which tests ran. Check the displayed commit before using a result.

Question references keep their original lines. HATT flags changed files, Git-detected renames and missing paths. If Git cannot recognize a move, the old path may appear missing. Opening the view makes no agent call, creates no Change Brief and leaves your checkpoint and approvals unchanged.

### Inspect a merged change

Open **Request & plan** on a merged request and choose **Inspect** beside the commit ID. Expand a review round to see each reviewer’s verdict and findings.

Look under **Shipped evidence** for the corresponding checks, review rounds, owner decisions, sessions and playtests. A partial match shows evidence for the whole shipped slice. Missing or overlapping records and unavailable Git history are identified explicitly. Coverage checks are limited to 3,000 commits per range.

### Compare revisions

Use **Catch Up** to search the last 60 commits on `HEAD`. Select a commit to compare it with its first parent, or choose **Compare revisions** to specify a local range.

**Merged PR** looks up a merged GitHub pull request over the network using an authenticated `gh` installation. The Git objects must already be available locally. For an ambiguous squash or rebase, verify the base yourself.

Choose **Ask the analyst** to request an explanation or ask about a specific change. HATT checks that cited lines exist in the commit. Assess the explanation against the cited code and test results.

### Questions and reading progress

Select **Ask later** on a group to save a question. You can include a code reference such as `head:src/file.rs:12-19`. Under **Open questions**, choose **Original brief** to return to the change or **Resolve** to record the answer.

**Understood** records your progress through each group. When an eligible brief is complete, **Since checkpoint** shows changes from that point. Reading progress never grants merge approval. Choose **Defer** to save a brief for later.

## Usage and results

Compare agent outcomes, review session costs and track subscription limits.

### Run log

**Run log** keeps a separate entry for each call, even when a name returns. Open an entry to see the prompt, reply, task, outcome, elapsed time and reported usage. Rate a result from 1–5 and add a note. **Performance** compares calls within the project by phase, type version, connection version, model and effort. Filter by task and inspect sample sizes. A completed call can still produce a rejected patch.

The [searchable tool replies](#searchable-tool-replies) log counts excerpts and successful lookup responses, including searches with no match. Ranked searches count toward total lookups. **Previews with relevant snippets** counts automatic matches within excerpts, separately from lookups. Indexed totals include inline replies and explicitly added files. Skipped items exceeded storage limits. Byte counts exclude protocol overhead and cannot establish provider token or cost savings.

A slice can use up to 11 agent sessions with two repair rounds, or 12 with automatic selection. A session can make multiple model calls as the agent requests tools. A batch can contain 1–12 slices. Planning messages, analyst requests, manual retries and restarts add sessions.

### App log and inspection

HATT writes a local log to `logs/` in the app data directory. It records app starts with the build commit, stage and check durations, session outcomes, refused requests, internal errors with their stack and unexpected worker exits.

| File | Contents |
| --- | --- |
| `app.jsonl` | Worker events, one JSON object per line. HATT keeps up to five files of 1 MiB. |
| `desktop.jsonl` | Worker starts and exits recorded by the desktop window, with one previous file. |
| `worker-stderr.log` | Up to 256 KiB of unfiltered error output from the latest worker, with one previous file. |

The two JSON logs leave out prompts, replies, patches and full tool output. HATT redacts paths, addresses and likely credentials in error messages, which can still quote a short excerpt. Read an entry before sharing it.

From a source checkout, `npm run --silent inspect` prints a JSON report on the app, projects, checks and recent errors. It opens the workspace read-only and works while HATT is running. Add `-- --request 12` for one request with its stages, checks, verdicts and sessions, `-- --log` for log entries or `-- --probe` to test the sandbox. Request reports include titles and redacted check output. The `signals` list points to evidence worth reading. It does not judge whether a patch is correct.

### Learn from results

**Owner revisions in the last 7 days** counts each reviewed round you asked to revise. Two revisions of one request count as two decisions on one request. Select a row to open its activity. The project selector applies to the entire page. The technology, request and stage filters below apply only to comparisons.

If HATT saves your revision but cannot save the start of the run, the request stays queued and the project pauses. Check local storage and choose **Resume**. The saved decision still counts once.

The summary includes decisions without a selected reason. It excludes older events without revision metadata, automatic repairs, plan edits and fresh runs. HATT uses the labels you choose, without analyzing conversations or sending labels to a model. Sample results stay separate.

**Learning** compares first-pass acceptance, repairs, failed sessions, median time, owner ratings and reviewer disagreement. Open a named session to record a useful catch, false alarm, unnecessary complexity or regression.

Automatic selection can use aggregate outcomes as a tie-breaker after three comparable sessions. Matching includes technology, request kind, stage, agent type and connection versions, model, effort and environment. Only approved candidates are eligible. Historical prompts, diffs and personal feedback text stay out of the selection evidence. Disable this in **Project defaults**. A small sample or a disagreement alone says little about quality.

### Link recurring corrections

In **Learning → Recurring corrections**, choose **Link revisions**. Describe the expected behavior and select **Instruction** or **Regression check**. Search by project, request number, title or reason. Select only revisions about the same requirement. The list includes all dates and the owner labels **Missed requirement**, **Regression** and **Multiple reasons**. Daybook, imported sessions and automatic repairs are excluded.

Save a single example to revisit later. A draft appears when you link at least two different requests. Several rounds on the same request count once toward that threshold. Use **All real projects** to link across projects and see those groups. A project filter shows groups entirely within that project.

Open an evidence link to review the original request activity. **Edit links** changes your wording, draft type or selection. Missing evidence or fewer than two requests hides the draft. **Remove** deletes the group and preserves the original revisions.

**Copy draft** copies your wording with one verification step. HATT stores the links and expected behavior locally. It does not analyze conversations, call a model, edit instructions, change agent selection or send the draft to agents.

### Try a workflow change

Apply a draft yourself, then choose **Start trial** on its card in **Recurring corrections**. Choose a project and request type from the linked examples. HATT tracks one trial at a time. It saves a local copy of the draft and the comparison. Copying the draft alone starts nothing.

Leave **Manual trial** selected for a change outside agent instructions. To check which requests used a saved instruction, choose the agent type and version you updated in **Agents**. Open **Review saved instructions** to check the wording. HATT tracks the chosen version even if you edit the type later. Starting a trial leaves assignments and settings unchanged.

**Workflow trials** compares the last three shipped requests of that type in that project with up to three new requests created and shipped after the trial starts. Collection stops after seven days or three new shipments, whichever comes first. A request counts once, at its final slice merge. Previously opened work, partial merges, Daybook and imports stay out of the new sample. A draft with links across projects is visible under **All real projects**.

For a tracked trial, expand the status beside a request to inspect the recorded sessions. HATT checks the selected role across every shipped slice and repair. It uses implementation sessions, independent review verdicts or orchestrator reviews and reconciliation. Planning, routing, failed attempts and abandoned runs stay outside this comparison.

- **Used** means every relevant session received the selected version. The record cannot establish whether the agent followed the instruction.
- **Different version** means the same type ran with another version. **Different agent type** means a different type filled that role.
- **Mixed assignments** marks multiple types or versions in one request or across a group. Only requests that consistently used the selected version count toward the usage total.
- **Unknown** means the records are incomplete. Available sessions remain visible.

Open a request number to check the activity. In **Review trial**, mark each request **Affected** if the same correction came up or **Unaffected** if it did not. Linked examples in the earlier sample start as affected. Other requests start **Unlabeled**, even if the revision reason matches. The counts include every comparable request and show how many still lack a label. Missing labels or an empty week cannot establish an improvement.

Choose **Save progress only** to return later. **Tried**, **Kept**, **Dropped** or **Dismissed** closes the trial and saves the comparison, even before the limit. HATT never chooses a verdict or updates an agent. Editing or removing the original links leaves trial records intact. Expand a completed trial to review the evidence or **Remove record** to delete that saved copy.

### Export a workflow review

In **Learning → All real projects**, choose **Export review**. Inspect the Markdown, enter the full path of an existing notes folder outside Git repositories, connected projects and HATT data, then choose **Save Markdown**. HATT creates the complete file before publishing it, so the destination must support hard links. Nothing runs on a schedule. A quiet week offers no file.

HATT checks the actual folder locations, including directory links and Windows short names. If HATT reports that it cannot verify a connected project, check your access to the project folders and try saving again.

The review covers today so far and the previous six UTC dates, matching the date precision of imported sessions. This can differ from the rolling seven days on the Learning page. A recurring correction needs linked revisions on at least two distinct requests in the period. The review separates imported inputs by source. It includes trials that started, collected a request, finished collecting or received a verdict in that period. It omits project names, paths, identifiers, messages and draft text.

The preview expires after ten minutes, when another preview opens or if the summary changes. HATT writes `YYYY-MM-DD HATT Workflow Review.md`. Repeating the same export leaves the file and **Your verdict** intact. If the summary differs, move the earlier snapshot or choose another folder to save a new one. Editing the note never changes a trial in HATT.

### Import local sessions

In **Learning**, choose **All real projects** and **Import sessions**. Select individual JSONL session logs, usually under `~/.claude/projects` or `~/.codex/sessions`. Choose **Known HATT runs** separately for logs from HATT agents. The app never scans either folder for imports. A batch can contain up to 100 files, 256 MB, 8,000 input turns and 16,000 input IDs.

**Preview** shows new, repeated and conflicting inputs by source. The app counts dated Claude Code user messages with IDs and Codex user input events with stable turn or item IDs. Tool results and assistant replies do not count. Logs that lack supported input records cannot be imported. The client mode can be interactive, headless or unknown. An interactive session alone cannot prove a person sent an input.

When a Codex log reports both a turn ID and a message ID, HATT can link their hashes and count the input once across files. Choose **Link input IDs** if the preview offers only new links. If the IDs point to different saved inputs, HATT flags a conflict and leaves both intact.

Only a versioned summary reaches the local worker. Confirming saves hashed session and input IDs, UTC days, provider, source and whether usage was reported in `desk.sqlite`. The summary excludes filenames, message text and token totals. Repeating an import adds only new inputs and can fill in missing usage coverage. Conflicts are skipped. A preview expires after ten minutes or when you preview another batch.

The panel covers all imported dates. Each row shows how many sessions reported usage at least once. Imported records stay outside project results, revision counts, agent selection and subscription readings. **Remove** clears a provider and source across all dates after confirmation. It leaves original files and HATT runs intact. If the source changes while the dialog is open, refresh Learning and confirm the current row.

### Monitor subscriptions

**Subscriptions** shows the account-wide percentage used, remaining allowance, local reset time and change within a window. Other tools and devices can contribute. Each provider controls which windows it reports. Token counts in individual logs remain separate.

- HATT uses its own Codex login for `account/rateLimits/read` on the [app server](https://learn.chatgpt.com/docs/app-server). Readings from the former system login are excluded. With Board, All projects or Subscriptions open, HATT refreshes up to once every five minutes. **Refresh usage** requests a reading without sending a model prompt.
- The optional [Claude Code status line](https://code.claude.com/docs/en/statusline) runs `desk/claude-status.cjs` with Node. It displays usage and writes just the numeric windows, reset times and observation time to `~/.hatt-desk/claude-usage.json`. Configure the command with absolute paths and preserve any existing customization. Interactive responses update this snapshot when the provider supplies limits. Headless runs may leave it unchanged.
- A reading over 15 minutes old is labeled **Last known**. Expired windows disappear. **Enter reading** lets you supply a missing percentage and reset time. HATT keeps up to 31 days of samples locally. A later provider reading replaces a manual one.

<!-- features:end -->

## Data and trust

Use this single-user app on a trusted computer. The desktop worker uses private pipes. The optional browser server and per-session MCP tools listen on IPv4 loopback. Treat the local account, repositories, installed CLIs, images and check commands as trusted. HATT still performs file imports, Git operations and approved web requests on the host. Review the configured command and repository before approving. Agent calls can send code, notes and discussion to the selected provider. Factual Catch Up briefs require no model calls.

The default app data directory is `~/.hatt-desk`. Set `HATT_HOME` to change it. It holds the queue in `desk.sqlite`, isolated clones under `runs/`, the Rust evidence store under `history/` and the [app log](#app-log-and-inspection) under `logs/`. Keep the app data directory outside all checkouts. Local records can contain source, prompts and tool output. Retained clones consume disk space. Back up state before upgrades.
