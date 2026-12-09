/**
 * Headless self-test for the .parm model and the linter (no React, no Tauri):
 *   npx tsx src/features/params/selftest.ts [file.parm …]
 * Default file: templates/quad/sitl/hangar.parm. Exits non-zero on any failed assertion.
 */
import { addParam, diffParams, entries, parse, removeParam, renameParam, serialize, setParam, toMap } from "./parm";
import { countBySeverity, editDistance, lint, nearestName } from "./lint";
import { PARAM_DOCS } from "./paramDocs";

// The app's tsconfig has no Node types (browser code); keep this file type-checking without @types/node.
declare const process: { argv: string[]; exit(code: number): never };
const FS_MODULE = "node:fs";
const { readFileSync } = (await import(/* @vite-ignore */ FS_MODULE)) as { readFileSync: (p: string, enc: "utf8") => string };

let failed = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${what}`);
  if (!ok) failed++;
};

// --- synthetic round-trips: odd formatting must survive untouched
const tricky = [
  "# header\r\nFRAME_CLASS 1\r\n\r\nX,2\r\n",
  "A  1   # note\nB,2\n  C\t3\nnot a param line at all\nD 4",
  "",
  "\n\n",
  "MOT_SPIN_MIN 0.150000005960464",
];
for (const t of tricky) check(serialize(parse(t)) === t, `round-trip ${JSON.stringify(t.slice(0, 24))}…`);

// --- edits
{
  const d = parse("# x\nEK3_SRC1_VELXY   3   # gps\nFLOW_TYPE,0\nZZZ 1");
  const d2 = setParam(d, "EK3_SRC1_VELXY", 5);
  check(serialize(d2) === "# x\nEK3_SRC1_VELXY   5   # gps\nFLOW_TYPE,0\nZZZ 1", "set keeps padding and comment");
  const d3 = setParam(d2, "EK3_SRC1_POSXY", 0);
  check(serialize(d3).includes("EK3_SRC1_VELXY   5   # gps\nEK3_SRC1_POSXY"), "add goes next to its family");
  const d4 = addParam(d3, "NEW_ONE", "1");
  check(/ZZZ 1\nNEW_ONE +1$/.test(serialize(d4)), "add at end keeps the file's (missing) final newline");
  check(!toMap(removeParam(d4, "FLOW_TYPE")).has("FLOW_TYPE"), "remove");
  const r = renameParam(parse("WPNAV_SPEED     500\n"), "WPNAV_SPEED", "WP_SPD", 5);
  check(serialize(r) === "WP_SPD          5\n", "rename keeps the value column");
  const diff = diffParams(toMap(parse("A 1\nB 2\nC 3")), toMap(parse("A 1\nB 2.5\nD 4")));
  check(JSON.stringify(diff.map((x) => x.kind + x.name)) === '["changedB","removedC","addedD"]', "diff");
  check(editDistance("FLOW_TPYE", "FLOW_TYPE") === 2 && nearestName("FLOW_TPYE") === "FLOW_TYPE", "typo → FLOW_TYPE");
  check(nearestName("EK3_SCR1_VELXY") === "EK3_SRC1_VELXY", "typo → EK3_SRC1_VELXY");
}

// --- linter on a deliberately bad file
{
  const bad = parse("GPS1_TYPE 1\nEK3_SRC1_VELXY 3\nFLOW_TYPE 7\nARMING_CHECK 0\nRNGFND1_TYPE 32\nRNGFND1_ORIENT 0\nSERIAL4_PROTOCOL 1\nSERIAL4_BAUD 115\nBATT_MONITOR 4\nBATT_LOW_VOLT 10.5\nWPNAV_SPEED 500\nFLOW_TYPE 7\n");
  const ids = lint(bad).map((f) => f.id.replace(/-\d+$/, ""));
  for (const want of ["gps-enabled", "flow-unused", "arming-off", "rng-orient", "companion-proto", "companion-baud", "batt-low", "batt-crt-off", "legacy-WPNAV_SPEED", "dup-FLOW_TYPE", "fs-gcs-off"])
    check(ids.some((i) => i.startsWith(want)), `lint catches ${want}`);
}

check(PARAM_DOCS.length >= 120, `knowledge base has ${PARAM_DOCS.length} parameters`);

// --- the real files
const files = process.argv.slice(2);
if (!files.length) files.push("templates/quad/sitl/hangar.parm");
for (const f of files) {
  const text = readFileSync(f, "utf8");
  const doc = parse(text);
  console.log(`\n${f}: ${doc.lines.length} lines, ${entries(doc).length} parameters`);
  check(serialize(doc) === text, "parse → serialize is byte-identical");
  const fs = lint(doc);
  const n = countBySeverity(fs);
  console.log(`  findings: ${n.error} error, ${n.warn} warn, ${n.info} info`);
  for (const x of fs) {
    const fix = x.fix ? (x.fix.kind === "set" ? `  [fix: ${x.fix.name} = ${x.fix.value}]` : x.fix.kind === "rename" ? `  [fix: rename → ${x.fix.to}]` : `  [fix: remove line ${x.fix.line + 1}]`) : "";
    console.log(`  ${x.severity.toUpperCase().padEnd(5)} ${x.title}${fix}\n        ${x.detail}`);
  }
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
if (failed) process.exit(1);
