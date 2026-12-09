/**
 * Lossless ArduPilot `.parm` model.
 *
 * Accepted line forms (what MAVProxy, Mission Planner and hand-written SITL files use):
 *   NAME  value          (whitespace separated, any padding)
 *   NAME,value           (Mission Planner)
 *   # comment / blank    (kept verbatim)
 *   NAME value  # note   (trailing comment kept)
 * Every line keeps its exact text and line ending, so `serialize(parse(t)) === t` for any input. Edits only
 * rewrite the value span of the touched line; untouched lines never change.
 */

export type ParmLine = {
  /** Exact line text without the line ending. */
  raw: string;
  /** "\n", "\r\n" or "" (last line without newline). */
  eol: string;
  /** Present when the line is a parameter assignment. */
  p?: { name: string; value: string; /** text before the value */ pre: string; /** text after the value */ post: string };
};

export type ParmDoc = { lines: ParmLine[] };

export type ParmEntry = { name: string; value: string; num: number; line: number };

const PARAM_RE = /^(\s*)([A-Za-z][A-Za-z0-9_]*)(\s*,\s*|\s+)([^\s,#]+)(.*)$/;

function parseLine(raw: string): ParmLine["p"] {
  if (/^\s*(#|$)/.test(raw)) return undefined;
  const m = PARAM_RE.exec(raw);
  if (!m) return undefined;
  const [, indent, name, sep, value, post] = m;
  // Anything after the value must be whitespace or a comment, otherwise it is not a NAME VALUE line.
  if (post && !/^\s*(#.*)?$/.test(post)) return undefined;
  return { name, value, pre: indent + name + sep, post };
}

export function parse(text: string): ParmDoc {
  const lines: ParmLine[] = [];
  const re = /\r\n|\n/g;
  let start = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const raw = text.slice(start, m.index);
    lines.push({ raw, eol: m[0], p: parseLine(raw) });
    start = m.index + m[0].length;
  }
  if (start < text.length) {
    const raw = text.slice(start);
    lines.push({ raw, eol: "", p: parseLine(raw) });
  }
  return { lines };
}

export const serialize = (doc: ParmDoc) => doc.lines.map((l) => l.raw + l.eol).join("");

/** All parameter assignments in file order (duplicates included). */
export function entries(doc: ParmDoc): ParmEntry[] {
  const out: ParmEntry[] = [];
  doc.lines.forEach((l, i) => {
    if (l.p) out.push({ name: l.p.name, value: l.p.value, num: Number(l.p.value), line: i });
  });
  return out;
}

/** Effective values: when a name appears twice ArduPilot applies them in order, so the last one wins. */
export function toMap(doc: ParmDoc): Map<string, number> {
  const m = new Map<string, number>();
  for (const e of entries(doc)) m.set(e.name, e.num);
  return m;
}

/** Line indexes of every assignment of `name`. */
const linesOf = (doc: ParmDoc, name: string) =>
  doc.lines.flatMap((l, i) => (l.p?.name === name ? [i] : []));

/** Canonical text for a number: no exponent, no float noise (0.1 stays "0.1", 921 stays "921"). */
export function formatValue(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  if (Number.isInteger(v)) return String(v);
  const s = Number(v.toPrecision(7)).toString();
  return s.includes("e") ? v.toFixed(7).replace(/\.?0+$/, "") : s;
}

/** Number typed by a user: accepts "1e3", " 0.5 ", rejects "", "abc", "1,5". */
export function parseValue(s: string): number | null {
  const t = s.trim();
  if (!t || !/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t)) return null;
  const v = Number(t);
  return Number.isFinite(v) ? v : null;
}

function withValue(l: ParmLine, value: string): ParmLine {
  const p = l.p!;
  // Keep a trailing comment at its column when the new value is shorter/longer (pad or trim spaces before '#').
  let post = p.post;
  const hash = post.indexOf("#");
  if (hash > 0) {
    const gap = hash + p.value.length - value.length;
    post = " ".repeat(Math.max(1, gap)) + post.slice(hash);
  }
  const np = { ...p, value, post };
  return { ...l, raw: np.pre + value + post, p: np };
}

/** Set an existing parameter (every occurrence, so the effective value is unambiguous) or add it. */
export function setParam(doc: ParmDoc, name: string, value: number | string): ParmDoc {
  const text = typeof value === "number" ? formatValue(value) : value.trim();
  const idx = linesOf(doc, name);
  if (!idx.length) return addParam(doc, name, text);
  const lines = doc.lines.slice();
  for (const i of idx) if (lines[i].p!.value !== text) lines[i] = withValue(lines[i], text);
  return { lines };
}

/** Style of the file: comma or whitespace, and the column values are aligned to. */
function detectStyle(doc: ParmDoc): { comma: boolean; col: number } {
  let comma = 0,
    space = 0;
  const cols = new Map<number, number>();
  for (const l of doc.lines) {
    if (!l.p) continue;
    if (l.p.pre.includes(",")) comma++;
    else {
      space++;
      cols.set(l.p.pre.length, (cols.get(l.p.pre.length) ?? 0) + 1);
    }
  }
  let col = 0,
    best = 0;
  for (const [c, n] of cols) if (n > best || (n === best && c > col)) (col = c), (best = n);
  return { comma: comma > space, col };
}

function dominantEol(doc: ParmDoc) {
  const crlf = doc.lines.filter((l) => l.eol === "\r\n").length;
  return crlf > doc.lines.length / 2 ? "\r\n" : "\n";
}

const prefixOf = (name: string) => name.split("_")[0];

/** Add a parameter next to its relatives (same prefix) in the file's own style, or at the end. */
export function addParam(doc: ParmDoc, name: string, value: string): ParmDoc {
  const { comma, col } = detectStyle(doc);
  const raw = comma ? `${name},${value}` : `${name.padEnd(Math.max(col, name.length + 1))}${value}`;
  const eol = dominantEol(doc);
  const lines = doc.lines.slice();
  // Insert after the last line of the same family (EK3_*, FLOW_*, …) so the file stays readable.
  let at = -1;
  const fam = prefixOf(name);
  lines.forEach((l, i) => {
    if (l.p && prefixOf(l.p.name) === fam) at = i;
  });
  const line: ParmLine = { raw, eol, p: parseLine(raw) };
  if (at >= 0) {
    if (lines[at].eol === "") {
      lines[at] = { ...lines[at], eol };
      line.eol = "";
    }
    lines.splice(at + 1, 0, line);
  } else {
    const last = lines[lines.length - 1];
    if (last && last.eol === "") {
      // The file had no final newline: keep it that way, the new line becomes the unterminated one.
      lines[lines.length - 1] = { ...last, eol };
      line.eol = "";
    }
    lines.push(line);
  }
  return { lines };
}

/** Remove every assignment of `name` (or only the line at `onlyLine`). */
export function removeParam(doc: ParmDoc, name: string, onlyLine?: number): ParmDoc {
  const lines = doc.lines.filter((l, i) => !(l.p?.name === name && (onlyLine === undefined || onlyLine === i)));
  return { lines };
}

/** Rename keeping the line's position and value (used to migrate pre-4.7 names). */
export function renameParam(doc: ParmDoc, from: string, to: string, value?: number): ParmDoc {
  const lines = doc.lines.map((l) => {
    if (l.p?.name !== from) return l;
    const v = value === undefined ? l.p.value : formatValue(value);
    const sep = l.p.pre.slice(l.p.pre.indexOf(from) + from.length);
    const indent = l.p.pre.slice(0, l.p.pre.indexOf(from));
    // Keep alignment: shrink/grow the padding so the value stays in the same column when possible.
    const pad = sep.includes(",") ? sep : " ".repeat(Math.max(1, sep.length + from.length - to.length));
    const raw = indent + to + pad + v + l.p.post;
    return { ...l, raw, p: parseLine(raw) };
  });
  return { lines };
}

// ------------------------------------------------------------------ diff

export type DiffKind = "added" | "removed" | "changed";
export type DiffRow = { name: string; kind: DiffKind; a?: number; b?: number };

/** Numbers stored as float32 on the FC come back as 0.15000000596…; treat them as equal. */
export function sameValue(a: number, b: number) {
  if (a === b) return true;
  return Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
}

/** What changes going from `a` to `b` (sorted by name). */
export function diffParams(a: Map<string, number>, b: Map<string, number>): DiffRow[] {
  const out: DiffRow[] = [];
  for (const [name, va] of a) {
    if (!b.has(name)) out.push({ name, kind: "removed", a: va });
    else if (!sameValue(va, b.get(name)!)) out.push({ name, kind: "changed", a: va, b: b.get(name)! });
  }
  for (const [name, vb] of b) if (!a.has(name)) out.push({ name, kind: "added", b: vb });
  return out.sort((x, y) => x.name.localeCompare(y.name));
}
