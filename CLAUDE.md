# Hangar — working on the app itself

Hangar is a lightweight desktop IDE for programming drones (Tauri 2 + React 19 + TypeScript + Three.js + Monaco +
xterm.js, Rust backend) built around a GPS-less autonomous 5" quadcopter: Raspberry Pi 5 → MAVLink → ArduPilot
(GUIDED, optical-flow EKF), range sensors on the Pi. It must feel like a polished pro product (VS Code Dark Modern
look, calm monochrome, #0078d4 accent — no bright amber/cyan, no emoji UI). UI text and code comments are in English.

## What the app does (feature map)
| Area | Where | Notes |
|---|---|---|
| Shell, shortcuts, layout, toasts | `src/app/App.tsx` | single owner of workspace state, tabs, terminals, overlays |
| Status bar, MAVLink hook | `src/app/StatusBar.tsx`, `useMavlink.ts` | |
| IPC wrappers + browser mock | `src/core/ipc.ts`, `browserMock.ts` | every new Rust command needs a mock case |
| drone.yaml / mission.yaml parsing | `src/core/drone.ts` | live-reloaded from editor buffers (150 ms debounce) |
| Project template | `templates/quad/` (bundled at build time by `core/template.ts`) | template edits need a rebuild |
| Editor + Python intelligence | `src/features/editor/` + `src-tauri/py/assist.py` (jedi + pyflakes in ~/Hangar/venv) | |
| Explorer, palette (⌘P / ⌘⇧P / ⌘⇧F), terminals | `features/explorer`, `palette`, `terminal` | PTYs via portable-pty |
| 3D viewport | `features/viewport/DroneScene.ts` | renders on demand (idle = 0 draw calls) |
| Mission Control (⌘⇧M) | `features/mission-control/` | voxel map, cameras, realism drawer — lazy |
| Program Builder (⌘⇧B) | `features/program-builder/` | blocks → `program.yaml` + `mission/program.py` |
| Drone Builder (⌘⇧D) | `features/drone-builder/` | parts catalog, thrust/flight time → `drone.yaml` |
| Flight Logs (⌘⇧L) | `features/flight-logs/` | JSONL from hangar_hal / preview export → track, charts, findings, “Analyze with Claude” |
| DataFlash `.BIN` logs | `features/flight-logs/dataflash.ts`, `binToFlightLog.ts`, `openLog.ts` | pure-TS parser (lazy column decode, resync on corruption), verified against pymavlink; also lists `.sitl/logs/` |
| Live Telemetry (⌘⇧T) | `features/telemetry/` | tab in the bottom panel; `recorder.ts` ring buffer (typed arrays) fed by `telemetryStore` + `liveStore`, started once in App |
| ArduPilot Parameters (⌘⇧A) | `features/params/` | lossless `.parm` editor; `paramDocs.ts`/`knownNames.ts` generated from ArduCopter 4.7 metadata by `tools/gen_param_docs.py`; `lint.ts` = rule list + `PROFILE` |
| Source Control (⌘⇧G) | `features/git/` | `git.ts` over `run_capture` (never prompts: `GIT_TERMINAL_PROMPT=0`), `GitPanel`, Monaco `GitDiff` overlay |
| Raspberry Pi & Health | `features/deploy/` | ssh/rsync deploy, sensor bench test, checklist-gated real flight, Stop → land, Doctor checks |
| Preview simulator | `src/sim/` | `session.ts` = single flight engine (200 Hz physics, 10 Hz autopilot), `flight/` mirrors `mission/*.py`, realism layer |
| Rust | `src-tauri/src/` | `pty.rs`, `fs.rs` (incl. `read_bytes` → ArrayBuffer), `mav.rs` (telemetry on tcp:5762), `py.rs`, `shell.rs` (`run_capture`, 64 KB tail) |

## Invariants — do not break
- **Python ↔ TypeScript twins.** `templates/quad/mission/main.py` + `nav.py` and `src/sim/flight/autopilot.ts` + `nav.ts`
  implement the same state machine, safety cap and planner. Change one → change the other, then run
  `~/Hangar/venv/bin/python -m tests.sim_flight` in a drone project (all fixed cases must land ≤ 0.15 m; random fields
  must never hit an obstacle).
- **Safety logic is sacred.** Speed cap `(free − safety_limit_m) / brake_time_s`, HOLD below the limit, hold timeout,
  no-progress landing, blind-forward-sensor = blocked, Ctrl-C/SIGTERM → land. Never weaken these to make a demo pass.
- **Real-flight actions are gated.** Anything that can spin real motors (Pi panel “Sync & fly”) stays behind the
  pre-flight checklist. Never add a one-click path around it; never suggest arming with props on a bench.
- **Performance.** 3D views render on demand through `src/sim/frameGate.ts`; overlays are `lazy()` + `ErrorBoundary`.
  High-rate data goes through the tiny stores in `core/store.ts` (not React state at the App level).
- **Sensor semantics.** `inf` = nothing in range, `None/null` = no data. Logs store `inf` as the string `"inf"`.

## Self-tests (headless, `npx tsx <file>`)
`src/features/params/selftest.ts` (lossless round-trip + lint), `src/features/telemetry/selftest.ts` (ring buffer),
`src/features/flight-logs/dataflash.selftest.ts` (parser vs a SITL log, path as the first argument),
`src/features/git/selftest.ts` (against a throwaway repo in the scratchpad — never the Hangar repo).
Run the relevant one after changing a feature; they are not bundled into the app.

## ArduPilot 4.7 naming (verified from the source)
`ARMING_CHECK` → `ARMING_SKIPCHK` (0 = run all checks); `SYSID_THISMAV`/`SYSID_MYGCS` → `MAV_SYSID`/`MAV_GCS_SYSID`;
`PSC_POSXY_*` → `PSC_NE_POS_*`; `WPNAV_*` (cm) → `WP_SPD`/`WP_ACC`/`WP_RADIUS_M` (m); `ANGLE_MAX` → `ATC_ANGLE_MAX`;
`LAND_SPEED` → `LAND_SPD_MS`. With optical flow `EK3_SRC1_POSXY` = 0 and `EK3_SRC1_VELXY` = 5.
`hangar_hal` sends a 1 Hz heartbeat as sysid 255 so `FS_GCS_ENABLE` can detect a dead Pi link.

## Subagents and commands
This repo: `.claude/agents/twin-sync-checker.md` (Python ↔ TS mission twins), `ui-reviewer.md`; `/update-dock`.
Drone projects (from `templates/quad/.claude/`): `flight-safety-reviewer`, `sim-tester`, `log-analyst`, `ardupilot-expert`,
`pi-hardware`; `/preflight`, `/analyze-log`, `/tune`, `/bench`. Keep them accurate when features change.
For big work, split it into independent features by folder and run subagents in parallel; integrate `App.tsx`
yourself afterwards (it is the one shared file), then verify each feature in the browser preview.

## Build, check, ship
```bash
export PATH="/opt/homebrew/opt/rustup/bin:$PATH"   # cargo from Homebrew rustup
npx tsc --noEmit -p .                              # type-check (must be clean)
(cd src-tauri && cargo check)                      # Rust
npm run tauri build -- --bundles app               # → src-tauri/target/release/bundle/macos/Hangar.app
```
UI work without Rust: `npm run dev` and open http://localhost:1420 — the browser mock (`core/browserMock.ts`) serves
the template from memory; `globalThis.__hangarSession` exposes the sim (`play()`, `setSpeed(8)`, `frames`).
Port 1420 is strict (Tauri); if it is taken another session's dev server is running — reuse it.

**“Update it in the Dock”** means: build, then replace the installed app and reopen it:
```bash
osascript -e 'quit app "Hangar"'; sleep 1
rm -rf /Applications/Hangar.app && cp -R src-tauri/target/release/bundle/macos/Hangar.app /Applications/
open /Applications/Hangar.app
```
The Dock icon points at /Applications/Hangar.app, so it picks up the new build.

## Local environment
- macOS (Apple Silicon). ArduCopter 4.7.3 SITL built in `~/Hangar/ardupilot`; Python venv `~/Hangar/venv` (pymavlink, jedi, pyflakes).
- Ports: mission ↔ SITL `tcp:5760`, Hangar telemetry `tcp:5762`, simulated ranges → UDP `14650`.

## How to work here
- Read the feature's files before editing; match the existing style (small focused modules, comments that explain *why*,
  CSS variables from `styles.css`, icons from `ui/Icons.tsx` drawn as 24-px stroke SVGs).
- New Rust command → register in `lib.rs`, wrap in `core/ipc.ts`, add a `browserMock.ts` case.
- New full-screen tool → lazy-load it in `App.tsx`, wrap in `ErrorBoundary`, add a palette command and a shortcut,
  list it in this file and in `README.md`.
- Verify what you build: type-check, run the Python tests when mission logic changes, and look at the UI in the
  browser preview (fly a preview flight, open the new screen) before saying it works.
- Roadmap ideas: read/write parameters live over MAVLink (PARAM_REQUEST_LIST/PARAM_SET), STEP import,
  geofence editor, multi-drone missions, replay a .BIN log in the 3D viewport.
