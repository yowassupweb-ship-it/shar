import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("DeepSeek loads only needed tools and reuses the Shar catalog", async () => {
  const requests = [];
  const calls = [];
  const catalog = ["tool_search", "batch", "ask_user", "request_permission", "list_items", "read_item", "tasks_list",
    "files_list", "calendar_list", "special_tool", ...Array.from({ length: 82 }, (_, i) => `unused_${i}`)]
    .map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } }));
  const server = createServer(async (req, res) => {
    const body = await new Promise((resolve) => {
      let raw = "";
      req.on("data", (part) => { raw += part; });
      req.on("end", () => resolve(JSON.parse(raw)));
    });
    if (req.url === "/api/mcp") {
      requests.push(body.method);
      const result = body.method === "tools/list" ? { tools: catalog }
        : body.method === "tools/call" ? body.params.name === "tool_search"
          ? { content: [{ type: "text", text: JSON.stringify({ tools: [{ name: "special_tool" }] }) }],
              structuredContent: { tools: [{ name: "special_tool" }] } }
          : { content: [{ type: "text", text: "found" }] } : {};
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      return;
    }
    calls.push(body.tools?.map((t) => t.function.name) || []);
    const turn = calls.length;
    const delta = turn === 1 ? { tool_calls: [{ index: 0, id: "search", function: { name: "tool_search", arguments: '{"query":"special"}' } }] }
      : turn === 2 ? { tool_calls: [{ index: 0, id: "action", function: { name: "special_tool", arguments: "{}" } }] }
      : { content: "Готово" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: turn < 3 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const temp = mkdtempSync(path.join(os.tmpdir(), "shar-deepseek-test-"));
  process.env.SHAR_NODE_TEST = "1";
  process.env.SHAR_URL = url;
  process.env.SHAR_NODE_TOKEN = "test";
  process.env.SHAR_DEEPSEEK_API = url;
  try {
    const { runDeepSeek } = await import("../app/modules/core_agents/kit/shar-node.mjs");
    const job = { id: "1", userId: "u", threadId: "t1", model: "deepseek-chat", apiKey: "test", prompt: "Сделай дело",
      mcp: { url: `${url}/api/mcp`, token: "test" } };
    const report = { send: () => undefined };
    const first = await runDeepSeek(job, { base: temp }, "", report, { stopped: false, child: null });
    assert.equal(first.text, "Готово");
    assert.equal(first.failure, "");
    assert.equal(calls[0].length, 9);
    assert.ok(!calls[0].includes("special_tool"));
    assert.ok(calls[1].includes("special_tool"));
    assert.ok(requests.includes("tools/list"));
    assert.ok(requests.includes("tools/call"));
    const before = requests.length;
    const second = await runDeepSeek({ ...job, id: "2", threadId: "t2" }, { base: temp }, "", report, { stopped: false, child: null });
    assert.equal(second.text, "Готово");
    assert.equal(requests.length, before); // второй ход не делает initialize и tools/list
  } finally {
    server.close();
    rmSync(temp, { recursive: true, force: true });
  }
});
