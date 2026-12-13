//! Writing files: state locations, atomic output and UTC timestamps.
//!
//! Output goes to a temporary file in the destination directory first and is
//! moved to its final name only when complete, so a crash never leaves a
//! half-written brief under a real name.

use std::env;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::error::{Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Overwrite {
    /// The destination must not exist. Used for every path a person names.
    Refuse,
    /// Replace the destination atomically. Only for hatt's own state files.
    Replace,
}

/// Fails if `path` exists (as a file, directory or link) or its directory
/// does not. Lets callers check an output path before doing any work.
pub fn check_new_file(path: &Path) -> Result<()> {
    if path.symlink_metadata().is_ok() {
        return Err(Error::input(format!(
            "refusing to overwrite {}: it already exists",
            path.display()
        )));
    }
    let parent = parent_dir(path);
    if !parent.is_dir() {
        return Err(Error::input(format!(
            "cannot write {}: directory {} does not exist",
            path.display(),
            parent.display()
        )));
    }
    Ok(())
}

pub fn write_atomic(path: &Path, bytes: &[u8], overwrite: Overwrite) -> Result<()> {
    if overwrite == Overwrite::Refuse {
        check_new_file(path)?;
    }
    let parent = parent_dir(path);
    let io_error = |e: io::Error| Error::runtime(format!("cannot write {}: {e}", path.display()));
    let mut tmp = tempfile::Builder::new()
        .prefix(".hatt-")
        .suffix(".tmp")
        .tempfile_in(parent)
        .map_err(io_error)?;
    tmp.write_all(bytes).map_err(io_error)?;
    tmp.as_file().sync_all().map_err(io_error)?;
    match overwrite {
        Overwrite::Replace => tmp.persist(path).map(drop).map_err(|e| io_error(e.error)),
        Overwrite::Refuse => tmp.persist_noclobber(path).map(drop).map_err(|e| {
            if e.error.kind() == io::ErrorKind::AlreadyExists {
                Error::input(format!(
                    "refusing to overwrite {}: it already exists",
                    path.display()
                ))
            } else {
                io_error(e.error)
            }
        }),
    }
}

fn parent_dir(path: &Path) -> &Path {
    match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    }
}

/// The state directory: `explicit` if given, else the platform's per-user
/// data directory plus `hatt`. Relative paths are made absolute.
pub fn state_dir(explicit: Option<&Path>) -> Result<PathBuf> {
    let dir = match explicit {
        Some(dir) => dir.to_path_buf(),
        None => default_state_dir()?,
    };
    if dir.is_absolute() {
        Ok(dir)
    } else {
        let cwd = env::current_dir()
            .map_err(|e| Error::runtime(format!("cannot read the current directory: {e}")))?;
        Ok(cwd.join(dir))
    }
}

fn default_state_dir() -> Result<PathBuf> {
    let var = |name: &str| {
        env::var_os(name)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    };
    let base = if cfg!(windows) {
        var("LOCALAPPDATA").or_else(|| var("APPDATA"))
    } else if cfg!(target_os = "macos") {
        var("HOME").map(|h| h.join("Library").join("Application Support"))
    } else {
        var("XDG_DATA_HOME")
            .filter(|p| p.is_absolute())
            .or_else(|| var("HOME").map(|h| h.join(".local").join("share")))
    };
    base.map(|b| b.join("hatt")).ok_or_else(|| {
        Error::input("cannot find a user data directory for hatt's state; pass --state-dir")
    })
}

/// Refuses a state directory inside the checkout: hatt never writes there.
pub fn ensure_outside_checkout(state: &Path, checkout: &Path) -> Result<()> {
    require_outside_checkout(state, checkout, "state directory", "--state-dir")
}

/// Validates an explicit output before the command opens or creates state.
pub fn check_checkout_output(path: &Path, checkout: &Path) -> Result<()> {
    check_new_file(path)?;
    // The file does not exist. Resolve the directory in which the temporary
    // file and the final output will be written.
    require_outside_checkout(parent_dir(path), checkout, "output directory", "--out")
}

fn require_outside_checkout(path: &Path, checkout: &Path, kind: &str, option: &str) -> Result<()> {
    let checkout_canonical = std::fs::canonicalize(checkout).map_err(|e| {
        Error::input(format!(
            "cannot resolve checkout {}: {e}",
            checkout.display()
        ))
    })?;
    if resolve_existing_prefix(path)?.starts_with(&checkout_canonical) {
        return Err(Error::input(format!(
            "the {kind} {} is inside the checkout {}; hatt does not write to the \
             checkout. Choose a {option} elsewhere.",
            path.display(),
            checkout.display()
        )));
    }
    Ok(())
}

/// Resolve the deepest existing ancestor. If the rest is missing, it consists
/// of normal child components and cannot already contain the existing checkout.
/// Use filesystem-canonical paths on both sides, including Windows verbatim
/// prefixes and actual filesystem spelling; compare whole path components.
fn resolve_existing_prefix(path: &Path) -> Result<PathBuf> {
    let mut existing = path;
    loop {
        match std::fs::canonicalize(existing) {
            Ok(canonical) => return Ok(canonical),
            Err(e) => {
                // Do not guess through a broken link, an inaccessible path,
                // or an unresolved ".." that could escape a missing parent.
                if e.kind() == io::ErrorKind::NotFound
                    && matches!(
                        existing.symlink_metadata(),
                        Err(e) if e.kind() == io::ErrorKind::NotFound
                    )
                    && existing.file_name().is_some()
                    && let Some(parent) = existing.parent()
                {
                    existing = if parent.as_os_str().is_empty() {
                        Path::new(".")
                    } else {
                        parent
                    };
                    continue;
                }
                return Err(Error::input(format!(
                    "cannot resolve write location {}: {e}",
                    path.display()
                )));
            }
        }
    }
}

/// The current time in UTC, RFC 3339 with seconds: `2026-12-05T09:30:00Z`.
pub fn now_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_utc(secs)
}

pub fn format_utc(unix_secs: u64) -> String {
    let days = (unix_secs / 86_400) as i64;
    let rem = unix_secs % 86_400;
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// Days since 1970-01-01 to a proleptic Gregorian date (Howard Hinnant's algorithm).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_utc_dates() {
        assert_eq!(format_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_utc(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(format_utc(1_798_761_599), "2026-12-31T23:59:59Z");
    }

    #[test]
    fn refuses_to_overwrite_and_replaces_when_asked() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("brief one.html");
        write_atomic(&path, b"first", Overwrite::Refuse).unwrap();
        let err = write_atomic(&path, b"second", Overwrite::Refuse).unwrap_err();
        assert!(matches!(err, Error::Input(_)));
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
        write_atomic(&path, b"third", Overwrite::Replace).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"third");
        // No temporary files are left behind.
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn refuses_missing_directory() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("missing").join("x.html");
        assert!(matches!(
            write_atomic(&path, b"x", Overwrite::Refuse),
            Err(Error::Input(_))
        ));
    }

    #[test]
    fn state_inside_checkout_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let checkout = std::fs::canonicalize(dir.path()).unwrap();
        let inside = checkout.join("not-yet").join("state");
        assert!(ensure_outside_checkout(&inside, &checkout).is_err());
        let outside = tempfile::tempdir().unwrap();
        assert!(ensure_outside_checkout(&outside.path().join("state"), &checkout).is_ok());
    }

    #[test]
    fn state_uses_path_components_and_existing_case() {
        let dir = tempfile::tempdir().unwrap();
        let checkout = dir.path().join("ReviewRepo");
        std::fs::create_dir(&checkout).unwrap();
        let canonical = std::fs::canonicalize(&checkout).unwrap();
        for root in [&checkout, &canonical] {
            for state_root in [&checkout, &canonical] {
                let inside = state_root.join("missing").join("state");
                assert!(ensure_outside_checkout(&inside, root).is_err());
            }
            let sibling = dir.path().join("ReviewRepo backup").join("state");
            assert!(ensure_outside_checkout(&sibling, root).is_ok());
        }

        // A case-alias is the same directory on normal Windows volumes, but
        // must not be conflated on a case-sensitive filesystem.
        let alias = dir.path().join("reviewrepo").join("state");
        assert_eq!(
            ensure_outside_checkout(&alias, &checkout).is_err(),
            alias.parent().unwrap().is_dir()
        );
    }

    #[test]
    fn state_does_not_guess_through_an_unresolved_parent() {
        let dir = tempfile::tempdir().unwrap();
        let checkout = dir.path().join("repo");
        std::fs::create_dir(&checkout).unwrap();
        let state = dir
            .path()
            .join("missing")
            .join("..")
            .join("repo")
            .join("state");
        assert!(ensure_outside_checkout(&state, &checkout).is_err());
        assert!(!dir.path().join("missing").exists());
    }
}
