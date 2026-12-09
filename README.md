<div align="center">

<img src="docs/assets/banner.svg" alt="Hangar — IDE for drones" width="100%"/>

<br/>

[![CI](https://img.shields.io/github/actions/workflow/status/yahyagazizuly/hangar/ci.yml?branch=main&style=for-the-badge&label=CI)](https://github.com/yahyagazizuly/hangar/actions/workflows/ci.yml)
[![License: Source-Available](https://img.shields.io/badge/license-source--available-c62828?style=for-the-badge)](LICENSE)
![Platform](https://img.shields.io/badge/platform-macOS-1f2328?style=for-the-badge&logo=apple&logoColor=white)
![Tauri](https://img.shields.io/badge/Tauri-2-24c8db?style=for-the-badge&logo=tauri&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-backend-b7410e?style=for-the-badge&logo=rust&logoColor=white)
![React](https://img.shields.io/badge/React-19-149eca?style=for-the-badge&logo=react&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6?style=for-the-badge&logo=typescript&logoColor=white)
![Three.js](https://img.shields.io/badge/Three.js-3D-000000?style=for-the-badge&logo=threedotjs&logoColor=white)
![ArduPilot](https://img.shields.io/badge/ArduPilot-4.7_SITL-0078d4?style=for-the-badge)

**A lightweight desktop IDE for programming autonomous drones.**<br/>
Editor, live 3D digital twin, physics simulator, ArduPilot SITL, flight-log analysis,<br/>
Raspberry Pi deployment and Claude Code — in one native app.

[Features](#-features) · [Screenshots](#-screenshots) · [Architecture](#-architecture) · [Getting started](#-getting-started) · [Shortcuts](#-keyboard-shortcuts) · [License](#-license)

</div>

---

<p align="center">
  <img src="docs/assets/workbench.png" alt="Hangar workbench: editor, 3D viewport with a live preview flight, terminal" width="100%"/>
</p>

## ✦ Why Hangar

Programming a drone usually means juggling five tools: a code editor, a ground-control station, a simulator,
a log viewer and an SSH terminal to the companion computer. **Hangar puts the whole loop in one window** —
and the code you test on the Mac is the same code that flies on the drone.

```mermaid
flowchart LR
    A["✍️ Write code"] --> B["🛩 See it in 3D"] --> C["🌪 Preview simulator"] --> D["⚙️ ArduPilot SITL"] --> E["🍓 Deploy to the Pi"] --> F["📈 Analyze the log"]
    F -. "next iteration" .-> A
    G(["✳︎ Claude Code — at every step"]) -.- C
```

## ✦ Features

<table>
<tr>
<td width="50%" valign="top">

### 🧭 Workbench
- **Monaco editor** (the VS Code engine) with a Dark Modern theme, tabs, breadcrumbs
- **Python intelligence** — completion, go-to-definition, live diagnostics (jedi + pyflakes)
- **Command palette** — `⌘P` files, `⌘⇧P` commands, `⌘⇧F` search in project
- **Real terminals** — native PTYs with your login shell (xterm.js + portable-pty)
- **Source Control** — stage, commit, branches, push/pull, stash, side-by-side diffs

</td>
<td width="50%" valign="top">

### 🛩 3D digital twin
- Drone generated **live from `drone.yaml`** — frame, motors (CW/CCW), every sensor with its field-of-view cone
- **CAD import** — STL / OBJ / GLB / GLTF, drag-and-drop, named parts recognised
- Iso / Top / Front / Side cameras, FPV window, follow cam
- Click the ground → set a target → **Fly** (`⌘↵`)
- Renders **on demand**: zero draw calls when idle

</td>
</tr>
<tr>
<td valign="top">

### 🌪 Physics simulator
- 200 Hz quad model with ArduPilot-like **jerk-limited velocity control**
- 10 Hz autopilot — a TypeScript **twin** of the Python mission
- **15 realism effects**: wind & gusts, ground effect, wall suction, vortex ring state, battery sag, motor lag, optical-flow drift, camera exposure / jello, edge-AI depth model…
- Recording, replay and scrubbing of every flight

</td>
<td valign="top">

### 🎛 Mission Control `⌘⇧M`
- Height-coloured **depth-camera voxel map**
- What the drone *knows* vs. what is real — occupancy map
- Drone camera + depth view, attitude indicator, range sensors
- Live charts: speed vs. obstacle cap, clearance, nav error, battery
- Event log with automatic explanations

</td>
</tr>
<tr>
<td valign="top">

### 🧩 Builders
- **Program Builder** `⌘⇧B` — blocks (take off, go to, patrol, survey, repeat…) → `program.yaml` + generated `mission/program.py`
- **Drone Builder** `⌘⇧D` — parts catalog → mass, thrust-to-weight, hover throttle, flight time, current draw, sanity checks → `drone.yaml`

</td>
<td valign="top">

### 📈 Data & tuning
- **Live Telemetry** `⌘⇧T` — strip charts 10–120 s, attitude, battery per cell, EKF, CSV export
- **Flight Logs** `⌘⇧L` — JSONL + ArduPilot **DataFlash `.BIN`** parser (pure TS), track, findings, *Analyze with Claude*
- **ArduPilot Parameters** `⌘⇧A` — lossless `.parm` editor, docs for 257 params, 5 692 names, linter with one-click fixes

</td>
</tr>
<tr>
<td valign="top">

### 🍓 Raspberry Pi & Health
- SSH / rsync deploy, venv setup, I²C / UART enable
- Live **sensor bench test**
- **Sync & fly** gated behind a pre-flight checklist; **Stop → land**
- *Doctor* — environment checks, each with a one-click fix

</td>
<td valign="top">

### ✳︎ Claude Code inside
- Runs in the project folder with **your own account**
- Project-aware `CLAUDE.md` for every drone project
- Agents: `flight-safety-reviewer`, `sim-tester`, `log-analyst`, `ardupilot-expert`, `pi-hardware`
- Slash commands: `/preflight`, `/analyze-log`, `/tune`, `/bench`

</td>
</tr>
</table>

## ✦ Screenshots

<details open>
<summary><b>Mission Control</b> — voxel map, cameras, obstacle map, flight data</summary>
<br/>
<img src="docs/assets/mission-control.png" alt="Mission Control" width="100%"/>
</details>

<details open>
<summary><b>Live Telemetry</b> — during a preview flight</summary>
<br/>
<img src="docs/assets/telemetry.png" alt="Live telemetry panel" width="100%"/>
</details>

<details>
<summary><b>Program Builder</b> — block programs compiled to Python</summary>
<br/>
<img src="docs/assets/program-builder.png" alt="Program Builder" width="100%"/>
</details>

<details>
<summary><b>Drone Builder</b> — assemble a quad from parts</summary>
<br/>
<img src="docs/assets/drone-builder.png" alt="Drone Builder" width="100%"/>
</details>

<details>
<summary><b>ArduPilot Parameters</b> — editor with docs and a linter</summary>
<br/>
<img src="docs/assets/parameters.png" alt="ArduPilot parameter editor" width="100%"/>
</details>

## ✦ Architecture

```mermaid
flowchart LR
    subgraph UI["Frontend · React 19 + TypeScript"]
        direction TB
        WB["Workbench<br/>Monaco · Explorer · Palette"]
        VP["3D Viewport<br/>Three.js"]
        MC["Mission Control<br/>voxels · maps · charts"]
        TOOLS["Builders · Params<br/>Logs · Telemetry · Git"]
        SIM["Preview simulator<br/>200 Hz physics<br/>10 Hz autopilot twin"]
    end

    subgraph CORE["Native core · Rust · Tauri 2"]
        direction TB
        PTY["pty.rs — terminals"]
        FS["fs.rs — files"]
        MAV["mav.rs — MAVLink"]
        PY["py.rs — Python service"]
        SH["shell.rs — commands"]
    end

    subgraph EXT["Outside world"]
        direction TB
        SITL["ArduPilot SITL<br/>ArduCopter 4.7"]
        PI["Raspberry Pi 5<br/>mission/main.py"]
        FC["Flight controller"]
        CC["Claude Code"]
    end

    UI <-->|Tauri IPC| CORE
    VP --- SIM
    MC --- SIM
    MAV <-->|tcp:5762| SITL
    SH -->|ssh / rsync| PI
    PI <-->|MAVLink2 UART| FC
    PTY --- CC
```

### One mission, three worlds

```mermaid
flowchart TB
    M["mission/main.py<br/>state machine · obstacle avoidance · A* planner"]
    HAL{{"hangar_hal · HANGAR_TARGET"}}
    M --> HAL
    HAL -->|sim| S["ArduPilot SITL on the Mac<br/>+ simulated range sensors · UDP 14650"]
    HAL -->|real| R["Raspberry Pi 5 → flight controller<br/>+ ultrasonic / ToF / optical flow"]
    M -.->|TypeScript twin, kept in step| T["src/sim/flight · autopilot.ts + nav.ts<br/>instant in-app preview"]
```

### Mission state machine

```mermaid
stateDiagram-v2
    direction LR
    [*] --> TAKEOFF
    TAKEOFF --> TURN : altitude reached
    TURN --> FLY : heading on route
    FLY --> HOLD : obstacle inside safety limit
    HOLD --> FLY : clear or re-planned
    HOLD --> LAND : hold timeout
    FLY --> LAND : target reached ±10 cm
    FLY --> LAND : no progress / low battery / stop
    LAND --> [*]
```

**Safety is part of the design:** speed is capped by `(free distance − safety limit) / brake time`, a blind forward
sensor counts as blocked, *no data* is never treated as *nothing there*, the companion computer sends a GCS heartbeat
so the flight controller lands if the Pi dies, and anything that can spin real motors stays behind a checklist.

### Preview-simulator pipeline

```mermaid
flowchart LR
    W["world<br/>obstacles · doors · glass"] --> SEN["range sensors<br/>ray cones + noise"]
    W --> CAM["camera + depth<br/>exposure · focus · jello"]
    ENV["environment<br/>wind · light · floor"] --> PHY
    SEN --> AP["autopilot twin · 10 Hz"]
    CAM --> PER["perception<br/>edge depth model · memory"]
    PER --> AP
    FLOW["optical flow + EKF estimate"] --> AP
    AP --> PHY["quad physics · 200 Hz<br/>battery · motors · ground effect · VRS"]
    PHY --> FLOW
    PHY --> REC["recording → replay · logs · telemetry"]
```

## ✦ Getting started

**Requirements:** macOS (Apple Silicon recommended), Node.js 20+, Rust (stable), Xcode Command Line Tools.

```bash
git clone https://github.com/yahyagazizuly/hangar.git
cd hangar
npm install
npm run tauri dev
```

Build the app bundle:

```bash
npm run tauri build -- --bundles app
# → src-tauri/target/release/bundle/macos/Hangar.app
```

> [!TIP]
> **UI only, no Rust:** `npm run dev` and open <http://localhost:1420>. The app runs against an in-memory browser mock
> with the example project, so you can fly preview missions right in the browser.

<details>
<summary><b>Optional: ArduPilot SITL — the real firmware on your Mac</b></summary>

```bash
git clone --depth 1 --branch Copter-4.7.3 --recurse-submodules --shallow-submodules \
  https://github.com/ArduPilot/ardupilot.git ~/Hangar/ardupilot
python3 -m venv ~/Hangar/venv
~/Hangar/venv/bin/pip install empy==3.3.4 pexpect future pymavlink pyyaml setuptools jedi pyflakes
cd ~/Hangar/ardupilot && source ~/Hangar/venv/bin/activate && ./waf configure --board sitl && ./waf copter
```

In a project: **Mission** sidebar → **Start SITL** → **Run mission**.
Ports: mission code `tcp:5760`, Hangar telemetry `tcp:5762`, simulated range sensors → UDP `14650`.
The green ring in the viewport is the true SITL position; the gap to the drone is optical-flow drift.

</details>

### A drone project

```
my-drone/
├── drone.yaml          # frame, motors, sensors (positions, directions, wiring) → drives the 3D twin
├── mission.yaml        # target, altitude, safety limits, obstacles of the test world
├── program.yaml        # optional block program (Program Builder)
├── mission/
│   ├── main.py         # TAKEOFF → TURN → FLY ⇄ HOLD → LAND (pymavlink, ArduPilot GUIDED, no GPS)
│   └── nav.py          # occupancy grid, A* planner, pure-pursuit follower
├── hangar_hal/         # one API for the simulator and the real drone
├── sitl/hangar.parm    # SITL parameters: optical flow + rangefinder, no GPS
├── tools/              # sitl.sh, sensor bench test, CAD → GLB
├── .claude/            # agents + slash commands for Claude Code
└── CLAUDE.md
```

## ✦ Keyboard shortcuts

| Shortcut | Action | Shortcut | Action |
|---|---|---|---|
| `⌘P` | Quick open file | `⌘⇧M` | Mission Control |
| `⌘⇧P` | Command palette | `⌘⇧B` | Program Builder |
| `⌘⇧F` | Search in project | `⌘⇧D` | Drone Builder |
| `⌘S` | Save | `⌘⇧A` | ArduPilot parameters |
| `⌘↵` | Fly preview mission | `⌘⇧L` | Flight logs |
| `F5` | Run current Python file | `⌘⇧T` | Live telemetry |
| `⌘B` · `⌘J` · `⌘\` | Sidebar · panel · viewport | `⌘⇧G` | Source control |
| `⌘⇧\` | Maximize viewport | `⌘⇧C` | Claude Code |
| `⌘T` | New terminal | | |

## ✦ Project structure

| Path | What lives there |
|---|---|
| `src/app/` | App shell: layout, shortcuts, welcome screen, status bar, MAVLink hook |
| `src/core/` | Tauri IPC, tiny stores, `drone.yaml` / `mission.yaml` parsing, project template, browser mock |
| `src/features/` | One folder per feature: `editor`, `explorer`, `palette`, `terminal`, `viewport`, `mission-control`, `program-builder`, `drone-builder`, `flight-logs`, `telemetry`, `params`, `git`, `deploy`, `sidebar` |
| `src/sim/` | Preview simulator: `session.ts` engine, `flight/` (quad model, autopilot, nav), `physics/`, `sensors/`, `perception/` |
| `src-tauri/src/` | Rust: PTYs, file access, MAVLink telemetry, Python assist, captured shell commands |
| `templates/quad/` | New-project template (bundled into the app at build time) |
| `tools/` | Generators (ArduPilot parameter docs) |
| `docs/` | Architecture notes and assets |

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## ✦ Roadmap

- [ ] Read / write parameters live over MAVLink (`PARAM_REQUEST_LIST` / `PARAM_SET`)
- [ ] Replay a DataFlash `.BIN` log in the 3D viewport
- [ ] Geofence editor
- [ ] STEP CAD import
- [ ] Multi-drone missions
- [ ] Windows and Linux builds

## ✦ Safety

> [!WARNING]
> Hangar can upload and start code that controls a real aircraft. Always test in the preview simulator and SITL first,
> remove the propellers for bench tests, and follow the aviation rules of your country. The software comes with no
> warranty — see [LICENSE](LICENSE).

## ✦ License

**Copyright © 2025–2026 Turan-Yahya Gazizuly. All rights reserved.**

Hangar is **source-available, not open source.** You may read the code and run it for personal, non-commercial
evaluation and study. Copying, modifying, redistributing, commercial use, presenting it as your own work
(including coursework) and using it to train AI models are **not permitted** without written permission.
See [LICENSE](LICENSE) for the full terms. Licensing requests: [@yahyagazizuly](https://github.com/yahyagazizuly).

<div align="center">
<br/>
<img src="public/hangar.svg" width="40" alt="Hangar logo"/>
<br/>
<sub>Built with Tauri · Rust · React · Three.js · Monaco · xterm.js</sub>
</div>
