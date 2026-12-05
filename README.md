# Human-at-the-Top

`hatt` is a local, read-only CLI for catching up on committed changes in a Git checkout. It writes an offline HTML brief for a revision range, records which parts you understood and which questions are still open, and on the next run shows only what changed since your checkpoint.

Early work: commands and stored state will change.

## Build and test

```sh
cargo build --locked
cargo fmt --check
cargo test --locked --offline
```

Needs Rust 1.100.1 (pinned in `rust-toolchain.toml`), Git 2.31 or newer, and a C compiler for the bundled SQLite.

## Use

```text
hatt catch-up --repo PATH --base REV --head REV [--draft FILE] [--out FILE]
hatt catch-up --repo PATH --head REV
hatt mark --brief ID --group ID --understood [--accept-limits]
hatt question add --brief ID --group ID --text TEXT [--anchor SIDE:PATH:START-END]
hatt question resolve --id ID --note TEXT
hatt status --repo PATH
hatt export --repo PATH --out FILE
```

State is kept in your user data directory (or `--state-dir`), never in the checkout. To try it on an invented repository, run `cargo run --locked --example demo -- DIR`.

## Limits

- Only committed changes are read; the working tree is ignored, and no tests are run.
- A brief reads up to 50 changed paths or 1 MiB of patch text. Past that it is partial and cannot move the checkpoint.

## License

GPL-3.0. See [LICENSE](LICENSE).
