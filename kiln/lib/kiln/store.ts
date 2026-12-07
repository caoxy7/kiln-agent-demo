import { isActive, KilnError, limits, type FileKind, type FileSummary, type ModelMessage, type RunEvent, type RunStatus, type RunView, type Submission, type ThreadView } from "./contracts.ts";
import type { StepResult } from "./agent.ts";
import { collectSearchSources } from "./search.ts";
import type { ToolFile } from "./tools.ts";
import type { AcceptancePlan, AcceptanceReport, Observation, VersionComparison } from "./acceptance.ts";
import { findCsvWorkflow } from "./workflows.ts";
import type { Workflow, WorkflowSpec } from "./workflow-spec.ts";

type RunRow = {
  id: string; thread_id: string; request_body: string; prompt: string; attachments: string; created: number;
  status: RunStatus; step: number; tool_count: number; attempts: number; transcript: string;
  lease_until: number | null; reply: string | null; error: string | null;
};
type FileRow = { id: string; name: string; kind: FileKind; artifact_id: string | null; version: number; content: string };
const summaryFields = "id, name, kind, artifact_id, version";
const toSummary = ({ id, name, kind, artifact_id, version }: FileRow): FileSummary => ({ id, name, kind, artifactId: artifact_id, version });
const toFile = (row: FileRow): ToolFile => ({ ...toSummary(row), content: JSON.parse(row.content) });
const eventStride = 100;
const runRequest = (row: RunRow) => JSON.parse(row.request_body) as Pick<Submission, "artifactFileId" | "previewDiagnostic" | "workflowId">;
type WorkflowRow = { id: string; name: string; spec: string };
const toWorkflow = (row: WorkflowRow): Workflow => ({ id: row.id, name: row.name, spec: JSON.parse(row.spec) as WorkflowSpec });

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

  private async webArtifact(session: string, fileId: string) {
    const file = await this.getFile(session, fileId);
    if (!file.artifactId || file.kind !== "web" || typeof file.content === "string") {
      throw new KilnError("NOT_WEB", "验收只适用于已交付的网页成果。", 404);
    }
    return { ...file, artifactId: file.artifactId, content: file.content };
  }

  private async acceptanceReport(fileId: string): Promise<AcceptanceReport | null> {
    const row = await this.sql("SELECT plan, observations, checked_at FROM acceptance_reports WHERE file_id = ?", fileId)
      .first<{ plan: string; observations: string; checked_at: number }>();
    return row && { plan: JSON.parse(row.plan), observations: JSON.parse(row.observations), checkedAt: row.checked_at };
  }

  async quality(session: string, fileId: string) {
    const file = await this.webArtifact(session, fileId);
    const [plan, report, versions] = await Promise.all([
      this.sql("SELECT plan FROM acceptance_plans WHERE artifact_id = ?", file.artifactId).first<{ plan: string }>(),
      this.acceptanceReport(fileId),
      this.sql(`SELECT ${summaryFields} FROM files WHERE artifact_id = ? AND state = 'published'
        ORDER BY version DESC LIMIT 30`, file.artifactId).all<FileRow>(),
    ]);
    return { plan: plan ? JSON.parse(plan.plan) as AcceptancePlan : null, report, versions: versions.results.map(toSummary) };
  }

  async saveQuality(session: string, fileId: string, input: { plan: AcceptancePlan; observations: Observation[]; mode: "initialize" | "replace" | "verify" }) {
    const file = await this.webArtifact(session, fileId);
    const plan = JSON.stringify(input.plan);
    const writes = [];
    if (input.mode !== "verify") writes.push(this.sql(`INSERT INTO acceptance_plans (artifact_id, plan) VALUES (?, ?)
      ON CONFLICT (artifact_id) ${input.mode === "initialize" ? "DO NOTHING" : "DO UPDATE SET plan = excluded.plan"}`, file.artifactId, plan));
    writes.push(this.sql(`INSERT INTO acceptance_reports (file_id, plan, observations, checked_at)
      SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM acceptance_plans WHERE artifact_id = ? AND plan = ?)
      ON CONFLICT (file_id) DO UPDATE SET plan = excluded.plan, observations = excluded.observations, checked_at = excluded.checked_at`,
      fileId, plan, JSON.stringify(input.observations), Date.now(), file.artifactId, plan));
    const result = await this.db.batch(writes);
    if (!result.at(-1)?.meta.changes) throw new KilnError("PLAN_CHANGED", "验收计划已更新，请重新打开成果再运行。", 409);
    return this.acceptanceReport(fileId);
  }

  async compareVersions(session: string, fileId: string, baseId: string): Promise<VersionComparison> {
    const [file, base] = await Promise.all([this.webArtifact(session, fileId), this.webArtifact(session, baseId)]);
    if (file.id === base.id || file.artifactId !== base.artifactId) {
      throw new KilnError("VERSION_MISMATCH", "请选择同一个成果的另一版本。", 400);
    }
    const [before, after] = await Promise.all([this.acceptanceReport(base.id), this.acceptanceReport(file.id)]);
    return { current: file.version, base: base.version, before, after,
      fields: (["html", "css", "javascript"] as const).map(name => ({ name, before: base.content[name], after: file.content[name] })) };
  }

  async listWorkflows(session: string) {
    const rows = await this.sql("SELECT id, name, spec FROM workflows WHERE session_id = ? ORDER BY created DESC LIMIT 20", session).all<WorkflowRow>();
    return rows.results.map(toWorkflow);
  }

  async getWorkflow(session: string, id: string) {
    const row = await this.sql("SELECT id, name, spec FROM workflows WHERE id = ? AND session_id = ?", id, session).first<WorkflowRow>();
    if (!row) throw new KilnError("NOT_FOUND", "找不到这条工作流。", 404);
    return toWorkflow(row);
  }

  async saveWorkflow(session: string, runId: string) {
    const row = await this.requireRun(session, runId);
    const spec = row.status === "succeeded" ? findCsvWorkflow(row.transcript) : null;
    const dashboard = spec && await this.sql("SELECT id FROM files WHERE run_id = ? AND kind = 'web' AND state = 'published'", runId).first();
    if (!spec || !dashboard) throw new KilnError("WORKFLOW_UNAVAILABLE", "请从已完成 CSV 统计并交付看板的任务保存工作流。");
    await this.sql(`INSERT OR IGNORE INTO workflows (id, session_id, source_run_id, name, spec, created)
      SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM workflows WHERE session_id = ?) < 20`,
      crypto.randomUUID(), session, runId, row.prompt.slice(0, 36), JSON.stringify(spec), Date.now(), session).run();
    const workflow = await this.sql("SELECT id, name, spec FROM workflows WHERE session_id = ? AND source_run_id = ?", session, runId).first<WorkflowRow>();
    if (!workflow) throw new KilnError("WORKFLOW_LIMIT", "这个会话已保存 20 条工作流。", 429);
    return toWorkflow(workflow);
  }

  async runWorkflow(session: string, row: RunRow) {
    const id = runRequest(row).workflowId;
    return id ? this.getWorkflow(session, id) : null;
  }

  async restoreFile(session: string, fileId: string): Promise<FileSummary> {
    const source = await this.sql(`SELECT f.id, f.thread_id, f.artifact_id FROM files f JOIN threads t ON f.thread_id = t.id
      WHERE f.id = ? AND t.session_id = ? AND f.state = 'published' AND f.artifact_id IS NOT NULL`,
      fileId, session).first<{ id: string; thread_id: string; artifact_id: string }>();
    if (!source) throw new KilnError("NOT_FOUND", "找不到可以恢复的成果版本。", 404);
    const row = await this.sql(`INSERT INTO files (id, thread_id, artifact_id, parent_id, version, kind, name, content, state, created)
      SELECT ?, f.thread_id, f.artifact_id, f.id, current.version + 1, f.kind, f.name, f.content, 'published', ?
      FROM files f JOIN files current ON current.id = (SELECT g.id FROM files g WHERE g.thread_id = f.thread_id
        AND g.artifact_id = f.artifact_id AND g.state = 'published' ORDER BY g.version DESC LIMIT 1)
      WHERE f.id = ? AND (current.name <> f.name OR current.content <> f.content)
        AND NOT EXISTS (SELECT r.id FROM runs r WHERE r.thread_id = f.thread_id AND r.status IN ('pending', 'running'))
      RETURNING ${summaryFields}`, crypto.randomUUID(), Date.now(), source.id).first<FileRow>();
    if (row) return toSummary(row);
    if (await this.sql("SELECT id FROM runs WHERE thread_id = ? AND status IN ('pending', 'running')", source.thread_id).first()) {
      throw new KilnError("RUN_ACTIVE", "请等待当前任务完成，再恢复成果版本。", 409);
    }
    const latest = await this.sql(`SELECT ${summaryFields} FROM files current WHERE current.id = (SELECT id FROM files
      WHERE thread_id = ? AND artifact_id = ? AND state = 'published' ORDER BY version DESC LIMIT 1)
      AND EXISTS (SELECT 1 FROM files original WHERE original.id = ? AND original.name = current.name
        AND original.content = current.content)`, source.thread_id, source.artifact_id, source.id).first<FileRow>();
    if (!latest) throw new KilnError("RESTORE_CONFLICT", "成果在恢复期间发生变化，请重新打开并重试。", 409);
    return toSummary(latest);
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
    const original = input.retryOf ? await this.requireRun(session, input.retryOf) : null;
    if (original && (original.thread_id !== thread || original.status !== "failed")) {
      throw new KilnError("INVALID_RETRY", "只能重试此对话中失败的任务。");
    }
    const originalRequest = original && runRequest(original);
    const inherited = originalRequest?.artifactFileId;
    if (inherited && input.artifactFileId && inherited !== input.artifactFileId) {
      throw new KilnError("INVALID_RETRY", "重试必须沿用原任务中的所选成果。");
    }
    const artifactFileId = inherited || input.artifactFileId;
    const previewDiagnostic = originalRequest ? originalRequest.previewDiagnostic : input.previewDiagnostic;
    const workflowId = originalRequest ? originalRequest.workflowId : input.workflowId;
    const body = JSON.stringify({ text: prompt, attachmentIds: attachments, retryOf: input.retryOf ?? null,
      ...(artifactFileId && { artifactFileId }), ...(previewDiagnostic && { previewDiagnostic }), ...(workflowId && { workflowId }) });
    const lookup = () => this.sql("SELECT id, request_body FROM runs WHERE thread_id = ? AND request_id = ?", thread, input.requestId)
      .first<Pick<RunRow, "id" | "request_body">>();
    const verifyExisting = (existing: Pick<RunRow, "id" | "request_body">) => {
      if (existing.request_body !== body) throw new KilnError("REQUEST_CONFLICT", "此请求编号已经用于其他内容。", 409);
      return existing.id;
    };
    const existing = await lookup();
    if (existing) return verifyExisting(existing);
    if (original) {
      prompt = original.prompt;
      attachments = JSON.parse(original.attachments);
    }
    const selected = await this.filesByIds(thread, attachments);
    if (selected.length !== attachments.length) {
      throw new KilnError("FILE_NOT_FOUND", "有附件不属于此对话。", 404);
    }
    if (workflowId) {
      await this.getWorkflow(session, workflowId);
      if (selected.length !== 1 || selected[0].kind !== "csv") throw new KilnError("WORKFLOW_INPUT", "请选择一份用于工作流的 CSV。");
    }
    if (artifactFileId && !await this.artifactFile(thread, artifactFileId)) {
      throw new KilnError("FILE_NOT_FOUND", "所选成果不属于此对话。", 404);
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
    return { id: row.id, status: row.status, step: row.step, startedAt: row.created, prompt: row.prompt, attachments: attachmentSummaries,
      reply: row.reply, error: row.error, files: files.results.map(toSummary), events: events.results,
      canSaveWorkflow: row.status === "succeeded" && files.results.some(file => file.kind === "web") && Boolean(findCsvWorkflow(row.transcript)),
      sources: collectSearchSources(JSON.parse(row.transcript) as ModelMessage[]), artifactFileId: runRequest(row).artifactFileId };
  }

  async threadView(session: string, id: string): Promise<ThreadView> {
    const thread = await this.requireThread(session, id);
    const [runs, restored] = await Promise.all([
      this.sql(`SELECT * FROM (SELECT * FROM runs WHERE thread_id = ? ORDER BY created DESC, id DESC LIMIT 35)
        ORDER BY created, id`, id).all<RunRow>(),
      this.sql(`SELECT ${summaryFields} FROM files WHERE thread_id = ? AND run_id IS NULL AND state = 'published'
        ORDER BY created DESC, version DESC LIMIT 35`, id).all<FileRow>(),
    ]);
    return { ...thread, runs: await Promise.all(runs.results.map(row => this.getRunView(row))), restoredFiles: restored.results.map(toSummary) };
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

  private async artifactFile(thread: string, id: string) {
    const file = await this.sql(`SELECT ${summaryFields} FROM files WHERE thread_id = ? AND id = ?
      AND artifact_id IS NOT NULL AND state = 'published'`, thread, id).first<FileRow>();
    return file ? toSummary(file) : null;
  }

  async repairTarget(row: RunRow) {
    const selected = runRequest(row).artifactFileId;
    return selected ? this.artifactFile(row.thread_id, selected) : null;
  }

  async context(row: RunRow, selectedArtifact?: FileSummary | null): Promise<ModelMessage[]> {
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
    const acceptanceFeedback = selectedArtifact && await this.acceptanceReport(selectedArtifact.id);
    const history: ModelMessage[] = recent.results.reverse().flatMap(item => [
      { role: "user" as const, content: item.prompt.slice(0, 2_000) },
      { role: "assistant" as const, content: item.reply?.slice(0, 2_000) ?? "" },
    ]);
    history.push({ role: "user", content: JSON.stringify({
      userRequest: row.prompt,
      selectedAttachmentIds: JSON.parse(row.attachments),
      availableAttachments: attached,
      existingArtifacts: saved.results.map(toSummary),
      ...(selectedArtifact && { selectedArtifact }),
      previewDiagnostic: runRequest(row).previewDiagnostic,
      ...(acceptanceFeedback && { acceptanceFeedback }),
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

  async draftSummaries(row: RunRow) {
    const files = await this.sql(`SELECT ${summaryFields} FROM files f WHERE f.run_id = ? AND f.state = 'draft'
      AND f.version = (SELECT max(g.version) FROM files g WHERE g.run_id = f.run_id AND g.artifact_id = f.artifact_id)
      ORDER BY f.created, f.name`, row.id).all<FileRow>();
    return files.results.map(toSummary);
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
