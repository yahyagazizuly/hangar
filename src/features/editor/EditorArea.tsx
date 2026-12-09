import { useEffect, useRef } from "react";
import Editor, { type OnMount } from "@monaco-editor/react";
import { languageFor, monaco } from "./monaco";
import { baseName } from "../../core/ipc";
import { FileIcon, IconClose, IconDot, IconPlay } from "../../ui/Icons";

export interface Doc {
  content: string;
  saved: string;
}

export function EditorArea({
  workspace,
  tabs,
  active,
  docs,
  liveStatus,
  reveal,
  onActivate,
  onClose,
  onChange,
  onSave,
  onRun,
}: {
  workspace: string;
  tabs: string[];
  active: string | null;
  docs: Record<string, Doc>;
  liveStatus: { ok: boolean; text: string } | null;
  reveal: { path: string; line: number; n: number } | null;
  onActivate: (p: string) => void;
  onClose: (p: string) => void;
  onChange: (p: string, v: string) => void;
  onSave: () => void;
  onRun: (path: string) => void;
}) {
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const saveRef = useRef(onSave);
  saveRef.current = onSave;

  const mount: OnMount = (ed) => {
    editorRef.current = ed;
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveRef.current());
  };

  useEffect(() => {
    const ed = editorRef.current;
    if (!ed || !reveal || reveal.path !== active) return;
    const t = setTimeout(() => {
      ed.revealLineInCenter(reveal.line);
      ed.setSelection(new monaco.Selection(reveal.line, 1, reveal.line, ed.getModel()?.getLineMaxColumn(reveal.line) ?? 1));
    }, 30);
    return () => clearTimeout(t);
  }, [reveal, active]);

  const doc = active ? docs[active] : undefined;
  const rel = active ? active.replace(workspace + "/", "") : "";

  return (
    <div className="editor-col">
      <div className="tabs">
        {tabs.map((p) => {
          const dirty = docs[p] && docs[p].content !== docs[p].saved;
          return (
            <div key={p} className={`tab${p === active ? " on" : ""}`} onMouseDown={() => onActivate(p)}>
              <FileIcon name={p} />
              {baseName(p)}
              <button
                className={`x${dirty ? "" : " clean"}`}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => onClose(p)}
              >
                {dirty && <span className="dot" />}
                <span className="xi">
                  <IconClose size={11} />
                </span>
              </button>
            </div>
          );
        })}
      </div>
      {active && doc !== undefined ? (
        <>
          <div className="crumbs">
            {rel.split("/").map((part, i, arr) =>
              i === arr.length - 1 ? <b key={i}>{part}</b> : <span key={i}>{part} ›</span>,
            )}
            <span className="spacer" />
            {liveStatus && (
              <span className={`live${liveStatus.ok ? "" : " err"}`}>
                <IconDot color={liveStatus.ok ? "var(--ok)" : "var(--err)"} size={6} />
                {liveStatus.text}
              </span>
            )}
            {active.endsWith(".py") && (
              <button className="run" title="Run this file in a terminal with the Hangar Python (F5)" onClick={() => onRun(active)}>
                <IconPlay size={10} /> Run
              </button>
            )}
          </div>
          <div className="editor-host">
            <Editor
              path={active}
              language={languageFor(active)}
              value={doc.content}
              theme="hangar"
              onMount={mount}
              onChange={(v) => onChange(active, v ?? "")}
              options={{
                fontFamily: 'Menlo, "SF Mono", Monaco, "JetBrains Mono", monospace',
                fontSize: 12,
                lineHeight: 18,
                fontLigatures: false,
                minimap: { enabled: true, renderCharacters: false, scale: 1, showSlider: "mouseover" },
                smoothScrolling: true,
                cursorBlinking: "smooth",
                cursorSmoothCaretAnimation: "on",
                renderLineHighlight: "all",
                scrollBeyondLastLine: false,
                padding: { top: 10 },
                bracketPairColorization: { enabled: true },
                guides: { bracketPairs: "active", indentation: true },
                automaticLayout: true,
                tabSize: 4,
                stickyScroll: { enabled: true },
                suggest: { showStatusBar: true, preview: true, showSnippets: true },
                quickSuggestions: { other: true, comments: false, strings: true },
                parameterHints: { enabled: true, cycle: true },
                hover: { delay: 350, sticky: true },
                inlayHints: { enabled: "on" },
                definitionLinkOpensInPeek: false,
                renderWhitespace: "selection",
                fixedOverflowWidgets: true,
              }}
            />
          </div>
        </>
      ) : (
        <div className="empty-editor">
          <div className="keys">
            <span>Save</span>
            <span>
              <kbd>⌘</kbd>
              <kbd>S</kbd>
            </span>
            <span>Quick open file</span>
            <span>
              <kbd>⌘</kbd>
              <kbd>P</kbd>
            </span>
            <span>Command palette</span>
            <span>
              <kbd>⌘</kbd>
              <kbd>⇧</kbd>
              <kbd>P</kbd>
            </span>
            <span>Search in files</span>
            <span>
              <kbd>⌘</kbd>
              <kbd>⇧</kbd>
              <kbd>F</kbd>
            </span>
            <span>Preview flight</span>
            <span>
              <kbd>⌘</kbd>
              <kbd>↵</kbd>
            </span>
            <span>Claude Code</span>
            <span>
              <kbd>⌘</kbd>
              <kbd>⇧</kbd>
              <kbd>C</kbd>
            </span>
            <span>New terminal</span>
            <span>
              <kbd>⌘</kbd>
              <kbd>T</kbd>
            </span>
            <span>Toggle sidebar · panel · viewport</span>
            <span>
              <kbd>⌘</kbd>
              <kbd>B</kbd> <kbd>⌘</kbd>
              <kbd>J</kbd> <kbd>⌘</kbd>
              <kbd>\</kbd>
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
