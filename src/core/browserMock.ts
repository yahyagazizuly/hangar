/**
 * Dev-only: lets the UI run in a plain browser (http://localhost:1420) without the
 * Rust backend, using an in-memory copy of the quad template. Never loaded inside Tauri.
 */
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";

const ROOT = "/mock/ir5-quad";
const files = import.meta.glob("../../templates/quad/**/*", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;
const fsMap = new Map<string, string>();
for (const [k, v] of Object.entries(files)) fsMap.set(`${ROOT}/${k.replace("../../templates/quad/", "")}`, v);

const dirs = () => {
  const s = new Set<string>([ROOT]);
  for (const p of fsMap.keys()) {
    const parts = p.split("/");
    for (let i = 3; i < parts.length; i++) s.add(parts.slice(0, i).join("/"));
  }
  return s;
};

export function installBrowserMock() {
  localStorage.setItem("hangar.recent", JSON.stringify([ROOT]));
  mockWindows("main");
  mockIPC(
    (cmd, args: any) => {
      switch (cmd) {
        case "home_dir":
          return "/mock";
        case "path_exists":
          return fsMap.has(args.path) || dirs().has(args.path);
        case "read_text":
          if (!fsMap.has(args.path)) throw new Error(`not found: ${args.path}`);
          return fsMap.get(args.path);
        case "write_text":
          fsMap.set(args.path, args.contents);
          return null;
        case "make_dir":
          return null;
        case "list_files":
          return [...fsMap.keys()].sort();
        case "search_text": {
          const out: { path: string; line: number; text: string }[] = [];
          for (const [p, t] of fsMap) t.split("\n").forEach((l, i) => l.toLowerCase().includes(String(args.query).toLowerCase()) && out.push({ path: p, line: i + 1, text: l.trim() }));
          return out;
        }
        case "read_bytes":
          return new ArrayBuffer(0);
        case "run_capture":
          return { code: 1, stdout: "", stderr: "browser mock: no shell (runs for real in the app)", timed_out: false };
        case "py_request":
          return JSON.stringify({ ok: false, error: "no python in browser mock" });
        case "list_dir": {
          const out = new Map<string, boolean>();
          const prefix = args.path + "/";
          for (const d of dirs()) if (d.startsWith(prefix) && !d.slice(prefix.length).includes("/")) out.set(d, true);
          for (const f of fsMap.keys()) if (f.startsWith(prefix) && !f.slice(prefix.length).includes("/")) out.set(f, false);
          return [...out]
            .map(([path, is_dir]) => ({ path, is_dir, name: path.split("/").pop() }))
            .sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name!.localeCompare(b.name!));
        }
        case "pty_spawn":
          setTimeout(() => {
            const banner =
              args.command === "claude"
                ? "\x1b[38;2;255;178;36m✻\x1b[0m Claude Code (browser mock — runs for real in the app)\r\n\r\n> "
                : `\x1b[2m[browser mock terminal]\x1b[0m\r\n\x1b[36m~/ir5-quad\x1b[0m $ `;
            void emit("pty-data", { id: args.id, data: banner });
          }, 200);
          return null;
        case "pty_write":
          void emit("pty-data", { id: args.id, data: args.data === "\r" ? "\r\n$ " : args.data });
          return null;
        default:
          return null;
      }
    },
    { shouldMockEvents: true },
  );
}
