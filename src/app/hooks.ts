import { useEffect, useState } from "react";

export const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

/** `value`, but only after it has stopped changing for `ms`. */
export function useDebounced<T>(value: T, ms: number) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}
