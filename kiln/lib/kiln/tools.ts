import { parse } from "acorn";
import { z } from "zod";
import { analyzeCsv, parseCsv } from "./csv.ts";
import { KilnError, limits, type FileContent, type FileKind, type FileSummary, type ToolCall } from "./contracts.ts";
import type { SearchEvidence } from "./search.ts";

const uuid = z.string().uuid();
const readInput = z.object({
  fileId: uuid.optional(),
  artifactId: uuid.optional(),
  section: z.enum(["html", "css", "javascript"]).optional(),
  offset: z.number().int().min(0).max(limits.artifact).optional(),
  length: z.number().int().min(1).max(limits.artifact).optional(),
}).strict().refine(input => Boolean(input.fileId) !== Boolean(input.artifactId));
const csvInput = z.object({
  fileId: uuid,
  operation: z.enum(["count", "sum", "avg"]),
  groupBy: z.string().max(200).nullable(),
  column: z.string().max(200).nullable(),
}).strict();
const writeInput = z.discriminatedUnion("kind", [
  z.object({ name: z.string().min(1).max(100), artifactId: uuid.optional(), kind: z.literal("web"),
    html: z.string().min(1), css: z.string(), javascript: z.string() }).strict(),
  z.object({ name: z.string().min(1).max(100), artifactId: uuid.optional(), kind: z.enum(["markdown", "csv"]), text: z.string().min(1) }).strict(),
]);
const updateInput = z.object({
  artifactId: uuid, name: z.string().min(1).max(100).optional(),
  html: z.string().min(1).optional(), css: z.string().optional(), javascript: z.string().optional(), text: z.string().min(1).optional(),
}).strict().refine(input => [input.name, input.html, input.css, input.javascript, input.text].some(value => value !== undefined));
const askInput = z.object({ question: z.string().trim().min(1).max(500) }).strict();
const webInput = z.object({ query: z.string().trim().min(1).refine(value => Array.from(value).length <= 128) }).strict();

const string = { type: "string" };
const nullableString = { type: ["string", "null"] };
function definition(name: string, description: string, properties: Record<string, unknown>, required: string[]) {
  return { type: "function", function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } } };
}

export const toolDefinitions = [
  definition("read_file", "读取附件或成果。fileId 指定确切文件版本，artifactId 指定成果的最新版，两者填一个。网页可用 section 只读 html、css 或 javascript。查看 nextOffset 判断是否有后续内容。",
    { fileId: string, artifactId: string, section: { type: "string", enum: ["html", "css", "javascript"] }, offset: { type: "integer" }, length: { type: "integer" } }, []),
  definition("analyze_csv", "使用 CSV 的真实列名分组统计。求和、平均值需要 column。groupBy 为 null 时计算总计。",
    { fileId: string, groupBy: nullableString, column: nullableString, operation: { enum: ["count", "sum", "avg"], type: "string" } },
    ["fileId", "groupBy", "column", "operation"]),
  definition("write_artifact", "交付新的文件。web 需要 html、css、javascript 三个字段；markdown 和 csv 需要 text。修改已有成果优先用 update_artifact。",
    { name: string, artifactId: string, kind: { type: "string", enum: ["web", "markdown", "csv"] }, html: string, css: string, javascript: string, text: string },
    ["kind", "name"]),
  definition("update_artifact", "给已有成果保存新版本。artifactId 填成果编号，只传要修改的字段，未传字段沿用。纯样式任务只传 css。",
    { artifactId: string, name: string, html: string, css: string, javascript: string, text: string }, ["artifactId"]),
  definition("ask_user", "只有缺失信息会改变结果且无法从附件确认时才调用。单独调用，结束本轮并向用户提出一个明确问题。",
    { question: string }, ["question"]),
];
export const webSearchDefinition = definition("web_search",
  "联网搜索公开网页。明确要求搜索或需要最新信息、官方来源、事实核实时应调用。输入简明搜索词，最多 128 字符。返回编号来源、标题、链接和网页摘要。",
  { query: { type: "string", minLength: 1, maxLength: 128 } }, ["query"]);

export type ToolFile = FileSummary & { content: FileContent };
export type Draft = FileSummary & { artifactId: string; parentId: string | null; content: FileContent };
export type ToolStore = {
  read: (id: string) => Promise<ToolFile | null>;
  latest: (artifactId: string) => Promise<FileSummary | null>;
  search?: (query: string) => Promise<SearchEvidence[]>;
};
type ToolResult = {
  output: Record<string, unknown>;
  summary: string;
  draft?: Draft;
  question?: string;
};

function nameWithExtension(name: string, kind: Exclude<FileKind, "text">) {
  const extension = { markdown: ".md", csv: ".csv", web: ".html" }[kind];
  const cleaned = name.trim().replace(/[\x00-\x1f\x7f/\\]/g, "-").replace(/\.(txt|md|csv|html)$/i, "").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") throw new KilnError("INVALID_NAME", "请输入文件名称。");
  return cleaned.slice(0, 90) + extension;
}

async function requireFile(store: ToolStore, id: string) {
  const file = await store.read(id);
  if (!file) throw new KilnError("FILE_NOT_FOUND", "此对话中没有这份文件。");
  return file;
}

async function requireArtifact(store: ToolStore, id: string) {
  const latest = await store.latest(id);
  if (latest) return latest;
  const file = await store.read(id);
  const fromFile = file?.artifactId ? await store.latest(file.artifactId) : null;
  if (!fromFile) throw new KilnError("FILE_NOT_FOUND", "找不到此对话中的成果，请使用已有成果的 artifactId。");
  return fromFile;
}

function saveDraft(name: string, kind: Exclude<FileKind, "text">, content: FileContent, previous: FileSummary | null): ToolResult {
  if (new TextEncoder().encode(JSON.stringify(content)).length > limits.artifact) {
    throw new KilnError("ARTIFACT_TOO_LARGE", "生成文件超过 128 KB，请简化内容。");
  }
  if (typeof content !== "string") {
    try {
      parse(content.javascript, { ecmaVersion: "latest", sourceType: "script" });
    } catch (error) {
      throw new KilnError("INVALID_JAVASCRIPT", `网页 JavaScript 语法有误：${(error as Error).message}`);
    }
  } else if (kind === "csv") {
    parseCsv(content);
  }
  const id = crypto.randomUUID();
  const artifactId = previous?.artifactId ?? crypto.randomUUID();
  const version = (previous?.version ?? 0) + 1;
  return { draft: { id, name, kind, artifactId, version, parentId: previous?.id ?? null, content },
    output: { id, artifactId, name, version, validated: true },
    summary: `已校验 ${name}，保存为第 ${version} 版草稿。` };
}

export async function executeTool(call: ToolCall, store: ToolStore, otherCalls: number): Promise<ToolResult> {
  const args: unknown = JSON.parse(call.function.arguments);
  switch (call.function.name) {
    case "read_file": {
      const input = readInput.parse(args);
      const fileId = input.fileId ?? (await requireArtifact(store, input.artifactId!)).id;
      // Older transcripts and models sometimes use an artifact ID as the file ID.
      const file = await store.read(fileId) ?? await requireFile(store, (await requireArtifact(store, fileId)).id);
      const { content, ...summary } = file;
      if (input.section && typeof content === "string") throw new KilnError("NOT_WEB", "只有网页成果可以按 HTML、CSS 或 JavaScript 分段读取。");
      if (file.kind === "csv" && typeof content === "string" && input.offset === undefined) {
        const { headers, rows } = parseCsv(content);
        return { output: { ...summary, headers, rowCount: rows.length, sample: rows.slice(0, 3).map(row => row.map(value => value.slice(0, 80))) },
          summary: `读取 ${file.name}，识别到 ${headers.length} 列和 ${rows.length} 行。` };
      }
      const value = typeof content === "string" ? content : input.section ? content[input.section] : JSON.stringify(content);
      const offset = input.offset ?? 0;
      const end = Math.min(offset + Math.min(input.length ?? 9_000, 12_000), value.length);
      return { output: { ...summary, content: value.slice(offset, end), offset, nextOffset: end < value.length ? end : null, ...(input.section && { section: input.section }) },
        summary: `读取 ${file.name}。` };
    }
    case "analyze_csv": {
      const { fileId, ...input } = csvInput.parse(args);
      const file = await requireFile(store, fileId);
      if (file.kind !== "csv" || typeof file.content !== "string") throw new KilnError("NOT_CSV", "请选择一份 CSV 文件。");
      const result = analyzeCsv(file.content, input);
      return { output: result,
        summary: `统计 ${result.includedRows} 行，得到 ${result.groups.length} 个分组，跳过 ${result.skippedRows} 行。` };
    }
    case "write_artifact": {
      const input = writeInput.parse(args);
      const previous = input.artifactId ? await requireArtifact(store, input.artifactId) : null;
      if (previous && previous.kind !== input.kind) throw new KilnError("ARTIFACT_TYPE", "修改成果时请保留其文件类型。");
      const name = nameWithExtension(input.name, input.kind);
      const content = input.kind === "web" ? { html: input.html, css: input.css, javascript: input.javascript } : input.text;
      return saveDraft(name, input.kind, content, previous);
    }
    case "update_artifact": {
      const input = updateInput.parse(args);
      const previous = await requireFile(store, (await requireArtifact(store, input.artifactId)).id);
      const { kind } = previous;
      if (kind === "text") throw new KilnError("ARTIFACT_TYPE", "附件不能作为成果修改。");
      const name = input.name ? nameWithExtension(input.name, kind) : previous.name;
      let content: FileContent;
      if (typeof previous.content === "string") {
        if ([input.html, input.css, input.javascript].some(value => value !== undefined)) {
          throw new KilnError("ARTIFACT_TYPE", "文本成果只能更改 text 和 name。");
        }
        content = input.text ?? previous.content;
      } else {
        if (input.text !== undefined) throw new KilnError("ARTIFACT_TYPE", "网页成果请按 html、css、javascript 字段更新。");
        content = { html: input.html ?? previous.content.html, css: input.css ?? previous.content.css,
          javascript: input.javascript ?? previous.content.javascript };
      }
      if (name === previous.name && JSON.stringify(content) === JSON.stringify(previous.content)) {
        return { output: { id: previous.id, artifactId: previous.artifactId, name, version: previous.version, changed: false },
          summary: `${name} 的内容没有变化，当前仍为第 ${previous.version} 版。` };
      }
      return saveDraft(name, kind, content, previous);
    }
    case "ask_user": {
      if (otherCalls) throw new KilnError("CLARIFICATION_CONFLICT", "请单独调用 ask_user。");
      const { question } = askInput.parse(args);
      return { output: { question }, summary: "任务需要补充一个信息。", question };
    }
    case "web_search": {
      if (!store.search) throw new KilnError("SEARCH_UNAVAILABLE", "当前环境未启用联网搜索。");
      const { query } = webInput.parse(args);
      const webSources = await store.search(query);
      return {
        output: { query, webSources },
        summary: webSources.length ? `联网搜索：${query} · 找到 ${webSources.length} 个来源。` : `联网搜索：${query} · 未找到结果。`,
      };
    }
    default:
      throw new KilnError("UNKNOWN_TOOL", "这个工具不可用。");
  }
}
