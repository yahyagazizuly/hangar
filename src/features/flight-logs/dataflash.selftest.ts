// @ts-nocheck — Node-only script (the app's tsconfig has no Node types).
/**
 * Self-test of the DataFlash parser against a real log, cross-checked with pymavlink.
 *
 *   npx tsx src/features/flight-logs/dataflash.selftest.ts [path/to/log.BIN]
 *
 * Pass the log path as the first argument (default: ./.sitl/logs/00000001.BIN in the current folder). The cross-check runs ~/Hangar/venv/bin/python with
 * pymavlink (mavlogdump.py + a message count); it is skipped when that venv is missing.
 * Also checks robustness: corrupted bytes in the middle, a truncated tail, garbage in front, base64 input.
 */
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDataflash, fromBase64 } from "./dataflash";
import { parseBinLog } from "./binToFlightLog";

const here = dirname(fileURLToPath(import.meta.url));
const path = process.argv[2] ?? join(process.cwd(), ".sitl/logs/00000001.BIN");
const py = join(homedir(), "Hangar/venv/bin/python");
const dump = join(homedir(), "Hangar/venv/bin/mavlogdump.py");
let fails = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${what}`);
  if (!ok) fails++;
};

const bytes = new Uint8Array(readFileSync(path));
let t = performance.now();
const df = parseDataflash(bytes);
const tParse = performance.now() - t;
t = performance.now();
const log = parseBinLog("00000001.BIN", bytes);
const tConv = performance.now() - t;

console.log(`\n${path}\n${(bytes.length / 1024).toFixed(0)} KiB — scan ${tParse.toFixed(1)} ms, scan+convert ${tConv.toFixed(1)} ms`);
console.log("parser stats:", df.stats);
const counts = df.counts();
console.log("\nmessage types:", Object.keys(counts).length);
console.log(
  Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=${v}`)
    .join(" "),
);
console.log(`\nduration ${log.stats.duration.toFixed(2)} s, ${log.recs.length} records @ ${log.df.rate} Hz`);
console.log(`firmware: ${log.df.firmware}  vehicle: ${log.df.vehicle}`);
console.log(`PARM messages ${df.count("PARM")}, unique params ${Object.keys(log.df.params).length}`);
console.log(`e.g. FRAME_CLASS=${log.df.params.FRAME_CLASS} EK3_SRC1_POSXY=${log.df.params.EK3_SRC1_POSXY} RNGFND1_TYPE=${log.df.params.RNGFND1_TYPE} FLOW_TYPE=${log.df.params.FLOW_TYPE}`);
console.log("phases:", log.phases.map((p) => `${p.state} ${p.t0.toFixed(1)}–${p.t1.toFixed(1)}`).join(", "));
console.log("\nfirst messages:");
for (const m of log.df.messages.slice(0, 14)) console.log(`  ${m.t.toFixed(2).padStart(7)} s  ${m.kind.padEnd(4)} ${m.lvl.padEnd(4)} ${m.text}`);
console.log("findings:", log.df.findings.map((f) => `[${f.lvl}] ${f.text}`).join(" | "));
console.log("warnings:", log.warnings);
const r = log.recs[Math.floor(log.recs.length / 2)];
console.log("mid record:", JSON.stringify({ ...r, ranges: r.ranges }));
const f = df.byName.get("ATT");
console.log("ATT units:", f?.columns.map((c, k) => `${c}[${f.units[k] || "-"}]`).join(" "));
console.log("XKF1 instance field:", df.byName.get("XKF1")?.instanceField);

// ---------------------------------------------------------------- cross-check with pymavlink
console.log("\ncross-check with pymavlink:");
if (!existsSync(py) || !existsSync(dump)) console.log("  (skipped: ~/Hangar/venv not found)");
else {
  const csv = (type: string) =>
    execFileSync(py, [dump, "--format", "csv", "--types", type, path], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] })
      .trim()
      .split("\n")
      .map((l) => l.split(","));
  const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 + 1e-6 * Math.abs(b);
  for (const [type, fields] of [
    ["ATT", ["TimeUS", "Roll", "Pitch", "Yaw", "DesYaw"]],
    ["XKF1", ["TimeUS", "C", "Roll", "PN", "PE", "PD", "VN", "OH"]],
    ["BAT", ["TimeUS", "Volt", "Curr"]],
    ["RFND", ["TimeUS", "Instance", "Dist", "Stat"]],
    ["OF", ["TimeUS", "Qual", "flowX"]],
  ] as const) {
    const rows = csv(type);
    const head = rows[0];
    const body = rows.slice(1);
    let bad = 0,
      n = 0;
    for (const fld of fields) {
      const k = head.indexOf(fld);
      const mine = df.column(type, fld);
      if (k < 0 || mine.length !== body.length) {
        bad++;
        continue;
      }
      body.forEach((row, i) => {
        n++;
        if (!close(mine[i], Number(row[k]))) {
          if (bad < 3) console.log(`    ${type}.${fld}[${i}]: mine ${mine[i]} vs pymavlink ${row[k]}`);
          bad++;
        }
      });
    }
    check(bad === 0, `${type}: ${body.length} rows, ${n} values of ${fields.join("/")} identical`);
  }
  // PARM names/values
  const prow = csv("PARM");
  const pk = prow[0].indexOf("Name"),
    pv = prow[0].indexOf("Value");
  const names = df.strings("PARM", "Name"),
    vals = df.column("PARM", "Value");
  const pbad = prow.slice(1).filter((row, i) => row[pk] !== names[i] || !close(vals[i], Number(row[pv]))).length;
  check(pbad === 0 && names.length === prow.length - 1, `PARM: ${names.length} name/value pairs identical`);
  // Message counts per type
  const pyCounts = JSON.parse(
    execFileSync(
      py,
      [
        "-c",
        "import sys,json\nfrom pymavlink import mavutil\nm=mavutil.mavlink_connection(sys.argv[1])\nc={}\nwhile True:\n x=m.recv_match()\n if x is None: break\n c[x.get_type()]=c.get(x.get_type(),0)+1\nprint(json.dumps(c))",
        path,
      ],
      { encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "ignore"] },
    ),
  );
  const diff = Object.keys({ ...pyCounts, ...counts }).filter((k) => (pyCounts[k] ?? 0) !== (counts[k] ?? 0));
  check(diff.length === 0, `message counts per type match pymavlink (${Object.keys(pyCounts).length} types)` + (diff.length ? ` — differ: ${diff.map((k) => `${k} ${counts[k]}/${pyCounts[k]}`).join(", ")}` : ""));
}

// ---------------------------------------------------------------- robustness
console.log("\nrobustness:");
const total = df.stats.messages;
{
  const cut = bytes.slice(0, bytes.length - 1000);
  const d = parseDataflash(cut);
  check(d.stats.truncatedTail > 0 || d.stats.messages < total, `truncated tail: ${d.stats.messages} msgs, tail ${d.stats.truncatedTail} B, no throw`);
}
{
  const bad = bytes.slice();
  for (let i = 0; i < 400; i++) bad[Math.floor(bytes.length / 2) + i] = (i * 37) & 0xff; // smash 400 bytes mid-log
  const d = parseDataflash(bad);
  check(d.stats.resyncs >= 1 && d.stats.messages > total * 0.9, `corrupted middle: ${d.stats.messages}/${total} msgs, ${d.stats.skippedBytes} B skipped, ${d.stats.resyncs} resyncs`);
  const l = parseBinLog("bad.BIN", bad);
  check(l.recs.length > 0, `corrupted log still converts (${l.recs.length} records)`);
}
{
  const pre = new Uint8Array(bytes.length + 77);
  pre.set(bytes, 77);
  pre.fill(0xa3, 0, 77);
  const d = parseDataflash(pre);
  check(d.stats.messages === total, `77 garbage bytes in front: ${d.stats.messages}/${total} msgs`);
}
{
  const d = parseDataflash(fromBase64(Buffer.from(bytes).toString("base64")));
  check(d.stats.messages === total, "base64 round trip");
}
{
  const d = parseDataflash(new Uint8Array(0));
  const l = parseBinLog("empty.BIN", new Uint8Array(0));
  check(d.stats.messages === 0 && l.warnings.length > 0, `empty file → warning "${l.warnings[0]}"`);
}
{
  // Speed: a ~50 MB synthetic log (the sample repeated).
  const reps = Math.ceil((50 * 1024 * 1024) / bytes.length);
  const big = new Uint8Array(bytes.length * reps);
  for (let i = 0; i < reps; i++) big.set(bytes, i * bytes.length);
  const t1 = performance.now();
  const d = parseDataflash(big);
  const t2 = performance.now();
  d.column("ATT", "Roll");
  d.column("XKF1", "PN");
  const t3 = performance.now();
  check(d.stats.messages === total * reps, `${(big.length / 1048576).toFixed(0)} MB: scan ${(t2 - t1).toFixed(0)} ms, 2 columns ${(t3 - t2).toFixed(0)} ms, ${d.stats.messages} msgs`);
}

console.log(fails ? `\n${fails} check(s) FAILED` : "\nall checks passed");
process.exit(fails ? 1 : 0);
