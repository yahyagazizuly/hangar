# Drone project (opened in Hangar)

This folder is the software for a GPS-less autonomous 5" quadcopter. Claude Code runs inside Hangar,
a desktop IDE for drones, so the user sees `drone.yaml` and `mission.yaml` rendered live in a 3D view.

## Hardware
- Mission computer: Raspberry Pi 5 (4 GB), Raspberry Pi OS Lite 64-bit, Python 3.
- Flight controller: SpeedyBee F405 AIO 40A, custom ArduPilot build with optical-flow support, GUIDED mode.
- Link: Pi 5 UART ↔ FC UART4 (SERIAL4), MAVLink2, 921600 baud.
- Position without GPS: MicoAir MTF-02P (optical flow + lidar) on FC UART5, fused by the ArduPilot EKF.
- Range sensors read by the Pi: 4 × HC-SR04 (front/back/left/right, GPIO, echo through a voltage divider),
  5 × VL53L0X (4 diagonal + 1 up) behind a TCA9548A I2C mux at 0x70, each sensor at 0x29.
- Camera Module 3 Wide on CSI. Power: 4S1P 21700 Li-ion, Mini560 5 V for the Pi.

## Mission
Before take-off: target point (x right, y forward, metres) and altitude in `mission.yaml`.
On board: TAKEOFF → TURN (nose toward the route) → FLY (velocity + yaw setpoints) → LAND. No pilot input after take-off.
Arrival = within 10 cm of the target and slower than 0.1 m/s; then LAND.
Safety:
- Speed toward obstacles is capped at `(free distance ahead − safety_limit_m) / brake_time_s`. Only sensors whose cone
  comes within ±60° of the direction of travel count, and an echo only counts if it can lie in the path corridor
  (closer than `safety_limit_m` to the line of travel) — an obstacle beside the way does not slow the drone.
- Any reading below `safety_limit_m` → HOLD (zero velocity, or back away slowly if the opposite side is clear);
  no room left to move → HOLD; HOLD longer than `hold_timeout_s` → land. No progress toward the target for 20 s → land.
- A forward sensor with no data counts as blocked: never fly blind.
- Blind sectors of the current sensor layout: between the front sonar cone (±7.5°) and the diagonal ToF cones (from 32.5°),
  so a thin pole 10–30° off the nose is only seen within ~1 m.

## Code layout
- `mission/main.py` – mission state machine. Must run unchanged in simulation and on the drone.
  `python -m mission.main --forward 2 --left 3` sets the target from the take-off point (also `--back`, `--right`;
  it rewrites `target_m` in `mission.yaml`, so the 3D view shows it).
- `mission/nav.py` – obstacle memory (grid built from the range sensors only; `obstacles:` in mission.yaml are never read
  by mission code) and A* shortest-path planner, unknown space = free, re-planned as obstacles are seen. Routes keep
  `safety_limit_m + 0.2 m` from known obstacles; a target inside that clearance is moved to the nearest free point.
  The A* path is pulled into a few straight legs and followed with pure pursuit (look-ahead 0.5–1.6 m), slowing before
  corners and the target, so the drone flies smooth curves instead of stop-turn-go. The route is kept while it is clear
  and only replaced when blocked or ≥ 0.3 m shorter (no flip-flopping). The nose follows the route.
- Hangar's 3D preview / Mission Control run the same logic in TypeScript (`src/sim/flight/autopilot.ts`, `src/sim/flight/nav.ts`
  in the Hangar app) on a quadcopter model tuned to ArduCopter SITL — keep the two in step when changing the mission logic.
- `tests/sim_flight.py` – offline check of `main()` (`~/Hangar/venv/bin/python -m tests.sim_flight`), no SITL needed:
  ArduPilot-like vehicle model, cone sensors with noise, fixed cases + random obstacle fields.
- `hangar_hal/` – hardware abstraction. `connect()` picks the backend from `HANGAR_TARGET`:
  - `sim` (default on the Mac): ArduPilot SITL at `tcp:127.0.0.1:5760`. Start it with `bash tools/sitl.sh`
    (real ArduCopter from `~/Hangar/ardupilot`, params in `sitl/hangar.parm`: optical flow + rangefinder, no GPS, no RC).
    Hangar's 3D view follows SITL on port 5762 and sends simulated range readings as JSON to UDP 127.0.0.1:14650,
    which `hangar_hal.sensors` reads. Python deps live in `~/Hangar/venv`.
  - `real` (on the Pi): `/dev/ttyAMA0` at 921600 baud, real GPIO / I2C sensors.
- `drone.yaml` – geometry, motors, sensors and their wiring (`bus`). `mission.yaml` – mission parameters.

## Known behaviour (measured in SITL)
- From 1 m/s, a zero-velocity command in GUIDED still carries the drone ~0.8 m, so stopping only at the
  safety limit hits the obstacle. With the speed cap, closest approach to a wall at 1 m/s:
  brake_time_s 0.95 → 0.30 m, 1.3 → 0.39 m, 1.6 → 0.45 m, 2.0 → 0.52 m (default), 2.4 → 0.54 m.
- The mission target is relative to the position and heading at take-off.

## Flight logs
Every run of `mission/main.py` writes `logs/flight-YYYYMMDD-HHMMSS.jsonl` (SITL or the drone); Hangar can also save
preview-simulator flights as `logs/preview-*.jsonl` in the same format. One JSON object per loop tick:
- `t` (unix s; preview: s from start), `north`/`east` (EKF, m, absolute), `alt` (m), `vn`/`ve` (m/s), `yaw` (rad),
  `battery_v`, `armed`, `ekf_ok`, `state` (TAKEOFF/TURN/FLY/HOLD/LAND),
- `ranges` {sensor_id: metres | "inf" (nothing in range) | null (no data)}, `ahead` (free distance along the way),
  `v_cap` (obstacle speed cap), `carrot` (pure-pursuit point), `route` (planned legs), `goal` — all in metres
  north/east **relative to `origin`** (the take-off point, also in each record),
- preview only: `clearance` (true distance to the nearest obstacle) and `nav_err` (EKF error).
Hangar's Flight Logs screen (⌘⇧L) plots these; when asked to analyse a log, read the JSONL directly
(e.g. with a short Python script) and tie findings to concrete values in `mission.yaml` / `mission/*.py`.

## Running on the Raspberry Pi
Hangar's Raspberry Pi panel (settings in `.hangar/deploy.json`) rsyncs this folder to the Pi (`.venv`, `logs`, `cad`
are kept), creates `.venv` there, runs a live sensor bench test, and starts `HANGAR_TARGET=real python -m mission.main`
over `ssh -t` after a pre-flight checklist. **Ctrl-C or SIGTERM makes `main.py` land** (a second Ctrl-C aborts
the script); the panel's *Stop → land* sends exactly that. Keep this behaviour when editing `main()`.

## Sensor readings
`hangar_hal` returns metres, `math.inf` for "nothing in range", `None` for "no data". Keep that distinction.
`HANGAR_SIM_PORT` changes the UDP port of the simulated sensor feed (default 14650).

## Agents and commands (in `.claude/`)
Delegate to these subagents when the task matches — run independent ones in parallel:
- `flight-safety-reviewer` — after any edit to `mission/`, `hangar_hal/`, `mission.yaml`; before every real flight.
- `sim-tester` — offline flight tests (and SITL on request) after code changes; never weaken a test.
- `log-analyst` — anything about how a flight went (`logs/*.jsonl`, `.sitl/logs/*.BIN`).
- `ardupilot-expert` — parameters, EKF3 sources, flow/rangefinder, failsafes, MAVLink.
- `pi-hardware` — Raspberry Pi wiring, I2C/UART, sensors, bench tests.
Slash commands: `/preflight` (GO / NO-GO), `/analyze-log [file]`, `/tune <goal>`, `/bench`.

## How to work
- Plan briefly, change the smallest thing that works, then verify: `~/Hangar/venv/bin/python -m tests.sim_flight`
  after any mission-logic change, and say what you could not verify (real hardware, SITL not run).
- When mission logic changes, also tell the user that Hangar's TypeScript twin (`src/sim/flight/`) needs the same change.
- The user is a student building this for a course; explain *why* in a sentence or two, and answer in the user's language.

## Rules
- Mission code talks to hardware only through `hangar_hal`; never import GPIO/I2C libraries in `mission/`.
- Units: metres, seconds, degrees in mission code; MAVLink LOCAL_NED is north/east/down — convert explicitly.
- Re-send velocity setpoints every loop cycle (ArduPilot stops after ~3 s without one).
- Any change that can make the drone move must keep the safety check and the hold timeout.
- Never suggest arming real motors with propellers on a bench; tell the user to remove props for bench tests.
