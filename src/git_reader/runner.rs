//! Bounded child-process execution: a timeout and a cap on captured output.
//!
//! This is the only place in the crate that waits on a child process. It knows
//! nothing about Git; `git_reader` builds the command.

use std::io::{self, Read};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// Stderr is only kept for error messages.
const MAX_STDERR: usize = 64 * 1024;

#[derive(Debug, Clone, Copy)]
pub(crate) struct RunLimits {
    pub timeout: Duration,
    pub max_stdout: usize,
}

#[derive(Debug)]
pub(crate) enum RunOutcome {
    Finished {
        status: ExitStatus,
        stdout: Vec<u8>,
        stderr: Vec<u8>,
    },
    TimedOut,
    OutputTooLarge,
}

/// Runs `cmd` with no stdin, capturing stdout and stderr. The child is killed
/// when it runs past `limits.timeout` or writes more than `limits.max_stdout`
/// bytes to stdout.
pub(crate) fn run(mut cmd: Command, limits: RunLimits) -> io::Result<RunOutcome> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn()?;

    let overflow = Arc::new(AtomicBool::new(false));
    let stdout_reader = spawn_reader(
        child.stdout.take().expect("stdout is piped"),
        limits.max_stdout,
        Some(Arc::clone(&overflow)),
    );
    let stderr_reader = spawn_reader(
        child.stderr.take().expect("stderr is piped"),
        MAX_STDERR,
        None,
    );

    let deadline = Instant::now() + limits.timeout;
    let mut pause = Duration::from_millis(1);
    let status = loop {
        if overflow.load(Ordering::SeqCst) || Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        if let Some(status) = child.try_wait()? {
            break Some(status);
        }
        thread::sleep(pause);
        pause = (pause * 2).min(Duration::from_millis(20));
    };

    let stdout = stdout_reader.join().unwrap_or_default();
    let stderr = stderr_reader.join().unwrap_or_default();

    if overflow.load(Ordering::SeqCst) {
        return Ok(RunOutcome::OutputTooLarge);
    }
    Ok(match status {
        Some(status) => RunOutcome::Finished {
            status,
            stdout,
            stderr,
        },
        None => RunOutcome::TimedOut,
    })
}

/// Reads at most `cap` bytes. When more arrive, sets `overflow` (if given)
/// and stops reading, which closes the pipe.
fn spawn_reader<R: Read + Send + 'static>(
    mut source: R,
    cap: usize,
    overflow: Option<Arc<AtomicBool>>,
) -> JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 64 * 1024];
        loop {
            match source.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    if buf.len() + n > cap {
                        let room = cap - buf.len();
                        buf.extend_from_slice(&chunk[..room]);
                        if let Some(flag) = &overflow {
                            flag.store(true, Ordering::SeqCst);
                        }
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        buf
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn kills_a_command_that_runs_too_long() {
        let mut cmd = Command::new("sleep");
        cmd.arg("10");
        let started = Instant::now();
        let outcome = run(
            cmd,
            RunLimits {
                timeout: Duration::from_millis(200),
                max_stdout: 1024,
            },
        )
        .unwrap();
        assert!(matches!(outcome, RunOutcome::TimedOut));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn stops_reading_unbounded_output() {
        let outcome = run(
            Command::new("yes"),
            RunLimits {
                timeout: Duration::from_secs(10),
                max_stdout: 64 * 1024,
            },
        )
        .unwrap();
        assert!(matches!(outcome, RunOutcome::OutputTooLarge));
    }
}
