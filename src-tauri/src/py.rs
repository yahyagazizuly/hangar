//! Python language service: a long-lived `assist.py` process (jedi + pyflakes) spoken to over
//! newline-delimited JSON. Requests are serialised; the process is (re)started on demand.

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex};

const SCRIPT: &str = include_str!("../py/assist.py");

struct Proc {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

#[derive(Default, Clone)]
pub struct PyState(Arc<Mutex<Option<Proc>>>);

fn python() -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    let venv = PathBuf::from(&home).join("Hangar/venv/bin/python");
    if venv.exists() {
        return venv.to_string_lossy().into_owned();
    }
    for p in ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"] {
        if PathBuf::from(p).exists() {
            return p.into();
        }
    }
    "python3".into()
}

fn spawn() -> Result<Proc, String> {
    let dir = std::env::temp_dir().join("hangar");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let script = dir.join("assist.py");
    std::fs::write(&script, SCRIPT).map_err(|e| e.to_string())?;
    let mut child = Command::new(python())
        .arg("-u")
        .arg(&script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("cannot start python: {e}"))?;
    let stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = BufReader::new(child.stdout.take().ok_or("no stdout")?);
    Ok(Proc { child, stdin, stdout })
}

fn roundtrip(p: &mut Proc, json: &str) -> Result<String, String> {
    p.stdin.write_all(json.as_bytes()).map_err(|e| e.to_string())?;
    p.stdin.write_all(b"\n").map_err(|e| e.to_string())?;
    p.stdin.flush().map_err(|e| e.to_string())?;
    let mut line = String::new();
    let n = p.stdout.read_line(&mut line).map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("python language service exited".into());
    }
    Ok(line)
}

#[tauri::command]
pub async fn py_request(state: tauri::State<'_, PyState>, json: String) -> Result<String, String> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = st.0.lock().map_err(|e| e.to_string())?;
        if guard.is_none() {
            *guard = Some(spawn()?);
        }
        match roundtrip(guard.as_mut().unwrap(), &json) {
            Ok(r) => Ok(r),
            Err(_) => {
                // Crashed or was killed: restart once and retry.
                if let Some(mut old) = guard.take() {
                    let _ = old.child.kill();
                }
                *guard = Some(spawn()?);
                roundtrip(guard.as_mut().unwrap(), &json)
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}
