import { useState } from "react";

/** Drag handle between panes. `onDrag` receives the pointer delta in pixels. */
export function Splitter({ dir, onDrag }: { dir: "v" | "h"; onDrag: (delta: number) => void }) {
  const [drag, setDrag] = useState(false);
  return (
    <div
      className={`split-${dir}${drag ? " drag" : ""}`}
      onPointerDown={(e) => {
        e.preventDefault();
        setDrag(true);
        let last = dir === "v" ? e.clientX : e.clientY;
        document.body.style.cursor = dir === "v" ? "col-resize" : "row-resize";
        const move = (ev: PointerEvent) => {
          const cur = dir === "v" ? ev.clientX : ev.clientY;
          onDrag(cur - last);
          last = cur;
        };
        const up = () => {
          setDrag(false);
          document.body.style.cursor = "";
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      }}
    />
  );
}
