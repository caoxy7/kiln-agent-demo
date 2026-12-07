import { z } from "zod";
import { KilnError, type Model, type ModelMessage, type ToolCall } from "./contracts.ts";
import { readSse } from "./sse.ts";

const toolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal("function"),
  function: z.object({ name: z.string().min(1), arguments: z.string() }),
});

const responseSchema = z.object({
  choices: z.array(z.object({ message: z.object({
    content: z.string().nullable().optional(),
    tool_calls: z.array(toolCallSchema).nullable().optional(),
  }) })).min(1),
});

const streamChunkSchema = z.object({
  choices: z.array(z.object({
    finish_reason: z.string().nullish(),
    delta: z.object({
      content: z.string().nullish(),
      tool_calls: z.array(z.object({
        index: z.number().int().nonnegative(),
        id: z.string().nullish(),
        function: z.object({ name: z.string().nullish(), arguments: z.string().nullish() }).nullish(),
      })).nullish(),
    }).nullish(),
  })),
});

function responseError(message = "模型服务返回了无法识别的结果。") {
  return new KilnError("MODEL_RESPONSE", message, 502);
}

function assistant(content?: string | null, toolCalls?: ToolCall[] | null): Extract<ModelMessage, { role: "assistant" }> {
  if (new Set(toolCalls?.map(call => call.id)).size !== (toolCalls?.length ?? 0)) {
    throw responseError("模型返回了重复的工具调用编号。");
  }
  return { role: "assistant", content: content || null, ...(toolCalls?.length ? { tool_calls: toolCalls } : {}) };
}

export async function readModelStream(body: ReadableStream<Uint8Array>, onText: (delta: string) => void) {
  const calls = new Map<number, ToolCall>();
  let content = "";
  let finished = false;
  let reason: string | null = null;
  for await (const frame of readSse(body)) {
    if (frame === "[DONE]") { finished = true; break; }
    let value: unknown;
    try { value = JSON.parse(frame); } catch { throw responseError(); }
    const chunk = streamChunkSchema.safeParse(value);
    if (!chunk.success) throw responseError("模型的流式回复中断，请重试。");
    const choice = chunk.data.choices[0];
    if (!choice) continue;
    reason = choice.finish_reason ?? reason;
    for (const piece of choice.delta?.tool_calls ?? []) {
      const call = calls.get(piece.index) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
      if (piece.id) call.id = piece.id;
      call.function.name += piece.function?.name ?? "";
      call.function.arguments += piece.function?.arguments ?? "";
      calls.set(piece.index, call);
    }
    const text = choice.delta?.content;
    if (text) {
      content += text;
      if (!calls.size) onText(text);
    }
  }
  if (!finished || reason === "length" || reason === "content_filter") {
    throw responseError("模型的流式回复未完整结束，请重试。");
  }
  const assembled = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
  const parsed = z.array(toolCallSchema).safeParse(assembled);
  if (!parsed.success) throw responseError("模型的工具参数未完整返回，请重试。");
  return assistant(content, parsed.data);
}

export function deepSeek(apiKey: string): Model {
  return async (messages, tools, signal, onText) => {
    const response = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "deepseek-flash", thinking: { type: "disabled" }, messages, tools, max_tokens: 4500, stream: !!onText }),
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if ([400, 401, 402, 403, 404].includes(response.status)) {
        throw new KilnError("MODEL_CONFIGURATION", `模型服务拒绝了请求（HTTP ${response.status}）。`, 502);
      }
      throw new KilnError("MODEL_UNAVAILABLE", "模型服务暂时繁忙，请重试。", 503);
    }
    if (onText && response.headers.get("content-type")?.includes("text/event-stream")) {
      if (!response.body) throw responseError();
      return readModelStream(response.body, onText);
    }
    const parsed = responseSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw responseError();
    const message = parsed.data.choices[0].message;
    return assistant(message.content, message.tool_calls);
  };
}
