import assert from "node:assert/strict";
import test from "node:test";
import { deepSeek, readModelStream } from "../lib/kiln/model.ts";

function stream(text: string) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let index = 0; index < bytes.length; index += 5) controller.enqueue(bytes.slice(index, index + 5));
      controller.close();
    },
  });
}

function chunk(delta: object, finish_reason?: string) {
  return `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\r\n\r\n`;
}

test("shows visible Markdown chunks and ignores reasoning", async () => {
  const visible: string[] = [];
  const body = stream(": keep-alive\n\n" + chunk({ reasoning_content: "private" }) +
    chunk({ content: "## 测试\n\n" }) + chunk({ content: "**完成**" }) +
    chunk({}, "stop") + "data: [DONE]\n\n");
  const reply = await readModelStream(body, delta => visible.push(delta));
  assert.deepEqual(visible, ["## 测试\n\n", "**完成**"]);
  assert.equal(reply.content, visible.join(""));
});

test("reassembles interleaved tool calls without displaying their arguments", async () => {
  const body = stream(chunk({ tool_calls: [
    { index: 0, id: "first", function: { name: "web_search", arguments: '{"query":' } },
    { index: 1, id: "second", function: { name: "read_file", arguments: '{"fileId":' } },
  ] }) + chunk({ tool_calls: [
    { index: 1, function: { arguments: '"2"}' } },
    { index: 0, function: { arguments: '"测试"}' } },
  ] }) + chunk({}, "tool_calls") + "data: [DONE]\n\n");
  const reply = await readModelStream(body, () => assert.fail("Tool content must stay private"));
  assert.deepEqual(reply.tool_calls?.map(({ id, function: fn }) => [id, fn.name, JSON.parse(fn.arguments)]), [
    ["first", "web_search", { query: "测试" }],
    ["second", "read_file", { fileId: "2" }],
  ]);
});

test("rejects an interrupted provider stream", async () => {
  await assert.rejects(readModelStream(stream(chunk({ content: "部分回复" })), () => {}), { code: "MODEL_STREAM_INTERRUPTED" });
});

test("accepts an explicitly finished response without its optional trailing sentinel", async () => {
  const answer = await readModelStream(stream(chunk({ content: "完整回复" }) + chunk({}, "stop")), () => {});
  assert.equal(answer.content, "完整回复");
});

test("does not accept truncated output in either streaming or JSON compatibility mode", async t => {
  await assert.rejects(readModelStream(stream(chunk({ content: "部分代码" }) + chunk({}, "length")), () => {}), { code: "MODEL_OUTPUT_LIMIT" });
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ finish_reason: "length", message: { content: "部分代码" } }],
  }));
  await assert.rejects(deepSeek("test")([], [], new AbortController().signal), { code: "MODEL_OUTPUT_LIMIT" });
});

test("maps a connection failure before response headers to a recoverable model error", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("connection reset"); });
  await assert.rejects(deepSeek("test")([], [], new AbortController().signal), { code: "MODEL_UNAVAILABLE" });
});
