<div align="center">

# MiaodaBench: 端到端应用构建能力评测基准

**[English](README.md)** | **简体中文**

[![Dataset](https://img.shields.io/badge/Hugging%20Face-Dataset%20(184%20Tasks)-FFD21E?logo=huggingface&logoColor=black)](https://huggingface.co/datasets/baidu/miaoda_bench)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D22.20.0-339933?logo=node.js&logoColor=white)](package.json)
[![Docker](https://img.shields.io/badge/Runtime-Docker%20Isolated-2496ED?logo=docker&logoColor=white)](Dockerfile)

</div>

**MiaodaBench** 是面向 Coding Agent **端到端完整应用构建能力**的评测基准。数据集基于百度无代码应用生成平台**秒哒（Miaoda）**的真实生产需求，经过严格的隐私脱敏与语义去重提炼而成，覆盖工业界用户高频请求的五大应用形态，系统评估模型能否从自然语言需求直接交付**可构建、可交互运行且视觉设计精良**的完整应用。

不同于函数级代码生成、仓库级补丁修复或仅看单页静态截图的主观偏好榜单，MiaodaBench 将**基于容器隔离封存的构建执行框架（Code Arena 规范实现）**与**交互式双轴 Reward Agent** 相结合：在物理隔离的无副作用恢复环境中，分别通过真实浏览器操作验证**功能可用度（Usability）**、通过版本化 9 维度 47 项检查清单（`robust_precision` 两阶段门控）评估**视觉美观度（Aesthetics）**，保持功能与审美双轴正交可解释，不做黑盒加权混合。

---

## 核心特性

- **184 道中英双语真实场景任务**：同时提供中文版（[`benchmark/v0/dataset.jsonl`](benchmark/v0/dataset.jsonl)）与英文平行版（[`benchmark/v0/dataset_en.jsonl`](benchmark/v0/dataset_en.jsonl)）。每道任务均包含脱敏原始用户请求 `query`、结构化 7 章节产品需求文档 `prd`、运行时模板绑定 `template_id`、数据库持久化标记 `has_db` 以及四档复杂度标签 `query_difficulty`（`D1`–`D4`）。
- **5 大交付类别 × 3 套容器化启动模板**：覆盖 **Game（49）**、**Web App（47）**、**Tool（40，含 5 道 H5）**、**Mini Program（36）** 与 **Mobile App（12）**，映射至三套标准运行时模板：
  - `vanilla`（`47` 题）：单页 HTML/CSS/JS 轻量交互应用；
  - `react-vite-tailwind`（`69` 题）：多组件 React + TypeScript + Vite + Tailwind 前端工程；
  - `nextjs-sqlite`（`68` 题）：带真实 SQLite 持久化与初始数据库快照恢复的 Next.js 全栈应用。
- **有界且可复现的封存式构建（Sealed Rollout）**：每次构建均在全新隔离容器中执行（`MAX_TOOL_STEPS = 150`、流式工具调用、工作区相对路径校验与密钥脱敏）。仅在文本中宣称“已完成”不会得分——唯有通过干净依赖安装、生产环境打包及实时 HTTP 就绪探针校验并原子写入 `manifest.json`，才算有效封存产物。
- **正交双轴交互式评测智能体（Dual-Axis Reward Agent）**：可用度与美观度在各自独立的全新恢复容器中串行执行（自动重置 SQLite 快照，互不污染状态）：
  - **可用度评测（Usability Judge）**：基于 Playwright/Chromium 对真实运行页面与后端数据库执行交互测试，输出 **`优秀`（Excellent）**、**`基本可用`（Basically Usable）** 或 **`不可用`（Unusable）** 三档结论（`可用 = 优秀 + 基本可用`）。
  - **美观度评测（Aesthetics Judge）**：在桌面端与移动端多视口、多交互状态下采集截图，逐项评估 **9 维度共 47 项二值 Checklist**（8 个负向避错维度共 `36` 项，无缺陷中性基线为 `36/47 = 76.60`；1 个正向视觉亮点维度 `visual_strengths` 共 `11` 项），并由确定性两阶段规则 [`robust_precision`](src/judge/aesthetic-two-stage-rules.json) 判定美观通过率。
- **盲评专家人机一致性校准**：由 10 余名应用评估专家在严格模型盲评（仅见终端渲染网页与评分细则，不可见模型身份与轨迹，多人独立标注多数投票）下对 Kimi K3 全量 `184` 个生成应用完成核验，可用度二分类人机一致率达 **88.04%**（`162/184`），美观 `check=1` 人工纠错重映射标签稳定率达 **98.91%**（`182/184`）。

---

## 数据集分布

| 应用类别 | D1（简单） | D2（标准） | D3（复杂） | D4（高难长尾） | 合计 | 占比 (%) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Game（游戏）** | 10 | 10 | 24 | 5 | **49** | 26.6 |
| **Web App（Web 应用）** | 7 | 14 | 16 | 10 | **47** | 25.5 |
| **Tool（工具，含 5 道 H5）** | 19 | 10 | 8 | 3 | **40** | 21.7 |
| **Mini Program（小程序）** | 8 | 13 | 12 | 3 | **36** | 19.6 |
| **Mobile App（移动应用）** | 3 | 5 | 3 | 1 | **12** | 6.5 |
| **总计** | **47** *(25.5%)* | **52** *(28.3%)* | **63** *(34.2%)* | **22** *(12.0%)* | **184** | **100.0** |

---

## 主实验榜单（`N = 184` 全量样本分母）

全部 9 个前沿模型均在统一 Code Arena 脚手架下评测（`MAX_TOOL_STEPS = 150`，每题最多允许 4 次独立构建 rollout 并取首个成功封存的产物送评；若 4 次均构建失败则保留在 184 全量分母中计为 `不可用` 及美观 `0` 分）。四项指标分别决出 **三位不同的领跑模型**：

| 模型 | OpenRouter Model ID | Excellent (%) | Usable (%) | Aesthetic Mean | Aesthetic Pass (%) |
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
| *全场均值 (Field Mean)* | — | *46.1* | *83.6* | *79.87* | *24.6* |

---

## 快速开始

### 1. 环境准备与容器镜像构建

需安装 **Node.js >= 22.20.0**、`curl`、`sqlite3`，以及支持 BuildKit 和 `linux/amd64` 平台构建的 **Docker / Docker Compose**。

```bash
npm ci
node docker/judge/download-packages.mjs
docker build --platform linux/amd64 -f docker/judge/Dockerfile.runtime \
  -t code-arena-judge:public-runtime .
CODE_ARENA_JUDGE_RUNTIME_IMAGE=code-arena-judge:public-runtime \
  docker compose build
```

构建完成后，本地将生成与 [`config.example.yaml`](config.example.yaml) 对应的两个镜像：
- `code-arena-bench:local`（应用构建 Rollout 与本地预览运行环境）
- `code-arena-judge:local`（内置 Codex + Playwright/Chromium 的隔离评测环境）

### 2. 配置模型端点与密钥

复制配置模板并在环境变量中注入 API 密钥：

```bash
cp config.example.yaml config.yaml
cp .env.example .env
# 在 .env 中填入实际 API Key 后导入当前终端环境：
set -a; source .env; set +a
```

| 环境变量 | 说明 |
| :--- | :--- |
| `MODEL_API_KEY` | 待测生成模型（Rollout）服务的 API Key |
| `JUDGE_API_KEY` | 评测模型（Judge）服务的 API Key（绝不会挂载进构建容器） |
| `TAVILY_API_KEY` | *（可选）* 构建阶段联网搜索工具 API Key |
| `CODE_ARENA_BENCH_IMAGE_API_KEY` | *（可选）* 构建阶段图像生成工具 API Key |

**接口协议约定**：
- **Rollout 端点**：兼容 OpenAI Chat Completions（`POST /v1/chat/completions`），支持 `stream=true` 与 Function Calling。
- **Judge 端点**：兼容 OpenAI Responses API，配合 [`configs/judge/model_catalog.json`](configs/judge/model_catalog.json) 加载推理参数配置。

### 3. 校验配置与数据集

```bash
# 校验默认中文数据集（benchmark/v0/dataset.jsonl，共 184 题）
npm run --silent bench -- validate --config config.yaml

# 校验英文数据集（benchmark/v0/dataset_en.jsonl，共 184 题）
npm run --silent bench -- validate \
  --config config.yaml \
  --dataset benchmark/v0/dataset_en.jsonl
```

### 4. 运行应用构建（Rollout）

运行单道题目（如 `miaoda_014`），或省略 `--case` 运行全量 184 道题：

```bash
npm run --silent bench -- rollout \
  --config config.yaml \
  --root output \
  --rollout-model-key rollout-example \
  --case miaoda_014 \
  --concurrency 1
```

- **产物槽位自动复用**：同一 `--root` 与 `--rollout-model-key` 下已生成有效 `manifest.json` 的样本会自动跳过（`skipped`），多次调用时仅对失败/未完成样本补跑（完美支持最多 4 次重试取首次有效构建协议）。
- 强制重跑单题可加 `--case <case_id> --force`；强制全量重跑可加 `--force --all`。

### 5. 本地预览封存应用

将任意已完成构建的应用恢复并挂载到本地 `127.0.0.1` 随机端口进行交互预览（`nextjs-sqlite` 会从干净快照拷贝临时数据库，不会污染封存产物；按 `Ctrl+C` 停止）：

```bash
npm run --silent bench -- serve \
  --root output \
  --rollout-model-key rollout-example \
  --case miaoda_014
```

### 6. 运行双轴交互评测（Judge）

依次执行可用度与美观度评测。建议传入 `--judge-input` 指向对应数据集 JSONL，以便向评测器透传 `app_type` 与 `has_db` 元数据（当 `reasoning_effort: auto` 时，可用度评测遇到 `Game` 类题目会自动切换为 `xhigh` 推理强度）：

```bash
# 1) 功能可用度交互评测
npm run --silent bench -- judge \
  --config config.yaml \
  --judge-input benchmark/v0/dataset.jsonl \
  --root output \
  --rollout-model-key rollout-example \
  --judge-model-key usability.example \
  --concurrency 3

# 2) 47 项视觉美观度与 robust_precision 门控评测
npm run --silent bench -- judge \
  --config config.yaml \
  --judge-input benchmark/v0/dataset.jsonl \
  --root output \
  --rollout-model-key rollout-example \
  --judge-model-key aesthetic.example \
  --concurrency 3
```

### 7. 一键运行全流程

[`scripts/run-all.sh`](scripts/run-all.sh) 按 `validate` → `rollout` → `usability reward` → `aesthetic reward` 顺序串联执行，并自动复用已完成槽位：

```bash
npm run --silent benchmark:all -- \
  --config config.yaml \
  --dataset benchmark/v0/dataset.jsonl \
  --judge-input benchmark/v0/dataset.jsonl \
  --root output \
  --rollout-model-key rollout-example \
  --usability-judge-key usability.example \
  --aesthetic-judge-key aesthetic.example \
  --concurrency 3
```

---

## 输出目录结构与全量分母汇总口径

```text
output/
  rollouts/v0/<model_key>/
    .attempts/<case_id>.json          # 构建失败或未完成尝试的诊断记录
    cases/<case_id>/
      manifest.json                   # 封存提交清单（存在且校验有效即代表构建成功）
      source/                         # 源码快照
      runtime/                        # 生产打包产物快照
      database.sqlite                 # 初始 SQLite 数据库快照（仅 nextjs-sqlite）
  judges/v0/<judge_key>/<model_key>/
    .attempts/<case_id>.json
    cases/<case_id>/
      manifest.json                   # 评测结论清单
      evaluator/
        trajectory.jsonl              # 评测智能体完整交互轨迹
        evaluator.log
        evaluation.md                 # 核心/非核心功能点测试表及三档评级（可用度）
        evaluation.json               # 9 维度 47 项结构化 JSON 检查单（美观度）
        screenshots/                  # 多视口与关键交互状态截图（美观度）
```

Judge 汇总报告始终以数据集全量样本（`total_cases = 184`）为分母输出两组统计：
- `aggregate`：将无有效产物的已知 Rollout 构建失败计入 `incomplete`；
- `aggregate_with_rollout_failures`：将已知 Rollout 构建失败并入 `unusable`（可用度）及 `completed` 零分项（美观度），与技术报告中的全量 184 分母口径严格一致。

---

## 开发与测试校验

```bash
# 执行 TypeScript 类型检查、全套单元测试（含 1,134 x 4 组美观规则一致性快照校验）及编译构建
npm run check
```

---

## 引用（Citation）

如果 MiaodaBench 对您的研究或工程评估有所帮助，欢迎引用我们的技术报告：

```bibtex
@misc{dong2026miaodabench,
  title         = {MiaodaBench: Benchmarking End-to-End Application Construction},
  author        = {Daxiang Dong and Haoran Wang and Chunhua Luo and Haifeng Zhang and Yuxuan Li and Hengshan Liu and Xiao Su and Wenyu Zhang and Lun Tian and Mingyang Dai and Longwei Li and Cheng Ju and Wei Tang and Guqi Peng and Guangxiang Zhu and Jianmin Wu},
  year          = {2026},
  eprint        = {arXiv},
  howpublished  = {\url{https://github.com/baidubce/Miaoda-Bench}}
}
```

## 开源许可

本项目采用 [Apache License 2.0](LICENSE) 许可证开源。
