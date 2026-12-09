# Hangar — architecture notes

Hangar is a [Tauri 2](https://tauri.app) app: a Rust process owns everything native (terminals, files, MAVLink,
shell commands, the Python language service) and a React 19 + TypeScript frontend renders the UI in the system WebView.
No Electron, no bundled Chromium — the release bundle stays small and starts fast.

## Layers

| Layer | Folder | Responsibility |
|---|---|---|
| App shell | `src/app/` | Single owner of workspace state: tabs, terminals, overlays, shortcuts, status bar |
| Core | `src/core/` | `ipc.ts` (typed wrappers over Tauri commands), `store.ts` (tiny stores for high-rate data), `drone.ts` (YAML → typed specs), `template.ts`, `browserMock.ts` |
| Features | `src/features/*` | Self-contained feature folders; full-screen tools are `lazy()` and wrapped in an `ErrorBoundary` |
| Simulator | `src/sim/` | `session.ts` is the one flight engine used by the viewport, Mission Control and the Program Builder |
| Native | `src-tauri/src/` | `pty.rs`, `fs.rs`, `mav.rs`, `py.rs`, `shell.rs`, registered in `lib.rs` |

## Data flow

```mermaid
sequenceDiagram
    participant Editor as Editor buffer
    participant Core as core/drone.ts
    participant Scene as 3D viewport
    participant Sim as sim/session.ts
    participant HUD as HUD · Telemetry · Mission Control
    Editor->>Core: drone.yaml / mission.yaml (150 ms debounce)
    Core->>Scene: DroneSpec + MissionSpec
    Core->>Sim: setScene(spec, mission)
    Note over Sim: 200 Hz physics · 10 Hz autopilot · 5 Hz depth voxels
    Sim-->>HUD: frames via tiny stores (not React state)
    Sim-->>Scene: pose → render on demand (frameGate)
```

## Design rules

- **Python ↔ TypeScript twins.** `templates/quad/mission/{main,nav}.py` and `src/sim/flight/{autopilot,nav}.ts`
  implement the same state machine, speed cap and planner. A change on one side is mirrored on the other.
- **Safety logic is never weakened** to make a demo pass. Real-flight actions stay behind the pre-flight checklist.
- **Performance.** 3D renders on demand through `src/sim/frameGate.ts`; high-rate data never goes through
  App-level React state.
- **Sensor semantics.** `inf` = nothing in range, `null`/`None` = no data (→ treated as blocked).
- **Every Rust command** has a typed wrapper in `core/ipc.ts` and a case in `core/browserMock.ts`, so the whole UI
  also runs in a plain browser.

## Self-tests

Headless, with `npx tsx <file>`:
`src/features/params/selftest.ts`, `src/features/telemetry/selftest.ts`,
`src/features/flight-logs/dataflash.selftest.ts <log.BIN>`, `src/features/git/selftest.ts`.
