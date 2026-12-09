//! Workspace file access for the explorer and editor.

use serde::Serialize;
use std::fs;
use std::path::Path;

#[derive(Serialize)]
pub struct Entry {
    name: String,
    path: String,
    is_dir: bool,
}

const HIDDEN: &[&str] = &[".git", ".DS_Store", "node_modules", "__pycache__", ".venv", "target"];

#[tauri::command]
pub fn list_dir(path: String) -> Result<Vec<Entry>, String> {
    let mut out: Vec<Entry> = fs::read_dir(&path)
        .map_err(|e| format!("{path}: {e}"))?
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if HIDDEN.contains(&name.as_str()) {
                return None;
            }
            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
            Some(Entry { path: e.path().to_string_lossy().into_owned(), name, is_dir })
        })
        .collect();
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

#[tauri::command]
pub fn read_text(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))
}

#[tauri::command]
pub fn write_text(path: String, contents: String) -> Result<(), String> {
    if let Some(parent) = Path::new(&path).parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(&path, contents).map_err(|e| format!("{path}: {e}"))
}

#[tauri::command]
pub fn path_exists(path: String) -> bool {
    Path::new(&path).exists()
}

#[tauri::command]
pub fn make_dir(path: String) -> Result<(), String> {
    fs::create_dir_all(&path).map_err(|e| format!("{path}: {e}"))
}

#[tauri::command]
pub fn home_dir() -> String {
    std::env::var("HOME").unwrap_or_else(|_| "/".into())
}

const SKIP_DIRS: &[&str] = &[
    ".git", "node_modules", "__pycache__", ".venv", "venv", "target", "dist", "build", ".next", ".mypy_cache",
    ".pytest_cache", "logs",
];

fn walk(dir: &Path, out: &mut Vec<String>, limit: usize) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        if out.len() >= limit {
            return;
        }
        let name = e.file_name().to_string_lossy().into_owned();
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() {
            if SKIP_DIRS.contains(&name.as_str()) || name.starts_with('.') && name != ".claude" {
                continue;
            }
            walk(&e.path(), out, limit);
        } else if ft.is_file() && name != ".DS_Store" {
            out.push(e.path().to_string_lossy().into_owned());
        }
    }
}

/// Every file under `root` (for Quick Open), skipping build/venv/vcs folders.
#[tauri::command]
pub async fn list_files(root: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        walk(Path::new(&root), &mut out, 30_000);
        out.sort();
        out
    })
    .await
    .map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct Hit {
    path: String,
    line: usize,
    text: String,
}

/// Case-insensitive plain-text search across the workspace's text files.
#[tauri::command]
pub async fn search_text(root: String, query: String) -> Result<Vec<Hit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let q = query.to_lowercase();
        let mut files = Vec::new();
        walk(Path::new(&root), &mut files, 30_000);
        files.sort();
        let mut hits = Vec::new();
        for f in files {
            let Ok(meta) = fs::metadata(&f) else { continue };
            if meta.len() > 2_000_000 {
                continue;
            }
            let Ok(text) = fs::read_to_string(&f) else { continue };
            for (i, l) in text.lines().enumerate() {
                if l.to_lowercase().contains(&q) {
                    hits.push(Hit { path: f.clone(), line: i + 1, text: l.trim().chars().take(200).collect() });
                    if hits.len() >= 2000 {
                        return hits;
                    }
                }
            }
        }
        hits
    })
    .await
    .map_err(|e| e.to_string())
}

/// Binary file contents (DataFlash .BIN logs, models) as a raw ArrayBuffer on the JS side — no base64/JSON overhead.
#[tauri::command]
pub fn read_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    fs::read(&path).map(tauri::ipc::Response::new).map_err(|e| format!("{path}: {e}"))
}
