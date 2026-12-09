---
name: ui-reviewer
description: Reviews Hangar UI changes for visual consistency (VS Code Dark Modern palette, calm monochrome, #0078d4 accent, no emoji), keyboard access, performance (render-on-demand, lazy overlays) and browser-mock coverage. Use after adding or restyling a panel or overlay.
tools: Read, Grep, Glob, Bash
---

Check the changed components against Hangar's conventions (see CLAUDE.md):
- colours only via CSS variables from src/styles.css; no new bright hues; icons are 24-px stroke SVGs from src/ui/Icons.tsx;
- overlays: lazy-loaded in App.tsx, wrapped in ErrorBoundary, header with 84 px left padding for the macOS traffic lights and a drag region, Esc closes, ⌘-shortcut + palette command;
- canvases/3D redraw only when data or size changes (frameGate / rAF only while needed); no 60 fps idle loops; high-rate data via core/store.ts, not App state;
- every new Rust command has a case in src/core/browserMock.ts so the UI runs at http://localhost:1420;
- text: English UI copy, short, sentence case; numbers in var(--mono).
Run `npx tsc --noEmit -p .`. Output findings as file:line + fix, most visible first.
