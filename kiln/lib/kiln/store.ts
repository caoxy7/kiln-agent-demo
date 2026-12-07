import { isActive, KilnError, limits, type FileKind, type FileSummary, type ModelMessage, type RunEvent, type RunStatus, type RunView, type Submission, type ThreadView } from "./contracts.ts";
import type { StepResult } from "./agent.ts";
import { collectSearchSources } from "./search.ts";
import type { ToolFile } from "./tools.ts";

type RunRow = {
  id: string; thread_id: string; request_body: string; prompt: string; attachments: string;
  status: RunStatus; step: number; tool_count: number; attempts: number; transcript: string;
  lease_until: number | null; reply: string | null; error: string | null;
};
type FileRow = { id: string; name: string; kind: FileKind; artifact_id: string | null; version: number; content: string };
const summaryFields = "id, name, kind, artifact_id, version";
const toSummary = ({ id, name, kind, artifact_id, version }: FileRow): FileSummary => ({ id, name, kind, artifactId: artifact_id, version });
const toFile = (row: FileRow): ToolFile => ({ ...toSummary(row), content: JSON.parse(row.content) });
const eventStride = 100;

export class KilnStore {
  constructor(private readonly db: D1Database) {}

  private sql(query: string, ...params: unknown[]) {
    return this.db.prepare(query).bind(...params);
  }

  async newSession(id: string, expires: number) {
    await this.sql("INSERT INTO sessions (id, expires) VALUES (?, ?)", id, expires).run();
  }

  async hasSession(id: string) {
    return !!await this.sql("SELECT id FROM sessions WHERE id = ? AND expires > ?", id, Date.now()).first();
  }

  async newThread(session: string) {
    const id = crypto.randomUUID();
    const result = await this.sql(`INSERT INTO threads (id, session_id, title, created)
      SELECT ?, ?, ?, ? WHERE (SELECT count(*) FROM threads WHERE session_id = ?) < 50`,
      id, session, "新对话", Date.now(), session).run();
    if (!result.meta.changes) throw new KilnError("THREAD_LIMIT", "当前会话已达到对话数量上限。", 429);
    return id;
  }

  async listThreads(session: string) {
    const data = await this.sql(`SELECT t.id, t.title, coalesce(max(r.created), t.created) AS updated
      FROM threads t LEFT JOIN runs r ON t.id = r.thread_id
      WHERE t.session_id = ? GROUP BY t.id ORDER BY updated DESC LIMIT 50`, session).all<{ id: string; title: string }>();
    return data.results;
  }

  async requireThread(session: string, id: string) {
    const row = await this.sql("SELECT id, title FROM threads WHERE id = ? AND session_id = ?", id, session).first<{ id: string; title: string }>();
    if (!row) throw new KilnError("NOT_FOUND", "找不到这段对话。", 404);
    return row;
  }

  async requireRun(session: string, id: string) {
    const row = await this.sql(`SELECT r.* FROM runs r JOIN threads t ON r.thread_id = t.id
      WHERE r.id = ? AND t.session_id = ?`, id, session).first<RunRow>();
    if (!row) throw new KilnError("NOT_FOUND", "找不到任务。", 404);
    return row;
  }

  async addFile(thread: string, name: string, kind: FileKind, content: string): Promise<FileSummary> {
    const id = crypto.randomUUID();
    const result = await this.sql(`INSERT INTO files (id, thread_id, kind, name, content, state, created)
      SELECT ?, ?, ?, ?, ?, 'upload', ? WHERE (SELECT count(*) FROM files WHERE thread_id = ? AND state = 'upload') < 30`,
      id, thread, kind, name, JSON.stringify(content), Date.now(), thread).run();
    if (!result.meta.changes) throw new KilnError("FILE_LIMIT", "这段对话已达到附件数量上限。", 429);
    return { id, name, kind, artifactId: null, version: 0 };
  }

  async getFile(session: string, id: string) {
    const row = await this.sql(`SELECT f.* FROM files f JOIN threads t ON f.thread_id = t.id
      WHERE f.id = ? AND t.session_id = ? AND f.state IN ('upload', 'published')`, id, session).first<FileRow>();
    if (!row) throw new KilnError("NOT_FOUND", "找不到文件。", 404);
    return toFile(row);
  }

  private async filesByIds(thread: string, ids: string[]) {
    if (!ids.length) return [];
    const rows = await this.sql(
      `SELECT ${summaryFields} FROM files WHERE thread_id = ? AND state = 'upload' AND id IN (${ids.map(() => "?").join(",")})`,
      thread, ...ids,
    ).all<FileRow>();
    const byId = new Map(rows.results.map(file => [file.id, toSummary(file)]));
    return ids.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
  }

  async createRun(session: string, thread: string, input: Submission) {
    await this.requireThread(session, thread);
    let prompt = input.text;
    let attachments = [...new Set(input.attachmentIds)];
    const body = JSON.stringify({ text: prompt, attachmentIds: attachments, retryOf: input.retryOf ?? null });
    const lookup = () => this.sql("SELECT id, request_body FROM runs WHERE thread_id = ? AND request_id = ?", thread, input.requestId)
      .first<Pick<RunRow, "id" | "request_body">>();
    const verifyExisting = (existing: Pick<RunRow, "id" | "request_body">) => {
      if (existing.request_body !== body) throw new KilnError("REQUEST_CONFLICT", "此请求编号已经用于其他内容。", 409);
      return existing.id;
    };
    const existing = await lookup();
    if (existing) return verifyExisting(existing);
    if (input.retryOf) {
      const original = await this.requireRun(session, input.retryOf);
      if (original.thread_id !== thread || original.status !== "failed") throw new KilnError("INVALID_RETRY", "只能重试此对话中失败的任务。");
      prompt = original.prompt;
      attachments = JSON.parse(original.attachments);
    }
    if ((await this.filesByIds(thread, attachments)).length !== attachments.length) {
      throw new KilnError("FILE_NOT_FOUND", "有附件不属于此对话。", 404);
    }
    const id = crypto.randomUUID();
    const now = Date.now();
    const result = await this.sql(`INSERT OR IGNORE INTO runs
      (id, thread_id, request_id, request_body, prompt, attachments, retry_of, status, created)
      SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?
      WHERE (SELECT count(*) FROM runs r JOIN threads t ON r.thread_id = t.id WHERE t.session_id = ? AND r.created >= ?) < ?
        AND (SELECT count(*) FROM runs WHERE created >= ?) < ?`,
      id, thread, input.requestId, body, prompt, JSON.stringify(attachments), input.retryOf ?? null, now,
      session, now - 3_600_000, limits.sessionRuns, now - 86_400_000, limits.dailyRuns,
    ).run();
    if (!result.meta.changes) {
      const duplicate = await lookup();
      if (duplicate) return verifyExisting(duplicate);
      if (await this.sql("SELECT id FROM runs WHERE thread_id = ? AND status IN ('pending', 'running')", thread).first()) {
        throw new KilnError("RUN_ACTIVE", "这段对话还有一个正在执行的任务。", 409);
      }
      throw new KilnError("RUN_LIMIT", "演示站点暂时达到运行额度，请稍后再试。", 429);
    }
    await this.sql("UPDATE threads SET title = ? WHERE id = ? AND title = '新对话'", prompt.slice(0, 32), thread).run();
    return id;
  }

  async getRunView(row: RunRow, after = 0): Promise<RunView> {
    const [attachmentSummaries, files, events] = await Promise.all([
      this.filesByIds(row.thread_id, JSON.parse(row.attachments)),
      this.sql(`SELECT ${summaryFields} FROM files WHERE run_id = ? AND state = 'published' ORDER BY created, name`, row.id).all<FileRow>(),
      this.sql("SELECT seq, kind, message FROM events WHERE run_id = ? AND seq > ? ORDER BY seq", row.id, after).all<RunEvent>(),
    ]);
    return { id: row.id, status: row.status, step: row.step, prompt: row.prompt, attachments: attachmentSummaries,
      reply: row.reply, error: row.error, files: files.results.map(toSummary), events: events.results,
      sources: collectSearchSources(JSON.parse(row.transcript) as ModelMessage[]) };
  }

  async threadView(session: string, id: string): Promise<ThreadView> {
    const thread = await this.requireThread(session, id);
    const runs = await this.sql(`SELECT * FROM (SELECT * FROM runs WHERE thread_id = ? ORDER BY created DESC, id DESC LIMIT 35)
      ORDER BY created, id`, id).all<RunRow>();
    return { ...thread, runs: await Promise.all(runs.results.map(row => this.getRunView(row))) };
  }

  async claim(row: RunRow, expected: number) {
    if (!isActive(row.status) || row.step !== expected) return null;
    const token = crypto.randomUUID();
    const now = Date.now();
    const result = await this.sql(`UPDATE runs SET status = 'running', lease_token = ?, lease_until = ?, attempts = attempts + 1
      WHERE id = ? AND step = ? AND status IN ('pending', 'running') AND (lease_until IS NULL OR lease_until <= ?)
      RETURNING attempts`, token, now + limits.lease, row.id, expected, now).first<{ attempts: number }>();
    return result ? { token, attempt: result.attempts } : null;
  }

  async context(row: RunRow): Promise<ModelMessage[]> {
    const recent = await this.sql(`SELECT id, prompt, reply, attachments FROM runs
      WHERE thread_id = ? AND id <> ? AND status IN ('succeeded', 'needs_input')
      ORDER BY created DESC LIMIT 6`, row.thread_id, row.id).all<Pick<RunRow, "id" | "prompt" | "reply" | "attachments">>();
    const ids = [...new Set<string>([
      ...JSON.parse(row.attachments),
      ...recent.results.flatMap(item => JSON.parse(item.attachments)),
    ])].slice(0, 12);
    const attached = await this.filesByIds(row.thread_id, ids);
    const saved = await this.sql(`SELECT ${summaryFields} FROM files f WHERE f.thread_id = ? AND f.state = 'published'
      AND f.version = (SELECT max(g.version) FROM files g WHERE g.artifact_id = f.artifact_id AND g.state = 'published')
      ORDER BY f.created DESC LIMIT 15`, row.thread_id).all<FileRow>();
    const history: ModelMessage[] = recent.results.reverse().flatMap(item => [
      { role: "user" as const, content: item.prompt.slice(0, 2_000) },
      { role: "assistant" as const, content: item.reply?.slice(0, 2_000) ?? "" },
    ]);
    history.push({ role: "user", content: JSON.stringify({
      userRequest: row.prompt,
      selectedAttachmentIds: JSON.parse(row.attachments),
      availableAttachments: attached,
      existingArtifacts: saved.results.map(toSummary),
    }) });
    return history.concat(JSON.parse(row.transcript) as ModelMessage[]);
  }

  toolStore(row: RunRow) {
    return {
      read: async (id: string) => {
        const file = await this.sql(`SELECT * FROM files WHERE thread_id = ? AND id = ?
          AND (state IN ('upload', 'published') OR run_id = ?)`, row.thread_id, id, row.id).first<FileRow>();
        return file ? toFile(file) : null;
      },
      latest: async (artifactId: string) => {
        const file = await this.sql(`SELECT ${summaryFields} FROM files WHERE thread_id = ? AND artifact_id = ?
          AND (state = 'published' OR run_id = ?) ORDER BY version DESC LIMIT 1`, row.thread_id, artifactId, row.id).first<FileRow>();
        return file ? toSummary(file) : null;
      },
    };
  }

  async release(row: RunRow, token: string) {
    await this.sql(`UPDATE runs SET status = 'pending', lease_token = NULL, lease_until = NULL
      WHERE id = ? AND step = ? AND status = 'running' AND lease_token = ?`, row.id, row.step, token).run();
  }

  async finish(row: RunRow, token: string, step: StepResult) {
    const now = Date.now();
    const valid = "SELECT 1 FROM runs WHERE id = ? AND step = ? AND status = 'running' AND lease_token = ? AND lease_until > ?";
    const guard = [row.id, row.step, token, now];
    const writes = step.drafts.map(draft => this.sql(`INSERT INTO files
      (id, thread_id, run_id, artifact_id, parent_id, version, kind, name, content, state, created)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ? WHERE EXISTS (${valid})`,
      draft.id, row.thread_id, row.id, draft.artifactId, draft.parentId, draft.version,
      draft.kind, draft.name, JSON.stringify(draft.content), now, ...guard,
    ));
    const emitted = row.step === 0 ? [{ kind: "run.started", message: "Agent 已开始执行。" }, ...step.events] : [...step.events];
    if (step.status === "succeeded") emitted.push({ kind: "run.succeeded", message: "本轮任务已完成。" });
    if (step.status === "failed") emitted.push({ kind: "run.failed", message: step.error ?? "本轮任务结束。" });
    for (const [index, event] of emitted.entries()) {
      writes.push(this.sql(`INSERT INTO events (run_id, seq, kind, message) SELECT ?, ?, ?, ? WHERE EXISTS (${valid})`,
        row.id, row.step * eventStride + index + 1, event.kind, event.message, ...guard));
    }
    if (step.status === "succeeded") {
      writes.push(this.sql(`UPDATE files AS f SET state = 'published' WHERE f.run_id = ? AND f.state = 'draft'
        AND f.version = (SELECT max(g.version) FROM files g WHERE g.run_id = f.run_id AND g.artifact_id = f.artifact_id)
        AND EXISTS (${valid})`, row.id, ...guard));
    }
    const transcript = (JSON.parse(row.transcript) as ModelMessage[]).concat(step.messages);
    writes.push(this.sql(`UPDATE runs SET status = ?, step = ?, tool_count = ?, transcript = ?, reply = ?, error = ?,
      attempts = 0, lease_token = NULL, lease_until = NULL
      WHERE id = ? AND step = ? AND status = 'running' AND lease_token = ? AND lease_until > ?`,
      step.status, row.step + 1, step.toolCount, JSON.stringify(transcript), step.reply ?? null, step.error ?? null, ...guard));
    await this.db.batch(writes);
  }
}
