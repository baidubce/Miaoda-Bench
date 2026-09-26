import http from "node:http";

const port = Number(process.env.PORT ?? "18080");

function completion(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const request = messages.find((message) => message?.role === "user")?.content ?? "";
  const createdApp = messages.some((message) => message?.role === "tool");

  if (!createdApp) {
    const fixtures = [
      {
        marker: "e2e-vanilla",
        path: "index.html",
        content: "<!doctype html><html><head><meta charset=\"utf-8\"><title>e2e-vanilla</title></head><body><h1>e2e-vanilla</h1></body></html>"
      },
      {
        marker: "e2e-react",
        path: "src/App.tsx",
        content: "export default function App() { return <main><h1>e2e-react</h1></main>; }\n"
      },
      {
        marker: "e2e-next",
        path: "src/app/page.tsx",
        content: "export default function Page() { return <main><h1>e2e-next</h1></main>; }\n"
      }
    ];
    const fixture = fixtures.find((value) => String(request).includes(value.marker));
    if (!fixture) throw new Error("unknown fixture request");
    return {
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0,
            id: "fixture-create-app",
            function: {
              name: "create_file",
              arguments: JSON.stringify({
                path: fixture.path,
                content: fixture.content
              })
            }
          }]
        },
        finish_reason: "tool_calls"
      }]
    };
  }

  return {
    choices: [{ index: 0, delta: { content: "Finished." }, finish_reason: "stop" }]
  };
}

const server = http.createServer((request, response) => {
  if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
    response.writeHead(404).end("not found");
    return;
  }
  if (request.headers.authorization !== "Bearer fixture-secret") {
    response.writeHead(401).end("unauthorized");
    return;
  }
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      response.end(`data: ${JSON.stringify(completion(body))}\n\ndata: [DONE]\n\n`);
    } catch {
      response.writeHead(400).end("invalid request");
    }
  });
});

server.listen(port, "0.0.0.0", () => process.stdout.write("ready\n"));
