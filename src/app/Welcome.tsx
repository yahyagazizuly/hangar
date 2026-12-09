import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { fsApi, joinPath } from "../core/ipc";
import { createQuadProject } from "../core/template";
import { IconDrone, IconFolder, IconPlus } from "../ui/Icons";

export function Welcome({ onOpen, recent }: { onOpen: (dir: string, isNew?: boolean) => void; recent: string[] }) {
  const [busy, setBusy] = useState(false);

  const openFolder = async () => {
    const dir = await open({ directory: true, title: "Open drone project" });
    if (typeof dir === "string") onOpen(dir);
  };
  const newProject = async () => {
    const parent = await open({ directory: true, title: "Where should the new drone project go?" });
    if (typeof parent !== "string") return;
    setBusy(true);
    const empty = (await fsApi.list(parent)).length === 0;
    let dir = empty ? parent : joinPath(parent, "drone-project");
    for (let i = 2; !empty && (await fsApi.exists(dir)); i++) dir = joinPath(parent, `drone-project-${i}`);
    await createQuadProject(dir);
    setBusy(false);
    onOpen(dir, true);
  };
  const example = async () => {
    setBusy(true);
    const dir = joinPath(await fsApi.home(), "Hangar", "ir5-quad");
    await createQuadProject(dir);
    setBusy(false);
    onOpen(dir, true);
  };

  return (
    <div className="welcome">
      <div className="welcome-inner">
        <img src="/hangar.svg" width={52} height={52} />
        <h1>
          Hangar<span>.</span>
        </h1>
        <p>An IDE for drones: write the flight code, see the drone and its sensors in 3D, preview the mission, and build it with Claude Code.</p>
        <div className="actions">
          <button className="wcard" onClick={example} disabled={busy}>
            <span className="wi">
              <IconDrone size={20} />
            </span>
            <span>
              <b>Open the IR-5 quad example</b>
              <small>5" quad · Raspberry Pi 5 + ArduPilot · optical flow · 9 range sensors</small>
            </span>
          </button>
          <button className="wcard" onClick={newProject} disabled={busy}>
            <span className="wi">
              <IconPlus size={20} />
            </span>
            <span>
              <b>New drone project…</b>
              <small>Start from the quadcopter template in a folder you choose</small>
            </span>
          </button>
          <button className="wcard" onClick={openFolder} disabled={busy}>
            <span className="wi">
              <IconFolder size={20} />
            </span>
            <span>
              <b>Open folder…</b>
              <small>Any folder with drone.yaml and mission.yaml</small>
            </span>
          </button>
        </div>
        {recent.length > 0 && (
          <div className="recent">
            <div className="section-title">Recent</div>
            {recent.map((r) => (
              <button key={r} onClick={() => onOpen(r)}>
                {r.replace(/^\/Users\/[^/]+/, "~")}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
