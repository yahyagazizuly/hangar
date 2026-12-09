import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import "../features/editor/monaco";
import { baseName, fsApi, joinPath, ptyApi } from "../core/ipc";
import { createQuadProject } from "../core/template";
import { parseDrone, parseMission, setMissionTarget } from "../core/drone";
import { session } from "../sim/session";
import { fcLogStore, liveStore } from "../core/store";
import { EditorArea, type Doc } from "../features/editor/EditorArea";
import { Explorer } from "../features/explorer/Explorer";
import { ClaudePanel } from "../features/sidebar/ClaudePanel";
import { DronePanel } from "../features/sidebar/DronePanel";
import { MissionPanel } from "../features/sidebar/MissionPanel";
import { Splitter } from "../ui/Splitter";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { TerminalPanel, type TermInfo } from "../features/terminal/TerminalPanel";
import { Viewport } from "../features/viewport/Viewport";
// Mission Control is a full-screen mode: load its code only when it is first opened.
const ProgramBuilder = lazy(() => import("../features/program-builder/ProgramBuilder").then((m) => ({ default: m.ProgramBuilder })));
const DroneBuilder = lazy(() => import("../features/drone-builder/DroneBuilder").then((m) => ({ default: m.DroneBuilder })));
const LogViewer = lazy(() => import("../features/flight-logs/LogViewer"));
const ParamEditor = lazy(() => import("../features/params/ParamEditor"));
const GitDiff = lazy(() => import("../features/git/GitDiff"));
const TelemetryPanel = lazy(() => import("../features/telemetry/TelemetryPanel"));
const MissionControl = lazy(() => import("../features/mission-control/MissionControl").then((m) => ({ default: m.MissionControl })));
import { startTelemetryRecorder } from "../features/telemetry/recorder";
import { GitPanel } from "../features/git/GitPanel";
import { IconSourceControl } from "../features/git/icons";
import { LogsPanel } from "../features/flight-logs/LogsPanel";
import { type FlightLog } from "../features/flight-logs/flightLog";
import { isFlightLogPath, loadFlightLog } from "../features/flight-logs/openLog";
import { DeployPanel } from "../features/deploy/DeployPanel";
import { cmds as piCmds, loadCfg } from "../features/deploy/deploy";
import { Palette, type Command, type PaletteMode } from "../features/palette/Palette";
import { registerLanguageFeatures, setOpenHandler, setPyRoot } from "../features/editor/python";
import { Welcome } from "./Welcome";
import { useMavlink } from "./useMavlink";
import { ModeStatus, PhaseStatus, ProblemsStatus, PyStatus } from "./StatusBar";
import { clamp, useDebounced } from "./hooks";
import {
  IconDrone,
  IconFiles,
  IconFolder,
  IconPanel,
  IconRoute,
  IconSidebar,
  IconSpark,
  IconViewport,
  IconSearch,
  IconRocket,
  IconChart,
} from "../ui/Icons";

type Activity = "files" | "git" | "drone" | "mission" | "logs" | "deploy" | "claude";

const RECENT_KEY = "hangar.recent";
let termSeq = 0;

// Python from the shared Hangar venv when present (has pymavlink), else the system python3.
const PY = `PY="$HOME/Hangar/venv/bin/python"; [ -x "$PY" ] || PY=python3;`;
const SITL_CMD = "bash tools/sitl.sh";
const MISSION_CMD = `${PY} HANGAR_TARGET=sim "$PY" -m mission.main`;

// History exists before the Telemetry tab is first opened.
startTelemetryRecorder();

// ------------------------------------------------------------------ app

export default function App() {
  const [workspace, setWorkspace] = useState<string | null>(null);
  const [recent, setRecent] = useState<string[]>(() => JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]"));
  const [activity, setActivity] = useState<Activity>("files");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [panelOpen, setPanelOpen] = useState(true);
  const [viewportOpen, setViewportOpen] = useState(true);
  const [vpMax, setVpMax] = useState(false);
  const [palette, setPalette] = useState<PaletteMode | null>(null);
  const [recentFiles, setRecentFiles] = useState<string[]>([]);
  const [sideW, setSideW] = useState(272);
  const [vpW, setVpW] = useState(() => Math.round(window.innerWidth * 0.4));
  const [mcOpen, setMcOpen] = useState(false);
  const [dbOpen, setDbOpen] = useState(false);
  const [pbOpen, setPbOpen] = useState(false);
  const [panelH, setPanelH] = useState(250);
  const [logView, setLogView] = useState<{ path: string; log: FlightLog } | null>(null);
  const [logsRefresh, setLogsRefresh] = useState(0);
  const [doctorToken, setDoctorToken] = useState(0);
  const [telemetryOn, setTelemetryOn] = useState(false);
  const [paramsPath, setParamsPath] = useState<string | null | false>(false); // false = closed, null = pick automatically
  const [gitDiff, setGitDiff] = useState<{ path: string; staged: boolean } | null>(null);

  const [docs, setDocs] = useState<Record<string, Doc>>({});
  const [tabs, setTabs] = useState<string[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [reveal, setReveal] = useState<{ path: string; line: number; n: number } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [playToken] = useState(0); // flights start through `session.play()`
  const [resetToken, setResetToken] = useState(0);
  const [toast, setToast] = useState<{ text: string; err?: boolean } | null>(null);

  const [terms, setTerms] = useState<TermInfo[]>([]);
  const [activeTerm, setActiveTerm] = useState<string | null>(null);
  const claudeReady = useRef<{ id: string; lastOutput: number; queue: string[] } | null>(null);

  useMavlink(workspace);

  const flash = useCallback((text: string, err = false) => {
    setToast({ text, err });
    setTimeout(() => setToast(null), err ? 5000 : 2200);
  }, []);

  const dronePath = workspace ? joinPath(workspace, "drone.yaml") : "";
  const missionPath = workspace ? joinPath(workspace, "mission.yaml") : "";

  // ---------------------------------------------------------------- files

  const loadDoc = useCallback(async (p: string) => {
    const content = await fsApi.read(p);
    setDocs((d) => (d[p] ? d : { ...d, [p]: { content, saved: content } }));
  }, []);

  const openFile = useCallback(
    async (p: string, line?: number) => {
      try {
        await loadDoc(p);
        setTabs((t) => (t.includes(p) ? t : [...t, p]));
        setActive(p);
        setVpMax(false);
        setRecentFiles((r) => [p, ...r.filter((x) => x !== p)].slice(0, 30));
        if (line) setReveal({ path: p, line, n: Date.now() });
      } catch (e) {
        flash(String(e), true);
      }
    },
    [loadDoc, flash],
  );

  useEffect(() => {
    registerLanguageFeatures();
  }, []);
  useEffect(() => {
    setPyRoot(workspace);
  }, [workspace]);
  useEffect(() => {
    setOpenHandler((p, line) => void openFile(p, line));
  }, [openFile]);

  const saveDoc = useCallback(
    async (p: string, content?: string) => {
      const body = content ?? docs[p]?.content;
      if (body === undefined) return;
      try {
        await fsApi.write(p, body);
        setDocs((d) => ({ ...d, [p]: { content: body, saved: body } }));
      } catch (e) {
        flash(`Save failed: ${e}`, true);
      }
    },
    [docs, flash],
  );

  const closeTab = (p: string) => {
    const d = docs[p];
    if (d && d.content !== d.saved && !window.confirm(`${baseName(p)} has unsaved changes. Close anyway?`)) return;
    setTabs((t) => {
      const next = t.filter((x) => x !== p);
      if (active === p) setActive(next[Math.max(0, t.indexOf(p) - 1)] ?? null);
      return next;
    });
    if (p !== dronePath && p !== missionPath)
      setDocs((d) => {
        const { [p]: _gone, ...rest } = d;
        return rest;
      });
  };

  // ---------------------------------------------------------------- terminals

  const newTerm = useCallback((kind: "shell" | "claude", command: string | null = null, title?: string) => {
    const id = `t${++termSeq}`;
    const info: TermInfo = {
      id,
      kind,
      command: kind === "claude" ? "claude" : command,
      title: title ?? (kind === "claude" ? "Claude Code" : `zsh ${termSeq}`),
      alive: true,
    };
    setTerms((t) => [...t, info]);
    setActiveTerm(id);
    setTelemetryOn(false);
    setPanelOpen(true);
    if (kind === "claude") claudeReady.current = { id, lastOutput: 0, queue: [] };
    return id;
  }, []);

  const closeTerm = (id: string) => {
    setTerms((t) => {
      const next = t.filter((x) => x.id !== id);
      if (activeTerm === id) setActiveTerm(next[next.length - 1]?.id ?? null);
      return next;
    });
    if (claudeReady.current?.id === id) claudeReady.current = null;
  };

  const claudeTerm = terms.find((t) => t.kind === "claude" && t.alive);

  const openClaude = useCallback(() => {
    if (claudeTerm) {
      setActiveTerm(claudeTerm.id);
      setPanelOpen(true);
    } else newTerm("claude");
  }, [claudeTerm, newTerm]);

  const writePrompt = (id: string, text: string) => {
    // Bracketed paste keeps multi-line prompts in one message, then Enter submits.
    void ptyApi.write(id, `\x1b[200~${text}\x1b[201~`);
    setTimeout(() => void ptyApi.write(id, "\r"), 120);
  };

  const sendToClaude = (text: string) => {
    const c = claudeReady.current;
    if (claudeTerm && c && c.lastOutput && Date.now() - c.lastOutput < 600_000 && c.queue.length === 0) {
      writePrompt(claudeTerm.id, text);
      setActiveTerm(claudeTerm.id);
      setPanelOpen(true);
    } else if (claudeTerm && c) {
      c.queue.push(text);
      setActiveTerm(claudeTerm.id);
    } else {
      newTerm("claude");
      claudeReady.current!.queue.push(text);
      flash("Starting Claude Code… your prompt will be sent when it is ready");
    }
  };

  // Send queued prompts once Claude Code has started and gone quiet.
  useEffect(() => {
    const t = setInterval(() => {
      const c = claudeReady.current;
      if (c && c.queue.length && c.lastOutput && Date.now() - c.lastOutput > 1500) {
        writePrompt(c.id, c.queue.shift()!);
      }
    }, 300);
    return () => clearInterval(t);
  }, []);

  const runFile = useCallback(
    async (p: string) => {
      if (docs[p] && docs[p].content !== docs[p].saved) await saveDoc(p);
      const rel = workspace && p.startsWith(workspace + "/") ? p.slice(workspace.length + 1) : p;
      const mod = rel.endsWith(".py") && !rel.startsWith("/") && !rel.includes(" ") ? rel.slice(0, -3).replace(/\//g, ".") : null;
      const cmd = mod ? `${PY} HANGAR_TARGET=sim "$PY" -m ${mod}` : `${PY} "$PY" ${JSON.stringify(p)}`;
      newTerm("shell", cmd, `▶ ${baseName(p)}`);
    },
    [docs, saveDoc, workspace, newTerm],
  );

  const runCmd = useCallback((cmd: string, title: string) => void newTerm("shell", cmd, title), [newTerm]);

  const openLog = useCallback(
    async (p: string) => {
      try {
        setLogView({ path: p, log: await loadFlightLog(p, { readText: fsApi.read, readBytes: fsApi.readBytes }) });
      } catch (e) {
        flash(`Cannot read log: ${e}`, true);
      }
    },
    [flash],
  );

  const fetchPiLogs = useCallback(async () => {
    if (!workspace) return;
    newTerm("shell", piCmds.fetchLogs(await loadCfg(workspace)), "Pi: logs");
  }, [workspace, newTerm]);

  const openLatestLog = useCallback(async () => {
    if (!workspace) return;
    const dir = joinPath(workspace, "logs");
    const all = (await fsApi.exists(dir)) ? (await fsApi.list(dir)).filter((e) => isFlightLogPath(e.path)) : [];
    const last = all.sort((a, b) => b.name.slice(-20).localeCompare(a.name.slice(-20)))[0];
    if (last) void openLog(last.path);
    else flash("No flight logs in logs/ yet", true);
  }, [workspace, openLog, flash]);

  // ---------------------------------------------------------------- workspace

  const openWorkspace = useCallback(
    async (dir: string, isNew = false) => {
      if (!(await fsApi.exists(dir))) {
        flash(`Folder not found: ${dir}`, true);
        setRecent((r) => r.filter((x) => x !== dir));
        return;
      }
      setDocs({});
      setTabs([]);
      setActive(null);
      setTerms([]);
      setSelected(null);
      setRecentFiles([]);
      setWorkspace(dir);
      setRecent((r) => {
        const next = [dir, ...r.filter((x) => x !== dir)].slice(0, 6);
        localStorage.setItem(RECENT_KEY, JSON.stringify(next));
        return next;
      });
      const drone = joinPath(dir, "drone.yaml");
      const mission = joinPath(dir, "mission.yaml");
      const main = joinPath(dir, "mission/main.py");
      if (await fsApi.exists(drone)) await loadDoc(drone);
      if (await fsApi.exists(mission)) await loadDoc(mission);
      const first = [main, drone, mission];
      const exists = await Promise.all(first.map((p) => fsApi.exists(p)));
      const openNow = first.filter((_, i) => exists[i]);
      for (const p of openNow) await loadDoc(p);
      setTabs(openNow);
      setActive(openNow[0] ?? null);
      setActivity(isNew ? "drone" : "files");
      setTimeout(() => newTerm("shell"), 50);
    },
    [flash, loadDoc, newTerm],
  );

  useEffect(() => {
    const last = recent[0];
    if (last) void fsApi.exists(last).then((ok) => {
        if (ok) void openWorkspace(last);
      });
    // Restore once on start.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------------------------------------------------------------- drone / mission (live from editor buffers)

  const droneSrc = useDebounced(docs[dronePath]?.content ?? null, 150);
  const missionSrc = useDebounced(docs[missionPath]?.content ?? null, 150);
  const droneParsed = useMemo(() => (droneSrc === null ? null : parseDrone(droneSrc)), [droneSrc]);
  const missionParsed = useMemo(() => (missionSrc === null ? null : parseMission(missionSrc)), [missionSrc]);

  // Keep the last good spec on screen while the YAML is mid-edit.
  const lastSpec = useRef<ReturnType<typeof parseDrone> | null>(null);
  const lastMission = useRef<ReturnType<typeof parseMission> | null>(null);
  if (droneParsed?.ok) lastSpec.current = droneParsed;
  if (missionParsed?.ok) lastMission.current = missionParsed;
  if (droneSrc === null) lastSpec.current = null;
  if (missionSrc === null) lastMission.current = null;
  const spec = lastSpec.current?.ok ? lastSpec.current.value : null;
  const mission = lastMission.current?.ok ? lastMission.current.value : null;
  useEffect(() => session.setScene(spec, mission), [spec, mission]);
  const droneErr = droneParsed && !droneParsed.ok ? droneParsed.error : null;
  const missionErr = missionParsed && !missionParsed.ok ? missionParsed.error : null;

  const liveStatus =
    active === dronePath
      ? droneErr
        ? { ok: false, text: droneErr }
        : { ok: true, text: "live in 3D" }
      : active === missionPath
        ? missionErr
          ? { ok: false, text: missionErr }
          : { ok: true, text: "live in 3D" }
        : null;

  const pickTarget = useCallback(
    (x: number, y: number) => {
      const cur = docs[missionPath];
      if (!cur) return;
      const next = setMissionTarget(cur.content, x, y);
      void saveDoc(missionPath, next);
      flash(`Target set to ${x.toFixed(2)}, ${y.toFixed(2)} m`);
    },
    [docs, missionPath, saveDoc, flash],
  );

  const selectThing = useCallback(
    (id: string | null) => {
      setSelected(id);
      if (!id || !docs[dronePath]) return;
      const [kind, key] = id.split(":");
      const lines = docs[dronePath].content.split("\n");
      const re = kind === "sensor" ? new RegExp(`id:\\s*${key}\\b`) : new RegExp(`id:\\s*${key}\\s*,`);
      const idx = lines.findIndex((l) => re.test(l));
      if (idx >= 0) void openFile(dronePath, idx + 1);
    },
    [docs, dronePath, openFile],
  );

  const applyModel = useCallback(
    async (file: string) => {
      if (!workspace || !docs[dronePath]) return;
      const rel = file.startsWith(workspace + "/") ? file.slice(workspace.length + 1) : file;
      const src = docs[dronePath].content;
      const line = `model: ${JSON.stringify(rel)}`;
      const next = /^#?\s*model:.*$/m.test(src) ? src.replace(/^#?\s*model:.*$/m, line) : `${src.trimEnd()}\n${line}\n`;
      await saveDoc(dronePath, next);
      setActivity("drone");
      setSidebarOpen(true);
      flash(`Model: ${baseName(file)}`);
    },
    [workspace, docs, dronePath, saveDoc, flash],
  );

  const importModel = async () => {
    const f = await open({
      title: "Import CAD model",
      filters: [{ name: "3D model", extensions: ["stl", "obj", "glb", "gltf"] }],
    });
    if (typeof f === "string") await applyModel(f);
  };

  // ---------------------------------------------------------------- shortcuts

  const keyState = useRef({ active, saveDoc, openClaude, newTerm, runFile, workspace, vpMax });
  keyState.current = { active, saveDoc, openClaude, newTerm, runFile, workspace, vpMax };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = keyState.current;
      if (e.key === "F5" && s.active?.endsWith(".py")) return (e.preventDefault(), void s.runFile(s.active));
      if (e.key === "Escape" && s.vpMax && !document.querySelector(".palette")) return setVpMax(false);
      if (!e.metaKey || !s.workspace) return;
      const k = e.key.toLowerCase();
      if (k === "p" && e.shiftKey) return (e.preventDefault(), setPalette("commands"));
      if (k === "p") return (e.preventDefault(), setPalette("files"));
      if (k === "f" && e.shiftKey) return (e.preventDefault(), setPalette("search"));
      if ((k === "\\" || k === "|") && e.shiftKey) return (e.preventDefault(), setViewportOpen(true), setVpMax((v) => !v));
      if (k === "s" && document.querySelector(".pe, .gd, .fl")) return; // full-screen tools handle ⌘S themselves
      if (k === "s" && s.active) (e.preventDefault(), void s.saveDoc(s.active));
      else if (k === "b" && !e.shiftKey) (e.preventDefault(), setSidebarOpen((v) => !v));
      else if (k === "j") (e.preventDefault(), setPanelOpen((v) => !v));
      else if (k === "\\") (e.preventDefault(), setViewportOpen((v) => !v));
      else if (k === "enter") (e.preventDefault(), !liveStore.get() && session.play());
      else if (k === "m" && e.shiftKey) (e.preventDefault(), setMcOpen((v) => !v));
      else if (k === "b" && e.shiftKey) (e.preventDefault(), setPbOpen((v) => !v));
      else if (k === "d" && e.shiftKey) (e.preventDefault(), setDbOpen((v) => !v));
      else if (k === "c" && e.shiftKey) (e.preventDefault(), s.openClaude());
      else if (k === "t" && e.shiftKey) (e.preventDefault(), setPanelOpen(true), setTelemetryOn(true));
      else if (k === "t") (e.preventDefault(), s.newTerm("shell"));
      else if (k === "a" && e.shiftKey) (e.preventDefault(), setParamsPath(null));
      else if (k === "g" && e.shiftKey) (e.preventDefault(), setActivity("git"), setSidebarOpen(true));
      else if (k === "l" && e.shiftKey) (e.preventDefault(), setActivity("logs"), setSidebarOpen(true));
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // ---------------------------------------------------------------- render

  if (!workspace) {
    return (
      <div className="app" style={{ gridTemplateRows: "var(--titlebar) 1fr" }}>
        <div className="titlebar" data-tauri-drag-region>
          <div className="brand">
            <img src="/hangar.svg" /> HANGAR <small>IDE FOR DRONES</small>
          </div>
        </div>
        <Welcome onOpen={openWorkspace} recent={recent} />
        {toast && <div className={`toast${toast.err ? " err" : ""}`}>{toast.text}</div>}
      </div>
    );
  }

  const dirty = new Set(Object.entries(docs).filter(([, d]) => d.content !== d.saved).map(([p]) => p));
  const acts: { id: Activity; icon: ReactElement; label: string }[] = [
    { id: "files", icon: <IconFiles size={20} />, label: "Explorer" },
    { id: "git", icon: <IconSourceControl size={20} />, label: "Source Control (⌘⇧G)" },
    { id: "drone", icon: <IconDrone size={20} />, label: "Drone" },
    { id: "mission", icon: <IconRoute size={20} />, label: "Mission" },
    { id: "logs", icon: <IconChart size={20} />, label: "Flight Logs (⌘⇧L)" },
    { id: "deploy", icon: <IconRocket size={20} />, label: "Raspberry Pi & Health" },
    { id: "claude", icon: <IconSpark size={20} />, label: "Claude Code" },
  ];
  const project = baseName(workspace);
  const commands: Command[] = [
    { id: "quick", label: "Go to File…", keys: "⌘P", run: () => setPalette("files") },
    { id: "search", label: "Search: Find in Files", keys: "⌘⇧F", run: () => setPalette("search") },
    { id: "save", label: "File: Save", keys: "⌘S", run: () => active && void saveDoc(active) },
    { id: "run", label: "Python: Run Current File", keys: "F5", run: () => active?.endsWith(".py") && void runFile(active) },
    { id: "mission", label: "Mission: Run mission.main in SITL", run: () => newTerm("shell", MISSION_CMD, "mission (sim)") },
    { id: "sitl", label: "Mission: Start ArduPilot SITL", run: () => newTerm("shell", SITL_CMD, "SITL") },
    { id: "fly", label: "Viewport: Preview Flight", keys: "⌘↵", run: () => !liveStore.get() && session.play() },
    { id: "reset", label: "Viewport: Reset Preview", run: () => session.reset() },
    { id: "mc", label: "View: Mission Control", keys: "⌘⇧M", run: () => setMcOpen(true) },
    { id: "vpmax", label: "View: Toggle Maximized Viewport", keys: "⌘⇧\\", run: () => (setViewportOpen(true), setVpMax((v) => !v)) },
    { id: "vp", label: "View: Toggle Viewport", keys: "⌘\\", run: () => setViewportOpen((v) => !v) },
    { id: "side", label: "View: Toggle Sidebar", keys: "⌘B", run: () => setSidebarOpen((v) => !v) },
    { id: "panel", label: "View: Toggle Panel", keys: "⌘J", run: () => setPanelOpen((v) => !v) },
    { id: "explorer", label: "View: Show Explorer", run: () => (setActivity("files"), setSidebarOpen(true)) },
    { id: "drone", label: "View: Show Drone", run: () => (setActivity("drone"), setSidebarOpen(true)) },
    { id: "missionv", label: "View: Show Mission", run: () => (setActivity("mission"), setSidebarOpen(true)) },
    { id: "telemetry", label: "View: Live Telemetry", keys: "⌘⇧T", run: () => (setPanelOpen(true), setTelemetryOn(true)) },
    { id: "term", label: "Terminal: New Terminal", keys: "⌘T", run: () => newTerm("shell") },
    { id: "claude", label: "Claude Code: Open", keys: "⌘⇧C", run: openClaude },
    { id: "program", label: "Mission: Open Program Builder (blocks → Python)", keys: "⌘⇧B", run: () => setPbOpen(true) },
    { id: "builder", label: "Drone: Open Drone Builder (parts, thrust, flight time)", keys: "⌘⇧D", run: () => setDbOpen(true) },
    { id: "import", label: "Drone: Import CAD Model…", run: () => void importModel() },
    { id: "open", label: "File: Open Folder…", run: () => setWorkspace(null) },
    {
      id: "tplsync",
      label: "Project: Add Missing Template Files (Claude agents, /commands, tools)",
      run: () =>
        void createQuadProject(workspace).then(
          () => flash("Added missing template files — existing files were kept"),
          (e) => flash(String(e), true),
        ),
    },
    { id: "params", label: "ArduPilot: Edit Parameters (.parm)", keys: "⌘⇧A", run: () => setParamsPath(null) },
    { id: "git", label: "Git: Show Source Control", keys: "⌘⇧G", run: () => (setActivity("git"), setSidebarOpen(true)) },
    {
      id: "gitmsg",
      label: "Git: Generate Commit Message with Claude",
      run: () =>
        sendToClaude(
          "Look at `git diff --staged` (or `git status`/`git diff` if nothing is staged) and propose a commit message (imperative summary ≤ 72 chars, blank line, short why). Do not stage, commit or push — just print it.",
        ),
    },
    { id: "logs", label: "Logs: Show Flight Logs", keys: "⌘⇧L", run: () => (setActivity("logs"), setSidebarOpen(true)) },
    { id: "loglast", label: "Logs: Open Latest Flight Log", run: () => void openLatestLog() },
    { id: "logfetch", label: "Logs: Fetch Flight Logs from the Pi", run: () => void fetchPiLogs() },
    { id: "doctor", label: "Hangar: Run Health Checks (Doctor)", run: () => (setActivity("deploy"), setSidebarOpen(true), setDoctorToken((n) => n + 1)) },
    { id: "pi", label: "Pi: Show Raspberry Pi (sync, sensors, fly)", run: () => (setActivity("deploy"), setSidebarOpen(true)) },
    {
      id: "pisync",
      label: "Pi: Sync Code to the Raspberry Pi",
      run: () => void loadCfg(workspace).then((c) => newTerm("shell", piCmds.sync(c), "Pi: sync")),
    },
  ];

  return (
    <div className="app">
      <div className="titlebar" data-tauri-drag-region>
        <div className="brand">
          <img src="/hangar.svg" /> HANGAR
        </div>
        <button className="title-center" onClick={() => setPalette("files")} title="Quick open (⌘P)">
          <IconSearch size={13} />
          <b>{project}</b>
          {active && <span>— {active.replace(workspace + "/", "")}</span>}
        </button>
        <div className="title-right">
          <button className={`tb-btn${sidebarOpen ? " on" : ""}`} title="Sidebar (⌘B)" onClick={() => setSidebarOpen(!sidebarOpen)}>
            <IconSidebar size={15} />
          </button>
          <button className={`tb-btn${panelOpen ? " on" : ""}`} title="Panel (⌘J)" onClick={() => setPanelOpen(!panelOpen)}>
            <IconPanel size={15} />
          </button>
          <button className={`tb-btn${viewportOpen ? " on" : ""}`} title="Viewport (⌘\)" onClick={() => setViewportOpen(!viewportOpen)}>
            <IconViewport size={15} />
          </button>
        </div>
      </div>

      <div className="body">
        <div className="activity">
          {acts.map((a) => (
            <button
              key={a.id}
              className={`act${sidebarOpen && activity === a.id ? " on" : ""}`}
              title={a.label}
              onClick={() => {
                if (activity === a.id) setSidebarOpen(!sidebarOpen);
                else (setActivity(a.id), setSidebarOpen(true));
              }}
            >
              {a.icon}
              {a.id === "claude" && claudeTerm && <span className="badge" />}
            </button>
          ))}
          <div className="act-spacer" />
          <button className="act" title="Open another folder" onClick={() => setWorkspace(null)}>
            <IconFolder size={19} />
          </button>
        </div>

        {sidebarOpen && (
          <>
            <div className="sidebar" style={{ width: sideW }}>
              {activity === "files" && (
                <Explorer root={workspace} activePath={active} dirty={dirty} onOpen={(p) => void (isFlightLogPath(p) ? openLog(p) : p.endsWith(".parm") ? setParamsPath(p) : openFile(p))} />
              )}
              {activity === "git" && (
                <GitPanel
                  workspace={workspace}
                  onOpenDiff={(path, staged) => setGitDiff({ path, staged })}
                  onOpenFile={(p) => void openFile(p)}
                  flash={flash}
                  onAskClaude={sendToClaude}
                />
              )}
              {activity === "logs" && (
                <LogsPanel workspace={workspace} refresh={logsRefresh} onOpenLog={(p) => void openLog(p)} onFetchFromPi={() => void fetchPiLogs()}
                  flash={flash}
                  readBytesB64={fsApi.readBytesB64}
                  onOpenParsed={(p, log) => setLogView({ path: p, log })}
                />
              )}
              {activity === "deploy" && <DeployPanel workspace={workspace} onRun={runCmd} flash={flash} doctorToken={doctorToken} />}
              {activity === "drone" && (
                <DronePanel
                  spec={spec}
                  error={droneErr}
                  selected={selected}
                  safety={mission?.safety ?? 0.5}
                  onSelect={selectThing}
                  onImportModel={importModel}
                  onOpenBuilder={() => setDbOpen(true)}
                />
              )}
              {activity === "mission" && (
                <MissionPanel
                  mission={mission}
                  error={missionErr}
                  onSetTarget={pickTarget}
                  onMissionControl={() => setMcOpen(true)}
                  onProgramBuilder={() => setPbOpen(true)}
                  onPlay={() => session.play()}
                  onReset={() => setResetToken((n) => n + 1)}
                  onRunScript={() => {
                    const id = newTerm("shell", MISSION_CMD, "mission (sim)");
                    setActiveTerm(id);
                  }}
                  onStartSitl={() => {
                    // One SITL at a time: close the previous SITL tab first.
                    for (const t of terms) if (t.title === "SITL") closeTerm(t.id);
                    fcLogStore.set([]);
                    setTimeout(() => newTerm("shell", SITL_CMD, "SITL"), 300);
                  }}
                />
              )}
              {activity === "claude" && (
                <ClaudePanel
                  running={!!claudeTerm}
                  activeFile={active ? active.replace(workspace + "/", "") : null}
                  onOpen={openClaude}
                  onSend={sendToClaude}
                />
              )}
            </div>
            <Splitter dir="v" onDrag={(d) => setSideW((w) => clamp(w + d, 200, 520))} />
          </>
        )}

        <div className="main">
          <div className="work">
            {!(vpMax && viewportOpen) && <EditorArea
              workspace={workspace}
              tabs={tabs}
              active={active}
              docs={docs}
              liveStatus={liveStatus}
              reveal={reveal}
              onActivate={setActive}
              onClose={closeTab}
              onChange={(p, v) => setDocs((d) => ({ ...d, [p]: { ...d[p], content: v } }))}
              onSave={() => active && void saveDoc(active)}
              onRun={(p) => void runFile(p)}
            />}
            {viewportOpen && (
              <>
                {!vpMax && <Splitter dir="v" onDrag={(d) => setVpW((w) => clamp(w - d, 300, Math.max(300, (document.querySelector(".work")?.clientWidth ?? window.innerWidth) - 250)))} />}
                <Viewport
                  maximized={vpMax}
                  onToggleMax={() => setVpMax((v) => !v)}
                  onMissionControl={() => setMcOpen(true)}
                  width={vpW}
                  spec={spec}
                  mission={mission}
                  workspace={workspace}
                  selected={selected}
                  playToken={playToken}
                  resetToken={resetToken}
                  onSelect={selectThing}
                  onPickTarget={pickTarget}
                  onImportModel={importModel}
                  onDropModel={(f) => void applyModel(f)}
                />
              </>
            )}
          </div>
          {panelOpen && (
            <>
              <Splitter dir="h" onDrag={(d) => setPanelH((h) => clamp(h - d, 120, window.innerHeight - 260))} />
              <TerminalPanel
                terms={terms}
                active={activeTerm}
                cwd={workspace}
                height={panelH}
                onActivate={(id) => (setActiveTerm(id), setTelemetryOn(false))}
                telemetryOn={telemetryOn}
                onTelemetry={() => setTelemetryOn(true)}
                telemetry={
                  <ErrorBoundary label="Telemetry" onClose={() => setTelemetryOn(false)}>
                    <Suspense fallback={null}>
                      <TelemetryPanel workspace={workspace} onClose={() => setTelemetryOn(false)} />
                    </Suspense>
                  </ErrorBoundary>
                }
                onClose={closeTerm}
                onNewShell={() => newTerm("shell")}
                onNewClaude={openClaude}
                onExit={(id) => {
                  if (terms.find((x) => x.id === id)?.title === "Pi: logs") setLogsRefresh((n) => n + 1);
                  setTerms((t) => t.map((x) => (x.id === id ? { ...x, alive: false } : x)));
                }}
                onOutput={(id) => {
                  if (claudeReady.current?.id === id) claudeReady.current.lastOutput = Date.now();
                }}
              />
            </>
          )}
        </div>
      </div>

      <div className="statusbar">
        <ModeStatus />
        <div className="sb">{project}</div>
        {spec && (
          <div className="sb">
            <IconDrone size={12} /> {spec.name}
          </div>
        )}
        {(droneErr || missionErr) && <div className="sb err">⚠ {droneErr ? "drone.yaml" : "mission.yaml"}: invalid YAML</div>}
        <ProblemsStatus />
        <div className="sb grow" />
        <PhaseStatus />
        <PyStatus />
        <div className="sb">
          <IconSpark size={12} /> Claude {claudeTerm ? "on" : "off"}
        </div>
        {active && <div className="sb">{active.split(".").pop()?.toUpperCase()}</div>}
        <div className="sb">UTF-8</div>
      </div>
      {palette && (
        <Palette
          mode={palette}
          root={workspace}
          recentFiles={recentFiles}
          commands={commands}
          onOpenFile={(p, line) => void openFile(p, line)}
          onClose={() => setPalette(null)}
        />
      )}
      {toast && <div className={`toast${toast.err ? " err" : ""}`}>{toast.text}</div>}
      {pbOpen && (
        <ErrorBoundary label="Program Builder" onClose={() => setPbOpen(false)}>
          <Suspense fallback={null}>
            <ProgramBuilder
              workspace={workspace}
              mission={mission}
              onClose={() => setPbOpen(false)}
              onRunInSitl={(cmd) => newTerm("shell", cmd, "program (sim)")}
              onOpenFile={(p) => (setPbOpen(false), void openFile(p))}
            />
          </Suspense>
        </ErrorBoundary>
      )}
      {dbOpen && (
        <ErrorBoundary label="Drone Builder" onClose={() => setDbOpen(false)}>
          <Suspense fallback={null}>
            <DroneBuilder
              droneYaml={docs[dronePath]?.content ?? null}
              onClose={() => setDbOpen(false)}
              onApply={(yaml) => {
                void saveDoc(dronePath, yaml).then(() => flash("drone.yaml updated from the Drone Builder"));
              }}
            />
          </Suspense>
        </ErrorBoundary>
      )}
      {paramsPath !== false && (
        <ErrorBoundary label="Parameters" onClose={() => setParamsPath(false)}>
          <Suspense fallback={null}>
            <ParamEditor
              workspace={workspace}
              initialPath={paramsPath}
              onClose={() => setParamsPath(false)}
              onAskClaude={(prompt) => {
                setParamsPath(false);
                sendToClaude(prompt);
              }}
              flash={flash}
              onSaved={(p, text) => setDocs((d) => (d[p] ? { ...d, [p]: { content: text, saved: text } } : d))}
            />
          </Suspense>
        </ErrorBoundary>
      )}
      {gitDiff && (
        <ErrorBoundary label="Diff" onClose={() => setGitDiff(null)}>
          <Suspense fallback={null}>
            <GitDiff workspace={workspace} path={gitDiff.path} staged={gitDiff.staged} onClose={() => setGitDiff(null)} />
          </Suspense>
        </ErrorBoundary>
      )}
      {logView && (
        <ErrorBoundary label="Flight Log" onClose={() => setLogView(null)}>
          <Suspense fallback={null}>
            <LogViewer
              log={logView.log}
              onClose={() => setLogView(null)}
              onOpenRaw={() => {
                const p = logView.path;
                setLogView(null);
                void openFile(p);
              }}
              onAskClaude={() => {
                const rel = logView.path.replace(workspace + "/", "");
                setLogView(null);
                sendToClaude(
                  logView.log.source === "dataflash"
                    ? `Use the log-analyst agent on the ArduPilot DataFlash log ${rel} (read it with pymavlink / mavlogdump in ~/Hangar/venv). ` +
                        `Summarise modes and arming, EKF/optical-flow/rangefinder health, vibration, battery, every MSG/ERR, and suggest parameter changes for sitl/hangar.parm or the real FC.`
                    :
                  `Analyze the flight log ${rel} (JSONL, one record per mission loop tick; fields described in CLAUDE.md → Flight logs). ` +
                    `Summarise the flight phase by phase, explain every HOLD and any detour, check how close it came to obstacles versus safety_limit_m, ` +
                    `judge the landing accuracy, and propose concrete changes to mission.yaml or mission/*.py — most important first.`,
                );
              }}
            />
          </Suspense>
        </ErrorBoundary>
      )}
      {mcOpen && (
        <ErrorBoundary label="Mission Control" onClose={() => setMcOpen(false)}>
          <Suspense fallback={null}>
            <MissionControl spec={spec} mission={mission} onClose={() => setMcOpen(false)} onSetTarget={pickTarget} />
          </Suspense>
        </ErrorBoundary>
      )}
    </div>
  );
}
