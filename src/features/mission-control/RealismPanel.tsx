/**
 * Mission Control's Realism drawer: the 15 physical effects of the simulator (on / off, with what
 * each is doing right now), their parameters, and live readouts of the systems they act on.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { session, ERR_NAME, type Frame } from "../../sim/session";
import { EFFECTS, fx, setRealism, useRealism, type CogComp, type EffectId, type LightPreset, type RealismCfg } from "../../sim/realism";
import { FLOW_FUSE_Q, type ErrSource } from "../../sim/sensors/flow";
import { IconClose } from "../../ui/Icons";

const useSession = () => useSyncExternalStore(session.subscribe, session.getVersion);
const f1 = (v: number, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const deg = (r: number) => (r * 180) / Math.PI;

/** Re-render ~8×/s with the live frame (the flight runs at 10 Hz; between ticks the pose moves). */
function useLiveFrame() {
  useSession();
  const [, tick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => tick((x) => x + 1), 125);
    return () => window.clearInterval(id);
  }, []);
  return session.view();
}

function metric(id: EffectId, f: Frame, c: RealismCfg): string {
  const flying = f.phase !== "IDLE";
  if (!flying) return "";
  const sensors = session.spec?.sensors ?? [];
  const of = (k: string) => sensors.filter((s) => s.kind === k);
  switch (id) {
    case "tofNoise": {
      const t = of("tof");
      const ok = t.filter((s) => f.echoes[s.id]?.d != null).length;
      const glass = t.filter((s) => f.echoes[s.id]?.note === "glass").length;
      return `${ok}/${t.length} in range · ${(f.light.lux / 1000).toFixed(1)} klx${glass ? ` · ${glass} through glass` : ""}`;
    }
    case "usAtten": {
      const u = of("ultrasonic");
      const ok = u.filter((s) => f.echoes[s.id]?.d != null).length;
      const notes = u.map((s) => f.echoes[s.id]?.note).filter(Boolean);
      return `${ok}/${u.length} echoes${notes.length ? ` · ${[...new Set(notes)].join(", ")}` : ""}`;
    }
    case "jello":
      return `${f1(f.cam.jelloPx)} px wobble · ${f1(f.cam.motorHz, 0)} Hz · ${f1(f.cam.jelloCycles)} cycles/frame`;
    case "focus":
      return `blur ${f1(f.cam.defocusPx)} px · lens ${f1(1 / Math.max(0.03, f.cam.focusD), 2)} m / scene ${f1(1 / Math.max(0.03, f.cam.wantD), 2)} m`;
    case "light":
      return `${f.light.lux >= 1000 ? `${(f.light.lux / 1000).toFixed(1)} klx` : `${f.light.lux.toFixed(0)} lx`} · ${f.cam.ev >= 0 ? "+" : ""}${f1(f.cam.ev)} EV${f.light.shadow ? " · shadow" : ""}${f.light.cloud > 0.3 ? " · cloud" : ""}`;
    case "windowWind":
      return `${f1(Math.hypot(f.wind[0], f.wind[1]))} m/s${f.jet > 0.1 ? ` · draught ${f1(f.jet)} m/s` : ""} · drag ${f1(f.aero.drag, 2)} m/s²`;
    case "propWash":
      return `ground effect +${f1(f.aero.ground * 100, 0)} % · turb ${f1(f.aero.turb, 2)}${f.aero.wallPull > 0.05 ? ` · wall ${f1(f.aero.wallPull, 2)}` : ""}${f.aero.vrs > 0 ? ` · VRS ${f1(f.aero.vrs * 100, 0)} %` : ""}`;
    case "flowDrift":
      return `floor texture ${f1(f.flow.texture, 2)} · slip ${f1(session.flow?.budget().texture ?? 0, 2)} m`;
    case "flowHeight":
      return `Q ${f.flow.quality}/255 at ${f1(f.flow.hTrue, 2)} m${f.flow.fused ? "" : " · dead-reckoning"}${f.flow.why ? ` · ${f.flow.why}` : ""}`;
    case "voltage":
      return `${f1(f.battV, 2)} V · ${f1(f.battI, 1)} A · lag ${f1(f.lagMs, 0)} ms`;
    case "altMiss":
      return `flow scale ${f1(f.flow.scale, 2)} · lidar ${f.flow.lidar === null ? "out of range" : `${f1(f.flow.lidar, 2)} m`} · baro ${f1(f.est.u - f.u, 2)} m`;
    case "semantic": {
      const by = new Map<string, number>();
      for (const d of f.det) by.set(d.cls, (by.get(d.cls) ?? 0) + 1);
      return by.size ? [...by].map(([k, n]) => `${n} ${k}`).join(" · ") : "nothing in view";
    }
    case "depthMemory":
      return `${session.memory.cells.size} cells · ${session.memory.occupied.size} obstacles · ${session.memory.forgotten} forgotten`;
    case "edge":
      return f.edge ? `${f1(f.edge.fps)} fps · ${f1(f.edge.latencyMs, 0)} ms · ${f1(f.edge.tempC, 0)} °C${f.edge.throttled ? " · THROTTLED" : ""}` : "";
    case "cog":
      return `residual tilt ${f1(f.cogDeg)}° · trim ${c.p.cogComp}`;
  }
}

function Slider(props: { label: string; value: number; min: number; max: number; step: number; unit?: string; onChange: (v: number) => void; digits?: number }) {
  return (
    <label className="rp-slider">
      <span>{props.label}</span>
      <input type="range" min={props.min} max={props.max} step={props.step} value={props.value} onChange={(e) => props.onChange(+e.target.value)} />
      <b>
        {props.value.toFixed(props.digits ?? (props.step < 1 ? 2 : 0))}
        {props.unit ? <small>{props.unit}</small> : null}
      </b>
    </label>
  );
}

function Seg<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="mc-seg rp-seg">
      {options.map(([v, l]) => (
        <button key={v} className={value === v ? "on" : ""} onClick={() => onChange(v)}>
          {l}
        </button>
      ))}
    </div>
  );
}

function Bar({ v, max, warn, label, right }: { v: number; max: number; warn?: boolean; label: string; right: string }) {
  return (
    <div className="rp-bar">
      <span>{label}</span>
      <i>
        <em className={warn ? "warn" : ""} style={{ width: `${Math.max(0, Math.min(1, v / max)) * 100}%` }} />
      </i>
      <b>{right}</b>
    </div>
  );
}

function Row({ k, v, warn }: { k: string; v: string; warn?: boolean }) {
  return (
    <div className={`rp-row${warn ? " warn" : ""}`}>
      <span>{k}</span>
      <b>{v}</b>
    </div>
  );
}

export function RealismPanel({ onClose }: { onClose: () => void }) {
  const cfg = useRealism();
  const f = useLiveFrame();
  const [tab, setTab] = useState<"effects" | "env" | "systems">("effects");
  const set = (p: Partial<RealismCfg["p"]>) => setRealism((c) => ({ ...c, p: { ...c.p, ...p } }));
  const toggle = (id: EffectId) => setRealism((c) => ({ ...c, on: { ...c.on, [id]: !c.on[id] } }));
  const allOn = (v: boolean) => setRealism((c) => ({ ...c, master: true, on: Object.fromEntries(EFFECTS.map((e) => [e.id, v])) as RealismCfg["on"] }));
  const active = EFFECTS.filter((e) => fx(cfg, e.id)).length;
  const flying = session.flying;
  const flown = session.cfg; // settings of the flight on screen
  const p = cfg.p;
  const yamlCog = session.spec?.cog;

  return (
    <aside className="rp">
      <div className="rp-head">
        <b>Realism</b>
        <span className="rp-count">{active}/15</span>
        <label className="rp-switch" title="All effects on / off">
          <input type="checkbox" checked={cfg.master} onChange={(e) => setRealism((c) => ({ ...c, master: e.target.checked }))} />
          <i />
        </label>
        <span className="grow" />
        <button className="mc-btn ghost" onClick={onClose} title="Close (P)">
          <IconClose size={13} />
        </button>
      </div>
      <div className="rp-tabs">
        {(
          [
            ["effects", "Effects"],
            ["env", "Environment"],
            ["systems", "Systems"],
          ] as const
        ).map(([k, l]) => (
          <button key={k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
            {l}
          </button>
        ))}
      </div>
      {flying && <div className="rp-note">Changes apply from the next Fly.</div>}

      <div className="rp-body">
        {tab === "effects" && (
          <>
            <div className="rp-actions">
              <button className="mc-btn" onClick={() => allOn(true)}>
                All on
              </button>
              <button className="mc-btn" onClick={() => allOn(false)}>
                All off (ideal drone)
              </button>
            </div>
            {EFFECTS.map((e, i) => {
              const on = cfg.on[e.id];
              const live = session.frames.length || flying ? (fx(flown, e.id) ? metric(e.id, f, flown) : "off in this flight") : "";
              return (
                <div key={e.id} className={`rp-fx${on && cfg.master ? " on" : ""}`}>
                  <label className="rp-switch">
                    <input type="checkbox" checked={on} onChange={() => toggle(e.id)} />
                    <i />
                  </label>
                  <div className="rp-fx-text" title={e.what}>
                    <div>
                      <span className="n">{i + 1}</span> {e.title} <span className="tr">{e.tr}</span>
                    </div>
                    <p>{e.what}</p>
                    {live && <code>{live}</code>}
                  </div>
                </div>
              );
            })}
          </>
        )}

        {tab === "env" && (
          <>
            <h4>Wind</h4>
            <Slider label="Speed at 3 m" value={p.windMs} min={0} max={8} step={0.1} unit="m/s" digits={1} onChange={(v) => set({ windMs: v })} />
            <Slider label="From" value={p.windDirDeg} min={0} max={359} step={1} unit="°" onChange={(v) => set({ windDirDeg: v })} />
            <Slider label="Gusts" value={p.gust} min={0} max={1} step={0.05} onChange={(v) => set({ gust: v })} />
            <p className="rp-hint">Open windows / doors with <code>wind_ms</code> in mission.yaml blow draughts on top of this.</p>

            <h4>Light</h4>
            <Seg<LightPreset>
              value={p.light}
              options={[
                ["day", "Sunny"],
                ["overcast", "Overcast"],
                ["dusk", "Dusk"],
                ["indoor", "Indoor"],
              ]}
              onChange={(v) => set({ light: v })}
            />
            <Slider label="Clouds" value={p.clouds} min={0} max={1} step={0.05} onChange={(v) => set({ clouds: v })} />

            <h4>Floor (optical flow)</h4>
            <Slider label="Texture" value={p.floorTexture} min={0.02} max={1} step={0.01} onChange={(v) => set({ floorTexture: v })} />
            <p className="rp-hint">0 = polished / uniform (MTF-02P slips) · 1 = gravel. Patches: <code>floor:</code> in mission.yaml.</p>

            <h4>Battery (4S Li-ion)</h4>
            <Slider label="Charge at take-off" value={p.batteryPct} min={3} max={100} step={1} unit="%" onChange={(v) => set({ batteryPct: v })} />
            <Slider label="Age (IR ×)" value={p.batteryAge} min={1} max={3} step={0.05} onChange={(v) => set({ batteryAge: v })} />
            <Slider label="Air temperature" value={p.ambientC} min={-10} max={45} step={1} unit="°C" onChange={(v) => set({ ambientC: v })} />

            <h4>Centre of gravity</h4>
            <label className="mc-chk rp-chk">
              <input type="checkbox" checked={p.cogFromYaml} onChange={(e) => set({ cogFromYaml: e.target.checked })} /> use <code>cog_offset_mm</code> from drone.yaml
              {p.cogFromYaml && !yamlCog ? " (not set — using the sliders)" : ""}
            </label>
            <Slider label="Offset right" value={p.cogX} min={-20} max={20} step={0.5} unit="mm" digits={1} onChange={(v) => set({ cogX: v })} />
            <Slider label="Offset forward" value={p.cogY} min={-20} max={20} step={0.5} unit="mm" digits={1} onChange={(v) => set({ cogY: v })} />
            <Seg<CogComp>
              value={p.cogComp}
              options={[
                ["off", "No attitude I"],
                ["iterm", "I-term"],
                ["trim", "Learned trim"],
              ]}
              onChange={(v) => set({ cogComp: v })}
            />
            <p className="rp-hint">
              Learned trim: {deg(cfg.learnedTrim[0]).toFixed(1)}° pitch, {deg(cfg.learnedTrim[1]).toFixed(1)}° roll (saved after each flight).{" "}
              <button className="rp-link" onClick={() => setRealism((c) => ({ ...c, learnedTrim: [0, 0] }))}>
                reset
              </button>
            </p>

            <h4>Other</h4>
            <Slider label="Prop / motor vibration" value={p.vibration} min={0} max={1} step={0.05} onChange={(v) => set({ vibration: v })} />
            <Slider label="Sonar ghost echoes" value={p.ghostRate * 100} min={0} max={2} step={0.05} unit="%" onChange={(v) => set({ ghostRate: v / 100 })} />
            <div className="rp-seed">
              <span>Random seed {cfg.seed}</span>
              <button className="mc-btn" onClick={() => setRealism((c) => ({ ...c, seed: (c.seed % 9999) + 1 }))}>
                New seed
              </button>
            </div>
          </>
        )}

        {tab === "systems" && <Systems f={f} />}
      </div>
    </aside>
  );
}

function Systems({ f }: { f: Frame }) {
  const fl = f.flow;
  const budget = session.flow?.budget();
  const rep = session.report;
  const e = f.edge;
  const wsp = Math.hypot(f.wind[0], f.wind[1]);
  const wdir = ((Math.atan2(-f.wind[1], -f.wind[0]) * 180) / Math.PI + 360) % 360; // from
  const bat = session.battery;
  return (
    <>
      <h4>Navigation — EKF (optical flow + baro)</h4>
      <Bar label="Flow quality" v={fl.quality} max={255} warn={fl.quality < FLOW_FUSE_Q} right={`${fl.quality}`} />
      <Row k="Fusion" v={fl.fused ? "flow fused" : `dead-reckoning ${f1(fl.lostFor)} s`} warn={!fl.fused} />
      <Row k="Position error (est − true)" v={`${f1(f.navErr, 2)} m`} warn={f.navErr > 0.3} />
      <Row k="Height true / used for flow" v={`${f1(fl.hTrue, 2)} / ${f1(fl.hUsed, 2)} m (×${f1(fl.scale, 2)})`} warn={Math.abs(fl.scale - 1) > 0.15} />
      <Row k="Lidar" v={fl.lidar === null ? "out of range" : `${f1(fl.lidar, 2)} m`} />
      <Row k="Baro altitude error" v={`${f1(f.est.u - f.u, 2)} m`} />
      {budget && (
        <div className="rp-budget">
          {(Object.entries(budget) as [ErrSource, number][]).map(([k, v]) => (
            <Bar key={k} label={ERR_NAME[k]} v={v} max={Math.max(0.3, ...Object.values(budget))} right={`${f1(v, 2)} m`} />
          ))}
        </div>
      )}
      {rep && (
        <div className="rp-report">
          Last landing: <b>{f1(rep.miss, 2)} m</b> from the target — the drone believed {f1(rep.believed, 2)} m.
        </div>
      )}

      <h4>Power</h4>
      <Row k="Voltage" v={`${f1(f.battV, 2)} V (${f1(f.battV / (session.spec?.battery.cells || 4), 2)} V/cell)`} warn={f.battV / (session.spec?.battery.cells || 4) < 3.3} />
      <Row k="Current · charge" v={`${f1(f.battI, 1)} A · ${f1(f.soc * 100, 0)} %`} />
      <Row k="Sag (rest − loaded)" v={bat ? `${f1(bat.restV - bat.voltage, 2)} V` : "—"} />
      <Row k="Motor response lag" v={`${f1(f.lagMs, 0)} ms`} warn={f.lagMs > 140} />

      <h4>Air</h4>
      <Row k="Wind at the drone" v={`${f1(wsp)} m/s from ${f1(wdir, 0)}°${f.wind[2] ? ` · ${f1(f.wind[2], 2)} up` : ""}`} />
      <Row k="Window / door draught" v={`${f1(f.jet)} m/s`} warn={f.jet > 1} />
      <Row k="Ground effect · turbulence" v={`+${f1(f.aero.ground * 100, 0)} % · ${f1(f.aero.turb, 2)} m/s²`} />
      <Row k="Wall suction · vortex ring" v={`${f1(f.aero.wallPull, 2)} m/s² · ${f1(f.aero.vrs * 100, 0)} %`} warn={f.aero.wallPull > 0.25 || f.aero.vrs > 0.2} />
      <Row k="CoG residual tilt" v={`${f1(f.cogDeg)}°`} warn={f.cogDeg > 2} />

      <h4>Camera</h4>
      <Row k="Exposure" v={`${f.cam.ev >= 0 ? "+" : ""}${f1(f.cam.ev)} EV · ${f1(f.cam.expMs, 2)} ms · gain ×${f1(f.cam.gain)}`} warn={Math.abs(f.cam.ev) > 1} />
      <Row k="Focus lens / scene" v={`${f1(1 / Math.max(0.03, f.cam.focusD), 2)} / ${f1(1 / Math.max(0.03, f.cam.wantD), 2)} m`} />
      <Row k="Blur · jello" v={`${f1(f.cam.blurPx)} px · ${f1(f.cam.jelloPx)} px`} warn={f.cam.blurPx > 2.5} />
      <Bar label="Frame quality" v={f.cam.quality} max={1} warn={f.cam.quality < 0.5} right={f1(f.cam.quality, 2)} />

      <h4>Raspberry Pi 5 + Hailo-8L</h4>
      {e ? (
        <>
          {e.cpu.map((c, i) => (
            <Bar key={i} label={["A76 #0 ISP", "A76 #1 post+map", "A76 #2 mission", "A76 #3 sensors"][i]} v={c} max={1} warn={c > 0.85} right={`${f1(c * 100, 0)} %`} />
          ))}
          <Bar label="Hailo-8L NPU" v={e.npu} max={1} right={`${f1(e.npu * 100, 0)} %`} />
          <Row k="Pipeline" v={`${f1(e.fps)} fps · ${f1(e.latencyMs, 0)} ms capture → map · ${e.drops} dropped`} warn={e.drops > 0} />
          <Row k="Depth · detect · post · map" v={`${f1(e.depthMs)} · ${f1(e.detMs)} · ${f1(e.postMs)} · ${f1(e.mapMs)} ms`} />
          <Row k="SoC temperature · clock" v={`${f1(e.tempC, 0)} °C · ${f1(e.freqGHz)} GHz`} warn={e.throttled} />
          <Row k="Compute power" v={`${f1(e.powerW)} W`} />
        </>
      ) : (
        <p className="rp-hint">Press Fly.</p>
      )}
    </>
  );
}
