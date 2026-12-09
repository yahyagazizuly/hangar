import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { openUrl } from "@tauri-apps/plugin-opener";
import { onPty, ptyApi } from "../../core/ipc";
import { IconClose, IconPlus, IconSpark, IconTerminal } from "../../ui/Icons";

export interface TermInfo {
  id: string;
  title: string;
  kind: "shell" | "claude";
  command: string | null;
  alive: boolean;
}

const THEME = {
  background: "#181818",
  foreground: "#cccccc",
  cursor: "#cccccc",
  cursorAccent: "#181818",
  selectionBackground: "#264f78",
  black: "#000000",
  red: "#cd3131",
  green: "#0dbc79",
  yellow: "#e5e510",
  blue: "#2472c8",
  magenta: "#bc3fbc",
  cyan: "#11a8cd",
  white: "#e5e5e5",
  brightBlack: "#666666",
  brightRed: "#f14c4c",
  brightGreen: "#23d18b",
  brightYellow: "#f5f543",
  brightBlue: "#3b8eea",
  brightMagenta: "#d670d6",
  brightCyan: "#29b8db",
  brightWhite: "#e5e5e5",
};

function TermView({
  info,
  cwd,
  visible,
  onExit,
  onOutput,
}: {
  info: TermInfo;
  cwd: string | null;
  visible: boolean;
  onExit: (id: string) => void;
  onOutput?: (id: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const cb = useRef({ onExit, onOutput });
  cb.current = { onExit, onOutput };

  useEffect(() => {
    const el = host.current!;
    const term = new Terminal({
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
      fontSize: 12.5,
      lineHeight: 1.22,
      cursorBlink: true,
      macOptionIsMeta: true,
      scrollback: 10000,
      allowProposedApi: true,
      theme: THEME,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon((_e, uri) => void openUrl(uri)));
    term.open(el);
    termRef.current = term;
    fitRef.current = fit;
    try {
      fit.fit();
    } catch {}

    const off = onPty(
      info.id,
      (d) => {
        term.write(d);
        cb.current.onOutput?.(info.id);
      },
      () => {
        term.write("\r\n\x1b[2m[process exited]\x1b[0m\r\n");
        cb.current.onExit(info.id);
      },
    );
    ptyApi
      .spawn(info.id, cwd, info.command, term.cols, term.rows)
      .catch((e) => term.write(`\x1b[31mfailed to start: ${e}\x1b[0m\r\n`));
    const d1 = term.onData((d) => void ptyApi.write(info.id, d));
    const d2 = term.onResize(({ cols, rows }) => void ptyApi.resize(info.id, cols, rows));
    const ro = new ResizeObserver(() => {
      if (el.offsetParent) {
        try {
          fit.fit();
        } catch {}
      }
    });
    ro.observe(el);
    return () => {
      off();
      d1.dispose();
      d2.dispose();
      ro.disconnect();
      void ptyApi.kill(info.id);
      term.dispose();
    };
    // A terminal is started once per id; cwd/command changes need a new tab.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info.id]);

  useEffect(() => {
    if (!visible) return;
    requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
      } catch {}
      termRef.current?.focus();
    });
  }, [visible]);

  return <div ref={host} className="term" style={{ visibility: visible ? "visible" : "hidden" }} />;
}

export function TerminalPanel({
  terms,
  active,
  cwd,
  height,
  onActivate,
  onClose,
  onNewShell,
  onNewClaude,
  onExit,
  onOutput,
  telemetryOn = false,
  onTelemetry,
  telemetry,
}: {
  terms: TermInfo[];
  active: string | null;
  cwd: string | null;
  height: number;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onNewShell: () => void;
  onNewClaude: () => void;
  onExit: (id: string) => void;
  onOutput: (id: string) => void;
  /** Live Telemetry tab, shown before the terminals. */
  telemetryOn?: boolean;
  onTelemetry?: () => void;
  telemetry?: React.ReactNode;
}) {
  return (
    <div className="panel" style={{ height }}>
      <div className="panel-tabs">
        {onTelemetry && (
          <div className={`ptab${telemetryOn ? " on" : ""}`} onMouseDown={onTelemetry} title="Live telemetry (⌘⇧T)">
            <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 12h4l2-5 4 10 2-5h6" />
            </svg>
            Telemetry
          </div>
        )}
        {terms.map((t) => (
          <div
            key={t.id}
            className={`ptab${t.id === active && !telemetryOn ? " on" : ""}${t.kind === "claude" ? " claude" : ""}${t.alive ? "" : " dead"}`}
            onMouseDown={() => onActivate(t.id)}
          >
            {t.kind === "claude" ? <IconSpark size={13} /> : <IconTerminal size={13} />}
            {t.title}
            <button
              className="x"
              title="Close"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => onClose(t.id)}
            >
              <IconClose size={11} />
            </button>
          </div>
        ))}
        <button className="icon-btn" title="New terminal (⌘T)" onClick={onNewShell}>
          <IconPlus size={14} />
        </button>
        <div style={{ flex: 1 }} />
        <button className="icon-btn on" onClick={onNewClaude} title="Open Claude Code (⌘⇧C)">
          <IconSpark size={13} /> Claude Code
        </button>
      </div>
      <div className="panel-body">
        {terms.map((t) => (
          <TermView key={t.id} info={t} cwd={cwd} visible={t.id === active && !telemetryOn} onExit={onExit} onOutput={onOutput} />
        ))}
        {telemetryOn && <div className="panel-telemetry">{telemetry}</div>}
      </div>
    </div>
  );
}
