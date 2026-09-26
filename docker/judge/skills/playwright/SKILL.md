---
name: "playwright"
description: "Use when the task requires automating a real browser from the terminal (navigation, form filling, snapshots, screenshots, data extraction, UI-flow debugging, browser game play or inspection) via `playwright-cli` or the bundled wrapper script."
---


# Playwright CLI Skill

Drive a real browser from the terminal using the Judge image's pinned global `playwright-cli`. The bundled wrapper invokes the same command.
Treat this skill as CLI-first automation. Do not pivot to `@playwright/test` unless the user explicitly asks for test files.

## Prerequisite check (required)

Before proposing commands, check whether a global `playwright-cli` is available:

```bash
command -v playwright-cli >/dev/null 2>&1
```

If it is available, use it directly:

```bash
playwright-cli --help
```

If it is missing, report a Judge image setup failure. Do not install or download tools during evaluation.

## Skill path (set once)

```bash
export CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
export PWCLI="$CODEX_HOME/skills/playwright/scripts/playwright_cli.sh"
```

User-scoped skills install under `$CODEX_HOME/skills` (default: `~/.codex/skills`).

## Quick start

Use the global CLI when available:

```bash
playwright-cli open https://playwright.dev
playwright-cli snapshot
playwright-cli click e15
playwright-cli type "Playwright"
playwright-cli press Enter
playwright-cli screenshot
```

The wrapper is also available and uses the same pinned global CLI:

```bash
"$PWCLI" open https://playwright.dev
"$PWCLI" snapshot
"$PWCLI" click e15
"$PWCLI" type "Playwright"
"$PWCLI" press Enter
"$PWCLI" screenshot
```

## Judge browser configuration

The evaluator writes `playwright-cli.json` and `.playwright/cli.config.json` in its working directory. The CLI automatically reads the latter. Both set headless mode, disable Chromium sandbox, ignore HTTPS certificate errors, and use a 1440x900 default viewport.

When changing directories, pass `--config` with the absolute path to that configuration when opening the browser. Read the generated configuration before overriding browser settings.

## Core workflow

1. Open the page.
2. Snapshot to get stable element refs.
3. Interact using refs from the latest snapshot.
4. Re-snapshot after navigation or significant DOM changes.
5. Capture artifacts (screenshot, pdf, traces) when useful.

## When to snapshot again

Snapshot again after:

- navigation
- clicking elements that change the UI substantially
- opening/closing modals or menus
- tab switches

Refs can go stale. When a command fails due to a missing ref, snapshot again.

## Recommended patterns

### Form fill and submit

```bash
playwright-cli open https://example.com/form
playwright-cli snapshot
playwright-cli fill e1 "user@example.com"
playwright-cli fill e2 "password123"
playwright-cli click e3
playwright-cli snapshot
```

### Debug a UI flow with traces

```bash
playwright-cli open https://example.com
playwright-cli tracing-start
# ...interactions...
playwright-cli tracing-stop
```

### Multi-tab work

```bash
playwright-cli tab-new https://example.com
playwright-cli tab-list
playwright-cli tab-select 0
playwright-cli snapshot
```

## `playwright-cli` vs inline Node.js

**Always prefer `playwright-cli` commands for all browser interactions.** Only fall back to inline Node.js scripts when the CLI truly cannot accomplish the task (e.g. complex JS evaluation on the page via `playwright-cli eval`, custom network interception logic).

**CRITICAL: Do NOT mix `playwright-cli` and `chromium.launch()` in the same session.** They operate separate browser instances. If you launch a browser with `chromium.launch()`, all subsequent interactions must use the Playwright Node.js API on that same browser — do NOT switch back to `playwright-cli` commands, as those target a different browser session. Likewise, if you are using `playwright-cli`, do NOT call `chromium.launch()`.

Choose ONE approach per task:
- **Preferred**: Use `playwright-cli` for the entire session (open → snapshot → click → fill → snapshot loop)
- **Alternative**: If you must use Node.js (e.g. for network interception, complex async waits, or `page.evaluate`), commit fully to the JS API for all interactions

## Wrapper script

The wrapper script calls the pinned global `playwright-cli` without npx or runtime downloads:

```bash
"$PWCLI" --help
```

The wrapper requires the same global CLI and preserves `PLAYWRIGHT_CLI_SESSION`.

## References

Open only what you need:

- CLI command reference: `references/cli.md`
- Practical workflows and troubleshooting: `references/workflows.md`

## Guardrails

- Always snapshot before referencing element ids like `e12`.
- Re-snapshot when refs seem stale.
- Prefer explicit commands over `eval` and `run-code` unless needed.
- When you do not have a fresh snapshot, use placeholder refs like `eX` and say why; do not bypass refs with `run-code`.
- Only use headless browsers. When visual verification is needed, run `playwright-cli screenshot` and inspect the saved image artifact rather than using `--headed`.
- When capturing artifacts in this repo, use `output/playwright/` and avoid introducing new top-level artifact folders.
- Default to CLI commands and workflows, not Playwright test specs.
