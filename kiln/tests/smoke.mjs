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
const startedAt = reopened.data.runs[0].startedAt;
assert.ok(Number.isSafeInteger(startedAt) && startedAt > 0 && startedAt <= Date.now());
const outcome = await complete(created.data.runId, reopened.data.runs[0].step);
assert.equal(outcome.startedAt, startedAt);
assert.equal(outcome.events.filter(event => event.kind === "tool.succeeded").length, 4);
const report = outcome.files.find(file => file.kind === "markdown");
const app = outcome.files.find(file => file.kind === "web");
assert.ok(report && app);
assert.equal(outcome.canSaveWorkflow, true);
const workflow = (await request(`/api/runs/${created.data.runId}/workflows`, { method: "POST" })).data;
assert.deepEqual(workflow.spec, { groupBy: "配送区", column: "入账额", operation: "sum" });
assert.equal((await request("/api/workflows")).data[0].id, workflow.id);
assert.equal((await request(`/api/runs/${created.data.runId}/workflows`, { method: "POST" })).data.id, workflow.id);
const reportFile = await request(`/api/files/${report.id}`);
assert.match(reportFile.data.content, /20\.2/);
await request(`/api/files/${app.id}`, { auth: false, status: 401 });
const outsider = await request("/api/threads", { method: "POST", auth: false, status: 201 });
const ownerCookie = cookie;
cookie = outsider.response.headers.get("set-cookie")?.split(";")[0];
await request(`/api/threads/${thread}`, { status: 404 });
await request(`/api/files/${app.id}`, { status: 404 });
assert.deepEqual((await request("/api/workflows")).data, []);
await request(`/api/files/${app.id}/quality`, { status: 404 });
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

const style = await request(`/api/threads/${thread}/runs`, {
  body: { text: "样式回归", requestId: crypto.randomUUID(), artifactFileId: revised.files[0].id }, status: 202,
});
await request(`/api/files/${app.id}/restore`, { method: "POST", status: 409 });
const styled = (await complete(style.data.runId)).files[0];
assert.equal(styled.artifactId, app.artifactId);
assert.equal(styled.version, 3);
const styledFile = await request(`/api/files/${styled.id}`);
assert.equal(styledFile.data.content.html, revision.data.content.html);
assert.equal(styledFile.data.content.javascript, revision.data.content.javascript);
assert.match(styledFile.data.content.css, /navy/);
const plan = { id: "dashboard", title: "验证筛选", steps: [{ type: "ready" }, { type: "text", target: "#total", value: "20.2" }] };
const passed = { status: "passed", detail: "观察到预期内容。" };
const observations = [passed, passed];
await request(`/api/files/${revised.files[0].id}/quality`, { body: { plan, observations, mode: "replace" } });
const hydrated = await request(`/api/files/${styled.id}/quality`);
assert.deepEqual(hydrated.data.plan, plan);
assert.equal(hydrated.data.report, null);
await request(`/api/files/${styled.id}/quality`, { body: { plan, observations, mode: "verify" } });
await request(`/api/files/${styled.id}/quality`, { body: { plan: { ...plan, title: "过时计划" }, observations, mode: "verify" }, status: 409 });
const comparison = await request(`/api/files/${styled.id}/compare?base=${revised.files[0].id}`);
assert.deepEqual(comparison.data.before.plan, comparison.data.after.plan);
assert.deepEqual(comparison.data.fields.filter(field => field.before !== field.after).map(field => field.name), ["css"]);
const [restored, duplicateRestore] = await Promise.all([0, 1].map(() =>
  request(`/api/files/${app.id}/restore`, { method: "POST" })));
assert.equal(restored.data.version, 4);
assert.equal(restored.data.artifactId, app.artifactId);
assert.equal(duplicateRestore.data.id, restored.data.id);
assert.deepEqual((await request(`/api/files/${restored.data.id}`)).data.content, historical.data.content);
assert.deepEqual((await request(`/api/files/${styled.id}`)).data.content, styledFile.data.content);
assert.ok((await request(`/api/threads/${thread}`)).data.restoredFiles.some(file => file.id === restored.data.id));
cookie = outsider.response.headers.get("set-cookie")?.split(";")[0];
await request(`/api/files/${app.id}/restore`, { method: "POST", status: 404 });
cookie = ownerCookie;

const interrupted = await request(`/api/threads/${thread}/runs`, {
  body: { text: "断流保留回归", requestId: crypto.randomUUID() }, status: 202,
});
const interruptedPath = `/api/runs/${interrupted.data.runId}`;
await request(`${interruptedPath}/advance`, { body: { step: 0 } });
await request(`${interruptedPath}/advance`, { body: { step: 1 }, status: 503 });
const recovered = await request(`${interruptedPath}/advance`, { body: { step: 1 } });
assert.equal(recovered.data.status, "succeeded");
assert.match(recovered.data.reply, /模型未能生成最终说明/);
assert.equal(recovered.data.files.length, 1);
assert.ok(recovered.data.events.some(event => event.kind === "run.recovered"));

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
assert.equal(savedRun.data.startedAt, snapshot.startedAt);

const replayForm = new FormData();
replayForm.set("file", new File(["配送区,入账额\n西区,2\n东区,5\n"], "new-data.csv", { type: "text/csv" }));
const replayData = await request(`/api/threads/${thread}/files`, { body: replayForm, status: 201 });
const workflowRun = await request(`/api/threads/${thread}/runs`, {
  body: { text: "换表复跑", workflowId: workflow.id, attachmentIds: [replayData.data.id], requestId: crypto.randomUUID() }, status: 202,
});
const workflowResult = await complete(workflowRun.data.runId);
assert.match(workflowResult.reply, /\*\*7\*\*/);
assert.deepEqual(workflowResult.files.map(file => file.kind).sort(), ["markdown", "web"]);
console.log("通过：Worker 与 D1 接口、隔离、局部修改与恢复、验收计划继承、版本对比、CSV 换表复跑和 SSE 持久化。");
