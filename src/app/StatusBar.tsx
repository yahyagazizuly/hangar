import { liveStore, telemetryStore, useStore } from "../core/store";
import { problemsStore, pyStatusStore } from "../features/editor/python";
import { IconError, IconWarn } from "../ui/Icons";

export function ModeStatus() {
  const live = useStore(liveStore);
  return <div className={`sb mode${live ? " live" : ""}`}>{live ? "◆ SITL LIVE" : "◆ PREVIEW"}</div>;
}

export function ProblemsStatus() {
  const p = useStore(problemsStore);
  return (
    <div className="sb" title="Errors and warnings in open files">
      <IconError size={12} /> {p.errors}
      <span className={p.warnings ? "warn-c" : ""} style={{ display: "inline-flex", alignItems: "center", gap: 4, marginLeft: 6 }}>
        <IconWarn size={12} /> {p.warnings}
      </span>
    </div>
  );
}

export function PyStatus() {
  const s = useStore(pyStatusStore);
  return (
    <div className={`sb${s.error ? " err" : ""}`} title={s.error ?? "Python language service: jedi + pyflakes"}>
      {s.ready ? `Python ${s.python ?? ""}` : s.error ? "Python: no language service" : "Python…"}
    </div>
  );
}

export function PhaseStatus() {
  const tel = useStore(telemetryStore);
  return tel && tel.phase !== "IDLE" ? <div className="sb mono">{tel.phase}</div> : null;
}
