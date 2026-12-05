//! Builds the invented CSV-exporter repository the tests use, plus a sample
//! draft, so hatt can be tried by hand:
//!
//!     cargo run --locked --example demo -- DIR
//!
//! DIR must be new or empty. Nothing outside it is written.

#[path = "../tests/common/fixture.rs"]
#[allow(dead_code)]
mod fixture;

use std::path::PathBuf;
use std::process::ExitCode;

fn main() -> ExitCode {
    let Some(dir) = std::env::args_os().nth(1).map(PathBuf::from) else {
        eprintln!("usage: cargo run --example demo -- DIR");
        return ExitCode::from(2);
    };
    let dir = std::env::current_dir().unwrap().join(dir);
    if dir.read_dir().is_ok_and(|mut d| d.next().is_some()) {
        eprintln!("{} is not empty", dir.display());
        return ExitCode::from(2);
    }

    let repo = fixture::build_catch_up_repo(fixture::Fixture::at(&dir.join("repo")));
    let draft = dir.join("draft-a-b.json");
    let text = serde_json::to_string_pretty(&fixture::sample_draft(&repo)).unwrap();
    std::fs::write(&draft, text + "\n").unwrap();

    let root = repo.fx.root.display();
    let state = dir.join("state");
    let state = state.display();
    println!("Invented repository: {root}");
    println!("  A  {}  Add order and user CSV exporters", repo.a);
    println!("  B  {}  Share one date formatter and test it", repo.b);
    println!("  C  {}  Format timestamps in UTC near midnight", repo.c);
    println!("Sample draft for A..B: {}", draft.display());
    println!("The working tree has uncommitted edits; hatt ignores them.\n");
    println!("Try:");
    println!(
        "  hatt --state-dir \"{state}\" catch-up --repo \"{root}\" --base {} --head {} --draft \"{}\"",
        repo.a,
        repo.b,
        draft.display()
    );
    println!("  hatt --state-dir \"{state}\" status --repo \"{root}\"");
    println!(
        "  hatt --state-dir \"{state}\" question add --brief b1 --group csv-date-format --text \"Which time zone decides the date?\""
    );
    println!("  hatt --state-dir \"{state}\" mark --brief b1 --group csv-date-format --understood");
    println!("  (mark the remaining groups that status lists, then:)");
    println!("  hatt --state-dir \"{state}\" catch-up --repo \"{root}\" --head main");
    ExitCode::SUCCESS
}
