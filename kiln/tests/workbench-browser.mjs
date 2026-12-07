import assert from "node:assert/strict";

const { chromium } = await import(process.env.KILN_PLAYWRIGHT_MODULE ?? "playwright");
const channel = process.env.KILN_BROWSER_CHANNEL;
const base = process.env.KILN_TEST_ORIGIN ?? "http://127.0.0.1:8787";
assert.match(base, /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/, "Use a local Worker with the fixture model.");
const browser = await chromium.launch({ headless: true, ...(channel && { channel }) });
const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
const input = page.getByRole("textbox", { name: "描述要完成的任务" });
const preview = page.getByRole("complementary", { name: "成果预览" });
const panel = page.getByRole("region", { name: "成果验收与回归" });
const frame = page.frameLocator(".preview iframe");
const steps = panel.getByRole("list", { name: "验收结果" });

async function start(prompt, button = "开始任务") {
  await input.fill(prompt);
  await page.getByRole("button", { name: button, exact: true }).click();
}

async function open(name, version) {
  const card = page.locator("button.file-card").filter({ hasText: name }).filter({ hasText: `第 ${version} 版` });
  await card.click();
  await preview.getByText(`第 ${version} 版`, { exact: true }).waitFor();
  await panel.getByLabel("验收计划").waitFor({ state: "attached" });
}

async function newThread() {
  await page.getByRole("link", { name: "新任务" }).click();
  await page.getByRole("heading", { name: "今天想完成什么？" }).waitFor();
}

async function attach(name, body) {
  await page.locator("input[type=file]").setInputFiles({ name, mimeType: "text/csv", buffer: Buffer.from(body) });
}

try {
  await page.goto(base, { waitUntil: "networkidle" });
  await start("验收待办夹具");
  await open("待办验收夹具.html", 1);
  await panel.getByText("1 / 1 项通过").waitFor();
  await panel.getByText("验收步骤、回归录制与版本对比").click();
  await panel.getByLabel("验收计划").selectOption("todo");
  await panel.getByRole("button", { name: "运行验收", exact: true }).click();
  await steps.getByText("失败", { exact: true }).waitFor();
  await steps.getByText("没有出现「Kiln 示例甲」", { exact: false }).waitFor();
  await panel.getByRole("button", { name: "录制复现步骤" }).click();
  const todo = frame.getByRole("textbox", { name: "待办" });
  await todo.pressSequentially("regression item");
  await frame.getByRole("button", { name: "添加" }).click();
  const recorded = panel.getByRole("list", { name: "已录制操作" });
  await recorded.getByText("点击", { exact: true }).waitFor();
  await recorded.getByText("输入示例数据", { exact: true }).waitFor();
  await panel.getByRole("button", { name: "结束录制" }).click();
  await panel.getByLabel("最后应出现的文字").fill("regression item");
  await panel.getByLabel("刷新后仍应出现").check();
  await panel.getByRole("button", { name: "保存并运行回归" }).click();
  await steps.getByText("没有出现「regression item」", { exact: false }).waitFor();

  await panel.getByRole("button", { name: "按验收结果修复" }).click();
  await start("验收修复夹具", "发送");
  await open("待办验收夹具.html", 2);
  await panel.getByText("6 / 6 项通过").waitFor();
  assert.equal(await frame.getByText("regression item", { exact: true }).count(), 0, "The test modifies only its own preview storage");
  await panel.getByText("验收步骤、回归录制与版本对比").click();
  await panel.getByRole("button", { name: "对比", exact: true }).click();
  await panel.getByRole("region", { name: "版本对比结果" }).getByText("失败 → 通过", { exact: true }).waitFor();

  await preview.getByRole("button", { name: "修复预览" }).click();
  await start("样式回归", "发送");
  await open("待办验收夹具.html", 3);
  await panel.getByText("6 / 6 项通过").waitFor();
  await panel.getByText("验收步骤、回归录制与版本对比").click();
  await panel.getByRole("button", { name: "对比", exact: true }).click();
  const diff = panel.getByRole("region", { name: "版本对比结果" });
  await diff.locator(".quality-fields li").filter({ hasText: "CSS" }).getByText("已修改").waitFor();
  await diff.locator(".quality-fields li").filter({ hasText: "JavaScript" }).getByText("一致").waitFor();
  await diff.getByText("6 / 6 项通过 → 6 / 6 项通过").waitFor();

  await newThread();
  await start("验收网格夹具");
  await open("数字网格验收夹具.html", 1);
  await panel.getByText("1 / 1 项通过").waitFor();
  await panel.getByText("验收步骤、回归录制与版本对比").click();
  await panel.getByLabel("验收计划").selectOption("grid");
  await panel.getByRole("button", { name: "运行验收", exact: true }).click();
  await panel.getByText("8 / 8 项通过").waitFor();
  await steps.getByText("位置变化 35px / 0px。", { exact: true }).waitFor();
  await steps.getByText("位置变化 0px / 35px。", { exact: true }).waitFor();

  await newThread();
  await attach("sales.csv", "地区,金额\n西,2\n东,8\n");
  await start("按地区汇总销售数据并生成看板");
  await page.getByRole("button", { name: "保存为 CSV 工作流" }).click();
  await page.getByText("已保存", { exact: true }).waitFor();
  await newThread();
  await page.reload({ waitUntil: "networkidle" });
  await page.getByRole("button", { name: "工作流", exact: true }).click();
  await page.getByRole("region", { name: "已保存的工作流" }).getByRole("button", { name: /按地区汇总销售数据/ }).click();
  assert.equal(await page.getByRole("button", { name: "运行工作流" }).isDisabled(), true);
  await attach("new-sales.csv", "地区,金额\n西,12\n东,7\n");
  await page.getByRole("button", { name: "运行工作流" }).click();
  await open("CSV 工作流看板.html", 1);
  await panel.getByText("4 / 4 项通过").waitFor();
  await frame.getByText("全部 · 求和 19", { exact: true }).waitFor();
  await frame.getByRole("combobox", { name: "分组" }).selectOption({ label: "西" });
  await frame.getByText("西 · 求和 12", { exact: true }).waitFor();
  console.log("通过：真实 Chrome 验收卡、录制回归、修复后重放、CSS 和行为对比、网格坐标与 CSV 换表复跑。");
} finally {
  await browser.close();
}
