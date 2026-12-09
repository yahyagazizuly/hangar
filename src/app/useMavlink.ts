import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { mavApi } from "../core/ipc";
import { fcLogStore, liveStore } from "../core/store";

/** Receive MAVLink telemetry from the Rust side into the live stores. */
export function useMavlink(workspace: string | null) {
  useEffect(() => {
    if (!workspace) return;
    void mavApi.connect("tcpout:127.0.0.1:5762").catch(() => {});
    const uns = [
      listen<any>("mav-telemetry", (e) => {
        const t = e.payload;
        liveStore.set(t.connected && t.msgs > 0 ? t : null);
      }),
      listen<string>("mav-text", (e) => {
        const next = [...fcLogStore.get(), { t: Date.now(), text: e.payload }];
        fcLogStore.set(next.slice(-300));
      }),
    ];
    return () => {
      void mavApi.disconnect().catch(() => {});
      liveStore.set(null);
      uns.forEach((u) => void u.then((f) => f()));
    };
  }, [workspace]);
}
