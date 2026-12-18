# AGENTS.md

<!-- bmad:context -->
<!-- Verified 2026-08-11 against 81391378. Managed by bmad-project-context; edits inside this block are replaced on refresh. Keep anything you want preserved outside the markers. -->

## Se main app

Se is a Tauri 2 desktop application with a React/TypeScript renderer and Rust runtime. The same Rust crate supports desktop shared-live remote access, the standalone `se-server`, and a responsive browser client. These instructions cover the main application and exclude `ios/landing/`. Deeper documentation is indexed at `docs/index.md`; `docs/project-context.md` is retained as legacy reference material, not as an instruction source.

## Policy

- Target PRs to `dev`. Before opening one, search open and closed PRs for duplicates, follow `.github/PULL_REQUEST_TEMPLATE.md`, submit one real problem per PR, and obtain human approval of the complete diff.
- Do not force-push merely to retrigger CI or ask maintainers to bypass failed checks; fix failures and address or technically rebut review findings.
- Add durable boundary and failure logs for every new feature or flow using `log` for desktop Rust, `tracing` for `se-server`, or `src/renderer/lib/log-api.ts` for renderer code; never log secrets or credentials.

## Where things are

- Renderer and browser UI: `src/renderer/`; runtime-neutral contracts: `src/shared/`; desktop runtime and shared web/server implementation: `src-tauri/`.
- Cross-surface adapter coverage: `src/renderer/lib/__tests__/parity-checklist.test.ts`; web routes: `src-tauri/src/web/`; standalone composition: `src-tauri/src/server_main.rs`; desktop shared-live host: `src-tauri/src/remote/host.rs`.

## Conventions that differ from defaults

- Keep `src/shared/` limited to runtime-neutral contracts; renderer behavior belongs in `src/renderer/`, and native/backend behavior belongs in `src-tauri/`.
- Before implementing a feature or behavioral change, evaluate the Tauri desktop, desktop shared-live remote, standalone `se-server`, and browser/phone UI. Implement every applicable surface together rather than deferring parity to later manual checks.
- Put host-backed behavior in shared Rust services and expose equivalent Tauri and web transports through renderer facades. Add parity tests for both paths; if a capability is intentionally platform-only, gate it explicitly with `isTauriContext()` and test the unsupported state instead of relying on a throwing Tauri stub.
- Keep both renderer roots consistent when adding routes, providers, hooks, or user-visible behavior: `src/renderer/TauriApp.tsx` and `src/renderer/App.tsx`.

## Known pitfalls

- Preserve live PTY sessions across project switches; do not kill or recreate them as navigation cleanup.

<!-- /bmad:context -->

## Plugin capability sync

Everything Se Manager can do is open to plugins, except credentials and secret values. If you add, change, rename or remove any of the following, follow `.agents/skills/plugin-capability-sync/SKILL.md` and update `.qin-code/docs/specs/plugin-capability-catalog-spec.md` in the same commit:

- a Tauri command;
- a web route;
- an emitted event;
- renderer-owned project, settings, theme, shortcut or layout state.

Before committing, run `python3 .agents/skills/plugin-capability-sync/scripts/check_catalog.py`; it must report `unclassified: 0`.

Whenever you change plugin manifest/packaging contracts, `window.se` SDK APIs, floating-window primitives, `se.host` capability gateway behavior, or add/change user-facing plugin capabilities, evaluate whether `docs/plugin-development-guide.md` needs updating in the same commit. When updating `docs/plugin-development-guide.md`, always bump its header `文档版本` (SemVer) and append a changelog entry noting the matching Se Manager host version.

## Rust guardrails

- Never call blocking `std::fs` or `std::thread::sleep`, or hold a `std::sync::MutexGuard` across `.await`, inside `async fn` (`await_holding_lock = "deny"`).
- Never silence fallible I/O or channel errors with `let _ = ...` or use bare `.unwrap()`/`.expect()` on production paths.
- Every `unsafe` block must carry a `// SAFETY:` comment, and every `#[allow(...)]` attribute must specify `reason = "..."`.
- Library crates must not enable `tokio = { features = ["full"] }`; opt in only to required features.
- Never stack multiple `RUSTC_WRAPPER` tools (e.g. `sccache` together with `kache`/`cargo-steward`); use `cargo gc` to trim `./target` during long development loops.

## Session wrap-up cleanup

Finish every development or test session by leaving no local residue behind:

- Stop debug `se-manager` core processes started for tests or development (`--acp-core`, `--terminal-core`, `--plugin-core`, `--mcp-core`) — never leave them running;
- Remove temporary worktrees under `.qin-code/worktrees/<name>` once their branch is merged or abandoned.
