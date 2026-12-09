"""Hardware abstraction: the same Drone API for simulation and for the real drone.

HANGAR_TARGET=sim  (default)  ArduPilot SITL over TCP, range sensors simulated / unavailable
HANGAR_TARGET=real            Pi 5 serial link to the flight controller, real GPIO / I2C sensors
"""

import json
import math
import os
import time
from dataclasses import dataclass, asdict
from pathlib import Path

import yaml
from pymavlink import mavutil

from .sensors import make_sensors

ROOT = Path(__file__).resolve().parent.parent


@dataclass
class State:
    north: float = 0.0
    east: float = 0.0
    alt: float = 0.0
    vn: float = 0.0  # m/s
    ve: float = 0.0
    yaw: float = 0.0  # radians
    battery_v: float = 0.0
    armed: bool = False
    ekf_ok: bool = False


def _jsonable(v):
    """JSON has no inf/NaN: store them as strings."""
    if isinstance(v, float) and not math.isfinite(v):
        return str(v)
    if isinstance(v, dict):
        return {k: _jsonable(x) for k, x in v.items()}
    return v


class Drone:
    def __init__(self, url, baud, sensors, target):
        self.target = target
        self.m = mavutil.mavlink_connection(url, baud=baud, source_system=255)
        self.sensors = sensors
        self.state = State()
        self._airborne = False
        self.sensor_dirs = {}
        self.sensor_info = {}
        self._log = open(ROOT / "logs" / f"flight-{time.strftime('%Y%m%d-%H%M%S')}.jsonl", "w")
        self.m.wait_heartbeat(timeout=15)
        # Ask the FC for position, attitude and battery at 10 Hz.
        self.m.mav.request_data_stream_send(
            self.m.target_system, self.m.target_component, mavutil.mavlink.MAV_DATA_STREAM_ALL, 10, 1
        )
        # No GPS: the EKF needs an origin before it reports a local position.
        self.m.mav.set_gps_global_origin_send(self.m.target_system, 0, 0, 0)

    def describe(self):
        return f"{self.target} ({self.m.address}), sensors: {', '.join(self.sensors.ids()) or 'none'}"

    # --- state -------------------------------------------------------------
    def heartbeat(self):
        """1 Hz GCS heartbeat (sysid 255), so the FC can detect a dead companion link (FS_GCS_ENABLE)."""
        now = time.monotonic()
        if now - getattr(self, "_hb_at", 0.0) >= 1.0:
            self._hb_at = now
            self.m.mav.heartbeat_send(mavutil.mavlink.MAV_TYPE_ONBOARD_CONTROLLER, mavutil.mavlink.MAV_AUTOPILOT_INVALID, 0, 0, 0)

    def update_state(self):
        self.heartbeat()
        while (msg := self.m.recv_match(blocking=False)) is not None:
            t = msg.get_type()
            if t == "LOCAL_POSITION_NED":
                self.state.north, self.state.east, self.state.alt = msg.x, msg.y, -msg.z
                self.state.vn, self.state.ve = msg.vx, msg.vy
            elif t == "ATTITUDE":
                self.state.yaw = msg.yaw
            elif t == "SYS_STATUS":
                self.state.battery_v = msg.voltage_battery / 1000.0
            elif t == "EKF_STATUS_REPORT":
                self.state.ekf_ok = bool(msg.flags & mavutil.mavlink.EKF_POS_HORIZ_REL)
            elif t == "STATUSTEXT":
                print(f"[fc] {msg.text}")
        self.state.armed = self.m.motors_armed()  # pymavlink tracks the FC heartbeat
        if self.state.alt > 0.3:
            self._airborne = True
        return self.state

    def read_ranges(self):
        return self.sensors.read()

    def preflight_checks(self, min_battery_v):
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            self.update_state()
            if self.state.ekf_ok:
                break
            time.sleep(0.2)
        else:
            raise RuntimeError("EKF has no position estimate (optical flow / origin)")
        if self.target == "real" and self.state.battery_v < min_battery_v:
            raise RuntimeError(f"battery {self.state.battery_v:.1f} V is below {min_battery_v} V")
        # Give every sensor (and the simulator feed) a moment to deliver its first reading.
        deadline = time.monotonic() + 5
        while True:
            missing = [k for k, v in self.sensors.read().items() if v is None]
            if not missing or time.monotonic() > deadline:
                break
            time.sleep(0.1)
        if missing:
            hint = " (sim: is Hangar open with SITL live? it feeds the simulated sensors)" if self.target == "sim" else ""
            raise RuntimeError(f"sensors not responding: {missing}{hint}")

    # --- commands ----------------------------------------------------------
    def _cmd(self, command, *params):
        p = list(params) + [0] * (7 - len(params))
        self.m.mav.command_long_send(self.m.target_system, self.m.target_component, command, 0, *p)

    def set_mode(self, mode, timeout=10):
        deadline = time.monotonic() + timeout
        while self.m.flightmode != mode:
            if time.monotonic() > deadline:
                raise RuntimeError(f"flight controller did not switch to {mode}")
            self.m.set_mode(mode)
            time.sleep(0.3)
            self.update_state()

    def arm(self, timeout=60):
        """Ask the FC to arm until it accepts; PreArm reasons are printed as [fc] lines."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.m.arducopter_arm()
            retry = time.monotonic() + 2
            while time.monotonic() < retry:
                if self.update_state().armed:
                    return
                time.sleep(0.1)
        raise RuntimeError("flight controller refused to arm (see the [fc] PreArm messages)")

    def takeoff(self, altitude):
        self._cmd(mavutil.mavlink.MAV_CMD_NAV_TAKEOFF, 0, 0, 0, 0, 0, 0, altitude)

    def yaw_to(self, heading_deg, rate_dps=45):
        self._cmd(mavutil.mavlink.MAV_CMD_CONDITION_YAW, heading_deg, rate_dps, 0, 0)

    def send_velocity(self, vn, ve, vd, yaw_deg=None):
        """Velocity setpoint (m/s, NED). With `yaw_deg` the FC also turns the nose to that heading,
        slewing it smoothly (ATC_SLEW_YAW); without it the current yaw is kept."""
        mask = 0b110111000111  # use velocity only, keep current yaw
        yaw = 0.0
        if yaw_deg is not None:
            mask &= ~(1 << 10)  # use the yaw field
            yaw = math.radians(yaw_deg)
        self.m.mav.set_position_target_local_ned_send(
            0, self.m.target_system, self.m.target_component,
            mavutil.mavlink.MAV_FRAME_LOCAL_NED, mask, 0, 0, 0, vn, ve, vd, 0, 0, 0, yaw, 0,
        )

    def land(self):
        self._cmd(mavutil.mavlink.MAV_CMD_NAV_LAND)

    def landed(self):
        """True once the drone has flown and the FC has disarmed after touchdown."""
        self.update_state()
        return self._airborne and not self.state.armed

    # --- logging -----------------------------------------------------------
    def log(self, **extra):
        rec = {"t": time.time(), **asdict(self.state), **extra}
        self._log.write(json.dumps(_jsonable(rec)) + "\n")

    def close(self):
        self._log.close()
        self.m.close()


def connect():
    target = os.environ.get("HANGAR_TARGET", "sim")
    spec = yaml.safe_load((ROOT / "drone.yaml").read_text())
    (ROOT / "logs").mkdir(exist_ok=True)
    if target == "real":
        url, baud = os.environ.get("HANGAR_FC", "/dev/ttyAMA0"), 921600
    else:
        url, baud = os.environ.get("HANGAR_SITL", "tcp:127.0.0.1:5760"), 115200
    drone = Drone(url, baud, make_sensors(spec.get("sensors", []), target), target)
    drone.sensor_dirs = sensor_directions(spec.get("sensors", []))
    drone.sensor_info = sensor_geometry(spec.get("sensors", []))
    return drone


def sensor_directions(sensors):
    """{id: (right, forward)} unit vector of each sensor's horizontal viewing direction."""
    out = {}
    for s in sensors:
        x, y = (float(v) for v in (s.get("dir") or [0, 0, 0])[:2])
        n = math.hypot(x, y)
        out[s["id"]] = (x / n, y / n) if n > 1e-6 else (0.0, 0.0)
    return out


def sensor_geometry(sensors):
    """{id: {dir: (right, forward), pos: (right, forward) in m, fov: radians, range: m}} of the horizontal range sensors."""
    out = {}
    for s in sensors:
        x, y = (float(v) for v in (s.get("dir") or [0, 0, 0])[:2])
        n = math.hypot(x, y)
        if n < 1e-6 or "range_m" not in s:
            continue  # vertical sensors and cameras do not watch the flight path
        px, py = (float(v) / 1000.0 for v in (s.get("pos_mm") or [0, 0, 0])[:2])
        out[s["id"]] = {
            "dir": (x / n, y / n),
            "pos": (px, py),
            "fov": math.radians(float(s.get("fov_deg", 20))),
            "range": float(s["range_m"]),
        }
    return out
