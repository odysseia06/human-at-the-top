# Working in HATT

HATT coordinates coding agents across local Git repositories. The owner approves scope and controls every merge. The current desktop build targets Windows 11 and Linux. Keep platform-specific code close to the desktop, process and isolation adapters so the rest of the app can support other platforms.

Start with [the product brief](PRODUCT.md) for intent, [the user guide](docs/guide.md) for behavior and [the design guide](DESIGN.md) for interface changes. Check the implementation and tests before changing a contract.

## Where to work

| Change | Start here | Check alongside it |
| --- | --- | --- |
| Board, request views or agent settings | `web/app.js`, `web/workspace.js`, `web/roster.js` | `desk/desk.js` dispatch and the corresponding view data |
| Queue, checks, review or merge | `desk/workflow.js`, `desk/recovery.js` | `desk/convergence.js`, `desk/test/recovery.test.js` |
| Agent sessions, file access or budgets | `desk/runner.js`, `desk/native.js`, `desk/policy.js` | `desk/isolation.js`, `desk/backends.js`, `desk/harnesses.js`, `desk/staging.js`, `desk/sandbox.js`, `desk/meter.js` |
| Sandbox backends, harness adapters, toolchains or tools mode | `desk/backends.js`, `desk/harnesses.js`, `desk/toolchains.js`, `desk/harness-tools.js` | `desk/isolation.js`, `web/controls.js`, `desk/test/sandbox-layer.test.js`, `desk/test/full-tools.test.js` |
| Catch Up and shipped evidence | `desk/history.js`, `desk/shipment.js`, `src/app.rs` | `src/git_reader/`, `src/store.rs`, `tests/`, `web/shipment.js` |
| App log or inspection | `desk/app-log.js`, `desk/inspect.js` | `desk/redact.js`, `desktop/src/main.rs`, `desk/test/app-log.test.js` |
| Desktop lifecycle or packaging | `desktop/src/main.rs`, `desk/desktop.js`, `desktop/package.mjs` | `desk/local.js`, `desk/server.js`, `desk/test/desktop.test.js` |

## Contracts to preserve

- Keep each implementation in a separate clone. Check the target branch, base, working tree and reviewed head again at merge time. Only an explicit owner action may fast-forward the local branch.
- Both reviewers assess the same commit independently. A changed patch invalidates the old check and verdicts. A missing check requires explicit acknowledgement. A failed required check blocks the merge. A check that timed out, was stopped or could not run is not a failed check. It stops the run without a repair.
- Keep the review retry path narrow. A missing verdict and a reviewer’s objection have different recovery paths. Preserve previous evidence on interruption and leave restarted queues paused.
- Enforce file scope and tool permissions in the worker. Keep agent edits in the staged copy until validation succeeds. If isolation fails, report the failure. Never fall back to running the agent on the host.
- Full tools runs only for an adapter that opts in, on a backend verified as the boundary. Elsewhere a saved Full setting fails with the backend's reason and never runs Strict instead. Keep platform choices in backends and toolchains, build their arguments with pure functions and test the Windows output on any platform. Report a platform as verified only after running it there.
- Keep reading progress separate from approval. Preserve missing evidence and unknown usage as such. A code citation alone cannot establish a passing test.
- Reserve desktop worker stdout for newline-delimited JSON. Preserve request IDs and allow permission responses and cancellation while another request is pending.

## Making changes

Use a disposable repository with a local Git identity and a separate `HATT_HOME` for manual tests. Follow [the isolated setup](CONTRIBUTING.md#run-an-isolated-workspace). Avoid real queues, provider accounts, paid calls and private vaults in tests. Use synthetic fixtures for protocol changes.

Follow the surrounding JavaScript module style and Rust formatting. Keep UI and worker changes in sync. The desktop embeds `web/` and packages a copy of the worker. A successful browser test alone does not verify packaging.

Run the [checks for the area you changed](docs/development.md#build-and-test). Exercise the failure path when changing permissions, recovery or merge behavior. Report what you ran, what passed and any skipped checks.

Edit `docs/guide.md` for user-facing behavior. Run `npm run docs:sync` to regenerate the README feature index. Keep the development reader in [developer documentation](docs/development.md). Use real product terminology and keep test fixtures out of public examples.

Keep unrelated edits intact. Never add assistant signatures or co-author trailers.
