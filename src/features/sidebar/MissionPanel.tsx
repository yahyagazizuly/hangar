import { useState } from "react";
import { parseTargetText, type MissionSpec } from "../../core/drone";
import { fcLogStore, liveStore, telemetryStore, useStore } from "../../core/store";
import type { Phase } from "../viewport/DroneScene";
import { IconDot, IconPlay, IconRadar, IconReset, IconTerminal } from "../../ui/Icons";

const fmt = (v: number | null | undefined, d = 2) => (v === null || v === undefined ? "—" : v.toFixed(d));

const STATES: { id: Phase; cond: string }[] = [
  { id: "TAKEOFF", cond: "altitude reached" },
  { id: "TURN", cond: "facing target" },
  { id: "FLY", cond: "within 10 cm" },
  { id: "LAND", cond: "on the ground" },
];

export function MissionPanel({
  mission,
  error,
  onPlay,
  onReset,
  onRunScript,
  onStartSitl,
  onSetTarget,
  onMissionControl,
  onProgramBuilder,
}: {
  mission: MissionSpec | null;
  error: string | null;
  onSetTarget: (x: number, y: number) => void;
  onMissionControl: () => void;
  onProgramBuilder?: () => void;
  onPlay: () => void;
  onReset: () => void;
  onRunScript: () => void;
  onStartSitl: () => void;
}) {
  const tel = useStore(telemetryStore);
  const phase = tel?.phase ?? "IDLE";
  const order: Phase[] = ["TAKEOFF", "TURN", "FLY", "LAND", "LANDED"];
  const idx = order.indexOf((phase === "HOLD" ? "FLY" : phase) as Phase);
  return (
    <>
      <div className="side-head">Mission</div>
      <div className="side-scroll">
        {!mission ? (
          <div className="note">{error ? `mission.yaml: ${error}` : "No mission.yaml in this folder."}</div>
        ) : (
          <>
            <div className="kv" style={{ paddingTop: 10 }}>
              <span>Target (x, y)</span>
              <b>
                {mission.target[0].toFixed(2)}, {mission.target[1].toFixed(2)} m
              </b>
              <span>Distance</span>
              <b>{Math.hypot(...mission.target).toFixed(2)} m</b>
              <span>Altitude</span>
              <b>{mission.altitude} m</b>
              <span>Cruise speed</span>
              <b>{mission.speed} m/s</b>
              <span>Safety limit</span>
              <b>{mission.safety} m</b>
              <span>Hold → land after</span>
              <b>{mission.holdTimeout} s</b>
              <span>Brake time</span>
              <b>{mission.brakeTime} s</b>
            </div>
            <TargetInput mission={mission} onSet={onSetTarget} onPlay={onPlay} />
            <button className="btn block" onClick={onMissionControl} title="Full flight screen: 3D map, camera, depth, obstacle map, instruments, replay (⌘⇧M)">
              <IconRadar size={14} /> Mission Control
            </button>
            {onProgramBuilder && (
              <button className="btn block" onClick={onProgramBuilder} title="Assemble a flight program from blocks, preview it, generate mission/program.py (⌘⇧B)">
                <IconPlay size={14} /> Program Builder
              </button>
            )}

            <div className="section-title">State machine</div>
            <div className="fsm">
              {STATES.map((s, i) => {
                const on = s.id === phase || (s.id === "FLY" && phase === "HOLD");
                return (
                  <div key={s.id}>
                    {i > 0 && <div className="fsm-link" />}
                    <div className={`fsm-node${on ? ` on ${phase}` : ""}${idx > i ? " done" : ""}`}>
                      {on && phase === "HOLD" ? "HOLD" : s.id}
                      <span className="cond">{on && phase === "HOLD" ? `blocked: ${tel?.blockedBy.join(", ")}` : s.cond}</span>
                    </div>
                  </div>
                );
              })}
            </div>

            <div style={{ display: "flex", gap: 6, padding: "4px 12px" }}>
              <button className="btn primary" style={{ flex: 1 }} onClick={onPlay}>
                <IconPlay size={12} /> Preview flight
              </button>
              <button className="btn" onClick={onReset} title="Reset">
                <IconReset size={14} />
              </button>
            </div>
            <div className="note">
              Kinematic preview in the 3D view, using the same state machine and safety rule as <b>mission/main.py</b>. It does not run
              ArduPilot.
            </div>

            <div className="section-title">Telemetry</div>
            <div className="kv">
              <span>Time</span>
              <b>{fmt(tel?.t, 1)} s</b>
              <span>Position</span>
              <b>
                {fmt(tel?.x)}, {fmt(tel?.y)} m
              </b>
              <span>Altitude</span>
              <b>{fmt(tel?.alt)} m</b>
              <span>Heading</span>
              <b>{fmt(tel?.heading, 0)}°</b>
              <span>To target</span>
              <b>{fmt(tel?.dist)} m</b>
            </div>

            <SitlSection onStartSitl={onStartSitl} onRunScript={onRunScript} />
          </>
        )}
      </div>
    </>
  );
}

export function TargetInput({
  mission,
  onSet,
  onPlay,
  compact,
}: {
  mission: MissionSpec | null;
  onSet: (x: number, y: number) => void;
  onPlay: () => void;
  compact?: boolean;
}) {
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const apply = (fly: boolean) => {
    const p = parseTargetText(text);
    if (!p) {
      setErr("Write x, y (e.g. 2, 3.5) or directions (forward 2 left 3 / вперёд 2 влево 3).");
      return;
    }
    const h = (mission?.area ?? 10) / 2;
    if (Math.abs(p[0]) > h || Math.abs(p[1]) > h) {
      setErr(`Outside the map: keep x and y within ±${h} m (area_m in mission.yaml).`);
      return;
    }
    setErr(null);
    onSet(Math.round(p[0] * 100) / 100, Math.round(p[1] * 100) / 100);
    setText("");
    if (fly) setTimeout(onPlay, 150); // let mission.yaml reload first
  };
  return (
    <>
      <div className="target-input">
        <input
          value={text}
          placeholder="Fly to… e.g. 2, 3  or  forward 2 left 3"
          spellCheck={false}
          onChange={(e) => {
            setText(e.target.value);
            setErr(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") apply(e.metaKey || e.ctrlKey);
          }}
        />
        <button className="btn" onClick={() => apply(false)} disabled={!text.trim()} title="Set the target (Enter)">
          Set
        </button>
        <button className="btn primary" onClick={() => apply(true)} disabled={!text.trim()} title="Set the target and preview the flight (⌘Enter)">
          <IconPlay size={11} />
        </button>
      </div>
      {(!compact || err) && (
        <div className={compact ? "mc-err" : "note"} style={err ? { color: "var(--err)" } : undefined}>
          {err ?? "Type where to fly (x right, y forward, metres) or click on the ground in the 3D view."}
        </div>
      )}
    </>
  );
}

// ------------------------------------------------------------------ SITL

function SitlSection({ onStartSitl, onRunScript }: { onStartSitl: () => void; onRunScript: () => void }) {
  const live = useStore(liveStore);
  const log = useStore(fcLogStore);
  const tel = useStore(telemetryStore);
  return (
    <>
      <div className="section-title">
        ArduPilot SITL
        <span className="count" style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <IconDot color={live ? "var(--ok)" : "var(--text3)"} size={7} />
          {live ? "live" : "offline"}
        </span>
      </div>
      {live ? (
        <div className="kv">
          <span>Mode</span>
          <b>
            {live.mode} · {live.armed ? "ARMED" : "disarmed"}
          </b>
          <span>EKF position (N, E)</span>
          <b>
            {live.north.toFixed(2)}, {live.east.toFixed(2)} m
          </b>
          <span>Altitude</span>
          <b>{(-live.down).toFixed(2)} m</b>
          <span>Rangefinder</span>
          <b>{live.rangefinder === null ? "—" : `${live.rangefinder.toFixed(2)} m`}</b>
          <span>Flow quality</span>
          <b>{live.flow_quality ?? "—"}</b>
          <span>Flow drift (vs truth)</span>
          <b>{tel?.drift === null || tel?.drift === undefined ? "—" : `${(tel.drift * 100).toFixed(1)} cm`}</b>
        </div>
      ) : (
        <div className="note">
          Real ArduCopter firmware with the same sensors as the drone: optical flow + rangefinder, no GPS (<code>sitl/hangar.parm</code>).
        </div>
      )}
      <div style={{ display: "flex", gap: 6, padding: "6px 12px" }}>
        <button className={`btn${live ? "" : " primary"}`} style={{ flex: 1 }} onClick={onStartSitl}>
          <IconTerminal size={14} /> {live ? "Restart SITL" : "Start SITL"}
        </button>
        <button className={`btn${live ? " primary" : ""}`} style={{ flex: 1 }} onClick={onRunScript} disabled={!live}>
          <IconPlay size={12} /> Run mission
        </button>
      </div>
      <div className="note">
        Runs <b>mission/main.py</b> with <code>HANGAR_TARGET=sim</code>. The 3D view follows ArduPilot and feeds the simulated range sensors
        back to <b>hangar_hal</b>.
      </div>
      {log.length > 0 && (
        <>
          <div className="section-title">Flight controller</div>
          <div className="fclog">
            {log.slice(-80).map((l, i) => (
              <div key={i} className={/prearm|arm:|fail|error|crash|bad|lost/i.test(l.text) ? "bad" : /hit ground|disarm|land/i.test(l.text) ? "warn" : ""}>
                {l.text}
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );
}

// ------------------------------------------------------------------ Claude
