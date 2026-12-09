//! Short, non-interactive shell commands whose output the UI needs as data
//! (environment checks, SSH reachability). Long or interactive work runs in a PTY terminal instead.

use serde::Serialize;
use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[derive(Serialize)]
pub struct Captured {
    code: Option<i32>,
    stdout: String,
    stderr: String,
    timed_out: bool,
}

/// Run `cmd` through the user's login shell (so Homebrew / ~/.local/bin are on PATH) and capture output.
/// Killed after `timeout_ms` (default 15 s).
#[tauri::command]
pub async fn run_capture(cmd: String, cwd: Option<String>, timeout_ms: Option<u64>) -> Result<Captured, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let mut c = Command::new(shell);
        c.arg("-lc").arg(&cmd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        if let Some(dir) = cwd.filter(|d| !d.is_empty()) {
            c.current_dir(dir);
        }
        let mut child = c.spawn().map_err(|e| format!("cannot start shell: {e}"))?;
        let mut out = child.stdout.take().unwrap();
        let mut err = child.stderr.take().unwrap();
        let t_out = std::thread::spawn(move || {
            let mut s = String::new();
            let _ = out.read_to_string(&mut s);
            s
        });
        let t_err = std::thread::spawn(move || {
            let mut s = String::new();
            let _ = err.read_to_string(&mut s);
            s
        });
        let limit = Duration::from_millis(timeout_ms.unwrap_or(15_000));
        let start = Instant::now();
        let mut timed_out = false;
        let status = loop {
            match child.try_wait() {
                Ok(Some(s)) => break Some(s),
                Ok(None) if start.elapsed() > limit => {
                    let _ = child.kill();
                    timed_out = true;
                    break child.wait().ok();
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(20)),
                Err(e) => return Err(e.to_string()),
            }
        };
        // Keep the tail; step forward to a char boundary so multi-byte UTF-8 is never split (would panic).
        let cap = |s: String| {
            if s.len() <= 64_000 {
                return s;
            }
            let mut i = s.len() - 64_000;
            while !s.is_char_boundary(i) {
                i += 1;
            }
            s[i..].to_string()
        };
        Ok(Captured {
            code: status.and_then(|s| s.code()),
            stdout: cap(t_out.join().unwrap_or_default()),
            stderr: cap(t_err.join().unwrap_or_default()),
            timed_out,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
