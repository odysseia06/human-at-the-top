# HATT development

[README](../README.md) · [User guide](guide.md) · [Build requirements](guide.md#setup-and-updates)

## Build and test

The Tauri window runs a local Node worker and the Rust reader. The worker communicates over private pipes. The sandbox launcher was tested with Codex CLI 0.177.3 on Windows and 0.178.0 on Linux.

Follow the [desktop setup instructions](guide.md#setup-and-updates) for the full suite. Use a [separate workspace](../CONTRIBUTING.md#run-an-isolated-workspace) for manual checks. The first Cargo build downloads locked dependencies. Building the Rust component requires Git 2.45.1 or newer, the pinned Rust toolchain and a C compiler for the bundled SQLite.

| Change | Checks from the repository root |
| --- | --- |
| Documentation or feature index | `npm run docs:check` |
| Rust reader or evidence store | `cargo fmt --check` and `cargo test --locked` |
| Worker, agent integration or web interface | `cargo build --locked` once to populate the cache, then `npm test`. Inspect affected screens in the app. |
| Desktop shell or packaging | `cargo fmt --manifest-path desktop/Cargo.toml --check` and `npm run desktop:build`. Verify the packaged app with a disposable workspace. |

For a complete local check of the reader and worker, run the following commands.

```sh
cargo build --locked
cargo fmt --check
cargo test --locked --offline
npm test
```

`npm test` runs the documentation checks, builds the reader offline and executes the Node test suite. To run one worker test file after building the reader, use `node --test desk/test/recovery.test.js`.

`npm start` fingerprints the packaged worker sources, web assets, Rust crates, build configuration and runtime. A matching stamp and complete package skip the build. A refresh builds both locked release targets, stages the package alongside the existing one and checks the inputs again before replacing it. A running copy can prevent replacement on Windows. Quit it from the tray when idle and retry. Run `node --test desk/test/desktop-build.test.js` to check refresh and recovery with disposable packages.

The optional container tests require a running Docker engine and the local image named by `baseImage` in [desk/policy.js](../desk/policy.js). Set `$env:HATT_DOCKER_TEST = '1'` in a separate PowerShell session before running `npm test` there. On Linux, run `HATT_DOCKER_TEST=1 npm test`. Otherwise these tests are skipped.

For browser development, `npm run web` serves the same interface on IPv4 loopback at `http://127.0.0.1:4317`. Use `npm stop` to stop that server. Set `HATT_PORT` for both commands to change the port. Desktop and browser instances take an exclusive lock on the same workspace.

## Comparing agent context settings

Run `node scripts/context-benchmark.mjs` for a local comparison of Inline with continuity off, Focused replies alone and the current defaults. The script creates a temporary Git project and workspace. A scripted client replaces the provider CLI and requests evidence through the worker's MCP tools. Each task runs three times per profile in rotating order. Set `HATT_TEST_PACKAGE=target/HATT` to use the packaged modules.

Add `--scripts` on a machine with a working local sandbox to include aggregation. The fixture grants a single approval per attempt for its exact offline script and generated timings file. The other profiles retrieve the data with file reads or paged lookups.

The report counts exact evidence checks, calls, tool reply bytes and median local elapsed time. The token estimate uses HATT's byte heuristic on the prompt, tool declarations, requests and replies, counting each once. Use `--samples` for JSON with the individual strings if you want to apply a tokenizer. The client follows known lookup strategies. These measurements exclude provider chat framing, repeated context, caching, model reasoning time and billing. They cannot predict answer quality on a real project.

## Diagnosing a run

Start with `npm run --silent inspect`, then inspect a request by number. Set `HATT_HOME` or pass `--home` for a disposable workspace. [The guide](guide.md#app-log-and-inspection) describes the report and log files.

- A check with status `error` has a `cause` of `timeout`, `stopped` or `environment` and produced no result. Only `failed` means the command returned its own nonzero exit code.
- Log entries at level `error` are bugs or crashes. Refused requests and expected provider problems use `warn`.
- Stack frames name files relative to the runtime. Match them to the commit in `app.lastStart`. A `dirty` build included uncommitted changes.
- Add new events through `AppLog` in [desk/app-log.js](../desk/app-log.js). Record identifiers, statuses and durations. Keep prompts, replies, patches and tool output in the database.

## Sandbox layer

Every agent CLI, offline command and check starts through `isolated()` in [desk/isolation.js](../desk/isolation.js). It builds one sandbox spec, documented at the top of [desk/backends.js](../desk/backends.js), and hands it to the backend for the current platform. There is no host fallback. Build arguments, paths and environment with pure functions that take the platform or `path.win32`/`path.posix`, so the Windows output can be tested on Linux.

- **Harness.** Add an adapter to `harnesses` in [desk/harnesses.js](../desk/harnesses.js). It declares `id`, `name`, the provider `domains`, whether HATT supplies `fileTools` or a `shell`, whether it supports `full` tools and whether it `enforcesBudget`. Its functions check the login (`requireLogin`), build the CLI arguments (`invocation`), decode the final reply (`decode`), count native tool events (`observe`), prepare host state outside the sandbox (`prepare`), such as a copy of the login without its refresh token in the session's scratch folder, and state what the sandbox must read and write (`sandbox`). Set `full` only when `observe()` recognizes every shell and edit event the CLI emits. **Run controls** take harness names and Full support from the adapters. These places still name harnesses: each backend's `kinds`, `available` in [desk/desk.js](../desk/desk.js), model discovery in `desk/models.js`, subscription usage in `desk/subscriptions.js` and `desk/decisions.js`, the provider login in `desk/codex-account.js`, and the name maps and connection editor in `web/roster.js`, `web/models.js`, `web/overview.js`, `web/decisions.js` and `web/workspace.js`.
- **Backend.** Add an object to `backends` in [desk/backends.js](../desk/backends.js) and return it from `backendFor()`. It needs `id`, `name`, `kinds` (the program kinds it runs) and `unsupported` (the message for any other kind). It also needs `locate` (the launcher), `endpointHost` (the address HATT's tool endpoint listens on), `network` (what a provider session can reach, shown in **Run controls**) and `scratchRoot`. `program` maps a resolved command to the launched program, `launch` turns a spec into launcher arguments and environment, and `failure` recognizes the launcher's own errors. `fullTools(env)` returns true only once the backend is verified as the boundary for a native shell. Until then `fullUnavailable` gives the reason shown in **Run controls** and in a refused run. Add the display name to `sandboxes` in `web/controls.js`.
- **Toolchain.** Add a pure profile function to [desk/toolchains.js](../desk/toolchains.js) that returns read-only roots, `PATH` entries and variables, and call it from `toolchainProfile()`. Probe the host outside the sandbox, never download and keep the home folder hidden. Commands, checks and Full sessions all receive the profile.

Cover each change with platform output tests in `desk/test/sandbox-layer.test.js`, `desk/test/toolchains.test.js` or `desk/test/full-tools.test.js`, and with a live case on the platform that runs it.

### Verifying Full tools on Windows

Full tools is refused on Windows because MXC lets a session reach every service on `127.0.0.1`, HATT's own web server included. `backends.mxc` in [desk/backends.js](../desk/backends.js) holds the capability. Its `fullTools` returns true only when `HATT_UNVERIFIED_WINDOWS_FULL=1`, which exists for this verification and never for real work.

The live case `a Full session writes only its workspace and scratch…` in `desk/test/full-tools.test.js` runs on Linux and, with that variable set, unchanged on Windows. It starts a Node program in the session sandbox with HATT's tool endpoint, a second HTTP service on `127.0.0.1` and a project with an ignored `node_modules`. It passes only when all of the following hold for both a writable and a read-only session:

- The tool endpoint does not listen on `127.0.0.1`, and the program reaches it.
- The second service is refused, both through the proxy and directly.
- A download through the proxy is refused.
- The program can write its scratch folder, and the workspace only when the session is writable. A write outside, and a read of a file outside, are refused.
- The installed Node and the project's `node_modules` work, with the toolchain folder on `PATH` ahead of the system folder (`/usr/bin` on Linux, `System32` on Windows). The linked `node_modules` is gone afterwards and the original is unchanged.

It does not check that the provider's domains are reachable. Today it fails on Windows: `endpointHost` returns `127.0.0.1` and the MXC network rule allows that whole address. On a Windows 11 machine with MXC, use a disposable `HATT_HOME` and repository, then follow these steps.

1. Change `endpointHost` for `mxc` to a random address in `127.0.0.0/8` other than `127.0.0.1`, as Linux does. In `launch`, allow only that literal address in the network rule, with local binding off, instead of `127.0.0.1`.
2. In a separate PowerShell session, set `$env:HATT_UNVERIFIED_WINDOWS_FULL = '1'` and run `node --test desk/test/full-tools.test.js desk/test/sandbox-layer.test.js desk/test/toolchains.test.js`. Update the Windows argument assertions in those files for the new rule. Every refusal in the live case must hold without changing it.
3. Run Claude Code and Codex in Full against a local mock provider, with an empty `CLAUDE_CONFIG_DIR` and no real login. Check that native commands and edits are counted and that the import skips ignored output.

Only then make `fullTools` return true for `mxc` and remove `fullUnavailable`. Update the availability assertions in `desk/test/full-tools.test.js` and `desk/test/tools-controls.test.js`, and the Windows paragraph in the [guide](guide.md#tools-mode).

## GitHub Actions

[CI](../.github/workflows/ci.yml) runs two Windows jobs in parallel on pull requests and pushes to `main`. You can also start it from the Actions tab. Pushing another commit to a pull request cancels its previous run.

- The **Reader and worker tests** job checks Rust formatting, runs Clippy with warnings treated as errors, runs the locked reader tests and calls `npm test` for documentation and worker tests.
- The **Windows desktop package** job checks formatting and runs Clippy for the desktop crate, builds the release package and verifies that the bundled reader reports its version and the worker answers a quit request. CI does not launch the GUI or publish a build.

Both jobs use Node.js 24 and the Rust toolchain in `rust-toolchain.toml`. There is no Linux job yet, so run the suite and build the package on Linux before changing code specific to it. Hosted tests set `HATT_SKIP_MXC=1` to skip cases that need the local sandbox on either platform. `npm test` supplies a throwaway Git identity when Git has none, so the suite also runs as a sandboxed project check. Leave it unset for normal local testing. Run the full suite on a compatible machine for changes to isolation, checks or review recovery. Docker and live project tests remain opt-in.

## Project test fixtures

Run `node --test desk/test/witness*.test.js` with the local sandbox available. The Go and Rust runtime cases need Windows or a Docker image. Set `HATT_WITNESS_LIVE=1` to exercise an end-to-end Node experiment on a disposable checkout. Set `HATT_WITNESS_TEST_RUNTIME=docker` to run the Node adapter cases in the stock Docker image. Set `HATT_WITNESS_GO_IMAGE` to an installed Linux Go image, such as `golang:1.26`, for the Go adapter case.

For the optional Vitest and Python cases, build the fixture images once with network access. Test execution uses the resulting local images offline.

```powershell
docker build -f desk/test/fixtures/witness/Dockerfile.vitest -t hatt-witness-vitest-fixture:local desk/test/fixtures/witness
docker build -f desk/test/fixtures/witness/Dockerfile.python -t hatt-witness-pytest-fixture:local desk/test/fixtures/witness
$env:HATT_WITNESS_VITEST_IMAGE = 'hatt-witness-vitest-fixture:local'
$env:HATT_WITNESS_PYTHON_IMAGE = 'hatt-witness-pytest-fixture:local'
$env:HATT_WITNESS_LIVE = '1'
node --test desk/test/witness*.test.js
```

For the Rust fixtures, use the installed default rustup toolchain with a working linker. The desktop worker case uses the locked `itoa` archive from the reader build. The Docker cases use an installed image. The two runtime switches work independently.

```powershell
$env:HATT_WITNESS_RUST_LIVE = '1'
$env:HATT_WITNESS_RUST_IMAGE = 'rust:1.100.1-slim-bookworm'
node --test desk/test/witness*.test.js desk/test/desktop.test.js
```

## Updating the feature index

Edit [the user guide](guide.md). Between the `features:start` and `features:end` comments, each level-two heading names an area. Its first paragraph supplies the summary in the README. A level-three heading adds a guide topic under that area. Use level four for subsections that need no index entry.

Use unique headings with words separated by spaces or hyphens. GitHub derives link targets from the headings. When a topic needs a separate page, keep its heading and a short description in the guide and link to the new page there. Keep drafts and developer instructions outside the published section.

- `npm run docs:watch` updates the README as you save changes to the guide.
- `npm run docs:sync` updates it once. Only the marked feature index is replaced.
- `npm run docs:check` checks the index and local links without rewriting files. It also runs before `npm test`.

Commit the guide and updated README together. Change platform availability and download links only after verifying the corresponding build.

## Custom command protocol

The JSON tool protocol below applies only to custom CLI connections. Each operation costs one call. A `patch` operation groups up to 16 exact replacements in one file. HATT validates every replacement in order before writing the file. The agent sees the remaining budget and a reminder to prioritize edits on the last call.

When edits use the last available calls and the only additional operation is a trailing Docker test identical to the required check, HATT logs it as **deferred**. The normal verification step requests permission and runs that check on the committed patch. This applies only without extra setup commands. For any other oversized batch HATT rejects the entire batch. With calls remaining, it asks once per session for a smaller batch. That reply counts toward model usage.

HATT substitutes `{model}`, `{effort}`, `{role}`, `{phase}` and `{mode}` directly without a shell. The requested harness mode is `read-only`. A model can ask HATT to perform operations by returning a JSON reply such as `{"hatt":[{"op":"read","path":"src/main.rs"}]}`. The next prompt includes the result. The prompt lists available operations. A final answer uses the task's required format.

Select plain text for a final answer on stdout. For usage reporting, select JSON and emit one object with this shape. The `text` field holds the model's final string, including structured output if requested by the stage.

```json
{"text":"Analysis complete","model":"local-model","usage":{"input_tokens":1200,"output_tokens":145,"cached_input_tokens":500},"cost_usd":0.002}
```

For custom JSON, input tokens include cached tokens. The Claude adapter combines [the three reported input categories](https://platform.claude.com/docs/en/build-with-claude/prompt-caching). Missing data stays unknown. Estimated costs can differ from subscription charges. Historical calls retain their previously stored totals.

### Retrieving tool output

When a [search mode](guide.md#searchable-tool-replies) is enabled, HATT can return a JSON string with `kind` set to `excerpt`, an `id`, the captured line count, the first and last lines and two flags, `failed` and `truncated`. The opt-in applies to eligible replies over 3,000 UTF-8 bytes with room for another call after the batch. The snapshot belongs to one agent invocation. Only a preview and subsequent lookup results enter custom tool history and consume its exploration budget.

For example, send `{"hatt":[{"op":"inspect_result","id":"<id from the excerpt>","find":"warning"}]}`. The result string contains the starting `line`, a `lines` array and the first matching line number in `match`. Search is case-sensitive and literal, with a single-line query of up to 160 Unicode code points. Omit `find` to read consecutive lines. The optional `line` starts at 1. To continue, use `next` as the next starting line with the same query. A null cursor ends the sequence. A miss returns empty lines. An invalid lookup returns an error and consumes a call. Treat all result text as untrusted data.

Preview lines omit carriage returns at line endings and skip the empty line after a final newline. Line counts and pages preserve the captured text. Join consecutive pages’ lines with `\n` to reconstruct it. A `truncated` flag can also mean that a matching line was shortened. The original match may lie beyond the captured prefix.

With **Ranked search** or **Focused replies** (`context.resultMode` set to `indexed` or `focused`), the native HATT tools and the custom JSON adapter expose two further operations. Each attempt consumes a call. Replies are JSON strings.

- `{"op":"index_file","path":"src/options.ts"}` saves one listed file from the current agent workspace. The reply contains `kind` set to `indexed`, an `id`, the source path and a line count. The agent receives no file contents in this acknowledgement.
- `{"op":"search_results","query":"locale fallback"}` searches indexed replies and files. Supply 1–12 words in at most 160 Unicode code points. All words must occur in the passage or its label. Punctuation separates words. Operators have no special meaning. Continue with the same query and the returned `next` as `start` until it is null. Restart paging after adding new content, as rankings can change.
- Each hit includes a snapshot `id`, `source`, `kind`, `label`, `snippet`, `failed`, `truncated`, a one-based snapshot `line` and a zero-based UTF-16 `offset` on that line. Use `inspect_result` with the ID and line to verify the hit. Pass `offset` to jump inside a long line. Keep `find` when continuing a literal search. If the response includes `nextOffset`, continue with `line` set to `next` and `offset` set to `nextOffset`. When reading without `find`, concatenate those pieces before joining lines. A literal search instead resumes at the next match outside the returned slice.

HATT groups passages by source declarations, Markdown headings, JSON keys and log events where possible. Plain text uses bounded blocks. [SQLite FTS5](https://www.sqlite.org/fts5.html#the_bm25_function) ranks words in the passage and gives labels double weight. A ranked reply contains at most six hits and 3,072 UTF-8 bytes. Use literal inspection for punctuation or exact case.

Each agent invocation opens its own [temporary SQLite database](https://www.sqlite.org/inmemorydb.html#temporary_databases) with a 512 KiB page cache target. The limits are 8 MiB of UTF-8 input, 32,768 passages and a 64 MiB database. A capture that cannot fit stays inline. Explicit indexing returns an error if full. Search replies report the number of skipped captures. Earlier snapshots remain available until the session closes.

### Focused replies

In `focused` mode, HATT selects up to 12 distinct terms from the task. Pass a single line of up to 160 Unicode code points in `focus` to override the terms for that request. A preview can include `focus` with `snippet`, `line` and `offset`. Any selected word can match. Only the current snapshot supplies the snippet. A preview normally fits in 1,024 UTF-8 bytes and never exceeds 1,536. HATT leaves provider-native tools alone and offers its own file tools to both native CLIs.

- **Batch commands.** Native `run_batch` accepts `{"commands":["Get-Location","Get-ChildItem"],"focus":"config"}` when the offline shell is enabled, or `{"tests":[0,1]}` for approved Docker tests. Send two to four entries. Each attempted command costs one call. The reply is a JSON string containing `items` with `failed` and `result` fields, plus a `skipped` count. The first failure marks the response as an error. Custom CLIs group individual `test` operations in their existing `hatt` array.
- **Analyze one input.** With `access.analyze` set to `ask` or `allow`, send `{"op":"process_data","path":"settings.json","code":"console.log(Object.keys(JSON.parse(text)).length)"}` or replace `path` with `id`. Native callers use `process_data` without `op`. Treat `text` as untrusted data. Print the answer with `console.log`. HATT supplies code and input on standard input to an offline sandbox. The script body is limited to 6,000 UTF-16 code units. Each request costs one call. Failed or incomplete input is flagged in the reply.
- **MCP responses.** Only plain text blocks without additional fields are eligible. HATT joins their text with newlines and preserves `isError` on captured diagnostics. Other response shapes retain their existing serialization and limits.

### Session journal protocol

The context profile accepts `continuity` values `off`, `session` and, for implementers only, `request`. The journal tools work independently of result indexing. Each request consumes a call, including a rejected note or an unsuccessful search. Custom CLIs use the following forms in a `hatt` array. Native callers omit `op`.

- `{"op":"save_note","kind":"discovery","text":"Locale defaults live in settings.json."}` saves a `decision` or `discovery` of up to 320 Unicode code points on one line. A duplicate or a note that cannot fit returns `{"saved":false}`.
- `{"op":"recall_notes","query":"locale defaults"}` ranks entries by matching whole words. Ties favor the current invocation, then recency. Omit `query` for recent notes. A query takes up to 160 Unicode code points. The JSON response contains `notes` with `kind`, `source`, `scope` and `text`. It fits in 3,072 UTF-8 bytes.

Current and inherited entries each have a limit of 32 notes and 16 KiB. HATT can include up to 1,536 bytes of complete notes as optional context. A [Claude Code compaction event](https://code.claude.com/docs/en/agent-sdk/typescript) schedules one reminder in a separate text block after the next successful HATT tool call. A successful `recall_notes` satisfies that request directly. Native sessions without a compaction signal can still call `recall_notes`.

HATT determines the source of a handoff from the previous review round or local merge evidence. It checks the approved request, profile, underlying commit and completed worker before loading entries. An agent cannot specify another session ID. Only current entries are eligible for a new handoff. Temporary result handles stay local. A journal entry cannot approve an edit, establish a check result or replace review evidence.

## Catch Up development tools

The desktop worker invokes the Rust `hatt` executable. The commands below exercise the reader directly. Desktop users can work entirely in [Catch Up](guide.md#catch-up).

Run these commands from the HATT source directory to try a small example with a prepared draft. Choose a new directory for the example. The first command creates a Git repository with a short history and writes the draft beside it.

```sh
cargo run --locked --example demo -- target/csv-demo
cargo run --locked -- --state-dir target/csv-demo/state catch-up --repo target/csv-demo/repo --base HEAD~2 --head HEAD~1 --draft target/csv-demo/draft-a-b.json
cargo run --locked -- --state-dir target/csv-demo/state status --repo target/csv-demo/repo
```

Open the file on the `html` line in a browser. Use the IDs in the brief to mark groups you understand and record questions. After `cargo build --locked`, the executable is under `target/debug/`. The commands below assume it is on your `PATH`.

```text
hatt catch-up --repo PATH --base REV --head REV [--draft FILE] [--out FILE]
hatt catch-up --repo PATH --head REV
hatt mark --brief ID --group ID --understood [--accept-limits]
hatt question add --brief ID --group ID --text TEXT [--anchor SIDE:PATH:START-END]
hatt question resolve --id ID --note TEXT
hatt status --repo PATH
hatt export --repo PATH --out FILE
```

By default, the CLI stores state in your user data directory. Use `hatt --state-dir DIR` before the subcommand to choose a different location outside the checkout you’re reading. Pass the same directory each time to revisit saved questions and checkpoints.

The desktop stores its own evidence under `~/.hatt-desk/history/` by default. To inspect that store, pass `--state-dir` with the full path to `history/`.

### Factual brief limits

- The CLI reads committed changes only. It ignores the working tree and runs no tests.
- HATT does not lazily fetch missing objects from partial clones. If needed objects are missing, use a complete local checkout.
- A brief reads up to 50 changed paths or 1 MiB of patch text. Past that it is partial and cannot move the checkpoint.
