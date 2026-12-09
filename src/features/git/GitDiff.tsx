import { useEffect, useRef, useState } from "react";
import { DiffEditor, type MonacoDiffEditor } from "@monaco-editor/react";
import { languageFor } from "../editor/monaco"; // also registers the "hangar" theme + local Monaco loader
import { fsApi } from "../../core/ipc";
import * as g from "./git";
import { IconArrowDown, IconArrowUp, IconCloseX, IconDiff } from "./icons";
import "./git.css";

export type GitDiffProps = {
  workspace: string;
  /** Absolute path (as GitPanel passes it) or a path relative to the repository root. */
  path: string;
  /** true: HEAD → index (what will be committed); false: index → working tree. */
  staged: boolean;
  onClose: () => void;
};

type Sides = { original: string; modified: string; rel: string; origRel?: string } | { error: string };

const LAYOUT_KEY = "hangar.git.diffInline";

/** Full-screen diff of one file: HEAD vs index (staged) or index vs working tree. Esc closes. */
export function GitDiff({ workspace, path, staged, onClose }: GitDiffProps) {
  const [sides, setSides] = useState<Sides | null>(null);
  const [inline, setInline] = useState(() => localStorage.getItem(LAYOUT_KEY) === "1");
  const [changes, setChanges] = useState<number | null>(null);
  const edRef = useRef<MonacoDiffEditor | null>(null);

  useEffect(() => {
    let alive = true;
    setSides(null);
    (async (): Promise<Sides> => {
      const repo = await g.findRepo(workspace);
      if (!repo) return { error: "Not a git repository." };
      const rel = path.startsWith(repo.root + "/") ? path.slice(repo.root.length + 1) : path.replace(/^\/+/, "");
      if (staged) {
        // A staged rename compares against the old name in HEAD.
        const st = await g.status(repo.root).catch(() => null);
        const origRel = st?.staged.find((f) => f.path === rel)?.orig;
        const [o, m] = await Promise.all([g.showFile(repo, "HEAD", origRel ?? rel), g.showFile(repo, "", rel)]);
        return { original: o ?? "", modified: m ?? "", rel, origRel };
      }
      const absPath = `${repo.root}/${rel}`;
      const [o, m] = await Promise.all([
        g.showFile(repo, "", rel),
        fsApi.exists(absPath).then((e) => (e ? fsApi.read(absPath) : ""), () => null),
      ]);
      if (m === null) return { error: "Cannot show this file (binary or unreadable)." };
      return { original: o ?? "", modified: m, rel };
    })()
      .then((s) => {
        if ("original" in s && (s.original.includes("\0") || s.modified.includes("\0"))) s = { error: "Binary file — no text diff." };
        if (alive) setSides(s);
      })
      .catch((e) => alive && setSides({ error: g.explain(e) }));
    return () => {
      alive = false;
    };
  }, [workspace, path, staged]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const toggle = (v: boolean) => {
    setInline(v);
    localStorage.setItem(LAYOUT_KEY, v ? "1" : "0");
  };

  const ok = sides && "original" in sides ? sides : null;
  const rel = ok?.rel ?? path;

  return (
    <div className="gd">
      <div className="gd-head">
        <span className="gd-brand">
          <IconDiff size={15} /> DIFF
        </span>
        <span className="gd-path" title={rel}>
          {ok?.origRel ? `${ok.origRel} → ` : ""}
          {rel}
        </span>
        <span className="gd-sub">{staged ? "HEAD ↔ staged" : "staged ↔ working tree"}</span>
        {changes !== null && <span className="gd-sub">{changes === 0 ? "no changes" : `${changes} change${changes === 1 ? "" : "s"}`}</span>}
        <span className="grow" />
        <button className="gd-btn" title="Previous change" onClick={() => edRef.current?.goToDiff("previous")} disabled={!ok}>
          <IconArrowUp size={14} />
        </button>
        <button className="gd-btn" title="Next change" onClick={() => edRef.current?.goToDiff("next")} disabled={!ok}>
          <IconArrowDown size={14} />
        </button>
        <div className="gd-seg">
          <button className={!inline ? "on" : ""} onClick={() => toggle(false)}>
            Side by side
          </button>
          <button className={inline ? "on" : ""} onClick={() => toggle(true)}>
            Inline
          </button>
        </div>
        <button className="gd-btn" title="Close (Esc)" onClick={onClose}>
          <IconCloseX size={15} />
        </button>
      </div>
      <div className="gd-body">
        {!sides && <div className="gd-msg">Loading diff…</div>}
        {sides && "error" in sides && <div className="gd-msg">{sides.error}</div>}
        {ok && (
          <DiffEditor
            original={ok.original}
            modified={ok.modified}
            language={languageFor(rel)}
            originalModelPath={`git-diff://original/${staged ? "head" : "index"}/${ok.origRel ?? rel}`}
            modifiedModelPath={`git-diff://modified/${staged ? "index" : "worktree"}/${rel}`}
            theme="hangar"
            onMount={(ed) => {
              edRef.current = ed;
              ed.onDidUpdateDiff(() => setChanges(ed.getLineChanges()?.length ?? 0));
              ed.getModifiedEditor().focus();
            }}
            options={{
              readOnly: true,
              originalEditable: false,
              renderSideBySide: !inline,
              useInlineViewWhenSpaceIsLimited: true,
              fontFamily: 'Menlo, "SF Mono", Monaco, "JetBrains Mono", monospace',
              fontSize: 12,
              lineHeight: 18,
              minimap: { enabled: false },
              scrollBeyondLastLine: false,
              automaticLayout: true,
              ignoreTrimWhitespace: false,
              renderOverviewRuler: true,
              padding: { top: 8 },
              stickyScroll: { enabled: false },
              hideUnchangedRegions: { enabled: false },
            }}
          />
        )}
      </div>
    </div>
  );
}

export default GitDiff;
