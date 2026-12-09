"""Range sensors described in drone.yaml.

Every reading is one of:
  float      distance in metres
  math.inf   working, but nothing within range
  None       no data (sensor failed, unplugged, or the simulator feed stopped)

Real backend (Raspberry Pi 5):
  HC-SR04  bus "gpio:<trigger>/<echo>"  via gpiozero (lgpio pin factory on the Pi 5)
  VL53L0X  bus "mux:<channel>"          via a TCA9548A at 0x70 (Adafruit CircuitPython drivers)
Sensors on the flight controller (bus "fc:…") and cameras are not read here.
"""


import math


class _Group:
    def __init__(self, readers):
        self._readers = readers  # {id: callable -> metres or None}

    def ids(self):
        return list(self._readers)

    def read(self):
        out = {}
        for sid, fn in self._readers.items():
            try:
                out[sid] = fn()
            except Exception:
                out[sid] = None
        return out


def _real(sensors):
    readers = {}
    mux = None
    for s in sensors:
        sid, kind, bus = s["id"], str(s.get("type", "")).lower(), str(s.get("bus", ""))
        if kind.startswith("hc-sr04") and bus.startswith("gpio:"):
            from gpiozero import DistanceSensor

            trig, echo = (int(p) for p in bus[5:].split("/"))
            max_d = float(s.get("range_m", 4))
            ds = DistanceSensor(echo=echo, trigger=trig, max_distance=max_d)
            # gpiozero reports max_distance when no echo came back.
            readers[sid] = lambda ds=ds, max_d=max_d: math.inf if ds.distance >= max_d * 0.999 else ds.distance
        elif kind.startswith("vl53l0x") and bus.startswith("mux:"):
            import board
            import adafruit_tca9548a
            import adafruit_vl53l0x

            if mux is None:
                mux = adafruit_tca9548a.TCA9548A(board.I2C(), address=0x70)
            tof = adafruit_vl53l0x.VL53L0X(mux[int(bus[4:])])
            # 8190 mm means "nothing in range" on the VL53L0X.
            readers[sid] = lambda tof=tof: math.inf if tof.range >= 8000 else tof.range / 1000.0
    return readers


class _SimFeed:
    """Range readings computed by Hangar's 3D view from the live SITL pose (UDP 127.0.0.1:14650)."""

    def __init__(self, port=14650):
        import json
        import socket
        import threading
        import time

        self._latest, self._stamp, self._time = {}, 0.0, time
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", port))

        def rx():
            while True:
                data, _ = sock.recvfrom(65536)
                try:
                    self._latest, self._stamp = json.loads(data), time.monotonic()
                except ValueError:
                    pass

        threading.Thread(target=rx, daemon=True).start()

    def get(self, sid):
        if self._time.monotonic() - self._stamp > 0.5:
            return None  # feed stopped: no data
        d = self._latest.get(sid)
        return math.inf if d is None else d  # Hangar sends null when the ray hit nothing


def _sim(sensors):
    import os

    try:
        feed = _SimFeed(int(os.environ.get("HANGAR_SIM_PORT", "14650")))
    except OSError:
        print("[hangar] UDP 14650 busy – simulated range sensors disabled")
        return {}
    return {
        s["id"]: (lambda sid=s["id"]: feed.get(sid))
        for s in sensors
        if not str(s.get("bus", "")).startswith(("fc:", "csi:"))
    }


def make_sensors(sensors, target):
    return _Group(_real(sensors) if target == "real" else _sim(sensors))
