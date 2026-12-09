import { useCallback, useEffect, useState } from "react";
import { baseName, fsApi, joinPath, type Entry } from "../../core/ipc";
import { session } from "../../sim/session";
import { useStore, telemetryStore } from "../../core/store";
import { exportPreviewFlight, stamp, type FlightLog } from "./flightLog";
import { isBinLogName, parseBinLog } from "./binToFlightLog";
import { fromBase64 } from "./dataflash";
import { IconChart, IconReset } from "../../ui/Icons";

/**
 * Sidebar: flight logs in logs/ (newest first) — hangar_hal JSONL and ArduPilot DataFlash .BIN — plus SITL's
 * own .BIN logs in .sitl/logs/; save the last preview flight, fetch logs from the Pi.
 */
export function LogsPanel({
  workspace,
  refresh,
  onOpenLog,
  onFetchFromPi,
  flash,
  readBytesB64,
  onOpenParsed,
}: {
  workspace: string;
  refresh: number;
  /** Open a log by path (the app parses it; .BIN needs a byte reader there — see openLog.ts). */
  onOpenLog: (path: string) => void;
  onFetchFromPi: () => void;
  flash: (text: string, err?: boolean) => void;
  /** Binary reader; with it (and onOpenParsed) the panel parses .BIN logs itself. */
  readBytesB64?: (path: string) => Promise<string>;
  /** Show an already parsed log. */
  onOpenParsed?: (path: string, log: FlightLog) => void;
}) {
  const [logs, setLogs] = useState<Entry[] | null>(null);
  const [sitlLogs, setSitlLogs] = useState<Entry[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const tel = useStore(telemetryStore);
  const dir = joinPath(workspace, "logs");
  const sitlDir = joinPath(workspace, ".sitl/logs");

  const load = useCallback(async () => {
    try {
      if (!(await fsApi.exists(dir))) setLogs([]);
      else {
        const all = await fsApi.list(dir);
        setLogs(
          all
            .filter((e) => !e.is_dir && (e.name.endsWith(".jsonl") || isBinLogName(e.name)))
            .sort((a, b) => b.name.slice(-20).localeCompare(a.name.slice(-20))),
        );
      }
    } catch {
      setLogs([]);
    }
    try {
      const all = (await fsApi.exists(sitlDir)) ? await fsApi.list(sitlDir) : [];
      setSitlLogs(all.filter((e) => !e.is_dir && isBinLogName(e.name)).sort((a, b) => b.name.localeCompare(a.name)));
    } catch {
      setSitlLogs([]);
    }
  }, [dir, sitlDir]);
  useEffect(() => void load(), [load, refresh]);

  const open = async (path: string) => {
    if (!isBinLogName(path) || !readBytesB64 || !onOpenParsed) return onOpenLog(path);
    setBusy(path);
    try {
      onOpenParsed(path, parseBinLog(baseName(path), fromBase64(await readBytesB64(path))));
    } catch (e) {
      flash(`Cannot read ${baseName(path)}: ${e}`, true);
    } finally {
      setBusy(null);
    }
  };

  const canSave = session.frames.length > 1 && (tel?.phase === "LANDED" || tel?.phase === "IDLE" || !session.flying);
  const savePreview = async () => {
    const body = exportPreviewFlight();
    if (!body) return flash("Fly a preview first (⌘↵), then save it.", true);
    await fsApi.mkdir(dir);
    const p = joinPath(dir, `preview-${stamp()}.jsonl`);
    await fsApi.write(p, body);
    await load();
    onOpenLog(p);
  };

  return (
    <>
      <div className="side-head">
        <span>Flight logs</span>
        <span className="grow" />
        <button className="tb-btn" title="Refresh" onClick={() => void load()}>
          <IconReset size={13} />
        </button>
      </div>
      <div className="side-scroll">
        <div className="btn-row" style={{ paddingTop: 10 }}>
          <button className="btn" onClick={() => void savePreview()} disabled={!canSave} title="Save the last flight of the 3D preview as a log">
            Save preview flight
          </button>
          <button className="btn" onClick={onFetchFromPi} title="Copy logs/ from the Raspberry Pi (rsync over SSH)">
            Fetch from Pi
          </button>
        </div>
        <div className="section-title">
          logs/ <span className="count">{logs?.length ?? "…"}</span>
        </div>
        {logs?.length === 0 && (
          <div className="note">
            No logs yet. Every run of <b>mission/main.py</b> (SITL or the drone) writes <code>logs/flight-*.jsonl</code>; preview flights can be saved
            here too.
          </div>
        )}
        {logs?.map((l) => {
          const preview = l.name.startsWith("preview-");
          const bin = isBinLogName(l.name);
          const m = l.name.match(/(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/);
          return (
            <div key={l.path} className="log-item" onClick={() => void open(l.path)} title={l.path}>
              <IconChart size={13} />
              <span className="nm">{m ? `${m[3]}.${m[2]} ${m[4]}:${m[5]}:${m[6]}` : baseName(l.name)}</span>
              <span className={`tag${preview ? "" : " drone"}`}>{busy === l.path ? "…" : bin ? "bin" : preview ? "preview" : "flight"}</span>
            </div>
          );
        })}
        {sitlLogs.length > 0 && (
          <>
            <div className="section-title">
              .sitl/logs/ <span className="count">{sitlLogs.length}</span>
            </div>
            {sitlLogs.map((l) => (
              <div key={l.path} className="log-item" onClick={() => void open(l.path)} title={`${l.path} — ArduPilot DataFlash log written by SITL`}>
                <IconChart size={13} />
                <span className="nm">{l.name}</span>
                <span className="tag">{busy === l.path ? "…" : "sitl"}</span>
              </div>
            ))}
          </>
        )}
        <div className="note" style={{ paddingTop: 10 }}>
          Click a log for the analysis screen: track and route, altitude, speed vs. the obstacle speed cap, closest echoes, battery, holds — and
          one click to hand it to Claude. ArduPilot <code>.BIN</code> logs (SD card or SITL) open in the same viewer with flight modes,
          autopilot messages and parameters.
        </div>
      </div>
    </>
  );
}
