import { useState } from "react";
import { IconDot, IconSpark } from "../../ui/Icons";

const QUICK: { title: string; text: (file: string | null) => string }[] = [
  {
    title: "Pre-flight GO / NO-GO",
    text: () => "/preflight",
  },
  {
    title: "Analyze my latest flight",
    text: () => "/analyze-log",
  },
  {
    title: "Explain this file",
    text: (f) => `Explain ${f ?? "mission/main.py"} step by step: what it does, how it talks to the hardware, and which safety rules it enforces.`,
  },
  {
    title: "Safety review of my changes",
    text: () => "Use the flight-safety-reviewer agent on the current code and give me the verdict and the fixes, most dangerous first.",
  },
  {
    title: "Review ArduPilot parameters",
    text: () =>
      "Use the ardupilot-expert agent to review sitl/hangar.parm for a GPS-less optical-flow quad (EKF3 sources, flow, rangefinder, failsafes, companion link) and list what should also be set on the real flight controller.",
  },
  {
    title: "Tune: arrive faster, same safety",
    text: () => "/tune arrive at the target faster without reducing the closest approach to obstacles",
  },
  {
    title: "Hardware bench test (props off)",
    text: () => "/bench",
  },
  {
    title: "Run offline + SITL tests",
    text: () => "Use the sim-tester agent: run the offline flight tests and report any regression with numbers.",
  },
];

export function ClaudePanel({
  running,
  activeFile,
  onOpen,
  onSend,
}: {
  running: boolean;
  activeFile: string | null;
  onOpen: () => void;
  onSend: (text: string) => void;
}) {
  const [text, setText] = useState("");
  const send = () => {
    if (!text.trim()) return;
    onSend(text.trim());
    setText("");
  };
  return (
    <>
      <div className="side-head">
        <IconSpark size={13} style={{ color: "var(--accent)" }} />
        <span>Claude Code</span>
        <span className="grow" />
        <span style={{ display: "flex", alignItems: "center", gap: 6, letterSpacing: 0, textTransform: "none", fontWeight: 500 }}>
          <IconDot color={running ? "var(--ok)" : "var(--text3)"} size={7} />
          {running ? "running" : "stopped"}
        </span>
      </div>
      <div className="side-scroll">
        <div className="note" style={{ paddingTop: 10 }}>
          Claude Code runs in the bottom panel inside this project, with your own Claude account. The first time, type{" "}
          <code>/login</code> there. <b>CLAUDE.md</b> tells it about your drone.
        </div>
        {!running && (
          <button className="btn primary block" onClick={onOpen}>
            <IconSpark size={14} /> Start Claude Code
          </button>
        )}

        <div className="section-title">Ask</div>
        <div className="ask">
          <textarea
            placeholder="Describe what the drone should do…   ⌘↵ to send"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                send();
              }
            }}
          />
          <button className="btn primary" onClick={send} disabled={!text.trim()}>
            Send to Claude
          </button>
        </div>

        <div className="section-title">Quick tasks</div>
        {QUICK.map((q) => (
          <button key={q.title} className="prompt" onClick={() => onSend(q.text(activeFile))}>
            <span className="pi">
              <IconSpark size={13} />
            </span>
            <span>
              <b>{q.title}</b>
              {q.text(activeFile)}
            </span>
          </button>
        ))}
      </div>
    </>
  );
}
