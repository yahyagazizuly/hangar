# Drone project

Created with **Hangar**. Open this folder in Hangar to see the drone in 3D and preview the mission.

| File | What it is |
|---|---|
| `drone.yaml` | Frame, motors and sensors (positions, directions, wiring) |
| `mission.yaml` | Target point, altitude, safety limits |
| `mission/main.py` | Mission state machine: TAKEOFF → TURN → FLY → LAND |
| `hangar_hal/` | Same API for the simulator (`HANGAR_TARGET=sim`) and the drone (`HANGAR_TARGET=real`) |
| `CLAUDE.md` | Context for Claude Code |

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
HANGAR_TARGET=sim python -m mission.main     # needs ArduPilot SITL running
HANGAR_TARGET=sim python -m mission.main --forward 2 --left 3   # fly 2 m forward and 3 m left, around obstacles
```
