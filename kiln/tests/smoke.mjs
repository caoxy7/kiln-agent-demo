import assert from "node:assert/strict";

const base = process.env.KILN_TEST_ORIGIN ?? "http://127.0.0.1:8787";
let cookie = "";

async function request(path, { body, status = 200, auth = true, method } = {}) {
  const headers = auth && cookie ? { Cookie: cookie } : {};
  if (body && !(body instanceof FormData)) {
    body = JSON.stringify(body);
    headers["Content-Type"] = "application/json";
  }
  const response = await fetch(`${base}${path}`, { headers, body, method: method ?? (body ? "POST" : "GET") });
  const text = await response.text();
  assert.equal(response.status, status, `${path} => ${text.slice(0, 240)}`);
  return { response, text, data: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : null };
}

async function complete(id, firstStep = 0) {
  let current = firstStep;
  for (let attempt = 0; attempt < 8; attempt++) {
    const step = await request(`/api/runs/${id}/advance`, { body: { step: current } });
    if (step.data.status === "succeeded") return step.data;
    assert.equal(step.data.status, "pending", JSON.stringify(step.data));
    current = step.data.step;
  }
  assert.fail("Run did not reach a terminal state");
}

const home = await request("/");
assert.match(home.text, /今天想完成什么/);
const start = await request("/api/threads", { method: "POST", status: 201 });
cookie = start.response.headers.get("set-cookie")?.split(";")[0];
assert.ok(cookie);
const thread = start.data.id;
const form = new FormData();
form.set("file", new File(["配送区,入账额\n西区,0.20\n西区,0.10\n东区,19.90\n"], "different.csv", { type: "text/csv" }));
const upload = await request(`/api/threads/${thread}/files`, { body: form, status: 201 });
const body = { text: "按地区汇总销售营收，写简报并生成看板", requestId: crypto.randomUUID(), attachmentIds: [upload.data.id] };
const created = await request(`/api/threads/${thread}/runs`, { body, status: 202 });
const replay = await request(`/api/threads/${thread}/runs`, { body, status: 202 });
assert.equal(created.data.runId, replay.data.runId);
await request(`/api/threads/${thread}/runs`, { body: { ...body, text: "变更" }, status: 409 });
const [left, right] = await Promise.all([
  request(`/api/runs/${created.data.runId}/advance`, { body: { step: 0 } }),
  request(`/api/runs/${created.data.runId}/advance`, { body: { step: 0 } }),
]);
assert.ok([left.data.status, right.data.status].every(status => ["pending", "running"].includes(status)));
const reopened = await request(`/api/threads/${thread}`);
assert.equal(reopened.data.runs[0].step, 1);
const outcome = await complete(created.data.runId, reopened.data.runs[0].step);
assert.equal(outcome.events.filter(event => event.kind === "tool.succeeded").length, 4);
const report = outcome.files.find(file => file.kind === "markdown");
const app = outcome.files.find(file => file.kind === "web");
assert.ok(report && app);
const reportFile = await request(`/api/files/${report.id}`);
assert.match(reportFile.data.content, /20\.2/);
await request(`/api/files/${app.id}`, { auth: false, status: 401 });
const outsider = await request("/api/threads", { method: "POST", auth: false, status: 201 });
const ownerCookie = cookie;
cookie = outsider.response.headers.get("set-cookie")?.split(";")[0];
await request(`/api/threads/${thread}`, { status: 404 });
await request(`/api/files/${app.id}`, { status: 404 });
cookie = ownerCookie;

const revise = await request(`/api/threads/${thread}/runs`, {
  body: { text: "按营收降序排列看板", requestId: crypto.randomUUID() }, status: 202,
});
const revised = await complete(revise.data.runId);
assert.equal(revised.files[0].artifactId, app.artifactId);
assert.equal(revised.files[0].version, 2);
const historical = await request(`/api/files/${app.id}`);
assert.doesNotMatch(historical.data.content.javascript, /rows\.sort/);
const revision = await request(`/api/files/${revised.files[0].id}`);
assert.match(revision.data.content.javascript, /rows\.sort/);
const download = await request(`/api/files/${revised.files[0].id}?download=1`);
assert.match(download.response.headers.get("content-disposition"), /^attachment/);
assert.match(download.text, /Content-Security-Policy/);

const streamed = await request(`/api/threads/${thread}/runs`, {
  body: { text: "渲染测试", requestId: crypto.randomUUID() }, status: 202,
});
const response = await fetch(`${base}/api/runs/${streamed.data.runId}/advance`, {
  method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json", Accept: "text/event-stream" },
  body: JSON.stringify({ step: 0 }),
});
assert.match(response.headers.get("content-type"), /^text\/event-stream/);
let partial = "";
let snapshot;
let streamedText = "";
let textEvents = 0;
for await (const frame of response.body.pipeThrough(new TextDecoderStream())) {
  partial += frame;
  const events = partial.split("\n\n");
  partial = events.pop();
  for (const data of events) {
    if (!data.startsWith("data: ")) continue;
    const event = JSON.parse(data.slice(6));
    if (event.type === "text") {
      assert.equal(snapshot, undefined);
      assert.equal(typeof event.delta, "string");
      streamedText += event.delta;
      textEvents++;
    } else if (event.type === "snapshot") {
      snapshot = event.run;
    } else assert.fail(JSON.stringify(event));
  }
}
assert.equal(snapshot.status, "succeeded");
assert.match(snapshot.reply, /^## 上线检查/);
assert.ok(textEvents > 1);
assert.equal(streamedText, snapshot.reply);
const savedRun = await request(`/api/runs/${streamed.data.runId}`);
assert.equal(savedRun.data.reply, snapshot.reply);
console.log("通过：真实 Worker 与 D1 接口，重复提交、并发推进、刷新恢复、CSV、跨会话隔离、成果版本、下载及 SSE 持久化。模型使用本地测试适配器。");
