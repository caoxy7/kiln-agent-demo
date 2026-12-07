import type { StepResult } from "./agent.ts";
import { KilnError, type ModelMessage } from "./contracts.ts";
import { analyzeCsv } from "./csv.ts";
import { executeTool, type ToolStore } from "./tools.ts";
import { describeWorkflow, workflowOperations, workflowSpecSchema, type Workflow } from "./workflow-spec.ts";

export function findCsvWorkflow(transcript: string) {
  const messages = JSON.parse(transcript) as ModelMessage[];
  for (const message of messages.toReversed()) {
    if (message.role !== "assistant") continue;
    for (const call of message.tool_calls ?? []) {
      if (call.function.name !== "analyze_csv") continue;
      const result = messages.find(entry => entry.role === "tool" && entry.tool_call_id === call.id);
      if (result?.role !== "tool" || JSON.parse(result.content).ok !== true) continue;
      const inspected = workflowSpecSchema.safeParse(JSON.parse(call.function.arguments));
      if (inspected.success) return inspected.data;
    }
  }
  return null;
}

export async function executeCsvWorkflow(workflow: Workflow, fileId: string, store: ToolStore): Promise<StepResult> {
  const file = await store.read(fileId);
  if (!file || file.kind !== "csv" || typeof file.content !== "string") throw new KilnError("NOT_CSV", "请为工作流选择一份 CSV。");
  const result = analyzeCsv(file.content, workflow.spec);
  const label = workflowOperations[workflow.spec.operation];
  const report = `# CSV 工作流报告\n\n${describeWorkflow(workflow.spec)}。纳入 ${result.includedRows} 行，跳过 ${result.skippedRows} 行。\n\n**${label}结果** ${result.total ?? "无数据"}\n\n| 分组 | 行数 | 结果 |\n| --- | ---: | ---: |\n${result.groups.map(group => `| ${group.label.replace(/[|\r\n]/g, " ")} | ${group.rowCount} | ${group.value ?? "无数据"} |`).join("\n")}`;
  const app = {
    html: `<main${workflow.spec.groupBy && result.groups.length ? ' data-kiln-profile="dashboard"' : ""}><h1>CSV 工作流看板</h1><label for="region">分组</label><select id="region"><option value="">全部</option></select><p id="total" aria-live="polite"></p><ul id="groups"></ul></main>`,
    css: "*{box-sizing:border-box}body{margin:0;background:#f3f7f4;color:#192c23;font:16px system-ui}main{max-width:650px;margin:auto;padding:24px}h1{font-size:24px}label{margin-right:8px}select{padding:6px;max-width:75%}#total{font-weight:700;color:#245a3f;font-size:20px}ul{padding-left:24px}li{overflow-wrap:anywhere;padding:4px}",
    javascript: `const result = ${JSON.stringify(result)};
const operation = ${JSON.stringify(label)};
const selector = document.querySelector('#region');
const total = document.querySelector('#total');
const list = document.querySelector('#groups');
result.groups.forEach((group, index) => selector.add(new Option(group.label, String(index))));
function render() {
  const group = selector.value === '' ? null : result.groups[Number(selector.value)];
  const visible = group ? [group] : result.groups;
  total.textContent = (group ? group.label : '全部') + ' · ' + operation + ' ' + ((group ? group.value : result.total) ?? '无数据');
  list.replaceChildren(...visible.map(item => {
    const row = document.createElement('li');
    row.textContent = item.label + ' · ' + (item.value ?? '无数据') + ' · ' + item.rowCount + ' 行';
    return row;
  }));
}
selector.addEventListener('change', render);
render();`,
  };
  const outputs = await Promise.all([
    { kind: "markdown", name: "CSV 工作流报告", text: report }, { kind: "web", name: "CSV 工作流看板", ...app },
  ].map(argumentsObject => executeTool({ id: crypto.randomUUID(), type: "function",
    function: { name: "write_artifact", arguments: JSON.stringify(argumentsObject) } }, store, 0)));
  return {
    status: "succeeded", messages: [], toolCount: 3, drafts: outputs.flatMap(item => item.draft ? [item.draft] : []),
    reply: `已按保存的参数计算新 CSV，${label}结果为 **${result.total ?? "无数据"}**。打开看板可按分组筛选，打开验收卡可验证筛选交互。`,
    events: [{ kind: "tool.succeeded", message: `按工作流统计 ${result.includedRows} 行，跳过 ${result.skippedRows} 行。` },
      ...outputs.map(item => ({ kind: "tool.succeeded", message: item.summary }))],
  };
}
