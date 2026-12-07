import { KilnError, type Model, type ModelMessage, type ToolCall } from "./contracts.ts";
import type { analyzeCsv } from "./csv.ts";

const response = (content: string): Extract<ModelMessage, { role: "assistant" }> => ({ role: "assistant", content });
const call = (name: string, args: object) => ({
  role: "assistant" as const,
  content: null,
  tool_calls: [{ id: crypto.randomUUID(), type: "function", function: { name, arguments: JSON.stringify(args) } }] satisfies ToolCall[],
});

const todoScript = `const form = document.querySelector('form');
const input = document.querySelector('#todo-input');
const list = document.querySelector('ul');
const tasks = JSON.parse(localStorage.getItem('fixtureTasks') ?? '[]');
function render(){ list.replaceChildren(...tasks.map(task => {const li = document.createElement('li'); li.textContent = task; return li;})); }
form.addEventListener('submit', event => { event.preventDefault(); if(!input.value.trim()) return; tasks.push(input.value); localStorage.setItem('fixtureTasks', JSON.stringify(tasks)); input.value = ''; render(); });
render();`;

function dashboard(data: NonNullable<ReturnType<typeof analyzeCsv>>, artifactId?: string) {
  return call("write_artifact", {
    kind: "web", name: "营收看板", ...(artifactId ? { artifactId } : {}),
    html: `<main><h1>营收看板</h1><label>地区 <select id="region"><option value="">全部</option></select></label>
      <p id="total" aria-live="polite"></p><ul id="regions"></ul></main>`,
    css: `body{margin:0;background:#f4eee4;color:#222b22;font:16px system-ui}
      main{max-width:560px;margin:auto;padding:24px}h1{margin-top:0}select{padding:6px}#total{font-size:26px;color:#315944}li{padding:5px}`,
    javascript: `const rows = ${JSON.stringify(data.groups)};
      const region = document.getElementById("region");
      const total = document.getElementById("total");
      const list = document.getElementById("regions");
      ${artifactId ? "rows.sort((a,b) => Number(b.value)-Number(a.value));" : ""}
      for (const entry of rows) region.add(new Option(entry.label, entry.label));
      function render() {
        const visible = rows.filter(entry => !region.value || entry.label === region.value);
        total.textContent = "¥" + (region.value ? visible[0].value : ${JSON.stringify(data.total)});
        list.replaceChildren(...visible.map(entry => {
          const item = document.createElement("li");
          item.textContent = entry.label + " · ¥" + entry.value;
          return item;
        }));
      }
      region.addEventListener("change", render);
      render();`,
  });
}

// Exercise the production execution loop locally without consuming model credits.
const completeFixture: Model = async messages => {
  const lastUser = messages.findLastIndex(item => item.role === "user");
  const userMessage = messages[lastUser];
  if (userMessage.role !== "user") throw new Error("Missing fixture request");
  const input = JSON.parse(userMessage.content) as {
    userRequest: string;
    selectedAttachmentIds: string[];
    availableAttachments: { id: string; kind: string }[];
    existingArtifacts: { id: string; artifactId: string; kind: string }[];
    selectedArtifact?: { id: string; artifactId: string };
  };
  const answers = messages.slice(lastUser + 1).filter(item => item.role === "tool");
  if (input.userRequest === "验收待办夹具") {
    if (answers.length) return response("已生成待办夹具。");
    return call("write_artifact", { kind: "web", name: "待办验收夹具",
      html: '<main><h1>待办</h1><form><input id="todo-input" required aria-label="待办"><button id="add" type="submit">添加</button></form><ul></ul></main>',
      css: "body{background:#f4efe8;color:#16291f;font:16px system-ui}main{padding:18px}form{display:flex;gap:4px}",
      javascript: "document.querySelector('form').addEventListener('submit', event => event.preventDefault());" });
  }
  if (input.userRequest === "验收修复夹具" && input.selectedArtifact) {
    if (answers.length) return response("已修复待办新增并保存新版。");
    return call("update_artifact", { artifactId: input.selectedArtifact.artifactId, javascript: todoScript });
  }
  if (input.userRequest === "验收网格夹具") {
    if (answers.length) return response("已生成数字网格夹具。");
    return call("write_artifact", { kind: "web", name: "数字网格验收夹具",
      html: '<main><div id="board" tabindex="0"><output class="tile">8</output></div><button id="reset">重置</button></main>',
      css: "body{background:#fff}#board{display:grid;grid-template:repeat(4,35px)/repeat(4,35px)}.tile{grid-area:1/1}",
      javascript: "const board=document.querySelector('#board');const tile=document.querySelector('.tile');board.addEventListener('keydown', e=>{if(e.key==='ArrowRight')tile.style.gridColumn='2';if(e.key==='ArrowDown')tile.style.gridRow='2';e.preventDefault()});document.querySelector('#reset').onclick=()=>{tile.style.gridArea='1/1'};" });
  }
  if (input.userRequest === "样式回归" && input.selectedArtifact) {
    if (!answers.length) return call("update_artifact", { artifactId: input.selectedArtifact.artifactId, css: "body{background:navy;color:cyan}" });
    return response("已更新看板样式。");
  }
  if (input.userRequest === "断流保留回归") {
    if (!answers.length) return call("write_artifact", { kind: "markdown", name: "已校验成果", text: "恢复后的内容" });
    throw new KilnError("MODEL_STREAM_INTERRUPTED", "模型连接在回复完成前中断，请重试。", 502);
  }
  const file = input.availableAttachments.find(item => item.kind === "csv");
  if (/营收|销售/.test(input.userRequest) && file) {
    const prior = /排序|降序/.test(input.userRequest) ? input.existingArtifacts.find(item => item.kind === "web") : undefined;
    if (answers.length === 0) return call("read_file", { fileId: prior?.id ?? file.id });
    if (answers.length === 1 && prior) return call("read_file", { fileId: file.id });
    const metadataIndex = prior ? 1 : 0;
    if (answers.length === metadataIndex + 1) {
      const meta = JSON.parse(answers[metadataIndex].content) as { headers: string[] };
      return call("analyze_csv", { fileId: file.id, operation: "sum", groupBy: meta.headers[0], column: meta.headers[1] });
    }
    const data = JSON.parse(answers[metadataIndex + 1].content) as ReturnType<typeof analyzeCsv> & { ok: boolean };
    if (!data.ok) return response("样例中的数据无法汇总，请检查数值列。");
    if (answers.length === metadataIndex + 2 && !prior) {
      return call("write_artifact", { kind: "markdown", name: "营收简报", text: `# 营收简报\n\n总营收 ¥${data.total}\n\n${data.groups.map(group => `- ${group.label}：¥${group.value}`).join("\n")}` });
    }
    if (answers.length === metadataIndex + (prior ? 2 : 3)) return dashboard(data, prior?.artifactId);
    return response(prior ? "看板已按营收降序更新。" : `已汇总营收 ¥${data.total}。可以在看板里切换地区。`);
  }
  const attachment = input.selectedAttachmentIds[0];
  if (attachment) {
    if (!answers.length) return call("read_file", { fileId: attachment });
    return response("已读取会议记录。赵宁负责周三前提交报名页，林欣负责周四前校对文案，陈晨负责收集反馈。");
  }
  if (/渲染测试/.test(input.userRequest)) {
    return response("## 上线检查\n\n**完成**\n\n- 验证回复\n\n| 功能 | 状态 |\n| --- | --- |\n| 流式输出 | 已通过 |\n\n```js\nconsole.log('ready');\n```");
  }
  return response("你好，我是 Kiln。本地测试可以读取文件、分析销售 CSV 并打开成果预览。");
};

export const fixtureModel: Model = async (messages, tools, signal, onText) => {
  const reply = await completeFixture(messages, tools, signal);
  if (onText && reply.content) {
    for (const line of reply.content.split(/(?<=\n)/)) {
      onText(line);
      await new Promise(resolve => setTimeout(resolve, 35));
    }
  }
  return reply;
};
