import { useEffect, useState } from "react";
import { shellApi } from "../../core/ipc";
import { cmds, loadCfg, parseProbe, saveCfg, type DeployCfg, type Probe } from "./deploy";
import { CHECKS, runDoctor, type Check } from "./doctor";
import { IconCheck, IconDot, IconPlay, IconPulse, IconRocket, IconTerminal, IconX } from "../../ui/Icons";

type Run = (cmd: string, title: string) => void;

const StateIcon = ({ s }: { s: Check["state"] }) => (
  <span className={`ic ${s}`}>
    {s === "ok" ? <IconCheck size={12} /> : s === "fail" ? <IconX size={12} /> : s === "warn" ? "!" : <IconDot size={6} />}
  </span>
);

// ------------------------------------------------------------------ Doctor

export function DoctorSection({ workspace, onRun, autoRun }: { workspace: string; onRun: Run; autoRun: number }) {
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    await runDoctor(workspace, (c) => setChecks((m) => ({ ...m, [c.id]: c })));
    setBusy(false);
  };
  useEffect(() => {
    if (autoRun) void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRun, workspace]);
  const list = CHECKS.map((c) => checks[c.id]).filter(Boolean);
  const bad = list.filter((c) => c.state === "fail").length;
  const warn = list.filter((c) => c.state === "warn").length;
  return (
    <>
      <div className="section-title">
        Health
        <span className="count">{list.length ? (bad ? `${bad} failing` : warn ? `${warn} to check` : "all good") : ""}</span>
      </div>
      {!list.length && <div className="note">Checks Python, pymavlink, SITL, Claude Code, SSH and that the mission code compiles.</div>}
      {list.map((c) => (
        <div className="check" key={c.id}>
          <StateIcon s={c.state} />
          <span className="lb">{c.label}</span>
          {c.fix && c.state !== "run" ? (
            <button className="fix" onClick={() => onRun(c.fix!.cmd, c.fix!.title)}>
              {c.fix.label}
            </button>
          ) : (
            <span />
          )}
          {c.detail && <span className="dt">{c.detail}</span>}
        </div>
      ))}
      <button className="btn block" onClick={() => void run()} disabled={busy}>
        <IconPulse size={14} /> {busy ? "Checking…" : list.length ? "Run checks again" : "Run health checks"}
      </button>
    </>
  );
}

// ------------------------------------------------------------------ Pi

const FLIGHT_CHECKS = [
  "Preview flight and SITL run of this exact mission landed on target (Mission → Preview / Run mission).",
  "Offline flight tests pass (Health → Offline flight tests → Run).",
  "Flight area is clear; people are at least 5 m away; the space is larger than area_m in mission.yaml.",
  "Battery is charged (≥ 16.0 V for 4S) and strapped down; props are on tight and spin the right way.",
  "Optical-flow sensor sees a textured, well-lit floor (not glass, not a uniform carpet).",
  "Someone is ready to cut power if the drone misbehaves — Stop (Ctrl-C) lands, it does not disarm.",
];

export function DeployPanel({ workspace, onRun, flash, doctorToken }: { workspace: string; onRun: Run; flash: (t: string, err?: boolean) => void; doctorToken: number }) {
  const [cfg, setCfg] = useState<DeployCfg | null>(null);
  const [probe, setProbe] = useState<Probe | null>(null);
  const [probeErr, setProbeErr] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [checklist, setChecklist] = useState<boolean[] | null>(null);

  useEffect(() => {
    void loadCfg(workspace).then(setCfg);
    setProbe(null);
    setProbeErr(null);
  }, [workspace]);

  useEffect(() => {
    if (!checklist) return;
    const k = (e: KeyboardEvent) => e.key === "Escape" && setChecklist(null);
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [checklist]);

  if (!cfg) return null;
  const set = (k: keyof DeployCfg, v: string) => setCfg({ ...cfg, [k]: k === "port" ? Number(v) || 22 : v.trim() });
  const persist = () => void saveCfg(workspace, cfg);
  const go = (cmd: string, title: string) => {
    persist();
    onRun(cmd, title);
  };

  const test = async () => {
    persist();
    setProbing(true);
    setProbeErr(null);
    try {
      const r = await shellApi.capture(cmds.probe(cfg), workspace, 12000);
      const p = parseProbe(r.stdout);
      setProbe(p);
      if (!p) {
        const msg = (r.stderr || r.stdout).trim().split("\n").pop() ?? "";
        setProbeErr(
          r.timed_out
            ? "Timed out — is the Pi on and on the same network?"
            : /Permission denied/i.test(msg)
              ? "SSH key not accepted — use “Copy SSH key” once (asks for the Pi password)."
              : msg || "Not reachable",
        );
      }
    } catch (e) {
      setProbeErr(String(e));
    }
    setProbing(false);
  };

  const yes = (k: string) => probe?.[k] === "yes";
  const throttled = probe?.THROTTLED && probe.THROTTLED !== "0x0" ? probe.THROTTLED : null;

  return (
    <>
      <div className="side-head">
        <IconRocket size={13} style={{ color: "var(--accent)" }} />
        <span>Raspberry Pi</span>
        <span className="grow" />
        <span style={{ display: "flex", alignItems: "center", gap: 6, letterSpacing: 0, textTransform: "none", fontWeight: 500 }}>
          <IconDot color={probe ? "var(--ok)" : probeErr ? "var(--err)" : "var(--text3)"} size={7} />
          {probe ? (yes("RUNNING") ? "flying" : "online") : probeErr ? "offline" : "unknown"}
        </span>
      </div>
      <div className="side-scroll">
        <div className="form" style={{ paddingTop: 10 }} onBlur={persist}>
          <label>Host</label>
          <input value={cfg.host} spellCheck={false} onChange={(e) => set("host", e.target.value)} placeholder="raspberrypi.local or 192.168.1.50" />
          <label>User</label>
          <input value={cfg.user} spellCheck={false} onChange={(e) => set("user", e.target.value)} />
          <label>Port</label>
          <input value={cfg.port} onChange={(e) => set("port", e.target.value)} />
          <label>Folder</label>
          <input value={cfg.dir} spellCheck={false} onChange={(e) => set("dir", e.target.value)} />
        </div>
        <div className="btn-row">
          <button className="btn primary" onClick={() => void test()} disabled={probing || !cfg.host}>
            {probing ? "Connecting…" : "Test connection"}
          </button>
          <button className="btn" onClick={() => go(cmds.copyKey(cfg), "ssh key → Pi")} title="Install your SSH key on the Pi (asks for its password once)">
            Copy SSH key
          </button>
        </div>
        {probeErr && <div className="note" style={{ color: "var(--err)" }}>{probeErr}</div>}
        {probe && (
          <div className="kv" style={{ paddingTop: 6 }}>
            <span>Board</span>
            <b title={probe.MODEL}>{(probe.MODEL || "?").replace("Raspberry Pi", "RPi").replace(/ Rev.*/, "")}</b>
            <span>Python</span>
            <b>{probe.PY?.replace("Python ", "") || "—"}</b>
            <span>UART /dev/ttyAMA0</span>
            <b style={{ color: yes("SERIAL") ? undefined : "var(--err)" }}>{yes("SERIAL") ? "yes" : "missing"}</b>
            <span>I2C /dev/i2c-1</span>
            <b style={{ color: yes("I2C") ? undefined : "var(--err)" }}>{yes("I2C") ? "yes" : "missing"}</b>
            <span>CPU temp</span>
            <b>{probe.TEMP || "—"}</b>
            {throttled && (
              <>
                <span>Power</span>
                <b style={{ color: "var(--warn)" }}>under-voltage {throttled}</b>
              </>
            )}
            <span>Project synced</span>
            <b>{yes("PROJECT") ? "yes" : "no"}</b>
            <span>Python env</span>
            <b>{yes("VENV") ? ".venv ready" : "not set up"}</b>
          </div>
        )}
        {probe && (!yes("SERIAL") || !yes("I2C")) && (
          <button className="btn block" onClick={() => go(cmds.enableIo(cfg), "Pi: enable I2C/UART")}>
            Enable I2C + UART (raspi-config, needs reboot)
          </button>
        )}

        <div className="section-title">Ship</div>
        <div className="btn-row">
          <button className="btn" onClick={() => go(cmds.sync(cfg), "Pi: sync")} title="rsync the project to the Pi (logs, .venv and CAD stay)">
            Sync code
          </button>
          <button className="btn" onClick={() => go(cmds.setup(cfg), "Pi: setup")} title="Create .venv on the Pi and install pymavlink, PyYAML and the sensor libraries">
            Set up Python
          </button>
        </div>
        <div className="btn-row">
          <button className="btn" onClick={() => go(`${cmds.sync(cfg)} && ${cmds.sensors(cfg)}`, "Pi: sensors")} title="Live table of every range sensor on the Pi — props OFF">
            Sensor bench test
          </button>
          <button className="btn" onClick={() => go(cmds.shell(cfg), `ssh ${cfg.host}`)}>
            <IconTerminal size={13} /> SSH shell
          </button>
        </div>

        <div className="section-title">Fly</div>
        <div className="btn-row">
          <button className="btn primary" onClick={() => setChecklist(FLIGHT_CHECKS.map(() => false))}>
            <IconPlay size={11} /> Sync & fly
          </button>
          <button className="btn" style={{ color: "var(--err)" }} onClick={() => go(cmds.stop(cfg), "Pi: stop")} title="Send Ctrl-C to mission.main on the Pi: the mission lands">
            Stop → land
          </button>
        </div>
        <button className="btn block" onClick={() => go(cmds.fetchLogs(cfg), "Pi: logs")}>
          Fetch flight logs
        </button>
        <div className="note">
          Runs <b>mission/main.py</b> on the Pi with <code>HANGAR_TARGET=real</code> in a terminal tab. Ctrl-C there, or <b>Stop → land</b>, makes
          the mission land. Settings live in <code>.hangar/deploy.json</code>.
        </div>

        <DoctorSection workspace={workspace} onRun={onRun} autoRun={doctorToken} />
      </div>

      {checklist && (
        <div className="checklist" onClick={() => setChecklist(null)}>
          <div onClick={(e) => e.stopPropagation()}>
            <h3>Pre-flight checklist</h3>
            <p>
              Real motors will spin on <b>{cfg.host}</b>. Tick every item.
            </p>
            {FLIGHT_CHECKS.map((c, i) => (
              <label key={i}>
                <input type="checkbox" checked={checklist[i]} onChange={() => setChecklist(checklist.map((v, k) => (k === i ? !v : v)))} />
                {c}
              </label>
            ))}
            <div className="acts">
              <button className="btn" onClick={() => setChecklist(null)}>
                Cancel
              </button>
              <button
                className="btn danger"
                disabled={!checklist.every(Boolean)}
                onClick={() => {
                  setChecklist(null);
                  go(`${cmds.sync(cfg)} && ${cmds.run(cfg)}`, "Pi: FLIGHT");
                  flash("Synced code and started the mission on the Pi");
                }}
              >
                Sync & fly
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
