/**
 * Hangar Doctor: is this Mac ready to write, simulate and ship the drone software?
 * Each check runs a short shell command (captured, not in a terminal) and, when it fails,
 * offers a fix that runs in a terminal tab.
 */
import { shellApi } from "../../core/ipc";
import { parseDrone, parseMission } from "../../core/drone";
import { fsApi, joinPath } from "../../core/ipc";

export type CheckState = "run" | "ok" | "warn" | "fail";
export interface Check {
  id: string;
  label: string;
  state: CheckState;
  detail: string;
  fix?: { label: string; cmd: string; title: string };
}

const VENV = "$HOME/Hangar/venv/bin/python";

type Def = {
  id: string;
  label: string;
  run: (ws: string) => Promise<Omit<Check, "id" | "label">>;
};

const cap = async (cmd: string, ws: string | null, ms = 15000) => {
  const r = await shellApi.capture(cmd, ws, ms);
  return { ok: r.code === 0 && !r.timed_out, out: (r.stdout + r.stderr).trim(), r };
};
const firstLine = (s: string) => s.split("\n").find((l) => l.trim()) ?? "";

const DEFS: Def[] = [
  {
    id: "venv",
    label: "Python venv (~/Hangar/venv)",
    run: async (ws) => {
      const c = await cap(`"${VENV}" -V`, ws);
      return c.ok
        ? { state: "ok", detail: firstLine(c.out) }
        : {
            state: "fail",
            detail: "Not found — SITL runs and code intelligence need it.",
            fix: {
              label: "Create",
              title: "venv",
              cmd: `python3 -m venv ~/Hangar/venv && ~/Hangar/venv/bin/pip install pymavlink pyyaml jedi pyflakes empy==3.3.4 pexpect future setuptools`,
            },
          };
    },
  },
  {
    id: "pydeps",
    label: "pymavlink + PyYAML",
    run: async (ws) => {
      const c = await cap(`"${VENV}" -c "import pymavlink, yaml; from pymavlink import mavutil; print('pymavlink', getattr(pymavlink,'__version__','ok'))"`, ws);
      return c.ok
        ? { state: "ok", detail: firstLine(c.out) }
        : { state: "fail", detail: firstLine(c.out) || "import failed", fix: { label: "Install", title: "pip", cmd: `~/Hangar/venv/bin/pip install -U pymavlink pyyaml` } };
    },
  },
  {
    id: "assist",
    label: "Python language service (jedi, pyflakes)",
    run: async (ws) => {
      const c = await cap(`"${VENV}" -c "import jedi, pyflakes; print('jedi', jedi.__version__)"`, ws);
      return c.ok
        ? { state: "ok", detail: firstLine(c.out) }
        : { state: "warn", detail: "Missing: no completion / lint in the editor.", fix: { label: "Install", title: "pip", cmd: `~/Hangar/venv/bin/pip install jedi pyflakes` } };
    },
  },
  {
    id: "sitl",
    label: "ArduCopter SITL",
    run: async (ws) => {
      const c = await cap(`B="$HOME/Hangar/ardupilot/build/sitl/bin/arducopter"; [ -x "$B" ] && (git -C ~/Hangar/ardupilot describe --tags --match 'Copter-*' 2>/dev/null || echo built)`, ws);
      return c.ok
        ? { state: "ok", detail: firstLine(c.out) }
        : {
            state: "warn",
            detail: "Not built — the 3D preview still works, but Start SITL will not.",
            fix: {
              label: "Build",
              title: "build SITL",
              cmd: `[ -d ~/Hangar/ardupilot ] || git clone --depth 1 --branch Copter-4.7.3 --recurse-submodules --shallow-submodules https://github.com/ArduPilot/ardupilot.git ~/Hangar/ardupilot; cd ~/Hangar/ardupilot && source ~/Hangar/venv/bin/activate && ./waf configure --board sitl && ./waf copter`,
            },
          };
    },
  },
  {
    id: "claude",
    label: "Claude Code CLI",
    run: async (ws) => {
      const c = await cap(`command -v claude >/dev/null && claude --version`, ws, 20000);
      return c.ok
        ? { state: "ok", detail: firstLine(c.out) }
        : { state: "warn", detail: "`claude` is not on PATH.", fix: { label: "Install", title: "install claude", cmd: `curl -fsSL https://claude.ai/install.sh | bash` } };
    },
  },
  {
    id: "ssh",
    label: "ssh + rsync (deploy to the Pi)",
    run: async (ws) => {
      const c = await cap(`command -v ssh && command -v rsync && (find ~/.ssh -maxdepth 1 -name 'id_*.pub' 2>/dev/null | head -1 | grep . || echo "no SSH key yet")`, ws);
      if (!c.ok) return { state: "fail", detail: "ssh or rsync missing." };
      const noKey = c.out.includes("no SSH key");
      return noKey
        ? { state: "warn", detail: "No SSH key — the Pi will ask for a password every time.", fix: { label: "Create key", title: "ssh-keygen", cmd: `mkdir -p ~/.ssh && ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519` } }
        : { state: "ok", detail: firstLine(c.out.split("\n").slice(-1).join("")) };
    },
  },
  {
    id: "yaml",
    label: "drone.yaml / mission.yaml",
    run: async (ws) => {
      const out: string[] = [];
      let bad = false;
      for (const [f, parse] of [["drone.yaml", parseDrone], ["mission.yaml", parseMission]] as const) {
        const p = joinPath(ws, f);
        if (!(await fsApi.exists(p))) {
          out.push(`${f}: missing`);
          bad = true;
          continue;
        }
        const r = (parse as (s: string) => { ok: boolean; error?: string })(await fsApi.read(p));
        if (!r.ok) {
          bad = true;
          out.push(`${f}: ${r.error}`);
        } else out.push(`${f} ✓`);
      }
      return { state: bad ? "fail" : "ok", detail: out.join(" · ") };
    },
  },
  {
    id: "compile",
    label: "Mission code compiles",
    run: async (ws) => {
      const c = await cap(
        `PY="${VENV}"; [ -x "$PY" ] || PY=python3; "$PY" -m py_compile mission/*.py hangar_hal/*.py && ("$PY" -m pyflakes mission hangar_hal 2>/dev/null | head -5; echo "compiled")`,
        ws,
      );
      if (!c.ok) return { state: "fail", detail: c.out.split("\n").slice(-3).join(" ") };
      const lint = c.out.split("\n").filter((l) => l && l !== "compiled");
      return lint.length ? { state: "warn", detail: `pyflakes: ${lint[0]}${lint.length > 1 ? ` (+${lint.length - 1})` : ""}` } : { state: "ok", detail: "mission/ and hangar_hal/ — no syntax errors, pyflakes clean" };
    },
  },
  {
    id: "tests",
    label: "Offline flight tests",
    run: async (ws) => {
      const has = await fsApi.exists(joinPath(ws, "tests/sim_flight.py"));
      return has
        ? { state: "ok", detail: "tests/sim_flight.py present — run before every flight.", fix: { label: "Run", title: "flight tests", cmd: `PY="${VENV}"; [ -x "$PY" ] || PY=python3; "$PY" -m tests.sim_flight` } }
        : { state: "warn", detail: "No tests/sim_flight.py in this project." };
    },
  },
];

export const CHECKS = DEFS.map((d) => ({ id: d.id, label: d.label }));

/** Run every check in parallel; `onUpdate` gets each result as it arrives. */
export async function runDoctor(ws: string, onUpdate: (c: Check) => void) {
  await Promise.all(
    DEFS.map(async (d) => {
      onUpdate({ id: d.id, label: d.label, state: "run", detail: "" });
      try {
        onUpdate({ id: d.id, label: d.label, ...(await d.run(ws)) });
      } catch (e) {
        onUpdate({ id: d.id, label: d.label, state: "fail", detail: String(e) });
      }
    }),
  );
}
