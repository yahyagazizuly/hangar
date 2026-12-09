# Contributing

Thanks for your interest in Hangar!

Hangar is **source-available, not open source** (see [LICENSE](LICENSE)). Bug reports and ideas are very welcome —
please open an issue. Pull requests may be accepted at the owner's discretion; by submitting one you agree that it can
be used, modified and relicensed by the copyright holder (LICENSE §3).

Before sending code:

- `npx tsc --noEmit -p .` must be clean, and `cargo check` in `src-tauri/` must pass.
- Keep the Python mission (`templates/quad/mission/`) and its TypeScript twin (`src/sim/flight/`) in step.
- Never weaken safety logic or bypass the pre-flight checklist.
- Match the existing style: small focused modules, comments that explain *why*, CSS variables, stroke icons.
