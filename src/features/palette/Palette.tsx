import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FileIcon } from "../../ui/Icons";

export type Command = { id: string; label: string; keys?: string; run: () => void };
export type PaletteMode = "files" | "commands" | "search";
type Hit = { path: string; line: number; text: string };

/** Subsequence fuzzy match; higher is better, null = no match. */
function fuzzy(query: string, text: string): { score: number; hits: number[] } | null {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  let ti = 0;
  let score = 0;
  let prev = -2;
  const hits: number[] = [];
  for (const ch of q) {
    if (ch === " ") continue;
    const i = t.indexOf(ch, ti);
    if (i < 0) return null;
    score += i === prev + 1 ? 6 : 1;
    if (i === 0 || "/_-. ".includes(t[i - 1])) score += 4;
    hits.push(i);
    prev = i;
    ti = i + 1;
  }
  return { score: score - t.length * 0.02, hits };
}

function Highlight({ text, hits }: { text: string; hits: number[] }) {
  if (!hits.length) return <>{text}</>;
  const set = new Set(hits);
  return (
    <>
      {[...text].map((c, i) => (set.has(i) ? <b key={i}>{c}</b> : <span key={i}>{c}</span>))}
    </>
  );
}

export function Palette({
  mode: initialMode,
  root,
  recentFiles,
  commands,
  onOpenFile,
  onClose,
}: {
  mode: PaletteMode;
  root: string;
  recentFiles: string[];
  commands: Command[];
  onOpenFile: (path: string, line?: number) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState(initialMode === "commands" ? ">" : "");
  const [mode] = useState(initialMode);
  const [files, setFiles] = useState<string[] | null>(null);
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [sel, setSel] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (mode === "files") void invoke<string[]>("list_files", { root }).then(setFiles, () => setFiles([]));
  }, [mode, root]);

  // Live search across files, debounced.
  useEffect(() => {
    if (mode !== "search") return;
    const q = query.trim();
    if (q.length < 2) {
      setHits(null);
      return;
    }
    setSearching(true);
    const t = setTimeout(() => {
      void invoke<Hit[]>("search_text", { root, query: q }).then(
        (h) => (setHits(h), setSearching(false)),
        () => (setHits([]), setSearching(false)),
      );
    }, 220);
    return () => clearTimeout(t);
  }, [mode, query, root]);

  const rel = (p: string) => (p.startsWith(root + "/") ? p.slice(root.length + 1) : p);
  const isCommands = mode === "commands" || query.startsWith(">");

  type Item = { key: string; label: string; hits: number[]; sub?: string; keys?: string; icon?: string; run: () => void };
  const items: Item[] = useMemo(() => {
    if (mode === "search") {
      return (hits ?? []).slice(0, 400).map((h) => ({
        key: `${h.path}:${h.line}`,
        label: h.text,
        hits: [],
        sub: `${rel(h.path)}:${h.line}`,
        icon: h.path,
        run: () => onOpenFile(h.path, h.line),
      }));
    }
    if (isCommands) {
      const q = query.replace(/^>\s*/, "");
      return commands
        .map((c) => ({ c, m: q ? fuzzy(q, c.label) : { score: 0, hits: [] } }))
        .filter((x) => x.m)
        .sort((a, b) => b.m!.score - a.m!.score)
        .map(({ c, m }) => ({ key: c.id, label: c.label, hits: m!.hits, keys: c.keys, run: c.run }));
    }
    const [qPath, qLine] = query.split(":");
    const line = qLine ? parseInt(qLine, 10) || undefined : undefined;
    if (!qPath.trim()) {
      const rec = recentFiles.filter((f) => f.startsWith(root));
      return rec.map((f) => ({ key: f, label: f.split("/").pop()!, hits: [], sub: rel(f), icon: f, run: () => onOpenFile(f, line) }));
    }
    const scored: { f: string; s: number; h: number[] }[] = [];
    for (const f of files ?? []) {
      const r = rel(f);
      const name = r.split("/").pop()!;
      const mName = fuzzy(qPath, name);
      const mPath = mName ? null : fuzzy(qPath, r);
      const m = mName ?? mPath;
      if (!m) continue;
      const offset = mName ? r.length - name.length : 0;
      scored.push({ f, s: m.score + (mName ? 20 : 0), h: m.hits.map((i) => i + offset) });
    }
    scored.sort((a, b) => b.s - a.s);
    return scored.slice(0, 200).map(({ f, h }) => {
      const r = rel(f);
      const name = r.split("/").pop()!;
      const nameStart = r.length - name.length;
      return {
        key: f,
        label: name,
        hits: h.filter((i) => i >= nameStart).map((i) => i - nameStart),
        sub: r.slice(0, Math.max(0, nameStart - 1)),
        icon: f,
        run: () => onOpenFile(f, line),
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, query, files, hits, commands, recentFiles, root, isCommands]);

  useEffect(() => setSel(0), [query]);
  useEffect(() => {
    listRef.current?.children[sel]?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const choose = (i: number) => {
    const it = items[i];
    if (!it) return;
    onClose();
    setTimeout(it.run, 0);
  };

  const placeholder =
    mode === "search" ? "Search in all files…" : isCommands ? "Type a command" : "Search files by name  ( :line to jump · > for commands )";

  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <input
          autoFocus
          spellCheck={false}
          value={query}
          placeholder={placeholder}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") onClose();
            else if (e.key === "ArrowDown") (e.preventDefault(), setSel((s) => Math.min(items.length - 1, s + 1)));
            else if (e.key === "ArrowUp") (e.preventDefault(), setSel((s) => Math.max(0, s - 1)));
            else if (e.key === "Enter") (e.preventDefault(), choose(sel));
          }}
        />
        <div className="palette-list" ref={listRef}>
          {items.map((it, i) => (
            <div key={it.key} className={`palette-item${i === sel ? " on" : ""}`} onMouseMove={() => setSel(i)} onClick={() => choose(i)}>
              {it.icon && <FileIcon name={it.icon} />}
              <span className={`pl${mode === "search" ? " mono" : ""}`}>
                <Highlight text={it.label} hits={it.hits} />
              </span>
              {it.sub && <span className="ps">{it.sub}</span>}
              {it.keys && <span className="pk">{it.keys}</span>}
            </div>
          ))}
          {items.length === 0 && (
            <div className="palette-empty">
              {mode === "search"
                ? searching
                  ? "Searching…"
                  : query.trim().length < 2
                    ? "Type at least 2 characters"
                    : "No results"
                : files === null && !isCommands
                  ? "Indexing files…"
                  : "No matching results"}
            </div>
          )}
          {mode === "search" && hits && hits.length > 0 && <div className="palette-foot">{hits.length >= 2000 ? "2000+ results" : `${hits.length} results`}</div>}
        </div>
      </div>
    </div>
  );
}
