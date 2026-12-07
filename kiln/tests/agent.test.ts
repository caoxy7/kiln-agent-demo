import assert from "node:assert/strict";
import test from "node:test";
import { executeStep } from "../lib/kiln/agent.ts";
import { analyzeCsv } from "../lib/kiln/csv.ts";
import { limits, type Model, type ModelMessage } from "../lib/kiln/contracts.ts";
import { previewDocument } from "../lib/kiln/preview.ts";
import { collectSearchSources, deepSeekSearch } from "../lib/kiln/search.ts";
import { executeTool, type ToolStore } from "../lib/kiln/tools.ts";

const empty: ToolStore = { read: async () => null, latest: async () => null };
const signal = new AbortController().signal;
const modelTool = (id: string, name: string, input: object): Model => async () => ({
  role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(input) } }],
});

test("CSV uses actual headers and decimal arithmetic, and reports skipped rows", () => {
  const result = analyzeCsv('\uFEFF分区,订单额\n"北,区",0.10\n"北,区",0.20\n南区,-0.15\n南区,n/a\n', {
    groupBy: "分区", column: "订单额", operation: "sum",
  });
  assert.equal(result.total, "0.15");
  assert.deepEqual(result.groups.map(row => [row.label, row.value]), [["北,区", "0.3"], ["南区", "-0.15"]]);
  assert.equal(result.skippedRows, 1);
  assert.throws(() => analyzeCsv("a,b\nx,1", { groupBy: "missing", column: "b", operation: "sum" }), /找不到指定列/);
});

test("tool errors go back to the model with the matching call ID", async () => {
  const step = await executeStep({
    model: modelTool("one", "read_file", { fileId: crypto.randomUUID() }),
    messages: [], store: empty, toolCount: 0, step: 0, signal,
  });
  assert.equal(step.status, "pending");
  assert.equal(step.events[0].kind, "tool.failed");
  const error = step.messages[1];
  assert.equal(error.role, "tool");
  if (error.role === "tool") {
    assert.equal(error.tool_call_id, "one");
    assert.equal(JSON.parse(error.content).error, "FILE_NOT_FOUND");
  }
});

test("validation prevents invalid JS drafts and preserves a revision's artifact ID", async () => {
  const artifactId = crypto.randomUUID();
  const original = { id: crypto.randomUUID(), name: "工具.html", version: 1, kind: "web" as const, artifactId };
  const store: ToolStore = { ...empty, latest: async id => id === artifactId ? original : null };
  const request = { name: "工具", kind: "web", artifactId, html: "<p>工具</p>", css: "" };
  const invalid = await executeStep({
    model: modelTool("bad", "write_artifact", { ...request, javascript: "const =" }),
    messages: [], store, toolCount: 0, step: 0, signal,
  });
  assert.deepEqual(invalid.drafts, []);
  assert.equal(invalid.events[0].kind, "tool.failed");
  const fixed = await executeStep({
    model: modelTool("good", "write_artifact", { ...request, javascript: "document.querySelector('p').textContent = '已更新'" }),
    messages: invalid.messages, store, toolCount: 1, step: 1, signal,
  });
  assert.equal(fixed.drafts[0].artifactId, artifactId);
  assert.equal(fixed.drafts[0].version, 2);
  assert.equal(fixed.drafts[0].parentId, original.id);
});

test("reads a section via artifact ID and updates only the requested fields", async () => {
  const artifactId = crypto.randomUUID();
  const source = { html: "<h1>请操作</h1>", css: "h1{color:blue}", javascript: "document.body.dataset.ready = 'yes';" };
  const file = { id: crypto.randomUUID(), name: "示例.html", artifactId, version: 1, kind: "web" as const, content: source };
  const store: ToolStore = { read: async id => id === file.id ? file : null, latest: async id => id === artifactId ? file : null };
  const read = await modelTool("read", "read_file", { fileId: artifactId, section: "css", length: 20_000 })([], [], signal);
  assert.equal((await executeTool(read.tool_calls![0], store, 0)).output.content, source.css);
  const style = await modelTool("style", "update_artifact", { artifactId, css: "h1{color:cyan}" })([], [], signal);
  const result = await executeTool(style.tool_calls![0], store, 0);
  assert.deepEqual(result.draft?.content, { ...source, css: "h1{color:cyan}" });
  assert.equal(result.draft?.version, 2);
  const wrong = await executeStep({ model: modelTool("wrong", "update_artifact", { artifactId, css: "changed" }),
    messages: [], store, toolCount: 0, step: 0, signal, targetArtifactId: crypto.randomUUID() });
  assert.equal(wrong.events[0].kind, "tool.failed");
  assert.equal(wrong.drafts.length, 0);
});

test("pure replies, clarification, and budget limits are separate terminal states", async () => {
  const answer: ModelMessage = { role: "assistant", content: "答复" };
  const result = await executeStep({ model: async () => answer, messages: [], store: empty, toolCount: 0, step: 0, signal });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.events, []);
  const ask = modelTool("clarify", "ask_user", { question: "应按实收还是应收金额汇总？" });
  assert.equal((await executeStep({ model: ask, messages: [], store: empty, toolCount: 0, step: 0, signal })).status, "needs_input");
  assert.equal((await executeStep({ model: ask, messages: [], store: empty, toolCount: limits.toolCalls, step: 0, signal })).status, "failed");
});

test("the preview embeds the payload as data behind CSP", () => {
  const raw = '</script><script>console.log("literal data")</script>';
  const output = previewDocument({ html: raw, css: "", javascript: "document.body.dataset.loaded = 'yes'" }, "preview-test");
  assert.ok(output.includes("default-src 'none'"));
  assert.ok(output.includes("script-src 'nonce-previewtest'"));
  assert.equal(output.includes(raw), false);
  assert.equal(output.match(/<script\b/g)?.length, 1);
});

test("web search sends the public query, drops unusable links, and preserves citation numbers", async t => {
  let searches = 0;
  const official = { title: "Official release", url: "https://release.example/announcement#top",
    snippet: "Official release details", published_at: "2026-11-19T00:00:00Z" };
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://api.deepseek.com/chat/completions");
    const payload = JSON.parse(String(options.body));
    assert.equal(payload.model, "deepseek-flash");
    assert.deepEqual(payload.tools, [{ type: "deepseek_web_search" }]);
    assert.match(payload.messages[0].content, /release date/);
    searches++;
    return Response.json({ choices: [{ message: {
      annotations: [{ url_citation: { url: official.url } }],
      server_tool_calls: [{ calls: [{ status: "completed", sources: [official, { ...official, url: "javascript:alert(1)" },
        ...(searches > 1 ? [{ ...official, title: "Official notes", url: "https://release.example/notes" }] : []),
      ] }] }],
    } }] });
  });
  const search = deepSeekSearch("fixture");
  const first = await executeStep({
    model: modelTool("search-first", "web_search", { query: "release date" }), messages: [], store: empty,
    toolCount: 0, step: 0, signal, webSearch: search,
  });
  const second = await executeStep({
    model: modelTool("search-second", "web_search", { query: "release date" }), messages: first.messages, store: empty,
    toolCount: 1, step: 1, signal, webSearch: search,
  });
  assert.match(first.events[0].message, /找到 1 个来源/);
  assert.match(second.events[0].message, /找到 2 个来源/);
  assert.deepEqual(collectSearchSources([...first.messages, ...second.messages]).map(source => [source.id, source.url]), [
    [1, "https://release.example/announcement"],
    [2, "https://release.example/notes"],
  ]);
});

test("web search reports failures without inventing citations", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 429 }));
  const result = await executeStep({
    model: modelTool("search", "web_search", { query: "latest release" }), messages: [], store: empty,
    toolCount: 0, step: 0, signal, webSearch: deepSeekSearch("fixture"),
  });
  assert.equal(result.events[0].kind, "tool.failed");
  assert.match(result.events[0].message, /限速/);
  assert.deepEqual(collectSearchSources(result.messages), []);
});
