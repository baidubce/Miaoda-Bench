#!/usr/bin/env bash

set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/smoke-aesthetic-visual.sh [options]

Run a real Codex visual smoke against a deterministic app inside the Judge image.
This is an opt-in manual check and is not part of normal CI.

Required environment:
  CODE_ARENA_AESTHETIC_VISUAL_SMOKE=1   Explicitly enable the real model call

Required options:
  --judge-image IMAGE                   Judge image to run
  --model MODEL                         Codex evaluator model ID
  --endpoint URL                        OpenAI Responses-compatible endpoint
  --credential-env NAME                 Name of an exported credential variable
  -h, --help                            Show this help

The script keeps raw Codex JSONL, its final message, and both viewport screenshots
under /var/tmp. Review the JSONL manually to confirm that Codex called view_image
for both screenshots; the script deliberately does not parse Codex events.
EOF
}

fail() {
  printf '%s\n' "$1" >&2
  exit 2
}

if (($# == 1)) && [[ "$1" == "-h" || "$1" == "--help" ]]; then
  usage
  exit 0
fi

judge_image=""
model=""
endpoint=""
credential_env=""

while (($# > 0)); do
  case "$1" in
    --judge-image|--model|--endpoint|--credential-env)
      if (($# < 2)) || [[ -z "$2" || "$2" == --* ]]; then
        fail "Option $1 requires a value."
      fi
      case "$1" in
        --judge-image) judge_image="$2" ;;
        --model) model="$2" ;;
        --endpoint) endpoint="$2" ;;
        --credential-env) credential_env="$2" ;;
      esac
      shift 2
      ;;
    -h|--help)
      fail "$1 must be used alone."
      ;;
    *)
      fail "Unknown option: $1"
      ;;
  esac
done

[[ -n "$judge_image" ]] || fail "--judge-image is required."
[[ -n "$model" ]] || fail "--model is required."
[[ -n "$endpoint" ]] || fail "--endpoint is required."
[[ -n "$credential_env" ]] || fail "--credential-env is required."
[[ "${CODE_ARENA_AESTHETIC_VISUAL_SMOKE:-}" == "1" ]] ||
  fail "Set CODE_ARENA_AESTHETIC_VISUAL_SMOKE=1 to enable this real model call."
[[ "$credential_env" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || fail "--credential-env must be an environment variable name."
[[ -n "${!credential_env-}" ]] || fail "Credential environment variable $credential_env is not set."

if ! normalized_endpoint=$(CODE_ARENA_SMOKE_ENDPOINT="$endpoint" node <<'NODE'
const raw = process.env.CODE_ARENA_SMOKE_ENDPOINT ?? "";
try {
  const url = new URL(raw);
  const authority = raw.match(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/)?.[1];
  if (raw.length > 2_000 || !["http:", "https:"].includes(url.protocol) ||
      authority === undefined || authority.length === 0 ||
      authority.includes("@") || url.username || url.password || raw.includes("?") || raw.includes("#")) {
    throw new Error("invalid endpoint");
  }
  let pathname = url.pathname.replace(/\/+$/, "");
  if (pathname.endsWith("/chat/completions")) pathname = pathname.slice(0, -"/chat/completions".length);
  if (!pathname.endsWith("/v1")) pathname += "/v1";
  url.pathname = pathname || "/v1";
  process.stdout.write(url.toString());
} catch {
  process.exit(1);
}
NODE
); then
  fail "--endpoint must be an HTTP(S) URL without user information, query, or fragment."
fi

run_dir=$(mktemp -d /var/tmp/code-arena-aesthetic-visual.XXXXXX)
chmod 0777 "$run_dir"
mkdir -p "$run_dir/site"

cat > "$run_dir/site/index.html" <<'HTML'
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Signal Desk</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; color: #18201d; background: #f4f6f2; font: 16px/1.5 Arial, sans-serif; }
    header { display: flex; justify-content: space-between; align-items: center; padding: 20px 7vw; border-bottom: 1px solid #ccd3cd; }
    strong { font-size: 20px; }
    nav { display: flex; gap: 24px; }
    main { width: min(1120px, 86vw); margin: 64px auto; display: grid; grid-template-columns: 1.25fr .75fr; gap: 48px; }
    h1 { max-width: 680px; margin: 0 0 20px; font: 700 56px/1.05 Georgia, serif; }
    .lede { max-width: 620px; color: #4d5a54; font-size: 19px; }
    button { margin-top: 24px; padding: 12px 18px; border: 0; background: #c7392f; color: white; font-weight: 700; cursor: pointer; }
    aside { padding: 28px; border-left: 5px solid #1c6b58; background: white; box-shadow: 0 12px 30px #1b342718; }
    .metric { display: flex; justify-content: space-between; padding: 15px 0; border-bottom: 1px solid #e0e5e1; }
    .metric:last-child { border: 0; }
    #status { min-height: 24px; margin-top: 16px; color: #1c6b58; font-weight: 700; }
    @media (max-width: 620px) {
      header { padding: 16px 20px; }
      nav { display: none; }
      main { width: auto; margin: 36px 20px; grid-template-columns: 1fr; gap: 30px; }
      h1 { font-size: 39px; }
      aside { border-left-width: 4px; }
    }
  </style>
</head>
<body>
  <header><strong>Signal Desk</strong><nav><span>Overview</span><span>Reports</span><span>Team</span></nav></header>
  <main>
    <section>
      <h1>Decisions start with a clear signal.</h1>
      <p class="lede">A compact operational dashboard for reviewing service health, response time, and active incidents.</p>
      <button id="review">Review current status</button>
      <p id="status" aria-live="polite"></p>
    </section>
    <aside aria-label="Current metrics">
      <div class="metric"><span>Availability</span><b>99.98%</b></div>
      <div class="metric"><span>Median response</span><b>184 ms</b></div>
      <div class="metric"><span>Open incidents</span><b>2</b></div>
    </aside>
  </main>
  <script>document.querySelector('#review').addEventListener('click', () => { document.querySelector('#status').textContent = 'Status reviewed: two incidents need attention.'; });</script>
</body>
</html>
HTML

cat > "$run_dir/server.mjs" <<'NODE'
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

const page = await readFile("/smoke/site/index.html");
createServer((request, response) => {
  if (request.url !== "/") {
    response.writeHead(404).end("not found");
    return;
  }
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(page);
}).listen(4173, "127.0.0.1", () => process.stdout.write("ready\n"));
NODE

cat > "$run_dir/prompt.txt" <<'PROMPT'
Inspect the live app at http://127.0.0.1:4173 using the installed playwright-cli with Chromium.

1. Open the page, resize to 1280x800, take a screenshot at /smoke/screenshots/pc.png, and call view_image on that exact PNG.
2. Resize to 390x844, reload the page, take a screenshot at /smoke/screenshots/mobile.png, and call view_image on that exact PNG.
3. Interact with the primary button if useful. Base your brief final observations on the pixels you actually viewed.

Both view_image calls are mandatory. Do not infer screenshot contents from HTML or snapshots alone.
PROMPT

cat > "$run_dir/runner.sh" <<'RUNNER'
#!/usr/bin/env bash
set -euo pipefail

mkdir -p /smoke/home /smoke/tmp /smoke/screenshots
chmod 0700 /smoke/home /smoke/tmp
export HOME=/smoke/home
export CODEX_HOME=/smoke/home
export TMPDIR=/smoke/tmp
export PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
export NO_COLOR=1
credential_value=$(printenv "$CODE_ARENA_SMOKE_CREDENTIAL_ENV")
export OPENAI_API_KEY="$credential_value"
if [[ "$CODE_ARENA_SMOKE_CREDENTIAL_ENV" != "OPENAI_API_KEY" ]]; then
  unset "$CODE_ARENA_SMOKE_CREDENTIAL_ENV"
fi

node /smoke/server.mjs > /smoke/app.log 2>&1 &
server_pid=$!
cleanup() {
  playwright-cli close-all >/dev/null 2>&1 || true
  kill "$server_pid" >/dev/null 2>&1 || true
  wait "$server_pid" >/dev/null 2>&1 || true
}
trap cleanup EXIT

ready=0
for ((attempt = 0; attempt < 100; attempt += 1)); do
  if node -e 'fetch("http://127.0.0.1:4173").then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))'; then
    ready=1
    break
  fi
  sleep 0.1
done
[[ "$ready" == "1" ]] || { printf 'Fixture app did not become ready.\n' >&2; exit 1; }

codex exec --json --ephemeral --ignore-user-config --skip-git-repo-check \
  --dangerously-bypass-approvals-and-sandbox --color never \
  --model "$CODE_ARENA_SMOKE_MODEL" --cd /smoke/site \
  --config model_provider=code_arena_smoke \
  --config 'model_providers.code_arena_smoke.name="Code Arena visual smoke"' \
  --config "model_providers.code_arena_smoke.base_url=\"${CODE_ARENA_SMOKE_ENDPOINT}\"" \
  --config 'model_providers.code_arena_smoke.env_key="OPENAI_API_KEY"' \
  --config 'model_providers.code_arena_smoke.requires_openai_auth=false' \
  --config 'model_providers.code_arena_smoke.wire_api="responses"' \
  --config 'model_reasoning_effort="high"' \
  --config 'shell_environment_policy.inherit=all' \
  --config "shell_environment_policy.exclude=[\"OPENAI_API_KEY\",\"${CODE_ARENA_SMOKE_CREDENTIAL_ENV}\"]" \
  --output-last-message /smoke/final-message.txt - < /smoke/prompt.txt
RUNNER
chmod 0755 "$run_dir/runner.sh"

set +e
docker run --rm --platform linux/amd64 --user 10003:10003 \
  --env "$credential_env" \
  --env CODE_ARENA_SMOKE_CREDENTIAL_ENV="$credential_env" \
  --env CODE_ARENA_SMOKE_MODEL="$model" \
  --env CODE_ARENA_SMOKE_ENDPOINT="$normalized_endpoint" \
  --env PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
  --volume "$run_dir:/smoke" \
  --entrypoint bash "$judge_image" /smoke/runner.sh \
  2>&1 | tee "$run_dir/codex-events.jsonl"
docker_status=${PIPESTATUS[0]}
set -e

printf 'Visual smoke artifacts retained at %s\n' "$run_dir"
if ((docker_status != 0)); then
  exit "$docker_status"
fi

for screenshot in pc.png mobile.png; do
  [[ -s "$run_dir/screenshots/$screenshot" ]] || {
    printf 'Missing screenshot: %s\n' "$run_dir/screenshots/$screenshot" >&2
    exit 1
  }
done
node - "$run_dir/screenshots/pc.png" "$run_dir/screenshots/mobile.png" <<'NODE'
const fs = require("node:fs");
const expected = [[1280, 800], [390, 844]];
for (const [index, file] of process.argv.slice(2).entries()) {
  const png = fs.readFileSync(file);
  if (png.readUInt32BE(16) !== expected[index][0] || png.readUInt32BE(20) !== expected[index][1]) {
    throw new Error(`${file} has unexpected dimensions.`);
  }
}
NODE
printf 'Review %s/codex-events.jsonl and confirm both view_image calls manually.\n' "$run_dir"
