---
description: Type-check, build Hangar.app and replace the copy in /Applications that the Dock launches
---
1. `npx tsc --noEmit -p .` and `(cd src-tauri && PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo check)` — stop on errors.
2. `PATH="/opt/homebrew/opt/rustup/bin:$PATH" npm run tauri build -- --bundles app`
3. `osascript -e 'quit app "Hangar"'; sleep 1; rm -rf /Applications/Hangar.app && cp -R src-tauri/target/release/bundle/macos/Hangar.app /Applications/ && open /Applications/Hangar.app`
4. Report the bundle size and confirm the process is running (`pgrep -lf Hangar.app`).
