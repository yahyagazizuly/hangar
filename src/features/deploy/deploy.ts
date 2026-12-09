/**
 * Raspberry Pi target: connection settings (.hangar/deploy.json in the project) and the shell
 * commands Hangar runs for sync / setup / run / logs. Everything goes through the user's own ssh
 * and rsync, so keys, ~/.ssh/config and agents work as in a normal terminal.
 */
import { fsApi, joinPath, sh } from "../../core/ipc";

export interface DeployCfg {
  host: string;
  user: string;
  port: number;
  dir: string; // on the Pi; "~/..." is relative to the home folder
}

export const DEFAULT_CFG: DeployCfg = { host: "raspberrypi.local", user: "pi", port: 22, dir: "~/drone" };

const cfgPath = (ws: string) => joinPath(ws, ".hangar/deploy.json");

export async function loadCfg(ws: string): Promise<DeployCfg> {
  try {
    if (await fsApi.exists(cfgPath(ws))) return { ...DEFAULT_CFG, ...JSON.parse(await fsApi.read(cfgPath(ws))) };
  } catch {
    /* fall through */
  }
  return { ...DEFAULT_CFG };
}

export async function saveCfg(ws: string, c: DeployCfg) {
  await fsApi.mkdir(joinPath(ws, ".hangar"));
  await fsApi.write(cfgPath(ws), JSON.stringify(c, null, 2) + "\n");
}

/** Remote dir as a shell word: keeps "~/" expandable, quotes the rest. */
const rdir = (d: string) => (d === "~" ? "~" : d.startsWith("~/") ? `~/${sh(d.slice(2))}` : sh(d));
const target = (c: DeployCfg) => `${c.user}@${c.host}`;
const sshBase = (c: DeployCfg, tty = false) =>
  `ssh ${tty ? "-t " : ""}-o ConnectTimeout=8 -o ServerAliveInterval=5 -p ${Number(c.port) || 22} ${sh(target(c))}`;
const remote = (c: DeployCfg, script: string, tty = false) => `${sshBase(c, tty)} ${sh(script)}`;
const PY = `PY=.venv/bin/python; [ -x "$PY" ] || PY=python3;`;

const EXCLUDES = [".venv", "__pycache__", "logs", ".sitl", ".hangar", "cad", ".git", ".DS_Store", "*.glb", "*.stl"];

export const cmds = {
  /** Non-interactive probe for the status card (captured, not in a terminal). */
  probe: (c: DeployCfg) =>
    `ssh -o BatchMode=yes -o ConnectTimeout=5 -o StrictHostKeyChecking=accept-new -p ${Number(c.port) || 22} ${sh(target(c))} ${sh(
      [
        "echo HANGAR_OK",
        "echo MODEL=$(tr -d '\\0' </proc/device-tree/model 2>/dev/null)",
        "echo PY=$(python3 -V 2>&1)",
        "echo SERIAL=$([ -e /dev/ttyAMA0 ] && echo yes || echo no)",
        "echo I2C=$([ -e /dev/i2c-1 ] && echo yes || echo no)",
        "echo TEMP=$(vcgencmd measure_temp 2>/dev/null | cut -d= -f2)",
        "echo THROTTLED=$(vcgencmd get_throttled 2>/dev/null | cut -d= -f2)",
        `echo PROJECT=$([ -f ${rdir(c.dir)}/mission/main.py ] && echo yes || echo no)`,
        `echo VENV=$([ -x ${rdir(c.dir)}/.venv/bin/python ] && echo yes || echo no)`,
        `echo RUNNING=$(pgrep -f '[m]ission\\.main' >/dev/null && echo yes || echo no)`,
      ].join("; "),
    )}`,
  copyKey: (c: DeployCfg) => `find ~/.ssh -maxdepth 1 -name 'id_*.pub' 2>/dev/null | grep -q . || (mkdir -p ~/.ssh && ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519); ssh-copy-id -p ${Number(c.port) || 22} ${sh(target(c))}`,
  shell: (c: DeployCfg) => `${sshBase(c, true)} ${sh(`cd ${rdir(c.dir)} 2>/dev/null; exec $SHELL -l`)}`,
  sync: (c: DeployCfg) =>
    `rsync -az --delete ${EXCLUDES.map((e) => `--exclude ${sh(e)}`).join(" ")} -e ${sh(
      `ssh -p ${Number(c.port) || 22}`,
    )} --rsync-path=${sh(`mkdir -p ${rdir(c.dir)} && rsync`)} ./ ${sh(target(c))}:${rdir(c.dir)}/ && echo "✓ synced to ${target(c)}:${c.dir}"`,
  setup: (c: DeployCfg) =>
    remote(
      c,
      `set -e; cd ${rdir(c.dir)}; python3 -m venv --system-site-packages .venv; .venv/bin/pip install -q -r requirements.txt; ` +
        `.venv/bin/pip install -q gpiozero lgpio adafruit-blinka adafruit-circuitpython-tca9548a adafruit-circuitpython-vl53l0x || echo "(sensor libraries: install failed, see above)"; ` +
        `echo "✓ Python environment ready in ${c.dir}/.venv"`,
      true,
    ),
  enableIo: (c: DeployCfg) =>
    remote(
      c,
      `sudo raspi-config nonint do_i2c 0 && sudo raspi-config nonint do_serial_hw 0 && sudo raspi-config nonint do_serial_cons 1 && ` +
        `echo "✓ I2C on, UART on, serial console off — reboot the Pi to apply (sudo reboot)"`,
      true,
    ),
  sensors: (c: DeployCfg) => remote(c, `cd ${rdir(c.dir)}; ${PY} HANGAR_TARGET=real exec "$PY" tools/sensor_check.py`, true),
  run: (c: DeployCfg) => remote(c, `cd ${rdir(c.dir)}; ${PY} HANGAR_TARGET=real exec "$PY" -m mission.main`, true),
  stop: (c: DeployCfg) => remote(c, `pkill -INT -f '[m]ission\\.main' && echo "stop sent: the mission lands the drone" || echo "no mission running"`),
  fetchLogs: (c: DeployCfg) =>
    `mkdir -p logs && rsync -az -e ${sh(`ssh -p ${Number(c.port) || 22}`)} ${sh(target(c))}:${rdir(c.dir)}/logs/ ./logs/ && echo "✓ logs copied to ./logs"`,
};

export type Probe = Record<string, string>;
export function parseProbe(out: string): Probe | null {
  if (!out.includes("HANGAR_OK")) return null;
  const p: Probe = {};
  for (const l of out.split("\n")) {
    const i = l.indexOf("=");
    if (i > 0) p[l.slice(0, i).trim()] = l.slice(i + 1).trim();
  }
  return p;
}
