#!/usr/bin/env bash

set -uo pipefail

trap 'exit 130' INT
trap 'exit 143' TERM

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd -- "${script_dir}/.." && pwd)"

config_path="config.yaml"
dataset_path="benchmark/v0/dataset.jsonl"
judge_input_args=()
output_root="output"
rollout_model_key="rollout-example"
usability_judge_key="usability.example"
aesthetic_judge_key="aesthetic.example"
concurrency="3"
env_file="${repo_root}/.env"

usage() {
  cat <<'EOF'
Usage: scripts/run-all.sh [options]

Run the full benchmark in this order:
  1. validate
  2. rollout
  3. usability reward
  4. aesthetic reward

Options:
  --config PATH                  Config file (default: config.yaml)
  --dataset PATH                 Dataset file (default: benchmark/v0/dataset.jsonl)
  --judge-input PATH             Optional Judge metadata JSONL (app_type, has_db)
  --root PATH                    Artifact root (default: output)
  --rollout-model-key KEY        Rollout model key (default: rollout-example)
  --usability-judge-key KEY      Usability judge key (default: usability.example)
  --aesthetic-judge-key KEY      Aesthetic judge key (default: aesthetic.example)
  --concurrency N                Parallel cases per stage (default: 3)
  --env-file PATH                Environment file (default: .env)
  --no-env-file                  Use only the current process environment
  -h, --help                     Show this help

Completed slots are reused. This script never adds --force or --all.
EOF
}

require_value() {
  if (($# < 2)) || [[ -z "$2" || "$2" == --* ]]; then
    printf 'Option %s requires a value.\n' "$1" >&2
    exit 2
  fi
}

while (($# > 0)); do
  case "$1" in
    --config)
      require_value "$@"
      config_path="$2"
      shift 2
      ;;
    --dataset)
      require_value "$@"
      dataset_path="$2"
      shift 2
      ;;
    --judge-input)
      require_value "$@"
      judge_input_args=(--judge-input "$2")
      shift 2
      ;;
    --root)
      require_value "$@"
      output_root="$2"
      shift 2
      ;;
    --rollout-model-key)
      require_value "$@"
      rollout_model_key="$2"
      shift 2
      ;;
    --usability-judge-key)
      require_value "$@"
      usability_judge_key="$2"
      shift 2
      ;;
    --aesthetic-judge-key)
      require_value "$@"
      aesthetic_judge_key="$2"
      shift 2
      ;;
    --concurrency)
      require_value "$@"
      concurrency="$2"
      shift 2
      ;;
    --env-file)
      require_value "$@"
      env_file="$2"
      shift 2
      ;;
    --no-env-file)
      env_file=""
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ ! "$concurrency" =~ ^[1-9][0-9]*$ ]]; then
  printf 'Concurrency must be a positive integer, got: %s\n' "$concurrency" >&2
  exit 2
fi

cd -- "$repo_root" || exit 1

if [[ -n "$env_file" ]]; then
  if [[ ! -f "$env_file" ]]; then
    printf 'Environment file not found: %s\n' "$env_file" >&2
    printf 'Create it from .env.example, or pass --no-env-file for exported credentials.\n' >&2
    exit 2
  fi
  set -a
  # shellcheck disable=SC1090
  source "$env_file"
  set +a
fi

printf 'Validating %s...\n' "$config_path"
npm run --silent bench -- validate \
  --config "$config_path" \
  --dataset "$dataset_path"
validation_status=$?
if ((validation_status != 0)); then
  exit "$validation_status"
fi

overall_status=0

run_stage() {
  local name="$1"
  shift
  printf '\n==> %s (concurrency=%s)\n' "$name" "$concurrency"
  "$@"
  local stage_status=$?
  if ((stage_status != 0)); then
    printf 'Stage failed or has incomplete cases: %s (exit=%s)\n' "$name" "$stage_status" >&2
    if ((overall_status == 0)); then
      overall_status="$stage_status"
    fi
  fi
}

run_stage "rollout" \
  npm run --silent bench -- rollout \
    --config "$config_path" \
    --dataset "$dataset_path" \
    --root "$output_root" \
    --rollout-model-key "$rollout_model_key" \
    --concurrency "$concurrency"

run_stage "usability reward" \
  npm run --silent bench -- judge \
    --config "$config_path" \
    --dataset "$dataset_path" \
    "${judge_input_args[@]}" \
    --root "$output_root" \
    --rollout-model-key "$rollout_model_key" \
    --judge-model-key "$usability_judge_key" \
    --concurrency "$concurrency"

run_stage "aesthetic reward" \
  npm run --silent bench -- judge \
    --config "$config_path" \
    --dataset "$dataset_path" \
    "${judge_input_args[@]}" \
    --root "$output_root" \
    --rollout-model-key "$rollout_model_key" \
    --judge-model-key "$aesthetic_judge_key" \
    --concurrency "$concurrency"

if ((overall_status != 0)); then
  printf '\nFinished all stages with incomplete or failed cases. Check the summaries above.\n' >&2
  exit "$overall_status"
fi

printf '\nAll rollout and reward stages completed successfully.\n'
