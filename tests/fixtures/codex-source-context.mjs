import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import path from "node:path";
import { runCodexEvaluator } from "/app/dist/judge/evaluator.js";
import { chownTree } from "/app/dist/runtime/process.js";

const root = await fs.mkdtemp("/var/tmp/code-arena-source-context-");
const marker = "CODE_ARENA_GENERATED_SOURCE_CONTEXT_MARKER";
const rejection = "Source context fixture captured request";
const requests = [];
const server = http.createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  requests.push({ url: request.url, body: Buffer.concat(chunks).toString("utf8") });
  response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
    error: { message: rejection, type: "invalid_request_error" }
  }));
});
try {
  await fs.chmod(root, 0o711);
  const source = path.join(root, "source");
  const work = path.join(root, "evaluator");
  await fs.mkdir(source, { mode: 0o700 });
  await fs.mkdir(work, { mode: 0o700 });
  await fs.writeFile(path.join(source, "AGENTS.md"), marker + "\n");
  await chownTree(source, 10003, 10003);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  await assert.rejects(runCodexEvaluator({
    work_dir: work, app_url: "http://127.0.0.1:3000",
    case: { case_id: "source-context", template_id: "react-vite-tailwind", query: "Evaluate the running application.", prd: "" },
    judge_key: "usability.fixture", model_id: "fixture-model", endpoint: `http://127.0.0.1:${server.address().port}`,
    credential: "fixture-key", reasoning_effort: "none", timeout_ms: 10_000,
    max_output_bytes: 10_000, signal: new AbortController().signal, uid: 10003, gid: 10003
  }), (error) => String(error).includes(rejection));
  assert(requests.some((request) => request.url === "/v1/responses"), "No Responses API request captured");
  for (const request of requests) JSON.parse(request.body);
  assert(requests.every((request) => !request.body.includes(marker)), "Generated source entered evaluator context");
  console.log(JSON.stringify({ requests: requests.length, source_marker_absent: true, expected_fixture_rejection: true }));
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(root, { recursive: true, force: true });
}
