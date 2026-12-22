<div align="center">

# MiaodaBench: Benchmarking End-to-End Application Construction

**English** | **[简体中文](README_zh.md)**

[![Dataset](https://img.shields.io/badge/Hugging%20Face-Dataset%20(184%20Tasks)-FFD21E?logo=huggingface&logoColor=black)](https://huggingface.co/datasets/baidu/miaoda_bench)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D22.20.0-339933?logo=node.js&logoColor=white)](package.json)
[![Docker](https://img.shields.io/badge/Runtime-Docker%20Isolated-2496ED?logo=docker&logoColor=white)](Dockerfile)

</div>

**MiaodaBench** is an end-to-end benchmark for evaluating coding agents as **complete application builders**. Distilled under strict privacy desensitization and semantic deduplication from the production traffic of **Miaoda** (a commercial no-code application-generation platform), MiaodaBench evaluates whether an agent can turn a real user requirement into a **runnable, interactive, and well-designed application** across five industrial deliverable categories.

Unlike function-level code synthesis, repository patch benchmarks, or single-page static screenshot rankings, MiaodaBench pairs a **sealed containerized construction harness** (reimplementing the Code Arena specification) with an **interactive dual-axis reward agent** that independently verifies **functional usability** via live browser interaction and **visual aesthetics** via a versioned 9-dimension, 47-item checklist (`robust_precision`), without collapsing them into a single opaque preference score.

---

## Key Features

- **184 Bilingual Production-Grounded Tasks**: Shipped in both Chinese ([`benchmark/v0/dataset.jsonl`](benchmark/v0/dataset.jsonl)) and English ([`benchmark/v0/dataset_en.jsonl`](benchmark/v0/dataset_en.jsonl)). Each case pairs the desensitized raw user `query` with an expanded 7-section structured Product Requirements Document (`prd`), runtime template binding (`template_id`), persistence requirement (`has_db`), and difficulty tier (`query_difficulty` in `D1`–`D4`).
- **5 Deliverable Categories × 3 Sealed Runtime Templates**: Spans **Game (49)**, **Web App (47)**, **Tool (40, incl. 5 H5)**, **Mini Program (36)**, and **Mobile App (12)**, executed across three containerized starter environments:
  - `vanilla` (`47` tasks): Single-page HTML/CSS/JS deliverables;
  - `react-vite-tailwind` (`69` tasks): Multi-component React + TypeScript + Vite + Tailwind frontends;
  - `nextjs-sqlite` (`68` tasks): Full-stack Next.js applications backed by real SQLite persistence and snapshot restoration.
- **Bounded, Reproducible Construction Rollout**: Every rollout runs inside a fresh isolated container (`MAX_TOOL_STEPS = 150`, streaming tool calls, workspace-relative path guards, secret redaction). Claiming completion in text never suffices: an artifact is sealed into `manifest.json` if and only if clean dependency installation, production bundling, and live HTTP readiness probing succeed.
- **Orthogonal Dual-Axis Interactive Reward Agent**: Usability and aesthetics are judged serially from independent, side-effect-free restores (resetting SQLite snapshots between passes):
  - **Usability Judge**: Actively operates the live application via Playwright/Chromium against PRD workflows and database mutations, returning **Excellent** (`优秀`), **Basically Usable** (`基本可用`), or **Unusable** (`不可用`), where `Usable = Excellent + Basically Usable`.
  - **Aesthetics Judge**: Captures multi-state desktop and mobile screenshots to score **47 binary checklist items** across 8 negative defect-avoidance dimensions (`36` items, neutral baseline `36/47 = 76.60`) and 1 positive highlight-presence dimension (`visual_strengths`, `11` items), gated by the deterministic two-stage [`robust_precision`](src/judge/aesthetic-two-stage-rules.json) policy.
- **Human-Calibrated Reliability**: Audited against a model-blind panel of 10+ application-evaluation specialists across all `N = 184` Kimi K3 applications, achieving **88.04%** (`162/184`) human–machine binary usability agreement and **98.91%** (`182/184`) binary aesthetic label stability under human `check=1` error auditing.

---

## Benchmark Composition

| Application Category | D1 (Simple) | D2 (Standard) | D3 (Complex) | D4 (Hard Tail) | Total | Share (%) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Game** | 10 | 10 | 24 | 5 | **49** | 26.6 |
| **Web App** | 7 | 14 | 16 | 10 | **47** | 25.5 |
| **Tool** *(incl. 5 H5)* | 19 | 10 | 8 | 3 | **40** | 21.7 |
| **Mini Program** | 8 | 13 | 12 | 3 | **36** | 19.6 |
| **Mobile App** | 3 | 5 | 3 | 1 | **12** | 6.5 |
| **Total** | **47** *(25.5%)* | **52** *(28.3%)* | **63** *(34.2%)* | **22** *(12.0%)* | **184** | **100.0** |

---

## Main Leaderboard (`N = 184` Full-Task Denominator)

All nine frontier models are evaluated under the identical Code Arena scaffold (`MAX_TOOL_STEPS = 150`, up to 4 rollout attempts per task selecting the first valid sealed build; tasks where all 4 attempts fail remain in the 184-task denominator as `Unusable` with aesthetic score `0` and `Fail`). Four orthogonal metrics crown **three distinct leaders**:

| Model | OpenRouter Model ID | Excellent (%) | Usable (%) | Aesthetic Mean | Aesthetic Pass (%) |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **Qwen3.8-Max** | `qwen/qwen3.8-max-0902` | **60.9** | 88.6 | 84.54 | 37.5 |
| **Kimi K3** | `moonshotai/kimi-k3` | 52.7 | **91.3** | 83.38 | 37.5 |
| **Claude Opus 4.8** | `anthropic/claude-opus-4.8` | 48.9 | 83.2 | 77.73 | 13.0 |
| **HY4-Preview** | `tencent/hy4-preview` | 47.8 | 90.8 | 77.31 | 14.7 |
| **Qwen3.8-Flash** | `qwen/qwen3.8-flash` | 47.8 | 89.1 | **84.90** | **39.7** |
| **DeepSeek-V4-Pro-0813** | `deepseek/deepseek-v4-pro-0813` | 45.7 | 84.8 | 77.41 | 15.2 |
| **GLM-5.3** | `z-ai/glm-5.3` | 41.3 | 77.2 | 76.61 | 17.4 |
| **DeepSeek-V4-Flash-0731** | `deepseek/deepseek-v4-flash-0731` | 37.5 | 78.3 | 81.09 | 24.5 |
| **Qwen3.8-27B** | `qwen/qwen3.8-27b` | 32.6 | 69.6 | 75.82 | 22.3 |
| *Field Mean* | — | *46.1* | *83.6* | *79.87* | *24.6* |

---

## Quickstart

### 1. Prerequisites & Container Image Build

Requires **Node.js >= 22.20.0**, `curl`, `sqlite3`, and **Docker** (with Docker Compose and BuildKit capable of building `linux/amd64` images).

```bash
npm ci
node docker/judge/download-packages.mjs
docker build --platform linux/amd64 -f docker/judge/Dockerfile.runtime \
  -t code-arena-judge:public-runtime .
CODE_ARENA_JUDGE_RUNTIME_IMAGE=code-arena-judge:public-runtime \
  docker compose build
```

This produces two local images matched to [`config.example.yaml`](config.example.yaml):
- `code-arena-bench:local` (isolated rollout construction & preview runtime)
- `code-arena-judge:local` (isolated Codex + Playwright/Chromium reward runtime)

### 2. Configure Endpoints & Credentials

Copy the example configuration and environment files, then export your API keys:

```bash
cp config.example.yaml config.yaml
cp .env.example .env
# Edit .env with your provider credentials, then export into shell:
set -a; source .env; set +a
```

| Environment Variable | Purpose |
| :--- | :--- |
| `MODEL_API_KEY` | API key for the builder (rollout) model endpoint declared in `config.yaml` |
| `JUDGE_API_KEY` | API key for the reward judge endpoint (never exposed to rollout containers) |
| `TAVILY_API_KEY` | *(Optional)* Web search tool provider credential during rollout |
| `CODE_ARENA_BENCH_IMAGE_API_KEY` | *(Optional)* Image generation tool credential (`tool_endpoints` in `config.yaml`) |

**Endpoint contracts**:
- **Rollout models** must expose an OpenAI-compatible Chat Completions endpoint (`POST /v1/chat/completions`) supporting `stream=true` and tool calling.
- **Judge models** must expose an OpenAI-compatible Responses API endpoint paired with [`configs/judge/model_catalog.json`](configs/judge/model_catalog.json).

### 3. Validate Configuration & Dataset

```bash
# Default Chinese dataset (benchmark/v0/dataset.jsonl, 184 tasks)
npm run --silent bench -- validate --config config.yaml

# English parallel dataset (benchmark/v0/dataset_en.jsonl, 184 tasks)
npm run --silent bench -- validate \
  --config config.yaml \
  --dataset benchmark/v0/dataset_en.jsonl
```

### 4. Run Construction Rollout

Run a single task (e.g., `miaoda_014`) or omit `--case` to run all 184 tasks:

```bash
npm run --silent bench -- rollout \
  --config config.yaml \
  --dataset benchmark/v0/dataset_en.jsonl \
  --root output \
  --rollout-model-key rollout-example \
  --case miaoda_014 \
  --concurrency 1
```

- **Artifact slot reuse**: Completed valid rollouts under `--root` and `--rollout-model-key` are automatically skipped (`skipped`) on subsequent runs, allowing safe multi-attempt recovery across up to 4 invocations.
- To force re-generation of specific cases, pass `--case <case_id> --force`; to force re-generation of the entire dataset, pass `--force --all`.

### 5. Preview a Sealed Application Locally

Restore and serve any completed rollout on a local random `127.0.0.1` port without mutating its sealed artifact or SQLite snapshot (`Ctrl+C` to stop):

```bash
npm run --silent bench -- serve \
  --root output \
  --rollout-model-key rollout-example \
  --case miaoda_014
```

### 6. Run Dual-Axis Reward Evaluation (Usability & Aesthetics)

Execute the usability and aesthetics judge policies serially from fresh restores. Pass `--judge-input` pointing to the dataset JSONL so per-case `app_type` and `has_db` metadata are forwarded (automatically promoting `reasoning_effort: auto` to `xhigh` on `Game` usability tasks):

```bash
# 1) Interactive Usability Evaluation
npm run --silent bench -- judge \
  --config config.yaml \
  --dataset benchmark/v0/dataset_en.jsonl \
  --judge-input benchmark/v0/dataset_en.jsonl \
  --root output \
  --rollout-model-key rollout-example \
  --judge-model-key usability.example \
  --concurrency 3

# 2) 47-Item Aesthetic Checklist & robust_precision Evaluation
npm run --silent bench -- judge \
  --config config.yaml \
  --dataset benchmark/v0/dataset_en.jsonl \
  --judge-input benchmark/v0/dataset_en.jsonl \
  --root output \
  --rollout-model-key rollout-example \
  --judge-model-key aesthetic.example \
  --concurrency 3
```

### 7. One-Command Full Pipeline

[`scripts/run-all.sh`](scripts/run-all.sh) runs `validate` → `rollout` → `usability reward` → `aesthetic reward` end-to-end while reusing completed slots:

```bash
npm run --silent benchmark:all -- \
  --config config.yaml \
  --dataset benchmark/v0/dataset_en.jsonl \
  --judge-input benchmark/v0/dataset_en.jsonl \
  --root output \
  --rollout-model-key rollout-example \
  --usability-judge-key usability.example \
  --aesthetic-judge-key aesthetic.example \
  --concurrency 3
```

---

## Output Layout & Full-Denominator Accounting

```text
output/
  rollouts/v0/<model_key>/
    .attempts/<case_id>.json          # Attempt diagnostics for failed/incomplete builds
    cases/<case_id>/
      manifest.json                   # Atomic commit record sealing a verified build
      source/                         # Workspace source snapshot
      runtime/                        # Production bundle snapshot
      database.sqlite                 # Clean SQLite snapshot (nextjs-sqlite only)
  judges/v0/<judge_key>/<model_key>/
    .attempts/<case_id>.json
    cases/<case_id>/
      manifest.json                   # Judge verdict manifest
      evaluator/
        trajectory.jsonl              # Full interactive agent trace
        evaluator.log
        evaluation.md                 # Structured core/non-core tables + rating (Usability)
        evaluation.json               # 9-dimension, 47-item JSON checklist (Aesthetics)
        screenshots/                  # Multi-viewport screenshots (Aesthetics)
```

Each judge run emits two summary objects over the full `total_cases = 184` denominator:
- `aggregate`: Counts cases with failed rollouts (no sealed `manifest.json`) under `incomplete`.
- `aggregate_with_rollout_failures`: Folds known rollout failures into `unusable` (for usability) and `completed` with score `0` (for aesthetics), matching the full-denominator accounting reported in the MiaodaBench paper.

---

## Repository Structure

```text
├── benchmark/v0/
│   ├── dataset.jsonl                 # 184 Chinese tasks (query, 7-section PRD, metadata)
│   └── dataset_en.jsonl              # 184 English tasks (parallel translations)
├── configs/judge/
│   └── model_catalog.json            # Pinned judge model behavior catalog
├── docker/                           # Container entrypoint & Judge runtime packaging
├── scripts/
│   ├── run-all.sh                    # End-to-end validate -> rollout -> dual-judge pipeline
│   └── smoke-aesthetic-visual.sh     # Visual smoke check for aesthetic pipeline
├── src/
│   ├── artifacts/                    # Atomic slot sealing, manifest & SQLite snapshot management
│   ├── judge/                        # Usability & 47-item robust_precision aesthetic evaluators
│   ├── launcher/                     # Docker container pool orchestration for rollout/judge/serve
│   ├── rollout/                      # Bounded agent loop, 13-tool workspace/external tools, redaction
│   ├── runtime/                      # Template build & HTTP readiness contracts
│   └── worker/                       # In-container case execution worker
├── templates/
│   ├── prompts/                      # System prompts for 3 rollout templates & 2 judge policies
│   └── starters/                     # Starter workspaces (vanilla, react-vite-tailwind, nextjs-sqlite)
└── tests/                            # Unit, contract, parity (4,536 aesthetic checks), and Docker E2E tests
```

---

## Development & Testing

```bash
# Typecheck, run full Vitest suite (including 1,134 x 4 aesthetic parity fixtures), and build dist/
npm run check

# CLI command-specific help
npm run --silent bench -- help
npm run --silent bench -- rollout --help
npm run --silent bench -- judge --help
```

---

## Citation

If you find MiaodaBench useful in your research, please cite our technical report:

```bibtex
@misc{dong2026miaodabench,
  title         = {MiaodaBench: Benchmarking End-to-End Application Construction},
  author        = {Daxiang Dong and Haoran Wang and Chunhua Luo and Haifeng Zhang and Yuxuan Li and Hengshan Liu and Xiao Su and Wenyu Zhang and Lun Tian and Mingyang Dai and Longwei Li and Cheng Ju and Wei Tang and Guqi Peng and Guangxiang Zhu and Jianmin Wu},
  year          = {2026},
  eprint        = {arXiv},
  howpublished  = {\url{https://github.com/baidubce/Miaoda-Bench}}
}
```

## License

This project is licensed under the [Apache License 2.0](LICENSE).
