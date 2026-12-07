import assert from "node:assert/strict";
import { previewDocument, previewSandbox, readPreviewStorage } from "../lib/kiln/preview.ts";

const { chromium } = await import(process.env.KILN_PLAYWRIGHT_MODULE ?? "playwright");
const channel = process.env.KILN_BROWSER_CHANNEL;
const browser = await chromium.launch({ headless: true, ...(channel && { channel }) });
const page = await browser.newPage();
let unexpectedRequests = 0;
const fixtureOrigin = "http://kiln.test";
await page.route(`${fixtureOrigin}/**`, async route => {
  if (new URL(route.request().url()).pathname !== "/preview") {
    unexpectedRequests++;
    return route.abort();
  }
  await route.fulfill({ contentType: "text/html", body: `<iframe width="320" height="240" sandbox="${previewSandbox}"></iframe>` });
});

async function openFixture(source, storage = []) {
  await page.goto(`${fixtureOrigin}/preview`);
  const instanceId = crypto.randomUUID();
  await page.locator("iframe").evaluate((frame, { html, id }) => {
    window.previewEvents = [];
    window.addEventListener("message", event => {
      if (event.origin === "null" && event.source === frame.contentWindow &&
        event.data?.type === "kiln-preview" && event.data.instanceId === id) window.previewEvents.push(event.data);
    });
    frame.srcdoc = html;
  }, { html: previewDocument(source, "kilnfixture", { instanceId, storage }), id: instanceId });
  await page.waitForFunction(() => window.previewEvents.some(event => event.state === "loaded" || event.state === "error"));
  return page.frameLocator("iframe");
}

const todo = {
  html: '<form><input required aria-label="任务"><button>添加</button></form><button id="remaining">仅未完成</button><ul></ul>',
  css: "",
  javascript: `const form = document.querySelector("form");
const input = form.querySelector("input");
const list = document.querySelector("ul");
let items = JSON.parse(localStorage.getItem("tasks") ?? "[]");
let remaining = false;
function render() {
  list.replaceChildren();
  items.forEach((item, index) => {
    if (remaining && item.done) return;
    const li = document.createElement("li");
    li.textContent = item.text;
    const toggle = document.createElement("button");
    toggle.textContent = item.done ? "撤销完成" : "完成";
    toggle.onclick = () => { item.done = !item.done; save(); };
    const remove = document.createElement("button");
    remove.textContent = "删除";
    remove.onclick = () => { items.splice(index, 1); save(); };
    li.append(toggle, remove);
    list.append(li);
  });
}
function save() { localStorage.setItem("tasks", JSON.stringify(items)); render(); }
form.action = "/unexpected-form";
form.addEventListener("submit", () => {
  items.push({ text: input.value, done: false });
  input.value = "";
  save();
});
document.querySelector("#remaining").onclick = () => { remaining = !remaining; render(); };
render();`,
};

try {
  let frame = await openFixture(todo);
  await frame.getByRole("textbox", { name: "任务" }).fill("按钮新增");
  await frame.getByRole("button", { name: "添加" }).click();
  await frame.getByRole("textbox", { name: "任务" }).fill("回车新增");
  await frame.getByRole("textbox", { name: "任务" }).press("Enter");
  assert.equal(await frame.locator("li").count(), 2);
  await frame.locator("li").first().getByRole("button", { name: "完成", exact: true }).click();
  await frame.getByRole("button", { name: "仅未完成" }).click();
  assert.deepEqual(await frame.locator("li").allTextContents(), ["回车新增完成删除"]);
  await frame.getByRole("button", { name: "删除" }).click();
  assert.equal(await frame.locator("li").count(), 0);
  await page.waitForFunction(() => window.previewEvents.filter(event => event.state === "storage").length === 4);
  const snapshot = await page.evaluate(() => window.previewEvents.filter(event => event.state === "storage").at(-1).serialized);
  const stored = readPreviewStorage(snapshot);
  assert.deepEqual(stored, [["tasks", JSON.stringify([{ text: "按钮新增", done: true }])]]);
  frame = await openFixture(todo, stored);
  assert.deepEqual(await frame.locator("li").allTextContents(), ["按钮新增撤销完成删除"]);
  frame = await openFixture(todo);
  assert.equal(await frame.locator("li").count(), 0);

  frame = await openFixture({
    html: '<div id="board" tabindex="0"><output>8</output></div><p id="isolation"></p>',
    css: '#board{display:grid;grid-template-columns:repeat(4,40px);grid-template-rows:repeat(4,40px)} output{grid-area:1/1; background:#ffd48c}',
    javascript: `const cell = document.querySelector("output");
const board = document.querySelector("#board");
board.addEventListener("keydown", event => {
  if (event.key !== "ArrowRight" && event.key !== "ArrowDown") return;
  event.preventDefault();
  if (event.key === "ArrowRight") cell.style.gridColumn = "4";
  if (event.key === "ArrowDown") cell.style.gridRow = "4";
});
let isolated = false;
try { void parent.document.title; } catch (error) { isolated = error.name === "SecurityError"; }
document.querySelector("#isolation").textContent = String(isolated);
fetch("${fixtureOrigin}/unexpected-network").catch(() => {});`,
  });
  const cell = frame.locator("output");
  const before = await cell.boundingBox();
  const board = frame.locator("#board");
  await board.press("ArrowRight");
  await board.press("ArrowDown");
  const after = await cell.boundingBox();
  assert.equal(after.x - before.x, 120);
  assert.equal(after.y - before.y, 120);
  assert.equal(await frame.locator("#isolation").textContent(), "true");
  assert.equal(unexpectedRequests, 0);

  await openFixture({ html: "<p>故障诊断</p>", css: "", javascript: 'throw new Error("测试诊断");' });
  const failure = await page.evaluate(() => window.previewEvents.find(event => event.state === "error"));
  assert.match(failure.message, /测试诊断/);
  assert.equal(failure.phase, "startup");
  assert.equal(readPreviewStorage(JSON.stringify([["tasks", "数据".repeat(32_768)]])), null);
  assert.equal(readPreviewStorage('{"tasks":"错误格式"}'), null);
  console.log("通过：隔离 Chrome 点击与回车新增、完成与筛选、删除、刷新恢复、独立存储、二维网格键盘坐标、CSP 和启动错误诊断。");
} finally {
  await browser.close();
}
