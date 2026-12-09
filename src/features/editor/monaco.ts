import * as monaco from "monaco-editor";
import { loader } from "@monaco-editor/react";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker?worker";

// Bundle Monaco locally (no CDN): the app must work offline.
(self as any).MonacoEnvironment = {
  getWorker(_: unknown, label: string) {
    if (label === "json") return new JsonWorker();
    if (label === "typescript" || label === "javascript") return new TsWorker();
    return new EditorWorker();
  },
};
loader.config({ monaco });

// VS Code "Dark Modern" look: Dark+ token colours on the neutral #1F1F1F editor.
monaco.editor.defineTheme("hangar", {
  base: "vs-dark",
  inherit: true,
  rules: [
    { token: "comment", foreground: "6A9955" },
    { token: "keyword", foreground: "569CD6" },
    { token: "keyword.flow", foreground: "C586C0" },
    { token: "string", foreground: "CE9178" },
    { token: "string.escape", foreground: "D7BA7D" },
    { token: "number", foreground: "B5CEA8" },
    { token: "type", foreground: "4EC9B0" },
    { token: "type.yaml", foreground: "9CDCFE" },
    { token: "identifier", foreground: "D4D4D4" },
    { token: "delimiter", foreground: "CCCCCC" },
    { token: "tag", foreground: "569CD6" },
    { token: "attribute.name", foreground: "9CDCFE" },
  ],
  colors: {
    "editor.background": "#1F1F1F",
    "editor.foreground": "#CCCCCC",
    "editorLineNumber.foreground": "#6E7681",
    "editorLineNumber.activeForeground": "#CCCCCC",
    "editor.lineHighlightBackground": "#2A2D2E55",
    "editor.lineHighlightBorder": "#282828",
    "editor.selectionBackground": "#264F78",
    "editor.inactiveSelectionBackground": "#3A3D41",
    "editor.selectionHighlightBackground": "#ADD6FF26",
    "editor.wordHighlightBackground": "#575757B8",
    "editor.findMatchBackground": "#9E6A03",
    "editor.findMatchHighlightBackground": "#EA5C0055",
    "editorCursor.foreground": "#AEAFAD",
    "editorIndentGuide.background1": "#404040",
    "editorIndentGuide.activeBackground1": "#707070",
    "editorWhitespace.foreground": "#3B3B3B",
    "editorWidget.background": "#202020",
    "editorWidget.border": "#454545",
    "editorSuggestWidget.background": "#202020",
    "editorSuggestWidget.border": "#454545",
    "editorSuggestWidget.selectedBackground": "#04395E",
    "editorSuggestWidget.highlightForeground": "#2AAAFF",
    "editorHoverWidget.background": "#202020",
    "editorHoverWidget.border": "#454545",
    "editorGutter.background": "#1F1F1F",
    "editorError.foreground": "#F14C4C",
    "editorWarning.foreground": "#CCA700",
    "scrollbarSlider.background": "#79797966",
    "scrollbarSlider.hoverBackground": "#646464B3",
    "minimap.background": "#1F1F1F",
    "editorBracketMatch.background": "#0064001A",
    "editorBracketMatch.border": "#888888",
    "editorStickyScroll.background": "#1F1F1F",
    "editorStickyScrollHover.background": "#2A2D2E",
    "peekView.border": "#3794FF",
    "peekViewEditor.background": "#1F1F1F",
    "peekViewResult.background": "#181818",
    "peekViewTitle.background": "#252526",
    "focusBorder": "#0078D4",
    "list.activeSelectionBackground": "#04395E",
    "list.hoverBackground": "#2A2D2E",
    "input.background": "#313131",
    "input.border": "#3C3C3C",
  },
});

export const languageFor = (path: string) => {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return (
    ({ py: "python", yaml: "yaml", yml: "yaml", md: "markdown", json: "json", ts: "typescript", tsx: "typescript", js: "javascript", sh: "shell", toml: "ini", cpp: "cpp", c: "c", h: "cpp", rs: "rust", lua: "lua" } as Record<string, string>)[ext] ?? "plaintext"
  );
};

export { monaco };
