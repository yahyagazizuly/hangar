import { useEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { DroneScene, type View } from "./DroneScene";
import type { DroneSpec, MissionSpec } from "../../core/drone";
import { cadStore, liveStore, telemetryStore, useStore } from "../../core/store";
import { baseName, extName, joinPath, mavApi } from "../../core/ipc";
import { IconCamera, IconCone, IconCrosshair, IconCube, IconMaximize, IconPlay, IconRadar, IconReset, IconRestore, IconTarget, IconUpload } from "../../ui/Icons";

const MODEL_EXT = ["stl", "obj", "glb", "gltf"];

function Hud({ spec }: { spec: DroneSpec | null }) {
  const t = useStore(telemetryStore);
  const phase = t?.phase ?? "IDLE";
  return (
    <>
      <div className="hud hud-tl">
        <div className="hud-card">
          <div className="hud-name">{spec?.name ?? "No drone"}</div>
          <div className="hud-sub">
            {spec ? `${spec.motors.length} motors · ${spec.sensors.length} sensors · ${spec.mass} g` : "add drone.yaml"}
          </div>
        </div>
      </div>
      <div className="hud hud-tr">
        <span className={`phase ${t?.source === "live" ? (t.armed ? "LIVE" : "DISARMED") : phase}`}>
          <span className="pip" />
          {t?.source === "live" ? `SITL · ${phase}` : phase}
        </span>
        {t?.source === "live" && (
          <div className="hud-sub" style={{ marginTop: 6 }}>
            {t.battery ? `${t.battery.toFixed(1)} V` : ""}
            {t.drift !== null && t.drift !== undefined ? ` · flow drift ${(t.drift * 100).toFixed(0)} cm` : ""}
          </div>
        )}
      </div>
      <div className="hud hud-bl">
        <div className="hud-card readouts">
          <div className="ro">
            <span>ALT</span>
            <b>
              {(t?.alt ?? 0).toFixed(2)}
              <small>m</small>
            </b>
          </div>
          <div className="ro">
            <span>HDG</span>
            <b>
              {(t?.heading ?? 0).toFixed(0).padStart(3, "0")}
              <small>°</small>
            </b>
          </div>
          <div className="ro">
            <span>SPD</span>
            <b>
              {(t?.speed ?? 0).toFixed(2)}
              <small>m/s</small>
            </b>
          </div>
          <div className="ro">
            <span>TGT</span>
            <b>
              {(t?.dist ?? 0).toFixed(2)}
              <small>m</small>
            </b>
          </div>
          <div className="ro">
            <span>T+</span>
            <b>
              {(t?.t ?? 0).toFixed(1)}
              <small>s</small>
            </b>
          </div>
        </div>
        <span className="hint">
          {t?.source === "live"
            ? "Live from ArduPilot · green ring = true SITL position"
            : "Click ground → set target · click a sensor → inspect · drag to orbit"}
        </span>
      </div>
    </>
  );
}

export function Viewport({
  width,
  spec,
  mission,
  workspace,
  selected,
  playToken,
  resetToken,
  onSelect,
  onPickTarget,
  onImportModel,
  onDropModel,
  maximized,
  onToggleMax,
  onMissionControl,
}: {
  onMissionControl: () => void;
  maximized: boolean;
  onToggleMax: () => void;
  width: number;
  spec: DroneSpec | null;
  mission: MissionSpec | null;
  workspace: string;
  selected: string | null;
  playToken: number;
  resetToken: number;
  onSelect: (id: string | null) => void;
  onPickTarget: (x: number, y: number) => void;
  onImportModel: () => void;
  onDropModel: (path: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<DroneScene | null>(null);
  const [view, setView] = useState<View>("iso");
  const [cones, setCones] = useState(true);
  const [follow, setFollow] = useState(true);
  const [fpv, setFpv] = useState(() => localStorage.getItem("hangar.fpv") !== "0");
  const fpvRef = useRef<HTMLDivElement>(null);
  const [dropping, setDropping] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const cb = useRef({ onSelect, onPickTarget, onDropModel });
  cb.current = { onSelect, onPickTarget, onDropModel };

  useEffect(() => {
    const s = new DroneScene(host.current!);
    s.onTelemetry = (t) => telemetryStore.set(t);
    s.onSelect = (id) => cb.current.onSelect(id);
    s.onPickTarget = (x, y) => cb.current.onPickTarget(x, y);
    scene.current = s;
    if (import.meta.env.DEV) (window as any).__hangarScene = s;
    // Live MAVLink pose drives the drone; simulated range readings go back to hangar_hal.
    const unLive = liveStore.subscribe(() => s.setLive(liveStore.get()));
    s.onRanges = (r) => {
      const out: Record<string, number | null> = {};
      for (const sen of specRef.current?.sensors ?? []) {
        if (sen.kind === "ultrasonic" || sen.kind === "tof" || sen.kind === "other") out[sen.id] = r[sen.id] ?? null;
      }
      void mavApi.simRanges(JSON.stringify(out)).catch(() => {});
    };
    return () => {
      unLive();
      s.dispose();
    };
  }, []);
  const specRef = useRef(spec);
  specRef.current = spec;

  useEffect(() => {
    if (spec) scene.current?.setSpec(spec);
  }, [spec]);
  useEffect(() => {
    if (mission) scene.current?.setMission(mission);
  }, [mission]);
  useEffect(() => scene.current?.select(selected), [selected]);
  useEffect(() => {
    scene.current?.setFpvElement(fpv ? fpvRef.current : null);
    localStorage.setItem("hangar.fpv", fpv ? "1" : "0");
  }, [fpv]);
  useEffect(() => {
    if (playToken) scene.current?.play();
  }, [playToken]);
  useEffect(() => {
    if (resetToken) scene.current?.reset();
  }, [resetToken]);

  // CAD model referenced from drone.yaml.
  const model = spec?.model;
  useEffect(() => {
    const s = scene.current;
    if (!s) return;
    setModelError(null);
    if (!model) {
      s.clearModel();
      cadStore.set(null);
      return;
    }
    const abs = model.startsWith("/") ? model : joinPath(workspace, model);
    const ext = extName(abs);
    if (!MODEL_EXT.includes(ext)) {
      setModelError(`Unsupported model type .${ext} (use STL, OBJ, GLB or GLTF)`);
      return;
    }
    let cancelled = false;
    s.loadModel(convertFileSrc(abs), ext).then(
      (parts) => !cancelled && cadStore.set({ file: baseName(abs), parts }),
      (e) => {
        if (cancelled) return;
        s.clearModel();
        cadStore.set(null);
        setModelError(`Could not load ${baseName(abs)}: ${e?.message ?? e}`);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [model, workspace]);

  // Drag a CAD file from Finder onto the window.
  useEffect(() => {
    let un: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((e) => {
        const p = e.payload;
        if (p.type === "over" || p.type === "enter") setDropping(true);
        else if (p.type === "leave") setDropping(false);
        else if (p.type === "drop") {
          setDropping(false);
          const file = p.paths.find((x) => MODEL_EXT.includes(extName(x)));
          if (file) cb.current.onDropModel(file);
        }
      })
      .then((f) => (un = f));
    return () => un?.();
  }, []);

  const pick = (v: View) => {
    setView(v);
    scene.current?.setView(v);
  };

  return (
    <div className={`viewport${maximized ? " max" : ""}`} style={maximized ? undefined : { width }}>
      <div className="vp-bar" onDoubleClick={(e) => e.target === e.currentTarget && onToggleMax()}>
        <span className="vp-title">
          <IconCube size={13} /> Viewport
        </span>
        <div className="seg">
          {(["iso", "top", "front", "side"] as View[]).map((v) => (
            <button key={v} className={view === v ? "on" : ""} onClick={() => pick(v)}>
              {v[0].toUpperCase() + v.slice(1)}
            </button>
          ))}
        </div>
        <button className="icon-btn" title="Show the whole mission area" onClick={() => scene.current?.frameMission()}>
          <IconTarget size={14} />
        </button>
        <span style={{ flex: 1 }} />
        <button
          className={`icon-btn${cones ? " on" : ""}`}
          title="Sensor cones"
          onClick={() => {
            setCones(!cones);
            scene.current?.setCones(!cones);
          }}
        >
          <IconCone size={14} />
        </button>
        <button
          className={`icon-btn${follow ? " on" : ""}`}
          title="Camera follows the drone"
          onClick={() => {
            setFollow(!follow);
            scene.current?.setFollow(!follow);
          }}
        >
          <IconCrosshair size={14} />
        </button>
        <button className={`icon-btn${fpv ? " on" : ""}`} title="Drone camera (FPV) window" onClick={() => setFpv(!fpv)}>
          <IconCamera size={14} />
        </button>
        <button className="icon-btn" title="Import CAD model" onClick={onImportModel}>
          <IconUpload size={14} />
        </button>
        <button className="icon-btn" title="Reset preview" onClick={() => scene.current?.reset()}>
          <IconReset size={14} />
        </button>
        <button className="icon-btn on" title="Preview flight (⌘↵)" onClick={() => scene.current?.play()}>
          <IconPlay size={12} /> Fly
        </button>
        <button className="icon-btn" title="Mission Control — full flight screen (⌘⇧M)" onClick={onMissionControl}>
          <IconRadar size={14} />
        </button>
        <button className="icon-btn" title={maximized ? "Restore editor (⌘⇧\\ or Esc)" : "Maximize viewport to full width (⌘⇧\\)"} onClick={onToggleMax}>
          {maximized ? <IconRestore size={14} /> : <IconMaximize size={14} />}
        </button>
      </div>
      <div className="vp-canvas" ref={host}>
        <Hud spec={spec} />
        {fpv && (
          <div className="fpv-pip" ref={fpvRef}>
            <span className="fpv-label">
              <IconCamera size={11} /> FPV · camera
            </span>
            <span className="fpv-cross" />
          </div>
        )}
        {modelError && (
          <div className="hud" style={{ left: 12, top: 70 }}>
            <div className="hud-card" style={{ color: "var(--err)", fontFamily: "var(--ui)" }}>
              {modelError}
            </div>
          </div>
        )}
        {dropping && <div className="vp-drop">Drop STL · OBJ · GLB · GLTF to use it as the drone model</div>}
      </div>
    </div>
  );
}
