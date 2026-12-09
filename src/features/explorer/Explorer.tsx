import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fsApi, joinPath, type Entry } from "../../core/ipc";
import { FileIcon, IconChevron, IconCollapse, IconPlus, IconReset } from "../../ui/Icons";

type Row = Entry & { depth: number; parent: string };

/**
 * File tree with VS Code keyboard navigation:
 * ↑/↓ move · → expand / go to first child · ← collapse / go to parent ·
 * Enter / Space open file or toggle folder · Home / End · type to jump by name.
 */
export function Explorer({
  root,
  activePath,
  dirty,
  onOpen,
}: {
  root: string;
  activePath: string | null;
  dirty: Set<string>;
  onOpen: (p: string, preview?: boolean) => void;
}) {
  const [children, setChildren] = useState<Record<string, Entry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set([root]));
  const [cursor, setCursor] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [creating, setCreating] = useState<null | "file" | "folder">(null);
  const [name, setName] = useState("");
  const treeRef = useRef<HTMLDivElement>(null);
  const typeahead = useRef({ text: "", t: 0 });

  const load = useCallback(async (dir: string) => {
    try {
      const items = await fsApi.list(dir);
      setChildren((c) => {
        const prev = c[dir];
        if (prev && prev.length === items.length && prev.every((e, i) => e.path === items[i].path)) return c;
        return { ...c, [dir]: items };
      });
    } catch {
      setChildren((c) => ({ ...c, [dir]: [] }));
    }
  }, []);

  // Reset when the workspace changes.
  useEffect(() => {
    setChildren({});
    setExpanded(new Set([root]));
    setCursor(null);
    void load(root);
  }, [root, load]);

  const refresh = useCallback(() => {
    for (const d of expanded) void load(d);
  }, [expanded, load]);

  // Pick up files created from the terminal or by Claude Code.
  useEffect(() => {
    const t = setInterval(() => !document.hidden && document.hasFocus() && refresh(), 2500);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(t);
      window.removeEventListener("focus", refresh);
    };
  }, [refresh]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    const walk = (dir: string, depth: number) => {
      for (const e of children[dir] ?? []) {
        out.push({ ...e, depth, parent: dir });
        if (e.is_dir && expanded.has(e.path)) walk(e.path, depth + 1);
      }
    };
    walk(root, 0);
    return out;
  }, [children, expanded, root]);

  const toggle = useCallback(
    (p: string, open?: boolean) => {
      setExpanded((s) => {
        const n = new Set(s);
        const willOpen = open ?? !n.has(p);
        if (willOpen) {
          n.add(p);
          void load(p);
        } else n.delete(p);
        return n;
      });
    },
    [load],
  );

  // Reveal the active editor file in the tree.
  useEffect(() => {
    if (!activePath || !activePath.startsWith(root + "/")) return;
    const parts = activePath.slice(root.length + 1).split("/");
    const dirs: string[] = [];
    for (let i = 1; i < parts.length; i++) dirs.push(joinPath(root, ...parts.slice(0, i)));
    if (dirs.some((d) => !expanded.has(d))) {
      setExpanded((s) => new Set([...s, ...dirs]));
      dirs.forEach((d) => void load(d));
    }
    setCursor(activePath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePath, root]);

  // Keep the cursor row visible.
  useEffect(() => {
    if (!cursor) return;
    const el = treeRef.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(cursor)}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [cursor, rows]);

  const activate = (r: Row, preview = false) => {
    if (r.is_dir) toggle(r.path);
    else onOpen(r.path, preview);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const idx = rows.findIndex((r) => r.path === cursor);
    const cur = idx >= 0 ? rows[idx] : null;
    const move = (i: number) => {
      const r = rows[Math.max(0, Math.min(rows.length - 1, i))];
      if (r) setCursor(r.path);
    };
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        move(idx < 0 ? 0 : idx + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        move(idx < 0 ? 0 : idx - 1);
        break;
      case "ArrowRight":
        e.preventDefault();
        if (!cur) move(0);
        else if (cur.is_dir && !expanded.has(cur.path)) toggle(cur.path, true);
        else if (cur.is_dir && rows[idx + 1]?.parent === cur.path) move(idx + 1);
        break;
      case "ArrowLeft":
        e.preventDefault();
        if (!cur) move(0);
        else if (cur.is_dir && expanded.has(cur.path)) toggle(cur.path, false);
        else if (cur.parent !== root) setCursor(cur.parent);
        break;
      case "Home":
        e.preventDefault();
        move(0);
        break;
      case "End":
        e.preventDefault();
        move(rows.length - 1);
        break;
      case "PageDown":
        e.preventDefault();
        move(idx + 15);
        break;
      case "PageUp":
        e.preventDefault();
        move(idx - 15);
        break;
      case "Enter":
      case " ":
        e.preventDefault();
        if (cur) activate(cur);
        break;
      default:
        if (e.key.length === 1 && /\S/.test(e.key)) {
          // Type-ahead: jump to the next row whose name starts with what was typed.
          const now = Date.now();
          const ta = typeahead.current;
          ta.text = now - ta.t > 700 ? e.key.toLowerCase() : ta.text + e.key.toLowerCase();
          ta.t = now;
          const order = [...rows.slice(idx + (ta.text.length === 1 ? 1 : 0)), ...rows];
          const hit = order.find((r) => r.name.toLowerCase().startsWith(ta.text));
          if (hit) setCursor(hit.path);
        }
    }
  };

  const createDir = () => {
    const cur = rows.find((r) => r.path === cursor);
    if (!cur) return root;
    return cur.is_dir ? cur.path : cur.parent;
  };

  const create = async () => {
    const rel = name.trim();
    const kind = creating;
    setCreating(null);
    setName("");
    if (!rel) return;
    const dir = createDir();
    const p = joinPath(dir, rel);
    if (kind === "folder") await fsApi.mkdir(p);
    else if (!(await fsApi.exists(p))) await fsApi.write(p, "");
    if (dir !== root) toggle(dir, true);
    await load(dir);
    setCursor(p);
    if (kind === "file") onOpen(p);
    treeRef.current?.focus();
  };

  return (
    <>
      <div className="side-head">
        <span>Explorer</span>
        <span className="grow" />
        <button className="icon-btn" title="New file" onClick={() => setCreating("file")}>
          <IconPlus size={14} />
        </button>
        <button className="icon-btn" title="New folder" onClick={() => setCreating("folder")}>
          <FileIcon name="x" dir />
        </button>
        <button className="icon-btn" title="Refresh" onClick={refresh}>
          <IconReset size={13} />
        </button>
        <button className="icon-btn" title="Collapse folders" onClick={() => setExpanded(new Set([root]))}>
          <IconCollapse size={14} />
        </button>
      </div>
      <div className="section-title">{root.split("/").pop()}</div>
      <div
        className={`side-scroll tree${focused ? " focus" : ""}`}
        ref={treeRef}
        tabIndex={0}
        onKeyDown={onKey}
        onFocus={() => {
          setFocused(true);
          if (!cursor && rows[0]) setCursor(rows[0].path);
        }}
        onBlur={() => setFocused(false)}
      >
        {creating && (
          <div className="tree-row" style={{ paddingLeft: 22 }}>
            <input
              autoFocus
              placeholder={creating === "file" ? "name.py  (or path/to/file.py)" : "folder name"}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") void create();
                if (e.key === "Escape") setCreating(null);
              }}
              onBlur={() => setCreating(null)}
              className="tree-input"
            />
          </div>
        )}
        {rows.map((r) => (
          <div
            key={r.path}
            data-path={r.path}
            className={`tree-row${r.path === activePath ? " on" : ""}${r.path === cursor ? " cursor" : ""}`}
            style={{ paddingLeft: 8 + r.depth * 12 }}
            onMouseDown={() => setCursor(r.path)}
            onClick={() => activate(r)}
          >
            <span className={`chev${expanded.has(r.path) ? " open" : ""}`}>{r.is_dir && <IconChevron size={11} />}</span>
            <FileIcon name={r.name} dir={r.is_dir} open={expanded.has(r.path)} />
            <span className="name">{r.name}</span>
            {dirty.has(r.path) && <span className="dirty" />}
          </div>
        ))}
      </div>
    </>
  );
}
