import { session } from "./session";

/**
 * Decides whether an animation loop should draw this frame.
 *
 * While a flight runs (or the user is interacting) every frame is drawn. When nothing moves
 * the loop only redraws after the session changes, plus a slow heartbeat so any other state
 * (React props, resized canvases) still shows up. This keeps an idle window near 0 % CPU/GPU.
 */
export class FrameGate {
  private ver = -1;
  private last = 0;

  constructor(private idleMs = 250) {}

  due(now: number, force = false) {
    const v = session.getVersion();
    const running = session.flying && !session.paused;
    if (force || running || v !== this.ver || now - this.last >= this.idleMs) {
      this.ver = v;
      this.last = now;
      return true;
    }
    return false;
  }
}
