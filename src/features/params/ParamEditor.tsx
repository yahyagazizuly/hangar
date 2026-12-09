/**
 * ArduPilot Parameters — full-screen editor for `.parm` files with an offline ArduCopter 4.7 knowledge base,
 * drone-specific health checks (lint.ts) and a lossless writer (parm.ts: untouched lines are byte-identical).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fsApi, joinPath, baseName } from "../../core/ipc";
import { IconClose, IconSearch, IconSpark, IconPlus, IconCheck } from "../../ui/Icons";
import { parse, serialize, entries, toMap, setParam, removeParam, renameParam, diffParams, formatValue, parseValue, sameValue, type ParmDoc, type DiffRow } from "./parm";
import { PARAM_DOCS, PARAM_GROUPS, docFor, valueLabel, type ParamDoc } from "./paramDocs";
import { lint, countBySeverity, suggestNames, PROFILE, type Finding, type Fix, type Severity } from "./lint";
import "./params.css";

export type ParamEditorProps = {
  workspace: string;
  initialPath?: string | null;
  onClose: () => void;
  onAskClaude: (prompt: string) => void;
  flash: (text: string, err?: boolean) => void;
  /** Optional: lets the host refresh an editor tab that has the same file open. */
  onSaved?: (path: string, text: string) => void;
};

const PARM_EXT = /\.(parm|param|params)$/i;
const DRONE_CONTEXT =
  'ArduCopter 4.7 on a GPS-less 5" quad X: MicoAir MTF-02P optical flow + downward lidar for EKF3 position, ' +
  "Raspberry Pi companion on SERIAL4 (MAVLink2, 921600) driving GUIDED, no RC transmitter, 4S Li-ion.";

type Filter = "all" | "issues" | "modified" | string;

function applyFix(doc: ParmDoc, fix: Fix): ParmDoc {
  if (fix.kind === "set") return setParam(doc, fix.name, fix.value);
  if (fix.kind === "rename") return renameParam(doc, fix.from, fix.to, fix.value);
  return removeParam(doc, fix.name, fix.line);
}

const fixLabel = (f: Fix) =>
  f.kind === "set" ? `Set ${f.name} = ${formatValue(f.value)}` : f.kind === "rename" ? `Rename to ${f.to}${f.value !== undefined ? ` = ${formatValue(f.value)}` : ""}` : `Remove line ${f.line + 1}`;

const groupOf = (name: string) => docFor(name)?.group ?? "Other";

/** Small local glyph: two overlapping sheets (compare). Drawn like ui/Icons (24-px stroke). */
const IconCompare = ({ size = 14 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.5" y="4" width="10" height="14" rx="1.5" />
    <path d="M10.5 8h8.5a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 20h-7a1.5 1.5 0 0 1-1.5-1.5" />
  </svg>
);

const SevDot = ({ s }: { s: Severity }) => <i className={`pe-dot ${s}`} />;

// ------------------------------------------------------------------ value cell

function ValueCell(props: { name: string; value: string; doc?: ParamDoc; onCommit: (v: number) => void; focusSignal: number }) {
  const { name, value, doc, onCommit } = props;
  const [draft, setDraft] = useState<string | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  const cancelled = useRef(false);
  useEffect(() => {
    if (props.focusSignal) ref.current?.focus();
  }, [props.focusSignal]);

  if (doc?.values) {
    const cur = parseValue(value);
    const known = cur !== null && String(cur) in doc.values;
    return (
      <select className="pe-sel" value={known ? String(cur) : "__cur"} onChange={(e) => onCommit(Number(e.target.value))} onClick={(e) => e.stopPropagation()} aria-label={name}>
        {!known && <option value="__cur">{value} (unknown)</option>}
        {Object.entries(doc.values)
          .sort((a, b) => Number(a[0]) - Number(b[0]))
          .map(([k, label]) => (
            <option key={k} value={k}>
              {k} · {label}
            </option>
          ))}
      </select>
    );
  }
  const text = draft ?? value;
  const num = parseValue(text);
  const out = num !== null && doc?.range && (num < doc.range[0] || num > doc.range[1]);
  const commit = () => {
    if (cancelled.current || draft === null) {
      cancelled.current = false;
      setDraft(null);
      return;
    }
    if (num !== null && draft.trim() !== value) onCommit(num);
    setDraft(null);
  };
  return (
    <input
      ref={ref}
      className={`pe-in${num === null ? " bad" : out ? " out" : ""}`}
      value={text}
      spellCheck={false}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
        if (e.key === "Escape") {
          // Esc cancels the edit (the overlay's global Esc handler leaves value inputs alone).
          cancelled.current = true;
          (e.currentTarget as HTMLInputElement).blur();
        }
      }}
      title={num === null ? "Not a number" : out ? `Outside ${formatValue(doc!.range![0])} … ${formatValue(doc!.range![1])}` : undefined}
      aria-label={name}
    />
  );
}

// ------------------------------------------------------------------ main

export function ParamEditor({ workspace, initialPath, onClose, onAskClaude, flash, onSaved }: ParamEditorProps) {
  const [files, setFiles] = useState<string[]>([]);
  const [path, setPath] = useState<string | null>(initialPath ?? null);
  const [saved, setSaved] = useState<string | null>(null);
  const [doc, setDoc] = useState<ParmDoc>(() => parse(""));
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [sel, setSel] = useState<string | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const [adding, setAdding] = useState(false);
  const [addQ, setAddQ] = useState("");
  const [addIdx, setAddIdx] = useState(0);
  const [cmp, setCmp] = useState<{ path: string; rows: DiffRow[] } | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const rel = (p: string) => (p.startsWith(workspace + "/") ? p.slice(workspace.length + 1) : p);
  const text = useMemo(() => serialize(doc), [doc]);
  const dirty = saved !== null && text !== saved;

  // ---- discover .parm files: workspace root, sitl/, params/ (no recursive listing in IPC)
  const refreshFiles = useCallback(async () => {
    const found: string[] = [];
    for (const dir of [workspace, joinPath(workspace, "sitl"), joinPath(workspace, "params")]) {
      try {
        if (dir !== workspace && !(await fsApi.exists(dir))) continue;
        for (const e of await fsApi.list(dir)) if (!e.is_dir && PARM_EXT.test(e.name)) found.push(e.path);
      } catch {
        /* unreadable dir: skip */
      }
    }
    if (initialPath && !found.includes(initialPath)) found.unshift(initialPath);
    setFiles(found);
    return found;
  }, [workspace, initialPath]);

  useEffect(() => {
    void refreshFiles().then((found) => setPath((p) => p ?? found.find((f) => /hangar\.parm$/.test(f)) ?? found[0] ?? null));
  }, [refreshFiles]);

  const load = useCallback(async (p: string) => {
    try {
      const t = await fsApi.read(p);
      setDoc(parse(t));
      setSaved(t);
      setLoadErr(null);
      setSel(null);
      setCmp(null);
    } catch (e) {
      setLoadErr(String(e));
      setSaved(null);
      setDoc(parse(""));
    }
  }, []);

  useEffect(() => {
    if (path) void load(path);
  }, [path, load]);

  // ---- derived data
  const findings = useMemo(() => lint(doc), [doc]);
  const counts = countBySeverity(findings);
  const byParam = useMemo(() => {
    const m = new Map<string, Finding[]>();
    for (const f of findings) for (const p of f.params) m.set(p, [...(m.get(p) ?? []), f]);
    return m;
  }, [findings]);
  const savedMap = useMemo(() => (saved === null ? new Map<string, number>() : toMap(parse(saved))), [saved]);

  const rows = useMemo(() => {
    const seen = new Map<string, { name: string; value: string; line: number; dup: number }>();
    for (const e of entries(doc)) {
      const prev = seen.get(e.name);
      seen.set(e.name, { name: e.name, value: e.value, line: e.line, dup: (prev?.dup ?? 0) + 1 });
    }
    return [...seen.values()].sort((a, b) => a.line - b.line);
  }, [doc]);

  const q = query.trim().toLowerCase();
  const matchQ = (name: string, d?: ParamDoc) => !q || name.toLowerCase().includes(q) || (d && `${d.title} ${d.desc} ${d.hint ?? ""}`.toLowerCase().includes(q));
  const isModified = (name: string, value: string) => {
    const d = docFor(name);
    const n = parseValue(value);
    return d?.default !== undefined && n !== null && !sameValue(n, d.default);
  };
  const visible = rows.filter((r) => {
    const d = docFor(r.name);
    if (!matchQ(r.name, d)) return false;
    if (filter === "all") return true;
    if (filter === "issues") return byParam.has(r.name);
    if (filter === "modified") return isModified(r.name, r.value);
    return groupOf(r.name) === filter;
  });
  // While searching, offer documented parameters that the file does not set yet.
  const inFile = useMemo(() => new Set(rows.map((r) => r.name)), [rows]);
  const extra = q
    ? PARAM_DOCS.filter((d) => !inFile.has(d.name) && !d.renamedTo && matchQ(d.name, d) && (filter === "all" || filter === d.group)).slice(0, 25)
    : [];

  const groupCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rows) m.set(groupOf(r.name), (m.get(groupOf(r.name)) ?? 0) + 1);
    return m;
  }, [rows]);
  const groups = [...PARAM_GROUPS, "Other"].filter((g) => groupCounts.has(g));

  // ---- edits
  const edit = (fn: (d: ParmDoc) => ParmDoc) => setDoc((d) => fn(d));
  const setValue = (name: string, v: number) => edit((d) => setParam(d, name, v));
  const fix = (f: Finding) => {
    if (!f.fix) return;
    edit((d) => applyFix(d, f.fix!));
    if (f.fix.kind === "rename") setSel(f.fix.to);
    flash(fixLabel(f.fix));
  };
  const addParam = (name: string) => {
    const N = name.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]*$/.test(N)) return flash("Not a valid parameter name", true);
    if (!inFile.has(N)) {
      const d = docFor(N);
      edit((x) => setParam(x, N, d?.default ?? 0));
    }
    setAdding(false);
    setAddQ("");
    setSel(N);
    setFilter("all");
    setFocusTick((t) => t + 1);
  };

  const save = useCallback(async () => {
    if (!path || saved === null) return;
    try {
      await fsApi.write(path, text);
      setSaved(text);
      onSaved?.(path, text);
      flash(`Saved ${rel(path)}`);
    } catch (e) {
      flash(`Save failed: ${e}`, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, saved, text, onSaved, flash]);

  const revert = () => {
    if (saved !== null) setDoc(parse(saved));
  };

  const switchFile = (p: string) => {
    if (p === path) return;
    if (dirty && !window.confirm(`Discard unsaved changes to ${rel(path!)}?`)) return;
    setPath(p);
  };

  const compareWith = async (p: string) => {
    if (!p) return setCmp(null);
    try {
      const other = toMap(parse(await fsApi.read(p)));
      setCmp({ path: p, rows: diffParams(toMap(doc), other) });
    } catch (e) {
      flash(`Cannot read ${rel(p)}: ${e}`, true);
    }
  };
  // Keep the diff live while editing.
  useEffect(() => {
    if (!cmp) return;
    let alive = true;
    void fsApi.read(cmp.path).then((t) => alive && setCmp((c) => (c ? { ...c, rows: diffParams(toMap(doc), toMap(parse(t))) } : c)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc]);

  // ---- Claude prompts
  const changedSinceSave = () =>
    diffParams(savedMap, toMap(doc))
      .map((r) => `${r.name}: ${r.a === undefined ? "(new)" : formatValue(r.a)} → ${r.b === undefined ? "(removed)" : formatValue(r.b)}`)
      .join("; ");
  const fileNote = () => {
    const ch = dirty ? changedSinceSave() : "";
    return `${path ? rel(path) : "the parameter file"}${ch ? ` (unsaved edits in Hangar, not yet on disk: ${ch})` : ""}`;
  };
  const explainFinding = (f: Finding) => {
    const vals = f.params.map((p) => `${p} = ${toMap(doc).has(p) ? formatValue(toMap(doc).get(p)!) : "not set (firmware default)"}`).join(", ");
    onAskClaude(
      `In ${fileNote()} — ${DRONE_CONTEXT} — Hangar's parameter linter reports [${f.severity}] "${f.title}": ${f.detail} ` +
        `Current values: ${vals}.${f.fix ? ` Suggested fix: ${fixLabel(f.fix)}.` : ""} ` +
        `Explain what this means for this drone, whether the suggested value is right (check ArduPilot 4.7 docs/source in ~/Hangar/ardupilot if unsure), ` +
        `which other parameters must change together, and how to verify it in SITL and on the bench with props off. Do not edit the file without showing me the diff first.`,
    );
  };
  const explainParam = (name: string) => {
    const r = rows.find((x) => x.name === name);
    onAskClaude(
      `Explain the ArduPilot parameter ${name}${r ? ` (currently ${r.value} in ${fileNote()})` : ""} for this drone: ${DRONE_CONTEXT} ` +
        `What does it do, what value fits this setup and why, what interacts with it, and how would I tune/verify it in SITL and in flight logs?`,
    );
  };
  const reviewFile = () => {
    const list = findings.map((f) => `- [${f.severity}] ${f.title}`).join("\n");
    onAskClaude(
      `Review the ArduPilot parameter file ${fileNote()} for this drone: ${DRONE_CONTEXT}\n` +
        `Check EKF3 source selection for optical flow, the flow + rangefinder setup, companion serial link, arming checks, ` +
        `GCS/EKF/battery failsafes (4S Li-ion: ~${PROFILE.lowPerCell} V/cell low, ~${PROFILE.critPerCell} V/cell critical), motor and attitude basics. ` +
        `Hangar's linter currently reports:\n${list || "- nothing"}\n` +
        `Give a prioritised list of concrete edits (NAME value) with one-line reasons, most safety-relevant first. Show a diff before changing the file.`,
    );
  };

  // ---- keyboard
  const keyState = useRef({ dirty, save, adding, confirmClose, onClose });
  keyState.current = { dirty, save, adding, confirmClose, onClose };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = keyState.current;
      if (e.metaKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        e.stopImmediatePropagation();
        void s.save();
        return;
      }
      if (e.metaKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopImmediatePropagation();
        searchRef.current?.focus();
        return;
      }
      if (e.key !== "Escape") return;
      const t = e.target as HTMLElement | null;
      if (t?.classList.contains("pe-in")) return; // ValueCell cancels its own edit
      e.stopImmediatePropagation();
      if (s.adding) return setAdding(false);
      if (s.confirmClose) return setConfirmClose(false);
      if (t && (t.tagName === "INPUT" || t.tagName === "SELECT")) return t.blur();
      if (s.dirty) setConfirmClose(true);
      else s.onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const requestClose = () => (dirty ? setConfirmClose(true) : onClose());

  // ---- side panel content
  const selDoc = sel ? docFor(sel) : undefined;
  const selRow = sel ? rows.find((r) => r.name === sel) : undefined;
  const selFindings = sel ? byParam.get(sel) ?? [] : findings;
  const suggestions = useMemo(() => (adding ? suggestNames(addQ, 12) : []), [adding, addQ]);

  const toggleBit = (name: string, bit: number) => {
    const cur = Math.trunc(parseValue(selRow?.value ?? "0") ?? 0);
    setValue(name, cur < 0 ? cur : cur ^ (1 << bit));
  };

  return (
    <div className="pe" role="dialog" aria-label="ArduPilot Parameters">
      <header className="pe-head">
        <span className="pe-brand">
          <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round">
            <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12" />
            <circle cx="16" cy="6" r="2" />
            <circle cx="10" cy="12" r="2" />
            <circle cx="18" cy="18" r="2" />
          </svg>
          PARAMETERS
        </span>
        <select className="pe-file" value={path ?? ""} onChange={(e) => switchFile(e.target.value)} title="Parameter file">
          {!files.length && <option value="">No .parm files in the project</option>}
          {files.map((f) => (
            <option key={f} value={f}>
              {rel(f)}
            </option>
          ))}
        </select>
        {dirty && <span className="pe-dirty">modified</span>}
        <span className="grow" />
        {confirmClose ? (
          <span className="pe-confirm">
            Unsaved changes
            <button className="db-btn primary" onClick={() => void save().then(onClose)}>
              Save &amp; close
            </button>
            <button className="db-btn" onClick={onClose}>
              Discard
            </button>
            <button className="db-btn ghost" onClick={() => setConfirmClose(false)}>
              Cancel
            </button>
          </span>
        ) : (
          <>
            <select className="pe-file pe-cmp" value={cmp?.path ?? ""} onChange={(e) => void compareWith(e.target.value)} title="Compare with another .parm file" disabled={files.length < 2}>
              <option value="">Compare with…</option>
              {files
                .filter((f) => f !== path)
                .map((f) => (
                  <option key={f} value={f}>
                    {rel(f)}
                  </option>
                ))}
            </select>
            <button className="db-btn" onClick={() => setAdding(true)} disabled={saved === null} title="Add a parameter">
              <IconPlus size={13} /> Add
            </button>
            <button className="db-btn" onClick={reviewFile} disabled={saved === null} title="Ask Claude to review the whole file">
              <IconSpark size={13} /> Review with Claude
            </button>
            <button className="db-btn" onClick={revert} disabled={!dirty}>
              Revert
            </button>
            <button className="db-btn primary" onClick={() => void save()} disabled={!dirty} title="Save (⌘S)">
              Save
            </button>
          </>
        )}
        <button className="db-btn ghost" onClick={requestClose} title="Close (Esc)">
          <IconClose size={14} />
        </button>
      </header>

      <div className="pe-health">
        <button className={`pe-hc error${counts.error ? "" : " zero"}`} onClick={() => (setFilter("issues"), setSel(null))}>
          <SevDot s="error" /> {counts.error} error{counts.error === 1 ? "" : "s"}
        </button>
        <button className={`pe-hc warn${counts.warn ? "" : " zero"}`} onClick={() => (setFilter("issues"), setSel(null))}>
          <SevDot s="warn" /> {counts.warn} warning{counts.warn === 1 ? "" : "s"}
        </button>
        <button className={`pe-hc info${counts.info ? "" : " zero"}`} onClick={() => (setFilter("issues"), setSel(null))}>
          <SevDot s="info" /> {counts.info} note{counts.info === 1 ? "" : "s"}
        </button>
        {!counts.error && !counts.warn && saved !== null && (
          <span className="pe-ok">
            <IconCheck size={13} /> No problems found for this drone profile
          </span>
        )}
        <span className="grow" />
        <span className="db-dim">
          {rows.length} parameters · {PARAM_DOCS.length} documented offline · profile: {PROFILE.cells}S {PROFILE.chemistry}, no GPS, no RC, companion SERIAL{PROFILE.companionSerial}
        </span>
      </div>

      <div className="pe-body">
        <main className="pe-main">
          <div className="pe-tools">
            <label className="db-search pe-search">
              <IconSearch size={13} />
              <input ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search name or description (⌘F)…" spellCheck={false} />
            </label>
            <div className="pe-chips">
              {(["all", "issues", "modified"] as const).map((f) => (
                <button key={f} className={filter === f ? "on" : ""} onClick={() => setFilter(f)}>
                  {f === "all" ? `All ${rows.length}` : f === "issues" ? `Issues ${byParam.size ? [...byParam.keys()].filter((k) => inFile.has(k)).length : 0}` : "Not default"}
                </button>
              ))}
              <span className="pe-chip-sep" />
              {groups.map((g) => (
                <button key={g} className={filter === g ? "on" : ""} onClick={() => setFilter(filter === g ? "all" : g)}>
                  {g} <b>{groupCounts.get(g)}</b>
                </button>
              ))}
            </div>
          </div>

          {loadErr ? (
            <div className="pe-empty">Cannot read {path ? rel(path) : "file"}: {loadErr}</div>
          ) : !path ? (
            <div className="pe-empty">
              No <code>.parm</code> file found in the project root, <code>sitl/</code> or <code>params/</code>.
            </div>
          ) : cmp ? (
            <div className="pe-scroll">
              <div className="pe-cmp-h">
                <IconCompare /> {rel(path)} → {rel(cmp.path)} · {cmp.rows.length} difference{cmp.rows.length === 1 ? "" : "s"}
                <span className="grow" />
                <button className="db-btn ghost" onClick={() => setCmp(null)}>
                  Close compare
                </button>
              </div>
              <table className="pe-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th className="r">This file</th>
                    <th className="r">{baseName(cmp.path)}</th>
                    <th>Description</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {cmp.rows.map((r) => (
                    <tr key={r.name} className={sel === r.name ? "sel" : ""} onClick={() => setSel(r.name)}>
                      <td className="pe-name">{r.name}</td>
                      <td className={`r mono ${r.kind === "added" ? "dim" : ""}`}>{r.a === undefined ? "—" : formatValue(r.a)}</td>
                      <td className={`r mono ${r.kind === "removed" ? "dim" : "pe-chg"}`}>{r.b === undefined ? "—" : formatValue(r.b)}</td>
                      <td className="pe-desc">{docFor(r.name)?.title ?? ""}</td>
                      <td className="r">
                        {r.b !== undefined && (
                          <button className="pe-link" onClick={(e) => (e.stopPropagation(), setValue(r.name, r.b!))}>
                            Use theirs
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                  {!cmp.rows.length && (
                    <tr>
                      <td colSpan={5} className="pe-none">
                        Identical parameter values.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="pe-scroll">
              <table className="pe-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Value</th>
                    <th>Units</th>
                    <th className="r">Default</th>
                    <th>Description</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((r) => {
                    const d = docFor(r.name);
                    const fs = byParam.get(r.name) ?? [];
                    const worst = fs[0]?.severity;
                    const n = parseValue(r.value);
                    const changed = !savedMap.has(r.name) || (n !== null && !sameValue(n, savedMap.get(r.name)!));
                    const label = n !== null ? valueLabel(d, n) : null;
                    return (
                      <tr key={r.name} className={`${sel === r.name ? "sel" : ""}${changed ? " chg" : ""}`} onClick={() => setSel(r.name)}>
                        <td className="pe-name">
                          {worst ? <SevDot s={worst} /> : <i className="pe-dot none" />}
                          {r.name}
                          {r.dup > 1 && <span className="pe-tag">×{r.dup}</span>}
                          {d?.reboot && <span className="pe-tag dim" title="Reboot required after change">reboot</span>}
                        </td>
                        <td className="pe-val">
                          <ValueCell name={r.name} value={r.value} doc={d} onCommit={(v) => setValue(r.name, v)} focusSignal={sel === r.name ? focusTick : 0} />
                          {label && !d?.values && <span className="pe-vlabel">{label}</span>}
                        </td>
                        <td className="pe-units">{d?.units ?? ""}</td>
                        <td className="r mono pe-def">
                          {d?.default !== undefined ? (
                            <>
                              {n !== null && !sameValue(n, d.default) && <i className="pe-ne" title="Differs from the firmware default" />}
                              {formatValue(d.default)}
                            </>
                          ) : (
                            <span className="dim">—</span>
                          )}
                        </td>
                        <td className="pe-desc">{d ? d.title : <span className="dim">not in the offline knowledge base</span>}</td>
                      </tr>
                    );
                  })}
                  {!visible.length && !extra.length && (
                    <tr>
                      <td colSpan={5} className="pe-none">
                        {rows.length ? "No parameter matches." : "The file has no parameters yet — use Add."}
                      </td>
                    </tr>
                  )}
                  {extra.length > 0 && (
                    <tr className="pe-sep">
                      <td colSpan={5}>Not set in this file — firmware default applies</td>
                    </tr>
                  )}
                  {extra.map((d) => (
                    <tr key={d.name} className={`pe-ghost${sel === d.name ? " sel" : ""}`} onClick={() => setSel(d.name)}>
                      <td className="pe-name">
                        <i className="pe-dot none" />
                        {d.name}
                      </td>
                      <td>
                        <button className="pe-link" onClick={(e) => (e.stopPropagation(), addParam(d.name))}>
                          <IconPlus size={11} /> Add
                        </button>
                      </td>
                      <td className="pe-units">{d.units ?? ""}</td>
                      <td className="r mono pe-def">{d.default !== undefined ? formatValue(d.default) : <span className="dim">—</span>}</td>
                      <td className="pe-desc">{d.title}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </main>

        <aside className="pe-side">
          {sel ? (
            <>
              <div className="pe-side-top">
                <button className="pe-link" onClick={() => setSel(null)}>
                  ← All findings
                </button>
              </div>
              <div className="pe-pname">{sel}</div>
              {selDoc ? (
                <>
                  <div className="pe-ptitle">{selDoc.title}</div>
                  <div className="pe-facts">
                    <span>
                      Value <b>{selRow ? selRow.value : "not set"}</b>
                      {selRow && parseValue(selRow.value) !== null && valueLabel(selDoc, parseValue(selRow.value)!) && <em> · {valueLabel(selDoc, parseValue(selRow.value)!)}</em>}
                    </span>
                    {selDoc.default !== undefined && (
                      <span>
                        Default <b>{formatValue(selDoc.default)}</b>
                      </span>
                    )}
                    {selDoc.units && (
                      <span>
                        Units <b>{selDoc.units}</b>
                      </span>
                    )}
                    {selDoc.range && (
                      <span>
                        Range <b>
                          {formatValue(selDoc.range[0])} … {formatValue(selDoc.range[1])}
                        </b>
                      </span>
                    )}
                    <span>
                      Group <b>{selDoc.group}</b>
                    </span>
                    {selDoc.reboot && <span className="pe-tag dim">reboot required</span>}
                  </div>
                  {selDoc.desc && selDoc.desc !== selDoc.title && <p className="pe-p">{selDoc.desc}</p>}
                  {selDoc.hint && (
                    <div className="pe-hint">
                      <div className="pe-h">On this drone</div>
                      {selDoc.hint}
                    </div>
                  )}
                  {selDoc.renamedTo && (
                    <p className="pe-p">
                      Replaced by <button className="pe-link" onClick={() => setSel(selDoc.renamedTo!)}>{selDoc.renamedTo}</button> in ArduCopter 4.7.
                    </p>
                  )}
                  {(selDoc.values || selDoc.presets) && (
                    <div className="pe-opts">
                      <div className="pe-h">{selDoc.values ? "Values" : "Suggested values"}</div>
                      {Object.entries((selDoc.values ?? selDoc.presets)!)
                        .sort((a, b) => Number(a[0]) - Number(b[0]))
                        .map(([k, l]) => {
                          const on = selRow && parseValue(selRow.value) !== null && sameValue(parseValue(selRow.value)!, Number(k));
                          return (
                            <button key={k} className={`pe-opt${on ? " on" : ""}`} onClick={() => setValue(sel, Number(k))} disabled={!selRow}>
                              <span className="mono">{k}</span> {l}
                            </button>
                          );
                        })}
                    </div>
                  )}
                  {selDoc.bitmask && (
                    <div className="pe-opts">
                      <div className="pe-h">Bits</div>
                      {Object.entries(selDoc.bitmask).map(([bit, l]) => {
                        const cur = Math.trunc(parseValue(selRow?.value ?? "0") ?? 0);
                        const on = cur < 0 || Math.floor(cur / 2 ** Number(bit)) % 2 === 1;
                        return (
                          <label key={bit} className="pe-bit">
                            <input type="checkbox" checked={on} disabled={!selRow || cur < 0} onChange={() => toggleBit(sel, Number(bit))} />
                            <span className="mono">{bit}</span> {l}
                          </label>
                        );
                      })}
                    </div>
                  )}
                </>
              ) : (
                <p className="pe-p dim">Not in Hangar's offline knowledge base ({PARAM_DOCS.length} parameters most relevant to this drone). Ask Claude for details.</p>
              )}
              <div className="pe-actions">
                {!selRow && (
                  <button className="db-btn" onClick={() => addParam(sel)}>
                    <IconPlus size={13} /> Add to file
                  </button>
                )}
                <button className="db-btn" onClick={() => explainParam(sel)}>
                  <IconSpark size={13} /> Explain with Claude
                </button>
                {selRow && (
                  <button className="db-btn ghost" onClick={() => (edit((d) => removeParam(d, sel)), setSel(null))} title="Remove every line that sets this parameter">
                    Remove
                  </button>
                )}
              </div>
              {selFindings.length > 0 && <div className="pe-h pe-fh">Findings</div>}
              {selFindings.map((f) => (
                <FindingCard key={f.id} f={f} onFix={fix} onExplain={explainFinding} />
              ))}
            </>
          ) : (
            <>
              <div className="pe-h">Health · {findings.length ? `${findings.length} finding${findings.length === 1 ? "" : "s"}` : "all clear"}</div>
              {!findings.length && saved !== null && <p className="pe-p dim">Every rule passed for this drone profile. Select a parameter to see its documentation.</p>}
              {findings.map((f) => (
                <FindingCard key={f.id} f={f} onFix={fix} onExplain={explainFinding} onSelect={(n) => setSel(n)} />
              ))}
            </>
          )}
        </aside>
      </div>

      {adding && (
        <div className="pe-modal" onMouseDown={() => setAdding(false)}>
          <div className="pe-add" onMouseDown={(e) => e.stopPropagation()}>
            <label className="db-search pe-search">
              <IconPlus size={13} />
              <input
                autoFocus
                value={addQ}
                placeholder="Parameter name, e.g. FS_GCS_ENABLE"
                spellCheck={false}
                onChange={(e) => (setAddQ(e.target.value), setAddIdx(0))}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") (e.preventDefault(), setAddIdx((i) => Math.min(i + 1, suggestions.length - 1)));
                  if (e.key === "ArrowUp") (e.preventDefault(), setAddIdx((i) => Math.max(i - 1, 0)));
                  if (e.key === "Enter") addParam(suggestions[addIdx]?.name ?? addQ);
                }}
              />
            </label>
            <div className="pe-sugg">
              {suggestions.map((s, i) => (
                <button key={s.name} className={`${i === addIdx ? "on" : ""}${inFile.has(s.name) ? " has" : ""}`} onMouseEnter={() => setAddIdx(i)} onClick={() => addParam(s.name)}>
                  <span className="mono">{s.name}</span>
                  <span className="pe-sugg-t">{inFile.has(s.name) ? "already in file" : s.doc ? s.doc.title : "undocumented"}</span>
                  {s.doc?.default !== undefined && <span className="mono dim">{formatValue(s.doc.default)}</span>}
                </button>
              ))}
              {!suggestions.length && <div className="pe-none">No known parameter matches — Enter adds it anyway.</div>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function FindingCard({ f, onFix, onExplain, onSelect }: { f: Finding; onFix: (f: Finding) => void; onExplain: (f: Finding) => void; onSelect?: (name: string) => void }) {
  return (
    <div className={`pe-find ${f.severity}`}>
      <div className="pe-find-t">
        <SevDot s={f.severity} />
        <span>{f.title}</span>
      </div>
      <div className="pe-find-d">{f.detail}</div>
      <div className="pe-find-a">
        {f.fix && (
          <button className="db-btn pe-sm primary" onClick={() => onFix(f)} title={fixLabel(f.fix)}>
            Fix · {fixLabel(f.fix)}
          </button>
        )}
        <button className="db-btn pe-sm" onClick={() => onExplain(f)}>
          <IconSpark size={12} /> Explain
        </button>
        {onSelect && (
          <button className="pe-link" onClick={() => onSelect(f.params[0])}>
            {f.params[0]}
          </button>
        )}
      </div>
    </div>
  );
}

export default ParamEditor;
