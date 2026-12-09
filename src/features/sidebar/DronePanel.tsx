import type { DroneSpec } from "../../core/drone";
import { cadStore, telemetryStore, useStore } from "../../core/store";
import { KIND_COLOR } from "../viewport/DroneScene";
import { IconDot, IconUpload } from "../../ui/Icons";

const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`;

export function DronePanel({
  spec,
  error,
  selected,
  safety,
  onSelect,
  onImportModel,
  onOpenBuilder,
}: {
  spec: DroneSpec | null;
  error: string | null;
  selected: string | null;
  safety: number;
  onSelect: (id: string) => void;
  onImportModel: () => void;
  onOpenBuilder?: () => void;
}) {
  const tel = useStore(telemetryStore);
  const cad = useStore(cadStore);
  if (!spec)
    return (
      <>
        <div className="side-head">Drone</div>
        <div className="note">{error ? `drone.yaml: ${error}` : "No drone.yaml in this folder."}</div>
        {onOpenBuilder && (
          <div style={{ padding: "0 12px" }}>
            <button className="btn block" onClick={onOpenBuilder}>
              Build a drone from parts…
            </button>
          </div>
        )}
      </>
    );
  const kg = spec.mass / 1000;
  return (
    <>
      <div className="side-head">
        <span>Drone</span>
      </div>
      <div className="side-scroll">
        <div className="section-title">{spec.name}</div>
        <div className="kv">
          <span>Frame</span>
          <b>X · {spec.wheelbase} mm</b>
          <span>Take-off mass</span>
          <b>{spec.mass ? `${spec.mass} g` : "—"}</b>
          <span>Propellers</span>
          <b>{spec.propIn}"</b>
          <span>Battery</span>
          <b>
            {spec.battery.cells}S · {spec.battery.capacity} mAh
          </b>
          <span>Hover thrust / motor</span>
          <b>{kg ? `${((kg * 1000) / spec.motors.length).toFixed(0)} g` : "—"}</b>
        </div>

        <div className="section-title">
          Motors <span className="count">{spec.motors.length}</span>
        </div>
        {spec.motors.map((m) => (
          <div key={m.id} className={`row${selected === `motor:${m.id}` ? " on" : ""}`} onClick={() => onSelect(`motor:${m.id}`)}>
            <IconDot color={m.spin === "cw" ? "var(--accent)" : "var(--cyan)"} />
            Motor {m.id}
            <span className="tag">{m.spin.toUpperCase()}</span>
            <span className="meta">
              {m.pos[0]}, {m.pos[1]}
            </span>
          </div>
        ))}

        <div className="section-title">
          Sensors <span className="count">{spec.sensors.length}</span>
        </div>
        {spec.sensors.map((s) => {
          const d = tel?.ranges[s.id];
          const close = d !== null && d !== undefined && s.kind !== "flow" && d < safety;
          const pct = d === null || d === undefined ? 0 : Math.max(4, 100 - (d / s.range) * 100);
          return (
            <div key={s.id} className={`row${selected === `sensor:${s.id}` ? " on" : ""}`} onClick={() => onSelect(`sensor:${s.id}`)}>
              <IconDot color={hex(KIND_COLOR[s.kind])} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{s.id}</span>
              <span className="tag">{s.type}</span>
              {s.kind !== "camera" && (
                <>
                  <span className={`meta${close ? " warn" : ""}`}>{d === null || d === undefined ? "—" : `${d.toFixed(2)}m`}</span>
                  <span className="bar">
                    <i style={{ width: `${pct}%`, background: close ? "var(--err)" : hex(KIND_COLOR[s.kind]) }} />
                  </span>
                </>
              )}
            </div>
          );
        })}

        <div className="section-title">CAD model</div>
        {cad ? (
          <>
            <div className="note">
              <b>{cad.file}</b>
              <br />
              {cad.parts.length
                ? `Recognised ${cad.parts.length} named parts:`
                : "No named parts found. Export a GLB/GLTF assembly with part names to have them recognised."}
            </div>
            {cad.parts.slice(0, 40).map((p) => (
              <div key={p.name} className="row">
                <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{p.name}</span>
                <span className="meta">{p.kind}</span>
              </div>
            ))}
          </>
        ) : (
          <div className="note">Showing the frame generated from drone.yaml. Import STL, OBJ, GLB or GLTF to see your CAD model.</div>
        )}
        {onOpenBuilder && (
          <button className="btn block" onClick={onOpenBuilder} title="Drone Builder (⌘⇧D)">
            Drone Builder: parts, thrust, flight time…
          </button>
        )}
        <button className="btn block" onClick={onImportModel}>
          <IconUpload size={14} /> Import CAD model…
        </button>
      </div>
    </>
  );
}

// ------------------------------------------------------------------ Mission
