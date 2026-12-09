import { useSyncExternalStore } from "react";
import type { CadPart, LiveState, Telemetry } from "../features/viewport/DroneScene";

/** Tiny external store, so 10 Hz telemetry only re-renders the widgets that show it. */
export function createStore<T>(initial: T) {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      value = next;
      subs.forEach((f) => f());
    },
    subscribe(f: () => void) {
      subs.add(f);
      return () => {
        subs.delete(f);
      };
    },
  };
}

export type Store<T> = ReturnType<typeof createStore<T>>;

export function useStore<T>(s: Store<T>) {
  return useSyncExternalStore(s.subscribe, s.get);
}

export const telemetryStore = createStore<Telemetry | null>(null);
export const cadStore = createStore<{ file: string; parts: CadPart[] } | null>(null);

/** Latest MAVLink state while a flight controller / SITL is streaming, else null. */
export const liveStore = createStore<(LiveState & { flow_quality: number | null; ekf_flags: number }) | null>(null);
/** STATUSTEXT messages from the flight controller, newest last. */
export const fcLogStore = createStore<{ t: number; text: string }[]>([]);
