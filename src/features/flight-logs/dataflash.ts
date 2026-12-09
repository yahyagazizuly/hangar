/**
 * ArduPilot DataFlash (.BIN) reader — pure TypeScript, no dependencies.
 *
 * Format: a stream of messages `A3 95 <type> <payload>`. Type 128 (FMT) defines every other type:
 * its length, a format string (one char per field) and column names. FMTU / UNIT / MULT (newer firmware)
 * attach units and multipliers to the columns.
 *
 * Design for big logs (50 MB ≈ 1–2 M messages): one pass records only the byte offset of every message,
 * grouped by type. Values are decoded lazily, a whole column at a time into a Float64Array (cached), so
 * asking for `ATT.Roll` touches only ATT messages and allocates one typed array — no per-message objects.
 *
 * Robustness: a bad byte, an unknown type or a truncated tail never throws — the scanner skips to the next
 * `A3 95` header (counted in `stats.skippedBytes` / `stats.resyncs`) and stops at an incomplete last message.
 */

/** Byte size of every DataFlash format char. */
const SIZE: Record<string, number> = {
  a: 64, // int16[32]
  b: 1, B: 1, M: 1, // int8, uint8, flight mode (uint8)
  h: 2, H: 2, c: 2, C: 2, // int16, uint16, int16*100, uint16*100
  i: 4, I: 4, e: 4, E: 4, L: 4, f: 4, // int32, uint32, int32*100, uint32*100, lat/lng int32*1e7, float
  d: 8, q: 8, Q: 8, // double, int64, uint64
  n: 4, N: 16, Z: 64, // char[4], char[16], char[64]
};

/** The fixed scaling implied by the format char itself (what pymavlink applies too). */
const SCALE: Record<string, number> = { c: 0.01, C: 0.01, e: 0.01, E: 0.01, L: 1e-7 };

const HEAD1 = 0xa3;
const HEAD2 = 0x95;
const FMT_TYPE = 128;
const FMT_LEN = 89;

export interface DfFormat {
  type: number;
  name: string;
  /** Total message length in bytes including the 3-byte header. */
  length: number;
  format: string;
  columns: string[];
  /** Byte offset of each column from the start of the message (header included). */
  offsets: number[];
  /** Unit label per column (from FMTU + UNIT), "" when unknown. */
  units: string[];
  /** Multiplier per column (from FMTU + MULT), null when none / unknown. Not applied automatically. */
  mults: (number | null)[];
  /** Column that tells instances apart (marked '#' in FMTU), if any. */
  instanceField: string | null;
}

export interface DfStats {
  bytes: number;
  messages: number;
  skippedBytes: number;
  resyncs: number;
  /** Bytes at the end that did not form a full message (log cut off by power loss / disarm). */
  truncatedTail: number;
  /** FMT whose format string does not add up to its declared length. */
  badFormats: string[];
}

class OffsetList {
  a = new Uint32Array(64);
  n = 0;
  push(v: number) {
    if (this.n === this.a.length) {
      const b = new Uint32Array(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[this.n++] = v;
  }
  done() {
    return this.a.subarray(0, this.n);
  }
}

function cstr(b: Uint8Array, start: number, len: number): string {
  let s = "";
  for (let i = start, end = Math.min(start + len, b.length); i < end; i++) {
    const c = b[i];
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}

/** Base64 → bytes (for IPC paths that deliver files as base64 strings). Works in browsers and Node ≥ 16. */
export function fromBase64(b64: string): Uint8Array {
  const s = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export class DataflashLog {
  readonly bytes: Uint8Array;
  readonly formats = new Map<number, DfFormat>();
  readonly byName = new Map<string, DfFormat>();
  readonly stats: DfStats;
  private readonly dv: DataView;
  private readonly index = new Map<number, Uint32Array>();
  private readonly cache = new Map<string, Float64Array>();

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.stats = { bytes: bytes.length, messages: 0, skippedBytes: 0, resyncs: 0, truncatedTail: 0, badFormats: [] };
    this.scan();
    this.applyUnits();
  }

  // ---------------------------------------------------------------- scanning

  private scan() {
    const b = this.bytes;
    const n = b.length;
    const lists = new Map<number, OffsetList>();
    const st = this.stats;
    let p = 0;
    let inGarbage = false;
    const skipTo = (from: number) => {
      // Jump to the next candidate header; everything in between is garbage.
      let q = b.indexOf(HEAD1, from);
      while (q >= 0 && q + 1 < n && b[q + 1] !== HEAD2) q = b.indexOf(HEAD1, q + 1);
      const to = q < 0 ? n : q;
      st.skippedBytes += to - p;
      if (!inGarbage) st.resyncs++;
      inGarbage = true;
      p = to;
    };
    while (p + 3 <= n) {
      if (b[p] !== HEAD1 || b[p + 1] !== HEAD2) {
        skipTo(p + 1);
        continue;
      }
      const type = b[p + 2];
      if (type === FMT_TYPE) {
        if (p + FMT_LEN > n) break;
        this.defineFormat(p);
        let l = lists.get(FMT_TYPE);
        if (!l) lists.set(FMT_TYPE, (l = new OffsetList()));
        l.push(p);
        st.messages++;
        inGarbage = false;
        p += FMT_LEN;
        continue;
      }
      const f = this.formats.get(type);
      if (!f || f.length < 3) {
        skipTo(p + 1);
        continue;
      }
      if (p + f.length > n) break;
      let l = lists.get(type);
      if (!l) lists.set(type, (l = new OffsetList()));
      l.push(p);
      st.messages++;
      inGarbage = false;
      p += f.length;
    }
    st.truncatedTail = Math.max(0, n - p);
    for (const [t, l] of lists) this.index.set(t, l.done());
  }

  private defineFormat(p: number) {
    const b = this.bytes;
    const type = b[p + 3];
    const length = b[p + 4];
    const name = cstr(b, p + 5, 4);
    const format = cstr(b, p + 9, 16);
    const columns = cstr(b, p + 25, 64).split(",").map((s) => s.trim());
    if (type === FMT_TYPE && this.formats.has(FMT_TYPE)) return;
    const offsets: number[] = [];
    let o = 3;
    for (const ch of format) {
      offsets.push(o);
      o += SIZE[ch] ?? 0;
    }
    if (o !== length && !this.stats.badFormats.includes(name)) this.stats.badFormats.push(name);
    const f: DfFormat = {
      type,
      name,
      length,
      format,
      columns,
      offsets,
      units: columns.map(() => ""),
      mults: columns.map(() => null),
      instanceField: null,
    };
    // A redefinition (rare) replaces the old one; the byName entry follows.
    this.formats.set(type, f);
    this.byName.set(name, f);
  }

  /** FMTU (per-type unit/multiplier ids) + UNIT (id → label) + MULT (id → factor). */
  private applyUnits() {
    if (!this.has("FMTU")) return;
    const units = new Map<string, string>();
    const mults = new Map<string, number>();
    if (this.has("UNIT")) {
      const ids = this.column("UNIT", "Id");
      const labels = this.strings("UNIT", "Label");
      ids.forEach((id, i) => units.set(String.fromCharCode(id & 0xff), labels[i]));
    }
    if (this.has("MULT")) {
      const ids = this.column("MULT", "Id");
      const m = this.column("MULT", "Mult");
      ids.forEach((id, i) => mults.set(String.fromCharCode(id & 0xff), m[i]));
    }
    const types = this.column("FMTU", "FmtType");
    const uid = this.strings("FMTU", "UnitIds");
    const mid = this.strings("FMTU", "MultIds");
    types.forEach((t, i) => {
      const f = this.formats.get(t);
      if (!f) return;
      for (let k = 0; k < f.columns.length; k++) {
        const u = uid[i][k];
        const m = mid[i][k];
        if (u === "#") f.instanceField = f.columns[k];
        f.units[k] = u ? units.get(u) ?? "" : "";
        f.mults[k] = m && m !== "-" && m !== "?" ? mults.get(m) ?? null : null;
      }
    });
  }

  // ---------------------------------------------------------------- queries

  /** Message type names present in the log, with counts. */
  counts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [t, offs] of this.index) {
      const f = this.formats.get(t);
      if (f) out[f.name] = (out[f.name] ?? 0) + offs.length;
    }
    return out;
  }

  has(name: string) {
    return this.count(name) > 0;
  }

  count(name: string) {
    const f = this.byName.get(name);
    return f ? this.index.get(f.type)?.length ?? 0 : 0;
  }

  hasField(name: string, field: string) {
    return !!this.byName.get(name)?.columns.includes(field);
  }

  /** Byte offsets of every message of this type (in file order). */
  offsetsOf(name: string): Uint32Array {
    const f = this.byName.get(name);
    return (f && this.index.get(f.type)) || new Uint32Array(0);
  }

  /** Read one numeric field of the message at byte offset `p`. Strings / arrays read as NaN. */
  readNum(p: number, ch: string, at: number): number {
    const dv = this.dv;
    const o = p + at;
    switch (ch) {
      case "b": return dv.getInt8(o);
      case "B": case "M": return dv.getUint8(o);
      case "h": return dv.getInt16(o, true);
      case "H": return dv.getUint16(o, true);
      case "c": return dv.getInt16(o, true) * 0.01;
      case "C": return dv.getUint16(o, true) * 0.01;
      case "i": return dv.getInt32(o, true);
      case "I": return dv.getUint32(o, true);
      case "e": return dv.getInt32(o, true) * 0.01;
      case "E": return dv.getUint32(o, true) * 0.01;
      case "L": return dv.getInt32(o, true) * 1e-7;
      case "f": return dv.getFloat32(o, true);
      case "d": return dv.getFloat64(o, true);
      case "q": return dv.getInt32(o + 4, true) * 4294967296 + dv.getUint32(o, true);
      case "Q": return dv.getUint32(o + 4, true) * 4294967296 + dv.getUint32(o, true);
      default: return NaN;
    }
  }

  /**
   * One numeric column of a type as a Float64Array (cached). Format-char scaling (c/C/e/E → ÷100, L → ×1e-7)
   * is applied, like pymavlink; FMTU multipliers are not (pass `applyMult` for that). Missing → empty array.
   */
  column(name: string, field: string, applyMult = false): Float64Array {
    const key = `${name}.${field}${applyMult ? "*" : ""}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const f = this.byName.get(name);
    const k = f ? f.columns.indexOf(field) : -1;
    if (!f || k < 0) return new Float64Array(0);
    const offs = this.index.get(f.type) ?? new Uint32Array(0);
    const out = new Float64Array(offs.length);
    const ch = f.format[k];
    const at = f.offsets[k];
    const mult = applyMult && f.mults[k] !== null && !SCALE[ch] ? (f.mults[k] as number) : 1;
    if (at + (SIZE[ch] ?? 0) > f.length) out.fill(NaN);
    else for (let i = 0; i < offs.length; i++) out[i] = this.readNum(offs[i], ch, at) * mult;
    this.cache.set(key, out);
    return out;
  }

  /** TimeUS of every message of a type, in microseconds (empty if the type has no TimeUS). */
  timeUS(name: string): Float64Array {
    return this.column(name, "TimeUS");
  }

  /** A string column (n / N / Z chars). Non-string fields are stringified. */
  strings(name: string, field: string): string[] {
    const f = this.byName.get(name);
    const k = f ? f.columns.indexOf(field) : -1;
    if (!f || k < 0) return [];
    const ch = f.format[k];
    const offs = this.index.get(f.type) ?? new Uint32Array(0);
    const at = f.offsets[k];
    const len = SIZE[ch] ?? 0;
    if (ch === "n" || ch === "N" || ch === "Z") return Array.from(offs, (p) => cstr(this.bytes, p + at, len));
    return Array.from(this.column(name, field), (v) => String(v));
  }

  /** The int16[32] payload of an 'a' field for one message. */
  array(name: string, i: number, field: string): number[] {
    const f = this.byName.get(name);
    const k = f ? f.columns.indexOf(field) : -1;
    const p = this.offsetsOf(name)[i];
    if (!f || k < 0 || p === undefined || f.format[k] !== "a") return [];
    return Array.from({ length: 32 }, (_, j) => this.dv.getInt16(p + f.offsets[k] + j * 2, true));
  }

  /** Decode one message into a plain object — for small types (MSG, PARM, MODE…), not for 400 Hz IMU. */
  message(name: string, i: number): Record<string, number | string | number[]> | null {
    const f = this.byName.get(name);
    const p = this.offsetsOf(name)[i];
    if (!f || p === undefined) return null;
    const o: Record<string, number | string | number[]> = {};
    f.columns.forEach((c, k) => {
      const ch = f.format[k];
      if (ch === "n" || ch === "N" || ch === "Z") o[c] = cstr(this.bytes, p + f.offsets[k], SIZE[ch]);
      else if (ch === "a") o[c] = this.array(name, i, c);
      else o[c] = this.readNum(p, ch, f.offsets[k]);
    });
    return o;
  }

  /** All messages of a type as objects (convenience for low-rate types). */
  messages(name: string) {
    const n = this.count(name);
    const out: Record<string, number | string | number[]>[] = [];
    for (let i = 0; i < n; i++) out.push(this.message(name, i)!);
    return out;
  }
}

/** Parse a DataFlash log from raw bytes. Never throws on corrupt / truncated data (see `stats`). */
export function parseDataflash(buf: ArrayBuffer | Uint8Array): DataflashLog {
  return new DataflashLog(buf instanceof Uint8Array ? buf : new Uint8Array(buf));
}

/** Cheap check: does this look like a DataFlash log (header + FMT within the first bytes)? */
export function isDataflash(buf: Uint8Array) {
  return buf.length >= 3 && buf[0] === HEAD1 && buf[1] === HEAD2 && buf[2] === FMT_TYPE;
}
