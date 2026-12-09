/**
 * Code intelligence for drone code.
 *
 * Python: completions, hover docs, signature help, go-to-definition, references, outline and
 * live diagnostics come from a jedi + pyflakes process run by the Rust side in the Hangar venv,
 * so pymavlink, numpy, hangar_hal and the project's own modules are all understood.
 * On top of that: MAVLink message names / flight modes inside strings and drone snippets.
 *
 * YAML: key / value completions and live error markers for drone.yaml and mission.yaml.
 */
import { load as loadYaml } from "js-yaml";
import { invoke } from "@tauri-apps/api/core";
import { monaco, languageFor } from "./monaco";
import { fsApi } from "../../core/ipc";
import { createStore } from "../../core/store";

type M = typeof monaco;
let root: string | null = null;
let openHandler: ((path: string, line: number, column: number) => void) | null = null;

export const setPyRoot = (r: string | null) => (root = r);
export const setOpenHandler = (fn: typeof openHandler) => (openHandler = fn);

export type PyStatus = { ready: boolean; error?: string; python?: string };
export const pyStatusStore = createStore<PyStatus>({ ready: false });
export const problemsStore = createStore<{ errors: number; warnings: number }>({ errors: 0, warnings: 0 });

async function py<T>(req: Record<string, unknown>): Promise<T | null> {
  try {
    const raw = await invoke<string>("py_request", { json: JSON.stringify(req) });
    const res = JSON.parse(raw);
    if (!res.ok) {
      if (String(res.error).includes("jedi is not installed")) pyStatusStore.set({ ready: false, error: res.error });
      return null;
    }
    return res.result as T;
  } catch (e) {
    pyStatusStore.set({ ready: false, error: String(e) });
    return null;
  }
}

const pathOf = (model: monaco.editor.ITextModel) => model.uri.path;
const base = (model: monaco.editor.ITextModel, pos: monaco.Position) => ({
  source: model.getValue(),
  path: pathOf(model),
  root,
  line: pos.lineNumber,
  column: pos.column - 1,
});

// ------------------------------------------------------------------ MAVLink vocabulary

type MavVocab = { messages: Record<string, { id: number; fields: string[] }>; modes: Record<string, string[]> };
let vocab: MavVocab | null = null;
let vocabLoading: Promise<void> | null = null;
const loadVocab = () =>
  (vocabLoading ??= py<MavVocab>({ op: "mavlink" }).then((v) => {
    vocab = v;
  }));

// ------------------------------------------------------------------ snippets

const SNIPPETS: { label: string; detail: string; body: string; doc: string }[] = [
  {
    label: "hal-mission",
    detail: "Mission skeleton (hangar_hal)",
    doc: "Connect, preflight, arm, take off, run a control loop at a fixed rate, land — always lands on error.",
    body: [
      "import time",
      "",
      "from hangar_hal import connect",
      "",
      "LOOP_HZ = ${1:10}",
      "",
      "",
      "def main():",
      "    drone = connect()",
      "    print(drone.describe())",
      "    drone.preflight_checks(min_battery_v=${2:13.2})",
      "    drone.set_mode(\"GUIDED\")",
      "    drone.arm()",
      "    drone.takeoff(${3:1.5})",
      "    try:",
      "        while True:",
      "            t0 = time.time()",
      "            drone.update_state()",
      "            ranges = drone.read_ranges()",
      "            $0",
      "            drone.log(ranges=ranges)",
      "            time.sleep(max(0.0, 1 / LOOP_HZ - (time.time() - t0)))",
      "    finally:",
      "        drone.land()",
      "        drone.close()",
      "",
      "",
      'if __name__ == "__main__":',
      "    main()",
    ].join("\n"),
  },
  {
    label: "control-loop",
    detail: "Fixed-rate control loop",
    doc: "Runs the body at LOOP_HZ without drifting.",
    body: [
      "period = 1 / ${1:LOOP_HZ}",
      "next_t = time.monotonic()",
      "while ${2:True}:",
      "    $0",
      "    next_t += period",
      "    time.sleep(max(0.0, next_t - time.monotonic()))",
    ].join("\n"),
  },
  {
    label: "velocity-body",
    detail: "Send body-frame velocity (forward/right/down)",
    doc: "Rotates a body-frame velocity into NED with the current yaw and sends it.",
    body: [
      "c, s = math.cos(drone.state.yaw), math.sin(drone.state.yaw)",
      "vf, vr = ${1:0.5}, ${2:0.0}  # m/s forward, right",
      "drone.send_velocity(vf * c - vr * s, vf * s + vr * c, ${3:0.0})",
    ].join("\n"),
  },
  {
    label: "obstacle-hold",
    detail: "Hold if any range sensor is too close",
    doc: "inf = clear, None = no data (treated as blocked).",
    body: [
      "blocked = [sid for sid, d in drone.read_ranges().items() if d is None or d < ${1:SAFETY_M}]",
      "if blocked:",
      "    drone.send_velocity(0, 0, 0)",
      "    ${0:continue}",
    ].join("\n"),
  },
  {
    label: "mav-connect",
    detail: "pymavlink connection",
    doc: "Open a MAVLink link and wait for the autopilot heartbeat.",
    body: [
      "from pymavlink import mavutil",
      "",
      'master = mavutil.mavlink_connection("${1:tcp:127.0.0.1:5760}"${2:, baud=921600})',
      "master.wait_heartbeat(timeout=${3:15})",
      'print(f"heartbeat from system {master.target_system} component {master.target_component}")',
    ].join("\n"),
  },
  {
    label: "mav-recv",
    detail: "Wait for a MAVLink message",
    doc: "Blocking receive of one message type with timeout.",
    body: [
      'msg = ${1:master}.recv_match(type="${2:ATTITUDE}", blocking=True, timeout=${3:1.0})',
      "if msg is not None:",
      "    $0",
    ].join("\n"),
  },
  {
    label: "mav-command",
    detail: "COMMAND_LONG + wait for ACK",
    doc: "Sends a MAV_CMD and checks the COMMAND_ACK result.",
    body: [
      "${1:master}.mav.command_long_send(",
      "    $1.target_system, $1.target_component,",
      "    mavutil.mavlink.${2:MAV_CMD_COMPONENT_ARM_DISARM}, 0,",
      "    ${3:1}, 0, 0, 0, 0, 0, 0,",
      ")",
      'ack = $1.recv_match(type="COMMAND_ACK", blocking=True, timeout=3)',
      "if ack is None or ack.result != mavutil.mavlink.MAV_RESULT_ACCEPTED:",
      '    raise RuntimeError(f"command rejected: {ack}")',
    ].join("\n"),
  },
  {
    label: "mav-set-mode",
    detail: "Set flight mode by name",
    doc: "Uses the autopilot's mode mapping (GUIDED, LOITER, LAND, …).",
    body: ['${1:master}.set_mode("${2:GUIDED}")', "$0"].join("\n"),
  },
  {
    label: "mav-velocity-ned",
    detail: "SET_POSITION_TARGET_LOCAL_NED velocity",
    doc: "Velocity-only setpoint in the local NED frame (GUIDED mode). Resend at ≥2 Hz.",
    body: [
      "${1:master}.mav.set_position_target_local_ned_send(",
      "    0, $1.target_system, $1.target_component,",
      "    mavutil.mavlink.MAV_FRAME_LOCAL_NED,",
      "    0b0000111111000111,  # use velocity only",
      "    0, 0, 0,",
      "    ${2:vn}, ${3:ve}, ${4:vd},",
      "    0, 0, 0, 0, 0,",
      ")",
    ].join("\n"),
  },
  {
    label: "pid",
    detail: "PID controller class",
    doc: "PID with output clamp and anti-windup.",
    body: [
      "class PID:",
      "    def __init__(self, kp, ki=0.0, kd=0.0, limit=${1:1.0}):",
      "        self.kp, self.ki, self.kd, self.limit = kp, ki, kd, limit",
      "        self.i = 0.0",
      "        self.prev = None",
      "",
      "    def __call__(self, error, dt):",
      "        d = 0.0 if self.prev is None else (error - self.prev) / dt",
      "        self.prev = error",
      "        self.i = max(-self.limit, min(self.limit, self.i + error * dt * self.ki))",
      "        out = self.kp * error + self.i + self.kd * d",
      "        return max(-self.limit, min(self.limit, out))",
    ].join("\n"),
  },
];

// ------------------------------------------------------------------ YAML schema (drone.yaml / mission.yaml)

const DRONE_KEYS: Record<string, string> = {
  name: "Display name of the drone",
  frame: "Frame: type (quad-x, quad-plus, hexa-x, octa-x), wheelbase_mm, body_mm [w, l, h]",
  mass_g: "All-up weight in grams",
  propeller_in: "Propeller diameter in inches",
  battery: "{ cells, capacity_mah }",
  motors: "List of { id, pos_mm: [x, y, z], spin: cw | ccw } in ArduPilot motor order",
  sensors: "List of { id, type, pos_mm, dir, fov_deg, range_m, bus }",
  model: "CAD model shown instead of the generated frame (STL, OBJ, GLB, GLTF)",
  type: "Frame type or sensor part number",
  wheelbase_mm: "Motor-to-motor diagonal distance in mm",
  body_mm: "Body box [width, length, height] in mm",
  cells: "Battery cell count (S)",
  capacity_mah: "Battery capacity in mAh",
  id: "Unique id (motors: ArduPilot motor number)",
  pos_mm: "Position [x right, y forward, z up] in mm from the frame centre",
  spin: "Rotation direction: cw or ccw",
  dir: "Direction the sensor looks [x, y, z] (normalised automatically)",
  fov_deg: "Field of view in degrees",
  range_m: "Maximum range in metres",
  bus: "Wiring: gpio:<trig>/<echo> · mux:<TCA9548A ch> · fc:<port> · i2c:<addr> · csi:<n>",
  cog_offset_mm: "Centre of gravity [x right, y forward] in mm from the frame centre (simulator: take-off tilt / drift)",
};
const MISSION_KEYS: Record<string, string> = {
  area_m: "Size of the mission map (area × area metres, drone at the centre)",
  altitude_m: "Flight altitude in metres (0.3 – 20)",
  target_m: "Target [x right, y forward] in metres from the take-off point",
  cruise_speed_ms: "Cruise speed in m/s",
  safety_limit_m: "Hold position if any range sensor reads closer than this",
  hold_timeout_s: "Land if an obstacle blocks the way longer than this",
  brake_time_s: "Speed near obstacles ≤ (free distance − safety) / brake_time",
  obstacles: "Preview / simulator obstacles: { pos_m: [x, y], size_m: [w, l, h], shape: box | cylinder }",
  shape: "box (default) or cylinder (size_m: [diameter, diameter, height]) — poles, trees",
  pos_m: "Obstacle centre [x, y] in metres",
  size_m: "Obstacle size [width, length, height] in metres",
  type: "Obstacle class for the simulated detector: wall, building, container, crate, bench, barrier, fence, pole, tree, pillar, kiosk, shed",
  mat: "Surface material: concrete, brick, wood, metal, glass, foliage, plastic (sonar / ToF reflectivity)",
  openings: "Doors and windows of a wall: [{ kind: door | window, at_m, width_m, sill_m, height_m, open, wind_ms }]",
  kind: "door or window",
  at_m: "Opening centre along the wall, metres from the wall centre (+ = east / north)",
  width_m: "Opening width in metres",
  sill_m: "Bottom of the opening above the ground (doors: 0)",
  height_m: "Opening height in metres",
  open: "true = a real gap; false = closed door (wood) / glass pane (sonar sees it, ToF and depth models do not)",
  wind_ms: "Draught through an open opening in m/s; the sign picks the side it blows toward",
  floor: "Floor patches for optical flow: [{ pos_m: [x, y], size_m: [w, l], texture: 0..1 }] (0 = uniform, flow slips)",
  texture: "0 = uniform / polished (optical flow slips) … 1 = strong texture",
};
const SENSOR_TYPES: Record<string, string> = {
  "hc-sr04": "Ultrasonic 2 cm – 4 m, 15°, GPIO trigger/echo",
  "jsn-sr04t": "Waterproof ultrasonic 25 cm – 4.5 m",
  "maxbotix-i2cxl": "Ultrasonic I²C, up to 7.6 m",
  vl53l0x: "ToF laser 2 m, 25°, I²C 0x29",
  vl53l1x: "ToF laser 4 m, 27°, I²C 0x29",
  "tfmini-plus": "LiDAR 0.1 – 12 m, UART/I²C",
  "tf-luna": "LiDAR 0.2 – 8 m, UART/I²C",
  "lightware-lw20": "LiDAR 100 m, I²C/serial",
  "mtf-02p": "Optical flow + 2.5 m ToF (MAVLink/MSP)",
  "matek-3901-l0x": "Optical flow PMW3901 + VL53L0X",
  "pmw3901": "Optical flow sensor (SPI)",
  "camera-module-3": "Raspberry Pi Camera Module 3, 75°",
  "camera-module-3-wide": "Raspberry Pi Camera Module 3 Wide, 120°",
  "bno085": "9-DoF IMU (I²C/SPI)",
};
const FRAME_TYPES = ["quad-x", "quad-plus", "hexa-x", "hexa-plus", "octa-x", "y6", "tri"];

function yamlCompletions(model: monaco.editor.ITextModel, pos: monaco.Position, m: M): monaco.languages.CompletionItem[] {
  const file = pathOf(model).split("/").pop();
  const keys = file === "drone.yaml" ? DRONE_KEYS : file === "mission.yaml" ? MISSION_KEYS : null;
  if (!keys) return [];
  const before = model.getLineContent(pos.lineNumber).slice(0, pos.column - 1);
  const word = model.getWordUntilPosition(pos);
  const range = new m.Range(pos.lineNumber, word.startColumn, pos.lineNumber, word.endColumn);
  const K = m.languages.CompletionItemKind;
  const valueOf = before.match(/(\w+):\s*[\w-]*$/)?.[1];
  if (valueOf === "type" && file === "drone.yaml") {
    const isFrame = /^\s{2}type:/.test(before) && !before.includes("{");
    const items = isFrame
      ? FRAME_TYPES.map((t) => ({ label: t, detail: "frame type" }))
      : Object.entries(SENSOR_TYPES).map(([t, d]) => ({ label: t, detail: d }));
    return items.map((i) => ({ ...i, kind: K.EnumMember, insertText: i.label, range }));
  }
  if (valueOf === "spin") return ["cw", "ccw"].map((s) => ({ label: s, kind: K.EnumMember, insertText: s, range }));
  if (/:\s*\S*$/.test(before) && !/[{,]\s*\w*$/.test(before)) return [];
  return Object.entries(keys).map(([k, d]) => ({
    label: k,
    kind: K.Property,
    detail: d,
    insertText: `${k}: `,
    range,
    command: { id: "editor.action.triggerSuggest", title: "" },
  }));
}

function yamlHover(model: monaco.editor.ITextModel, pos: monaco.Position): monaco.languages.Hover | null {
  const file = pathOf(model).split("/").pop();
  const keys = file === "drone.yaml" ? DRONE_KEYS : file === "mission.yaml" ? MISSION_KEYS : null;
  const w = model.getWordAtPosition(pos);
  if (!keys || !w) return null;
  const text = keys[w.word] ?? SENSOR_TYPES[w.word];
  return text ? { contents: [{ value: `**${w.word}** — ${text}` }] } : null;
}

// ------------------------------------------------------------------ diagnostics

const OWNER = "hangar";
const timers = new Map<string, ReturnType<typeof setTimeout>>();

async function lintPython(model: monaco.editor.ITextModel) {
  type D = { line: number; col: number; endLine?: number; endCol?: number; severity: string; code: string; message: string; unnecessary?: boolean };
  const version = model.getVersionId();
  const diags = await py<D[]>({ op: "diagnostics", source: model.getValue(), path: pathOf(model) });
  if (!diags || model.isDisposed() || model.getVersionId() !== version) return;
  monaco.editor.setModelMarkers(
    model,
    OWNER,
    diags.map((d) => {
      const line = Math.min(Math.max(1, d.line), model.getLineCount());
      const word = model.getWordAtPosition({ lineNumber: line, column: d.col + 1 });
      const startCol = word ? word.startColumn : d.col + 1;
      const endCol = d.endCol !== undefined && d.endLine === d.line ? d.endCol + 1 : word ? word.endColumn : model.getLineMaxColumn(line);
      return {
        startLineNumber: line,
        endLineNumber: d.endLine && d.endLine !== d.line ? d.endLine : line,
        startColumn: startCol,
        endColumn: Math.max(endCol, startCol + 1),
        message: d.message,
        code: d.code,
        source: d.code === "SyntaxError" ? "python" : "pyflakes",
        severity: d.severity === "error" ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
        tags: d.unnecessary ? [monaco.MarkerTag.Unnecessary] : [],
      };
    }),
  );
}

function lintYaml(model: monaco.editor.ITextModel) {
  try {
    loadYaml(model.getValue());
    monaco.editor.setModelMarkers(model, OWNER, []);
  } catch (e: any) {
    const line = (e?.mark?.line ?? 0) + 1;
    const col = (e?.mark?.column ?? 0) + 1;
    monaco.editor.setModelMarkers(model, OWNER, [
      {
        startLineNumber: line,
        endLineNumber: line,
        startColumn: col,
        endColumn: model.getLineMaxColumn(Math.min(line, model.getLineCount())),
        message: String(e?.reason ?? e?.message ?? e),
        source: "yaml",
        severity: monaco.MarkerSeverity.Error,
      },
    ]);
  }
}

function scheduleLint(model: monaco.editor.ITextModel) {
  const key = model.uri.toString();
  clearTimeout(timers.get(key));
  const lang = model.getLanguageId();
  if (lang !== "python" && lang !== "yaml") return;
  timers.set(
    key,
    setTimeout(() => (lang === "python" ? void lintPython(model) : lintYaml(model)), lang === "python" ? 350 : 200),
  );
}

// ------------------------------------------------------------------ registration

const KIND = (m: M, t: string) => {
  const K = m.languages.CompletionItemKind;
  return (
    ({ function: K.Function, class: K.Class, module: K.Module, instance: K.Variable, statement: K.Variable, keyword: K.Keyword, param: K.Variable, property: K.Property, path: K.File } as Record<string, number>)[t] ?? K.Text
  );
};

async function ensureModel(path: string) {
  const uri = monaco.Uri.parse(path);
  if (!monaco.editor.getModel(uri)) {
    try {
      monaco.editor.createModel(await fsApi.read(path), languageFor(path), uri);
    } catch {
      /* unreadable: peek will just be empty */
    }
  }
  return uri;
}

type Loc = { path: string; line: number; column: number };
const toLocations = async (locs: Loc[] | null) => {
  if (!locs) return [];
  const out: monaco.languages.Location[] = [];
  for (const l of locs) {
    const uri = await ensureModel(l.path);
    out.push({ uri, range: new monaco.Range(l.line, l.column + 1, l.line, l.column + 1) });
  }
  return out;
};

let registered = false;

export function registerLanguageFeatures() {
  if (registered) return;
  registered = true;
  const m = monaco;

  void py<{ python: string }>({ op: "ping" }).then((r) => {
    if (r) pyStatusStore.set({ ready: true, python: r.python });
  });

  // Cmd+click / F12 into another file opens it in a Hangar tab.
  m.editor.registerEditorOpener({
    openCodeEditor(_src, resource, sel) {
      const pos = sel && "startLineNumber" in sel ? { l: sel.startLineNumber, c: sel.startColumn } : sel && "lineNumber" in sel ? { l: sel.lineNumber, c: sel.column } : { l: 1, c: 1 };
      openHandler?.(resource.path, pos.l, pos.c);
      return true;
    },
  });

  m.languages.registerCompletionItemProvider("python", {
    triggerCharacters: [".", '"', "'"],
    async provideCompletionItems(model, pos, ctx) {
      const line = model.getLineContent(pos.lineNumber).slice(0, pos.column - 1);
      const word = model.getWordUntilPosition(pos);
      const range = new m.Range(pos.lineNumber, word.startColumn, pos.lineNumber, word.endColumn);
      const K = m.languages.CompletionItemKind;

      // Inside a string: MAVLink message names and flight modes.
      const strCtx = line.match(/(recv_match\s*\(.*type\s*=\s*\[?|set_mode\s*\(\s*|mode\s*==\s*|msg\.get_type\(\)\s*==\s*|["']type["']\s*:\s*)["']([A-Z0-9_]*)$/);
      if (strCtx) {
        await loadVocab();
        if (!vocab) return { suggestions: [] };
        if (/set_mode|mode\s*==/.test(strCtx[1])) {
          const modes = [...new Set([...(vocab.modes.copter ?? []), ...(vocab.modes.plane ?? [])])];
          return { suggestions: modes.map((md) => ({ label: md, kind: K.EnumMember, detail: "flight mode", insertText: md, range })) };
        }
        return {
          suggestions: Object.entries(vocab.messages).map(([name, info]) => ({
            label: name,
            kind: K.Struct,
            detail: `MAVLink #${info.id}`,
            documentation: { value: `**${name}** (id ${info.id})\n\nFields: \`${info.fields.join("`, `")}\`` },
            insertText: name,
            range,
          })),
        };
      }
      if (ctx.triggerKind === m.languages.CompletionTriggerKind.TriggerCharacter && ctx.triggerCharacter !== ".") return { suggestions: [] };
      if (/#/.test(line.replace(/(["']).*?\1/g, ""))) return { suggestions: [] };

      type C = { i: number; name: string; type: string; detail: string };
      const res = (await py<C[]>({ op: "complete", ...base(model, pos) })) ?? [];
      const suggestions: monaco.languages.CompletionItem[] = res.map((c, i) => ({
        label: { label: c.name, description: c.type === "module" ? "module" : undefined },
        kind: KIND(m, c.type),
        insertText: c.name,
        sortText: String(i).padStart(4, "0"),
        detail: c.detail,
        range,
        _i: c.i,
      })) as monaco.languages.CompletionItem[];
      const afterDot = /\.\s*\w*$/.test(line);
      if (!afterDot && /^\s*\w*$/.test(line)) {
        for (const s of SNIPPETS)
          suggestions.push({
            label: { label: s.label, description: "Hangar snippet" },
            kind: K.Snippet,
            detail: s.detail,
            documentation: { value: `${s.doc}\n\n\`\`\`python\n${s.body.replace(/\$\{\d+:([^}]*)\}/g, "$1").replace(/\$\d/g, "")}\n\`\`\`` },
            insertText: s.body,
            insertTextRules: m.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            sortText: "zz" + s.label,
            range,
          });
      }
      return { suggestions };
    },
    async resolveCompletionItem(item) {
      const i = (item as any)._i;
      if (i === undefined) return item;
      const r = await py<{ signature: string; doc: string }>({ op: "resolve", i });
      if (r) {
        item.detail = r.signature || item.detail;
        if (r.doc) item.documentation = { value: r.doc.replace(/\n/g, "  \n") };
      }
      return item;
    },
  });

  m.languages.registerHoverProvider("python", {
    async provideHover(model, pos) {
      const w = model.getWordAtPosition(pos);
      if (!w) return null;
      const r = await py<{ kind: string; signature: string; doc: string; module: string }>({ op: "hover", ...base(model, pos) });
      if (!r) return null;
      const contents: monaco.IMarkdownString[] = [{ value: "```python\n" + r.signature + "\n```" }];
      if (r.doc) contents.push({ value: r.doc.replace(/\n/g, "  \n") });
      if (r.module && r.module !== "__main__") contents.push({ value: `*${r.kind} · ${r.module}*` });
      return { range: new m.Range(pos.lineNumber, w.startColumn, pos.lineNumber, w.endColumn), contents };
    },
  });

  m.languages.registerSignatureHelpProvider("python", {
    signatureHelpTriggerCharacters: ["(", ","],
    signatureHelpRetriggerCharacters: [","],
    async provideSignatureHelp(model, pos) {
      type S = { label: string; params: string[]; index: number | null; doc: string };
      const sigs = await py<S[]>({ op: "signature", ...base(model, pos) });
      if (!sigs?.length) return null;
      return {
        value: {
          signatures: sigs.map((s) => ({
            label: s.label,
            documentation: s.doc ? { value: s.doc } : undefined,
            parameters: s.params.map((p) => ({ label: p })),
          })),
          activeSignature: 0,
          activeParameter: sigs[0].index ?? 0,
        },
        dispose() {},
      };
    },
  });

  m.languages.registerDefinitionProvider("python", {
    async provideDefinition(model, pos) {
      return toLocations(await py<Loc[]>({ op: "definition", ...base(model, pos) }));
    },
  });

  m.languages.registerReferenceProvider("python", {
    async provideReferences(model, pos) {
      return toLocations(await py<Loc[]>({ op: "references", ...base(model, pos) }));
    },
  });

  m.languages.registerDocumentSymbolProvider("python", {
    async provideDocumentSymbols(model) {
      type Sy = { name: string; type: string; line: number; column: number };
      const syms = (await py<Sy[]>({ op: "symbols", source: model.getValue(), path: pathOf(model), root })) ?? [];
      const SK = m.languages.SymbolKind;
      return syms.map((s) => {
        const r = new m.Range(s.line, 1, s.line, model.getLineMaxColumn(s.line));
        return {
          name: s.name,
          detail: "",
          kind: s.type === "class" ? SK.Class : s.type === "function" ? SK.Function : SK.Constant,
          range: r,
          selectionRange: new m.Range(s.line, s.column + 1, s.line, s.column + 1 + s.name.length),
          tags: [],
        };
      });
    },
  });

  m.languages.registerCompletionItemProvider("yaml", {
    provideCompletionItems: (model, pos) => ({ suggestions: yamlCompletions(model, pos, m) }),
  });
  m.languages.registerHoverProvider("yaml", { provideHover: (model, pos) => yamlHover(model, pos) });

  // Live diagnostics for every open Python / YAML buffer.
  const attach = (model: monaco.editor.ITextModel) => {
    scheduleLint(model);
    model.onDidChangeContent(() => scheduleLint(model));
    model.onWillDispose(() => clearTimeout(timers.get(model.uri.toString())));
  };
  m.editor.getModels().forEach(attach);
  m.editor.onDidCreateModel(attach);
  m.editor.onDidChangeMarkers(() => {
    let errors = 0;
    let warnings = 0;
    for (const mk of m.editor.getModelMarkers({ owner: OWNER })) {
      if (mk.severity === m.MarkerSeverity.Error) errors++;
      else if (mk.severity === m.MarkerSeverity.Warning) warnings++;
    }
    problemsStore.set({ errors, warnings });
  });
}
