import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type Entry = { name: string; path: string; is_dir: boolean };

export const fsApi = {
  list: (path: string) => invoke<Entry[]>("list_dir", { path }),
  read: (path: string) => invoke<string>("read_text", { path }),
  write: (path: string, contents: string) => invoke<void>("write_text", { path, contents }),
  exists: (path: string) => invoke<boolean>("path_exists", { path }),
  mkdir: (path: string) => invoke<void>("make_dir", { path }),
  home: () => invoke<string>("home_dir"),
  /** Raw file bytes (arrives as an ArrayBuffer, no base64). */
  readBytes: async (path: string) => new Uint8Array(await invoke<ArrayBuffer>("read_bytes", { path })),
  /** Same, base64-encoded — for parsers that take a string. */
  readBytesB64: async (path: string) => {
    const b = new Uint8Array(await invoke<ArrayBuffer>("read_bytes", { path }));
    let s = "";
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return btoa(s);
  },
};

export const ptyApi = {
  spawn: (id: string, cwd: string | null, command: string | null, cols: number, rows: number) =>
    invoke<void>("pty_spawn", { id, cwd, command, cols, rows }),
  write: (id: string, data: string) => invoke<void>("pty_write", { id, data }),
  resize: (id: string, cols: number, rows: number) => invoke<void>("pty_resize", { id, cols, rows }),
  kill: (id: string) => invoke<void>("pty_kill", { id }),
};

export const mavApi = {
  connect: (address: string) => invoke<void>("mav_connect", { address }),
  disconnect: () => invoke<void>("mav_disconnect"),
  simRanges: (json: string) => invoke<void>("sim_ranges", { json }),
};

export type Captured = { code: number | null; stdout: string; stderr: string; timed_out: boolean };

/** Run a short shell command (login shell) and get its output; long/interactive work goes to a terminal. */
export const shellApi = {
  capture: (cmd: string, cwd: string | null = null, timeoutMs = 15000) =>
    invoke<Captured>("run_capture", { cmd, cwd, timeoutMs }),
};

/** Quote a string for a POSIX shell. */
export const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

type DataHandler = (data: string) => void;
const dataHandlers = new Map<string, DataHandler>();
const exitHandlers = new Map<string, () => void>();
let listening: Promise<UnlistenFn[]> | null = null;

/** One global listener fans PTY output out to the terminal that owns it. */
export function onPty(id: string, onData: DataHandler, onExit: () => void) {
  dataHandlers.set(id, onData);
  exitHandlers.set(id, onExit);
  if (!listening) {
    listening = Promise.all([
      listen<{ id: string; data: string }>("pty-data", (e) => dataHandlers.get(e.payload.id)?.(e.payload.data)),
      listen<string>("pty-exit", (e) => exitHandlers.get(e.payload)?.()),
    ]);
  }
  return () => {
    dataHandlers.delete(id);
    exitHandlers.delete(id);
  };
}

export const joinPath = (...parts: string[]) => parts.join("/").replace(/\/+/g, "/");
export const baseName = (p: string) => p.split("/").filter(Boolean).pop() ?? p;
export const extName = (p: string) => (baseName(p).includes(".") ? baseName(p).split(".").pop()!.toLowerCase() : "");
