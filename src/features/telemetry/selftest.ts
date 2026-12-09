/**
 * Self-check for the telemetry ring buffer. Run: npx tsx src/features/telemetry/selftest.ts
 * No DOM needed — feeds synthetic samples straight into the recorder and through the stores.
 */
import { liveStore, telemetryStore } from "../../core/store";
import {
  CAPACITY,
  clearRecorder,
  decodeEkf,
  last,
  onLive,
  pushSample,
  rec,
  sampleCount,
  sensors,
  startTelemetryRecorder,
  timeAt,
  toCsv,
  valueAt,
  windowRange,
  type LiveSample,
} from "./recorder";

// Tiny local assert (no @types/node in this project, and the file is type-checked with the app).
function fail(msg: string): never {
  throw new Error(msg);
}
const assert = {
  ok: (c: unknown, msg = "assertion failed") => void (c || fail(msg)),
  equal: (a: unknown, b: unknown, msg = "") => void (Object.is(a, b) || fail(`${msg} expected ${String(b)}, got ${String(a)}`)),
  deepEqual: (a: unknown, b: unknown, msg = "") =>
    void (JSON.stringify(a) === JSON.stringify(b) || fail(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)),
  match: (s: string, re: RegExp) => void (re.test(s) || fail(`no match for ${re}`)),
};

let passed = 0;
const test = (name: string, f: () => void) => {
  f();
  passed++;
  console.log(`  ok  ${name}`);
};

test("empty buffer", () => {
  clearRecorder(null);
  assert.equal(sampleCount(), 0);
  assert.deepEqual(windowRange(30), { from: 0, to: 0 });
  assert.ok(Number.isNaN(last("alt")));
});

test("windowing at 20 Hz", () => {
  clearRecorder("live");
  for (let i = 0; i <= 2000; i++) pushSample({ t: i / 20, values: { alt: i } }); // 0..100 s
  assert.equal(sampleCount(), 2001);
  const w = windowRange(10);
  assert.equal(w.to, 2001);
  assert.equal(w.to - w.from, 201, "10 s at 20 Hz incl. both ends");
  assert.ok(timeAt(w.from) >= 90 - 1e-9 && timeAt(w.from - 1) < 90);
  assert.equal(windowRange(120).from, 0, "window longer than data → everything");
});

test("frozen window (tEnd in the past)", () => {
  const w = windowRange(10, 50);
  assert.equal(timeAt(w.to - 1), 50);
  assert.equal(timeAt(w.from), 40);
  assert.equal(valueAt("alt", w.to - 1), 1000);
});

test("ring wraps and keeps newest CAPACITY samples", () => {
  clearRecorder("live");
  const N = CAPACITY + 1234;
  for (let i = 0; i < N; i++) pushSample({ t: i * 0.01, values: { alt: i } });
  assert.equal(sampleCount(), CAPACITY);
  assert.equal(valueAt("alt", 0), N - CAPACITY, "oldest survivor");
  assert.equal(last("alt"), N - 1);
  const w = windowRange(5);
  assert.equal(w.to - w.from, 501, "5 s at 100 Hz across the wrap point");
  for (let k = 1; k < sampleCount(); k++) assert.ok(timeAt(k) > timeAt(k - 1), "monotonic after wrap");
});

test("ranges: per-sensor tracks, nearest derived, inf kept", () => {
  clearRecorder("preview");
  pushSample({ t: 0, values: {}, ranges: { front: 2.5, left: null, right: Infinity } });
  pushSample({ t: 0.1, values: {}, ranges: { front: 1.2, left: 0.8, right: Infinity } });
  assert.deepEqual([...sensors()], ["front", "left", "right"]);
  assert.equal(last("nearest"), Number(Math.fround(0.8)));
  assert.match(toCsv(), /inf/);
  pushSample({ t: 0.2, values: {}, ranges: { left: null } });
  assert.ok(Number.isNaN(last("nearest")), "no data ≠ nothing in range");
});

test("EKF decoding", () => {
  assert.equal(decodeEkf(null).health, "none");
  assert.equal(decodeEkf(1 | 2 | 4 | 8 | 32).health, "ok");
  assert.equal(decodeEkf(1 | 2 | 4 | 32).health, "warn");
  assert.deepEqual(decodeEkf(1 | 2 | 4 | 32).missing, ["pos horiz rel"]);
  assert.equal(decodeEkf(1 | 2 | 4 | 8 | 32 | 1024).health, "bad");
});

const live = (over: Partial<LiveSample> = {}): LiveSample => ({
  armed: true,
  mode: "GUIDED",
  north: 1,
  east: 2,
  down: -1.5,
  vn: 0.3,
  ve: 0.4,
  roll: 0.1,
  pitch: -0.05,
  yaw: -Math.PI / 2,
  battery_v: 15.2,
  rangefinder: 1.52,
  true_north: 1.1,
  true_east: 2,
  flow_quality: 180,
  ekf_flags: 1 | 2 | 4 | 8 | 32,
  ...over,
});

test("live adapter: derived channels and source switch", () => {
  clearRecorder("preview");
  pushSample({ t: 5, values: { alt: 9 } });
  onLive(live(), 1000); // source flips → buffer cleared
  assert.equal(rec.latest.source, "live");
  assert.equal(sampleCount(), 1);
  onLive(live({ down: -1.6 }), 1000.1);
  assert.equal(sampleCount(), 2);
  assert.ok(Math.abs(last("alt") - 1.6) < 1e-6);
  assert.ok(Math.abs(last("hspeed") - 0.5) < 1e-6);
  assert.ok(Math.abs(last("heading") - 270) < 1e-3);
  assert.ok(last("vspeed") > 0, "climbing");
  assert.ok(Math.abs(last("drift") - 0.1) < 1e-6);
  assert.equal(last("ekf"), 1);
  assert.equal(rec.latest.phase, "GUIDED");
});

test("stores → recorder (subscriptions, idempotent start)", () => {
  clearRecorder(null);
  const stop = startTelemetryRecorder();
  startTelemetryRecorder();
  const v0 = rec.version;
  liveStore.set(live());
  assert.equal(rec.version, v0 + 2, "one clear (source switch) + one sample, not doubled");
  // the viewport's live summary feeds distance and ranges into the next MAVLink sample
  telemetryStore.set({ source: "live", phase: "GUIDED", t: 0, alt: 1.5, dist: 3.3, heading: 0, speed: 0, x: 0, y: 0, ranges: { front: 4 }, blockedBy: [] });
  // performance.now() advances between calls; make sure the next sample is strictly later
  const until = performance.now() + 5;
  while (performance.now() < until);
  liveStore.set(live());
  assert.ok(Math.abs(last("dist") - 3.3) < 1e-5);
  assert.deepEqual([...sensors()], ["front"]);
  liveStore.set(null);
  stop();
});

console.log(`telemetry selftest: ${passed} passed`);
