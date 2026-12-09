"""Live table of every range sensor in drone.yaml, read through hangar_hal — bench test on the Pi, PROPS OFF.

    HANGAR_TARGET=real python tools/sensor_check.py      (Hangar: Raspberry Pi → Sensor bench test)
"""
import math
import os
import sys
import time
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from hangar_hal.sensors import make_sensors  # noqa: E402


def fmt(v):
    return "  —  " if v is None else "  ∞  " if math.isinf(v) else f"{v:5.2f}"


def main():
    spec = yaml.safe_load((ROOT / "drone.yaml").read_text())
    target = os.environ.get("HANGAR_TARGET", "real")
    group = make_sensors(spec.get("sensors", []), target)
    print(f"[hangar] {target} range sensors — metres, ∞ = nothing in range, — = no data. Ctrl-C to stop.")
    ids = None
    while True:
        r = group.read()
        if ids is None:
            ids = list(r)
            print("  ".join(f"{k:>8}" for k in ids))
        print("  ".join(f"{fmt(r.get(k)):>8}" for k in ids), flush=True)
        time.sleep(0.2)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
