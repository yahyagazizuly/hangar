/**
 * Drone Builder: assemble a drone from catalog parts, see it in 3D, check the numbers, write drone.yaml.
 *
 * Left: categories with part cards (search, sensors multi-select with counts).
 * Centre: live 3D preview (the regular DroneScene fed with parseDrone(buildToYaml(...))).
 * Right: stats with warnings, or Compare (current drone.yaml vs the new build).
 * Footer: misc mass, Export BOM (Markdown to the clipboard), Apply to drone.yaml.
 */
import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import { parseDrone } from "../../core/drone";
import { DroneScene, type View } from "../viewport/DroneScene";
import { IconClose, IconCube, IconSearch } from "../../ui/Icons";
import {
  CATALOG,
  CATEGORY_LABEL,
  findBattery,
  findCompanion,
  findFc,
  findFrame,
  findMotor,
  findProp,
  findSensor,
  wheelbaseOf,
  type BatteryPart,
  type Build,
  type Category,
  type CompanionPart,
  type FcPart,
  type FramePart,
  type MotorPart,
  type PropPart,
  type SensorPart,
} from "./catalog";
import { computeStats, type MassItem, type Stats, type WarnLevel } from "./calc";
import { buildToYaml, yamlToBuild } from "./yaml";
import "./drone-builder.css";

const CATS: Category[] = ["frame", "motor", "prop", "battery", "fc", "companion", "sensor"];
type AnyPart = FramePart | MotorPart | PropPart | BatteryPart | FcPart | CompanionPart | SensorPart;

const MASS_COLOR: Record<MassItem["key"], string> = {
  frame: "#6e7681",
  motors: "#0078d4",
  props: "#4daafc",
  battery: "#4ec9b0",
  fc: "#c586c0",
  companion: "#cca700",
  sensors: "#d7a24a",
  misc: "#3c3c3c",
};

const f0 = (v: number) => (Number.isFinite(v) ? v.toFixed(0) : "–");
const f1 = (v: number) => (Number.isFinite(v) ? v.toFixed(1) : "–");
const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : "–");

/** Compact one-line specs for a card. */
function specLine(cat: Category, p: AnyPart): string {
  switch (cat) {
    case "frame": {
      const f = p as FramePart;
      return `${f.layout.toUpperCase()} · ${wheelbaseOf(f)} mm · ≤${f.maxPropIn}" · ${f.massG} g`;
    }
    case "motor": {
      const m = p as MotorPart;
      return `${m.stator} · ${m.kv} KV · ${m.massG} g · ${m.maxCurrentA} A · ${m.cellRange[0]}–${m.cellRange[1]}S`;
    }
    case "prop": {
      const r = p as PropPart;
      return `${r.diameterIn}×${r.pitchIn}" · ${r.blades}-blade · ${r.massG} g`;
    }
    case "battery": {
      const b = p as BatteryPart;
      return `${b.cells}S${b.parallel}P ${b.chemistry === "lipo" ? "LiPo" : "Li-ion"} · ${b.capacityMah} mAh · ${b.maxContA} A · ${b.massG} g`;
    }
    case "fc": {
      const c = p as FcPart;
      return `${c.kind === "aio" ? "AIO" : "Stack"} · ${c.escContA}/${c.escBurstA} A · ${c.cellRange[0]}–${c.cellRange[1]}S · ${c.massG} g`;
    }
    case "companion": {
      const c = p as CompanionPart;
      return `${c.powerW}–${c.peakW} W · ${c.massG} g`;
    }
    case "sensor": {
      const s = p as SensorPart;
      const parts = [s.rangeM ? `${s.rangeM} m` : null, s.fovDeg ? `${s.fovDeg}°` : null, `${s.powerW} W`, `${s.massG} g`];
      return parts.filter(Boolean).join(" · ");
    }
  }
}

/** Why a part doesn't suit the rest of the build (shown as a dim badge), or null. */
function issue(cat: Category, p: AnyPart, b: Build): string | null {
  const frame = findFrame(b.frame);
  const bat = findBattery(b.battery);
  const prop = findProp(b.prop);
  if (cat === "prop" && frame) {
    const r = p as PropPart;
    if (r.diameterIn * 25.4 > Math.min(...frame.spanMm)) return "doesn't fit";
    if (r.diameterIn > frame.maxPropIn + 0.05) return "too big";
  }
  if (cat === "motor") {
    const m = p as MotorPart;
    if (bat && (bat.cells < m.cellRange[0] || bat.cells > m.cellRange[1])) return `${m.cellRange[0]}–${m.cellRange[1]}S`;
    if (prop && (prop.diameterIn < m.propRangeIn[0] || prop.diameterIn > m.propRangeIn[1])) return `${m.propRangeIn[0]}–${m.propRangeIn[1]}" props`;
  }
  if (cat === "fc" && bat) {
    const c = p as FcPart;
    if (bat.cells < c.cellRange[0] || bat.cells > c.cellRange[1]) return `${c.cellRange[0]}–${c.cellRange[1]}S`;
  }
  return null;
}

function selectedName(cat: Category, b: Build): string {
  switch (cat) {
    case "frame":
      return findFrame(b.frame)?.name ?? "—";
    case "motor":
      return findMotor(b.motor)?.name ?? "—";
    case "prop":
      return findProp(b.prop)?.name ?? "—";
    case "battery":
      return findBattery(b.battery)?.name ?? "—";
    case "fc":
      return findFc(b.fc)?.name ?? "—";
    case "companion":
      return findCompanion(b.companion)?.name ?? "None";
    case "sensor": {
      const n = Object.values(b.sensors).reduce((a, x) => a + x, 0);
      return n ? `${n} selected` : "None";
    }
  }
}

// ------------------------------------------------------------------ BOM

function bomMarkdown(b: Build, s: Stats | null, name: string): string {
  const rows: { cat: string; part: AnyPart; qty: number }[] = [];
  const add = (cat: string, part: AnyPart | undefined, qty: number) => part && qty > 0 && rows.push({ cat, part, qty });
  add("Frame", findFrame(b.frame), 1);
  add("Motor", findMotor(b.motor), 4);
  add("Propeller", findProp(b.prop), 8);
  add("Battery", findBattery(b.battery), 1);
  add("FC / ESC", findFc(b.fc), 1);
  add("Companion", findCompanion(b.companion), 1);
  for (const [id, n] of Object.entries(b.sensors)) add("Sensor", findSensor(id), n);
  const lines = [
    `# Bill of materials — ${name}`,
    "",
    "| Category | Part | Qty | Mass each (g) | Mass total (g) | ~Price each (USD) | ~Total (USD) |",
    "|---|---|---:|---:|---:|---:|---:|",
  ];
  let mass = 0;
  let price = 0;
  for (const r of rows) {
    // Props: 4 fly, 4 spare — only 4 count towards the mass.
    const flying = r.cat === "Propeller" ? 4 : r.qty;
    const m = r.part.massG * flying;
    const p = (r.part.priceUsd ?? 0) * r.qty;
    mass += m;
    price += p;
    lines.push(
      `| ${r.cat} | ${r.part.name}${r.cat === "Propeller" ? " (incl. spare set)" : ""} | ${r.qty} | ${f1(r.part.massG)} | ${f1(m)} | ${r.part.priceUsd != null ? f2(r.part.priceUsd) : "–"} | ${r.part.priceUsd != null ? f2(p) : "–"} |`,
    );
  }
  lines.push(`| Misc | Wiring, receiver, buck converter, straps | 1 | ${f1(b.miscG)} | ${f1(b.miscG)} | – | – |`);
  mass += b.miscG;
  lines.push(`| **Total** | | | | **${f0(mass)}** | | **${f0(price)}** |`, "");
  if (s) {
    lines.push(
      `- All-up weight: ${f0(s.auwG)} g`,
      `- Thrust-to-weight: ${f2(s.twr)} nominal, ${f2(s.twrSag)} under load`,
      `- Hover: ${f0(s.hoverThrottle * 100)} % throttle, ${f1(s.hoverCurrentA)} A, ${f0(s.hoverPowerW)} W`,
      `- Estimated hover time: ${f1(s.flightTimeMin)} min`,
      `- Full-throttle current: ~${f0(s.maxCurrentA)} A (pack ${s.batteryMaxA} A, ESC ${s.escContA} A/motor)`,
    );
    for (const w of s.warnings) lines.push(`- ${w.level.toUpperCase()}: ${w.text}`);
    lines.push("");
  }
  lines.push("_Values are typical/approximate (Hangar Drone Builder catalog)._");
  return lines.join("\n");
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

// ------------------------------------------------------------------ 3D preview

function Preview({ yaml }: { yaml: string }) {
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<DroneScene | null>(null);
  const [view, setView] = useState<View>("iso");

  useEffect(() => {
    const s = new DroneScene(host.current!);
    scene.current = s;
    return () => {
      s.dispose();
      scene.current = null;
    };
  }, []);

  useEffect(() => {
    const p = parseDrone(yaml);
    if (!p.ok || !scene.current) return;
    scene.current.setSpec({ ...p.value, model: undefined }); // generated frame, not the CAD model
    scene.current.invalidate();
  }, [yaml]);

  const pick = (v: View) => {
    setView(v);
    scene.current?.setView(v);
  };

  return (
    <div className="db-preview">
      <div className="db-gl" ref={host} />
      <div className="db-views">
        {(["iso", "top", "front", "side"] as View[]).map((v) => (
          <button key={v} className={view === v ? "on" : ""} onClick={() => pick(v)}>
            {v}
          </button>
        ))}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ stats panel

const LEVEL_ORDER: Record<WarnLevel, number> = { error: 0, warn: 1, info: 2 };

function Stat({ label, value, sub, level }: { label: string; value: string; sub?: string; level?: WarnLevel | "ok" }) {
  return (
    <div className={`db-stat ${level ?? ""}`}>
      <div className="db-stat-l">{label}</div>
      <div className="db-stat-v">{value}</div>
      {sub && <div className="db-stat-s">{sub}</div>}
    </div>
  );
}

function StatsView({ s }: { s: Stats }) {
  const total = s.massItems.reduce((a, m) => a + m.g, 0) || 1;
  const twrLvl = s.twrSag < 2 ? "error" : s.twrSag < 3 ? "warn" : "ok";
  const hovLvl = s.hoverThrottle > 0.75 ? "error" : s.hoverThrottle > 0.55 ? "warn" : "ok";
  const curLvl = s.maxCurrentA > s.batteryMaxA * 1.05 ? "warn" : "ok";
  const escLvl = s.motorMaxA > s.escBurstA ? "error" : s.motorMaxA > s.escContA ? "warn" : "ok";
  return (
    <>
      <section className="db-sec">
        <div className="db-auw">
          <span className="db-auw-v">{f0(s.auwG)}</span> <span className="db-auw-u">g AUW</span>
          <span className="grow" />
          <span className="db-dim">≈ ${f0(s.priceUsd)}</span>
        </div>
        <div className="db-bar">
          {s.massItems
            .filter((m) => m.g > 0)
            .map((m) => (
              <i key={m.key} style={{ width: `${(m.g / total) * 100}%`, background: MASS_COLOR[m.key] }} title={`${m.label}: ${f0(m.g)} g`} />
            ))}
        </div>
        <div className="db-legend">
          {s.massItems
            .filter((m) => m.g > 0)
            .map((m) => (
              <span key={m.key}>
                <i style={{ background: MASS_COLOR[m.key] }} />
                {m.label} <b>{f0(m.g)}</b>
              </span>
            ))}
        </div>
      </section>
      <section className="db-grid">
        <Stat label="Thrust / weight" value={f2(s.twrSag)} sub={`${f2(s.twr)} nominal · ${f0(s.thrustSagG)} g max`} level={twrLvl} />
        <Stat label="Hover throttle" value={`${f0(s.hoverThrottle * 100)} %`} sub="≈ MOT_THST_HOVER" level={hovLvl} />
        <Stat
          label="Hover time"
          value={`${f1(s.flightTimeMin)} min`}
          sub={`${f0(s.usableMah)} mAh usable (${f0(s.usableFrac * 100)} %)`}
          level={s.flightTimeMin < 5 ? "warn" : "ok"}
        />
        <Stat label="Hover power" value={`${f0(s.hoverPowerW)} W`} sub={`${f1(s.hoverCurrentA)} A @ ${f1(s.vHover)} V · avionics ${f1(s.avionicsW)} W`} />
        <Stat label="Max current" value={`${f0(s.maxCurrentA)} A`} sub={`pack ${s.batteryMaxA} A · sags to ${f1(s.vFullThrottle)} V`} level={curLvl} />
        <Stat label="Per motor (ESC)" value={`${f0(s.motorMaxA)} A`} sub={`ESC ${s.escContA} / ${s.escBurstA} A`} level={escLvl} />
        <Stat
          label="Prop clearance"
          value={`${f0(s.propGapMm)} mm`}
          sub={`wheelbase ${s.wheelbaseMm} mm`}
          level={s.propGapMm < 0 ? "error" : s.propGapMm < 6 ? "warn" : "ok"}
        />
        <Stat label="Pack voltage" value={`${f1(s.vNominal)} V`} sub={`${f1(s.vFull)} V full`} />
      </section>
      <Warnings s={s} />
    </>
  );
}

function Warnings({ s }: { s: Stats }) {
  const list = [...s.warnings].sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
  return (
    <section className="db-sec">
      <div className="db-h">Checks</div>
      {list.length === 0 && <div className="db-warn ok">No problems found.</div>}
      {list.map((w, i) => (
        <div key={i} className={`db-warn ${w.level}`}>
          <i />
          {w.text}
        </div>
      ))}
    </section>
  );
}

function CompareView({ cur, next, yamlInfo }: { cur: Stats | null; next: Stats; yamlInfo: ReturnType<typeof parseDrone> | null }) {
  const spec = yamlInfo?.ok ? yamlInfo.value : null;
  type Row = [string, number | null, number, (v: number) => string, boolean?]; // label, current, new, fmt, lower is better
  const rows: Row[] = [
    ["All-up weight, g", cur?.auwG ?? spec?.mass ?? null, next.auwG, f0, true],
    ["Wheelbase, mm", spec?.wheelbase ?? null, next.wheelbaseMm, f0],
    ["Thrust / weight", cur?.twrSag ?? null, next.twrSag, f2],
    ["Hover throttle, %", cur ? cur.hoverThrottle * 100 : null, next.hoverThrottle * 100, f0, true],
    ["Hover time, min", cur?.flightTimeMin ?? null, next.flightTimeMin, f1],
    ["Hover power, W", cur?.hoverPowerW ?? null, next.hoverPowerW, f0, true],
    ["Max current, A", cur?.maxCurrentA ?? null, next.maxCurrentA, f0, true],
    ["Price, USD", cur?.priceUsd ?? null, next.priceUsd, f0, true],
  ];
  return (
    <section className="db-sec">
      <div className="db-h">drone.yaml vs new build</div>
      {spec && (
        <div className="db-dim db-cmp-note">
          File: {spec.name} · {spec.propIn}" props · {spec.battery.cells}S {spec.battery.capacity} mAh · {spec.sensors.length} sensors
          {spec.model ? " · CAD model" : ""}
        </div>
      )}
      <table className="db-cmp">
        <thead>
          <tr>
            <th />
            <th>Current</th>
            <th>New</th>
            <th>Δ</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, a, b, fmt, lowerBetter]) => {
            const d = a == null ? null : b - a;
            const better = d == null || Math.abs(d) < 1e-6 ? "" : (d < 0) === !!lowerBetter ? "good" : "bad";
            return (
              <tr key={label}>
                <td>{label}</td>
                <td>{a == null ? "–" : fmt(a)}</td>
                <td>{fmt(b)}</td>
                <td className={better}>{d == null ? "" : `${d > 0 ? "+" : ""}${fmt(d)}`}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <Warnings s={next} />
    </section>
  );
}

// ------------------------------------------------------------------ main

export function DroneBuilder(props: { droneYaml: string | null; onApply: (yaml: string) => void; onClose: () => void }): JSX.Element {
  const { droneYaml, onApply, onClose } = props;
  const baseBuild = useMemo(() => yamlToBuild(droneYaml), [droneYaml]);
  const [build, setBuild] = useState<Build>(baseBuild);
  const [open, setOpen] = useState<Category | null>("frame");
  const [query, setQuery] = useState("");
  const [compare, setCompare] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const yamlText = useMemo(() => buildToYaml(build, droneYaml), [build, droneYaml]);
  const stats = useMemo(() => computeStats(build), [build]);
  const fileSpec = useMemo(() => (droneYaml ? parseDrone(droneYaml) : null), [droneYaml]);
  const curStats = useMemo(
    () => (droneYaml ? computeStats(baseBuild, { massOverrideG: fileSpec?.ok ? fileSpec.value.mass : undefined }) : null),
    [baseBuild, droneYaml, fileSpec],
  );
  const name = fileSpec?.ok ? fileSpec.value.name : "Custom build";
  const dirty = yamlText !== droneYaml;

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const t = e.target as HTMLElement | null;
      if (t?.tagName === "INPUT") t.blur();
      else onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 1800);
    return () => clearTimeout(t);
  }, [toast]);

  const q = query.trim().toLowerCase();
  const matches = (p: AnyPart, cat: Category) =>
    !q || `${p.name} ${p.note ?? ""} ${specLine(cat, p)} ${(p.aliases ?? []).join(" ")}`.toLowerCase().includes(q);

  const pick = (cat: Category, id: string) =>
    setBuild((b) => {
      if (cat === "companion") return { ...b, companion: b.companion === id ? null : id };
      if (cat === "sensor") return b;
      return { ...b, [cat]: id };
    });
  const setCount = (id: string, n: number) =>
    setBuild((b) => {
      const sensors = { ...b.sensors };
      if (n <= 0) delete sensors[id];
      else sensors[id] = Math.min(12, n);
      return { ...b, sensors };
    });
  const isSelected = (cat: Category, id: string) =>
    cat === "sensor" ? (build.sensors[id] ?? 0) > 0 : cat === "companion" ? build.companion === id : build[cat] === id;

  const exportBom = async () => setToast((await copyText(bomMarkdown(build, stats, name))) ? "BOM copied to clipboard" : "Copy failed");
  const apply = () => {
    onApply(yamlText);
    setToast("Applied to drone.yaml");
  };

  return (
    <div className="db" role="dialog" aria-label="Drone Builder">
      <header className="db-head">
        <span className="db-brand">
          <IconCube size={15} /> DRONE BUILDER
        </span>
        <span className="db-sub">{name} · assemble from components</span>
        <span className="grow" />
        <div className="db-seg">
          <button className={!compare ? "on" : ""} onClick={() => setCompare(false)}>
            Stats
          </button>
          <button className={compare ? "on" : ""} onClick={() => setCompare(true)} disabled={!droneYaml}>
            Compare
          </button>
        </div>
        <button className="db-btn" onClick={() => setBuild(baseBuild)} title="Back to the parts matched from drone.yaml">
          Reset
        </button>
        <button className="db-btn ghost" onClick={onClose} title="Close (Esc)">
          <IconClose size={14} />
        </button>
      </header>

      <div className="db-body">
        <aside className="db-left">
          <label className="db-search">
            <IconSearch size={13} />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search parts…" spellCheck={false} />
          </label>
          <div className="db-cats">
            {CATS.map((cat) => {
              const list = (CATALOG[cat] as AnyPart[]).filter((p) => matches(p, cat));
              if (q && !list.length) return null;
              const expanded = q ? true : open === cat;
              return (
                <div key={cat} className={`db-cat${expanded ? " open" : ""}`}>
                  <button className="db-cat-h" onClick={() => setOpen(open === cat ? null : cat)}>
                    <span className="db-cat-n">{CATEGORY_LABEL[cat]}</span>
                    <span className="db-cat-sel">{selectedName(cat, build)}</span>
                  </button>
                  {expanded && (
                    <div className="db-cards">
                      {list.map((p) => {
                        const sel = isSelected(cat, p.id);
                        const bad = issue(cat, p, build);
                        const count = build.sensors[p.id] ?? 0;
                        return (
                          <div
                            key={p.id}
                            className={`db-card${sel ? " sel" : ""}${bad ? " bad" : ""}`}
                            onClick={() => (cat === "sensor" ? setCount(p.id, count ? 0 : 1) : pick(cat, p.id))}
                          >
                            <div className="db-card-t">
                              <span className="db-card-n">{p.name}</span>
                              {p.team && <span className="db-tag">team</span>}
                              {bad && <span className="db-tag bad">{bad}</span>}
                              <span className="grow" />
                              {p.priceUsd != null && <span className="db-dim">${f0(p.priceUsd)}</span>}
                            </div>
                            <div className="db-card-s">{specLine(cat, p)}</div>
                            {p.note && <div className="db-card-note">{p.note}</div>}
                            {cat === "sensor" && (
                              <div className="db-count" onClick={(e) => e.stopPropagation()}>
                                <button onClick={() => setCount(p.id, count - 1)} disabled={!count}>
                                  −
                                </button>
                                <span>{count}</span>
                                <button onClick={() => setCount(p.id, count + 1)}>+</button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </aside>

        <main className="db-center">
          <Preview yaml={yamlText} />
          {stats && (
            <div className="db-chips">
              <span>{f0(stats.auwG)} g</span>
              <span>T/W {f1(stats.twrSag)}</span>
              <span>{f1(stats.flightTimeMin)} min</span>
            </div>
          )}
        </main>

        <aside className="db-right">
          {!stats && <div className="db-warn error">Incomplete build.</div>}
          {stats && !compare && <StatsView s={stats} />}
          {stats && compare && <CompareView cur={curStats} next={stats} yamlInfo={fileSpec} />}
          <div className="db-foot-note">Typical / approximate values. Hover time assumes still air and a fresh pack.</div>
        </aside>
      </div>

      <footer className="db-foot">
        <label className="db-misc" title="Wiring, receiver, buck converter, straps, mounts">
          Wiring &amp; misc
          <input
            type="number"
            min={0}
            max={1000}
            step={1}
            value={build.miscG}
            onChange={(e) => setBuild((b) => ({ ...b, miscG: Math.max(0, Number(e.target.value) || 0) }))}
          />
          g
        </label>
        {toast && <span className="db-toast">{toast}</span>}
        <span className="grow" />
        <button className="db-btn" onClick={exportBom} disabled={!stats}>
          Export BOM
        </button>
        <button className="db-btn primary" onClick={apply} disabled={!dirty} title={dirty ? "Write the build into drone.yaml" : "drone.yaml already matches"}>
          Apply to drone.yaml
        </button>
      </footer>
    </div>
  );
}
