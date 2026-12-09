mod fs;
pub mod mav;
mod pty;
mod py;
mod shell;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(pty::PtyState::default())
        .manage(mav::MavState::default())
        .manage(py::PyState::default())
        .invoke_handler(tauri::generate_handler![
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            fs::list_dir,
            fs::read_text,
            fs::read_bytes,
            fs::write_text,
            fs::path_exists,
            fs::make_dir,
            fs::home_dir,
            fs::list_files,
            fs::search_text,
            py::py_request,
            mav::mav_connect,
            mav::mav_disconnect,
            mav::sim_ranges,
            shell::run_capture,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Hangar");
}
