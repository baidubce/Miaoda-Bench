Playwright skill vendored from https://github.com/openai/skills/tree/49f948faa9258a0c61caceaf225e179651397431/skills/.curated/playwright
The wrapper uses the image's pinned playwright-cli
directly; it never downloads tools during evaluation.

The skill instructions prefer the global CLI, require headless browsing, and keep browser interactions
in one browser instance. The local wrapper intentionally retains the pinned CLI
instead of the source wrapper's unpinned npx fallback.
