import { env } from "cloudflare:workers";
import { z } from "zod";
import { executeStep, systemPrompt, type StepResult } from "../../../lib/kiln/agent";
import { qualitySubmissionSchema } from "../../../lib/kiln/acceptance";
import { KilnError, isActive, limits, submitSchema, type RunStreamEvent, type RunView } from "../../../lib/kiln/contracts";
import { fixtureModel } from "../../../lib/kiln/fixture-model";
import { deepSeek } from "../../../lib/kiln/model";
import { previewDocument } from "../../../lib/kiln/preview";
import { deepSeekSearch } from "../../../lib/kiln/search";
import { KilnStore } from "../../../lib/kiln/store";
import { executeCsvWorkflow } from "../../../lib/kiln/workflows";

export const dynamic = "force-dynamic";
const cookieName = "kiln_session";
const sessionSeconds = 7 * 86400;
const uuid = z.string().uuid();
const advanceSchema = z.object({ step: z.number().int().min(0).max(limits.modelTurns) }).strict();

function json(value: unknown, status = 200, headers?: Record<string, string>) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

async function digest(token: string) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))),
    value => value.toString(16).padStart(2, "0")).join("");
}

async function findSession(request: Request, store: KilnStore) {
  const token = request.headers.get("cookie")?.match(/(?:^|;\s*)kiln_session=([a-f0-9-]{73});?/i)?.[1];
  if (!token) return null;
  const id = await digest(token);
  return await store.hasSession(id) ? id : null;
}

async function requireSession(request: Request, store: KilnStore) {
  const id = await findSession(request, store);
  if (!id) throw new KilnError("SESSION_REQUIRED", "请先开启一段对话。", 401);
  return id;
}

async function newThread(request: Request, store: KilnStore) {
  const existing = await findSession(request, store);
  if (existing) return json({ id: await store.newThread(existing) }, 201);
  const token = `${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const session = await digest(token);
  await store.newSession(session, Date.now() + sessionSeconds * 1_000);
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return json({ id: await store.newThread(session) }, 201, {
    "Set-Cookie": `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionSeconds}${secure}`,
  });
}

function requireSameOrigin(request: Request) {
  const origin = request.headers.get("origin");
  const source = request.headers.get("sec-fetch-site");
  if ((origin && origin !== new URL(request.url).origin) || source === "cross-site") {
    throw new KilnError("INVALID_ORIGIN", "无法从其他页面提交此请求。", 403);
  }
}

async function boundedBody(request: Request, maxSize: number, message: string) {
  const oversized = () => new KilnError("REQUEST_TOO_LARGE", message, 413);
  if (Number(request.headers.get("content-length")) > maxSize) throw oversized();
  const reader = request.body?.getReader();
  const output = new Uint8Array(maxSize);
  let length = 0;
  if (reader) {
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        if (length + next.value.byteLength > maxSize) {
          await reader.cancel();
          throw oversized();
        }
        output.set(next.value, length);
        length += next.value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  }
  return output.subarray(0, length);
}

async function readJson(request: Request, size = 20_000, message = "任务文本超过允许的大小。") {
  const body = await boundedBody(request, size, message);
  return JSON.parse(new TextDecoder().decode(body)) as unknown;
}

async function upload(request: Request, store: KilnStore, thread: string) {
  const body = await boundedBody(request, limits.upload + 8_192, "附件不能超过 256 KB。");
  const form = new Response(body, { headers: { "Content-Type": request.headers.get("content-type") ?? "" } });
  const values = await form.formData().catch(() => null);
  const file = values?.get("file");
  if (!(file instanceof File) || !file.size) throw new KilnError("MISSING_FILE", "请选择要上传的文件。");
  if (file.size > limits.upload) throw new KilnError("UPLOAD_TOO_LARGE", "附件不能超过 256 KB。", 413);
  const name = file.name.replace(/[\x00-\x1f\x7f/\\]/g, "-").slice(0, 120);
  const ext = file.name.split(".").pop()?.toLowerCase();
  const kind = ext === "csv" ? "csv" : ext === "md" ? "markdown" : ext === "txt" ? "text" : null;
  if (!kind) throw new KilnError("UNSUPPORTED_FILE", "支持 TXT、Markdown 和 CSV 文件。");
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    throw new KilnError("INVALID_ENCODING", "请上传 UTF-8 编码的文本文件。");
  }
  return json(await store.addFile(thread, name, kind, content), 201);
}

function modelFor(request: Request) {
  if (env.DEEPSEEK_API_KEY) return deepSeek(env.DEEPSEEK_API_KEY);
  const hostname = new URL(request.url).hostname;
  if (env.KILN_FIXTURE_MODEL === "1" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname)) return fixtureModel;
  throw new KilnError("MODEL_KEY_REQUIRED", "站点尚未配置 DeepSeek 密钥，请联系站点维护者。", 503);
}

function streamStep(perform: (onText: (delta: string) => void) => Promise<RunView>) {
  const encoder = new TextEncoder();
  let cancelled = false;
  let heartbeat: ReturnType<typeof setInterval>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enqueue = (value: string) => {
        if (!cancelled) controller.enqueue(encoder.encode(value));
      };
      const emit = (event: RunStreamEvent) => enqueue(`data: ${JSON.stringify(event)}\n\n`);
      enqueue(": kiln\n\n");
      heartbeat = setInterval(() => enqueue(": waiting\n\n"), 8_000);
      void perform(delta => emit({ type: "text", delta })).then(
        run => emit({ type: "snapshot", run }),
        error => {
          const { code, message } = error instanceof KilnError ? error
            : { code: "SERVER_ERROR", message: "请求暂时失败，请重试。" };
          emit({ type: "error", code, message });
        },
      ).finally(() => {
        clearInterval(heartbeat);
        if (!cancelled) controller.close();
      });
    },
    cancel() {
      cancelled = true;
      clearInterval(heartbeat);
    },
  });
  return new Response(body, { headers: {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store, no-transform",
  } });
}

const providerInterruption = new Set(["MODEL_OUTPUT_LIMIT", "MODEL_STREAM_INTERRUPTED", "MODEL_RESPONSE", "MODEL_UNAVAILABLE", "EMPTY_MODEL_RESPONSE"]);

async function advance(request: Request, store: KilnStore, session: string, id: string) {
  const { step } = advanceSchema.parse(await readJson(request));
  const row = await store.requireRun(session, id);
  if (!isActive(row.status) || row.step !== step) return json(await store.getRunView(row));
  const workflow = await store.runWorkflow(session, row);
  const model = workflow ? undefined : modelFor(request);
  const claim = await store.claim(row, step);
  if (!claim) return json(await store.getRunView(await store.requireRun(session, id)));
  const perform = async (onText?: (delta: string) => void) => {
    let result: StepResult;
    if (workflow) {
      try {
        const [csvId] = JSON.parse(row.attachments) as string[];
        result = await executeCsvWorkflow(workflow, csvId, store.toolStore(row));
      } catch (error) {
        if (!(error instanceof KilnError)) throw error;
        result = { status: "failed", messages: [], drafts: [], events: [], toolCount: 0, error: error.message };
      }
      await store.finish(row, claim.token, result);
      return store.getRunView(await store.requireRun(session, id));
    }
    try {
      if (claim.attempt > 2) throw new KilnError("STEP_EXHAUSTED", "这个步骤的重试额度已用完，请重新发起任务。", 502);
      const target = await store.repairTarget(row);
      const context = await store.context(row, target);
      const retryHint = claim.attempt > 1 ? "\n上次未能完成该步骤。优先使用局部修改工具，只提交必要字段。已有成功工具结果时，按结果简要总结。" : "";
      result = await executeStep({
        model: model!, onText: claim.attempt === 1 ? onText : undefined, messages: [{ role: "system", content: systemPrompt + retryHint }, ...context],
        store: store.toolStore(row), toolCount: row.tool_count, step, signal: AbortSignal.timeout(limits.modelTimeout),
        webSearch: env.DEEPSEEK_API_KEY ? deepSeekSearch(env.DEEPSEEK_API_KEY) : undefined,
        targetArtifactId: target?.artifactId ?? undefined,
        hasDraft: Boolean(target && (await store.draftSummaries(row)).some(file => file.artifactId === target.artifactId)),
      });
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      const publicMessage = error instanceof KilnError ? error.message
        : timedOut ? "模型响应超时，可以重试。"
        : "任务暂时无法继续，可以重试。";
      const terminal = error instanceof KilnError && ["MODEL_CONFIGURATION", "MODEL_CONTENT_FILTER", "STEP_EXHAUSTED"].includes(error.code);
      if (!terminal && claim.attempt === 1) {
        await store.release(row, claim.token);
        throw new KilnError("STEP_RETRY", publicMessage, 503);
      }
      const drafts = timedOut || error instanceof KilnError && providerInterruption.has(error.code) ? await store.draftSummaries(row) : [];
      result = drafts.length ? {
        status: "succeeded", messages: [], drafts: [], toolCount: row.tool_count,
        reply: `已保存经过服务端校验的成果。模型未能生成最终说明，请打开成果预览并验证实际交互。\n\n${drafts.map(file => `- ${file.name}（第 ${file.version} 版）`).join("\n")}`,
        events: [{ kind: "run.recovered", message: publicMessage }],
      } : { status: "failed", messages: [], drafts: [], events: [], toolCount: row.tool_count, error: publicMessage };
    }
    await store.finish(row, claim.token, result);
    return store.getRunView(await store.requireRun(session, id));
  };
  if (request.headers.get("accept")?.includes("text/event-stream")) return streamStep(perform);
  return json(await perform());
}

async function dispatch(request: Request, paths: string[]) {
  if (!env.DB) throw new KilnError("DATABASE_UNAVAILABLE", "站点尚未连接数据库。", 503);
  const store = new KilnStore(env.DB);
  const [group, rawId, resource] = paths;
  if (request.method === "POST") requireSameOrigin(request);
  if (group === "threads" && paths.length === 1) {
    if (request.method === "POST") return newThread(request, store);
    const session = await findSession(request, store);
    return json(session ? await store.listThreads(session) : []);
  }
  if (group === "workflows" && request.method === "GET" && paths.length === 1) {
    const session = await findSession(request, store);
    return json(session ? await store.listWorkflows(session) : []);
  }
  const session = await requireSession(request, store);
  const id = uuid.parse(rawId);
  if (group === "threads" && request.method === "GET" && paths.length === 2) return json(await store.threadView(session, id));
  if (group === "threads" && request.method === "POST" && paths.length === 3) {
    if (resource === "files") {
      await store.requireThread(session, id);
      return upload(request, store, id);
    }
    if (resource === "runs") {
      const input = submitSchema.parse(await readJson(request));
      if (!input.workflowId && !input.retryOf) modelFor(request);
      return json({ runId: await store.createRun(session, id, input) }, 202);
    }
  }
  if (group === "runs" && request.method === "POST" && resource === "advance" && paths.length === 3) return advance(request, store, session, id);
  if (group === "runs" && request.method === "POST" && resource === "workflows" && paths.length === 3) return json(await store.saveWorkflow(session, id));
  if (group === "runs" && request.method === "GET" && paths.length === 2) {
    const after = z.coerce.number().int().min(0).max(100_000).parse(new URL(request.url).searchParams.get("after") ?? 0);
    return json(await store.getRunView(await store.requireRun(session, id), after));
  }
  if (group === "files" && request.method === "GET" && paths.length === 2) {
    const file = await store.getFile(session, id);
    if (new URL(request.url).searchParams.get("download") !== "1") return json(file);
    const content = typeof file.content === "string" ? file.content : previewDocument(file.content, crypto.randomUUID());
    return new Response(content, { headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="kiln-download"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`)}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    } });
  }
  if (group === "files" && request.method === "POST" && resource === "restore" && paths.length === 3) {
    return json(await store.restoreFile(session, id));
  }
  if (group === "files" && resource === "quality" && paths.length === 3) {
    if (request.method === "GET") return json(await store.quality(session, id));
    return json(await store.saveQuality(session, id, qualitySubmissionSchema.parse(await readJson(request, 64_000, "验收记录超过允许的大小。"))));
  }
  if (group === "files" && request.method === "GET" && resource === "compare" && paths.length === 3) {
    return json(await store.compareVersions(session, id, uuid.parse(new URL(request.url).searchParams.get("base"))));
  }
  throw new KilnError("NOT_FOUND", "找不到此接口。", 404);
}

async function handle(request: Request, context: { params: Promise<{ segments: string[] }> }) {
  try {
    return await dispatch(request, (await context.params).segments);
  } catch (error) {
    if (error instanceof KilnError) return json({ code: error.code, message: error.message }, error.status);
    if (error instanceof SyntaxError || error instanceof z.ZodError) {
      return json({ code: "INVALID_REQUEST", message: "请求内容不符合接口要求。" }, 400);
    }
    const name = error instanceof Error ? error.name : "UnknownError";
    console.error("kiln.request_failed", { name, method: request.method });
    return json({ code: "SERVER_ERROR", message: "请求暂时失败，请重试。" }, 500);
  }
}

export { handle as GET, handle as POST };
