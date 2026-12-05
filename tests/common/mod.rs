//! Helpers for integration tests: invented fixture repositories and a runner
//! for the `hatt` binary.

#![allow(dead_code)]

mod fixture;

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

pub use fixture::*;

/// Runs the `hatt` binary against one state directory and checkout.
pub struct Hatt {
    pub state: PathBuf,
    pub root: PathBuf,
}

impl Hatt {
    pub fn new(repo_root: &Path, state: PathBuf) -> Hatt {
        Hatt {
            state,
            root: repo_root.to_path_buf(),
        }
    }

    pub fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_hatt"))
            .arg("--state-dir")
            .arg(&self.state)
            .args(args)
            .output()
            .expect("run hatt")
    }

    /// Runs and requires exit status 0; returns stdout.
    pub fn ok(&self, args: &[&str]) -> String {
        let out = self.run(args);
        assert!(
            out.status.success(),
            "hatt {args:?} failed ({:?}): {}",
            out.status.code(),
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    }

    /// Runs and requires exit status `code`; returns stderr.
    pub fn fails(&self, code: i32, args: &[&str]) -> String {
        let out = self.run(args);
        assert_eq!(
            out.status.code(),
            Some(code),
            "hatt {args:?}: {}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stderr).unwrap()
    }

    pub fn root(&self) -> &str {
        self.root.to_str().unwrap()
    }

    pub fn catch_up(&self, base: Option<&str>, head: &str) -> String {
        let mut args = vec!["catch-up", "--repo", self.root(), "--head", head];
        if let Some(base) = base {
            args.extend(["--base", base]);
        }
        self.ok(&args)
    }

    pub fn status(&self) -> String {
        self.ok(&["status", "--repo", self.root()])
    }

    /// Outstanding groups of the latest brief: (group id, title, needs --accept-limits).
    pub fn outstanding(&self) -> Vec<(String, String, bool)> {
        let status = self.status();
        let section = status
            .split("Outstanding groups")
            .nth(1)
            .expect("outstanding section")
            .split("Open questions")
            .next()
            .unwrap();
        section
            .lines()
            .skip(1)
            .filter(|l| l.starts_with("  "))
            .map(|l| {
                let l = l.trim();
                let (id, rest) = l.split_once(' ').unwrap();
                let limits = rest.contains("needs --accept-limits");
                let title = rest.split("  [").next().unwrap().trim().to_owned();
                (id.to_owned(), title, limits)
            })
            .collect()
    }

    pub fn mark(&self, brief: &str, group: &str, accept: bool) -> String {
        let mut args = vec!["mark", "--brief", brief, "--group", group, "--understood"];
        if accept {
            args.push("--accept-limits");
        }
        self.ok(&args)
    }

    /// Marks every outstanding group of the latest brief; returns the last output.
    pub fn mark_all(&self, brief: &str) -> String {
        let mut last = String::new();
        for (id, _, limits) in self.outstanding() {
            last = self.mark(brief, &id, limits);
        }
        last
    }

    pub fn group_for(&self, title_part: &str) -> String {
        self.outstanding()
            .into_iter()
            .find(|(_, title, _)| title.contains(title_part))
            .unwrap_or_else(|| panic!("no outstanding group for {title_part}"))
            .0
    }
}

pub fn field(stdout: &str, label: &str) -> String {
    stdout
        .lines()
        .find_map(|l| l.strip_prefix(label))
        .map(|v| v.trim().to_owned())
        .unwrap_or_else(|| panic!("no {label} in {stdout}"))
}

pub fn short(id: &str) -> &str {
    &id[..12]
}
