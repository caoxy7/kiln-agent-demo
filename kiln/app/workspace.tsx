"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type FormEvent } from "react";
import { usePathname, useRouter } from "next/navigation";
import { ArrowDown, ArrowLeft, BarChart3, FileText, History, LayoutTemplate, Paperclip, Plus, Search, Workflow as WorkflowIcon, X } from "lucide-react";
import { examples } from "../lib/kiln/examples";
import { isActive, limits, type FileSummary, type RunStreamEvent, type RunView, type ThreadView } from "../lib/kiln/contracts";
import { createReplyPresentation } from "../lib/kiln/reply-presentation";
import { readSse } from "../lib/kiln/sse";
import { describeWorkflow, type Workflow } from "../lib/kiln/workflow-spec";
import { FilePreview, type OpenFile } from "./file-preview";
import { api, post, request, RequestError } from "./kiln-api";
import { Markdown } from "./markdown";

type ThreadItem = { id: string; title: string };
type DisplayRun = Omit<RunView, "attachments"> & { attachments: Pick<FileSummary, "id" | "name">[] };

function WorkspaceLink({ href, onClick, ...props }: ComponentPropsWithoutRef<"a"> & { href: string }) {
  const router = useRouter();
  return <a {...props} href={href} onClick={event => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    router.push(href);
  }} />;
}

async function advanceRun(id: string, step: number, signal: AbortSignal, onText: (delta: string) => void): Promise<RunView> {
  const init = post({ step });
  const response = await request(`runs/${id}/advance`, {
    ...init, signal, headers: { ...init.headers, Accept: "text/event-stream" },
  });
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return response.json();
  if (response.body) {
    for await (const frame of readSse(response.body)) {
      let event: RunStreamEvent;
      try { event = JSON.parse(frame) as RunStreamEvent; }
      catch { throw new RequestError("STREAM_DISCONNECTED", "任务连接中断，正在检查保存进度。"); }
      if (event.type === "text") onText(event.delta);
      if (event.type === "snapshot") return event.run;
      if (event.type === "error") throw new RequestError(event.code, event.message);
    }
  }
  throw new RequestError("STREAM_DISCONNECTED", "任务连接中断，正在检查保存进度。");
}

function filename(value: File, index: number) {
  return `${value.name}-${value.size}-${index}`;
}

function validCsv(files: File[]) { return files.length === 1 && /\.csv$/i.test(files[0].name); }

function Composer({ prompt, setPrompt, attachments, setAttachments, busy, onSubmit, followup, workflow }: {
  prompt: string; setPrompt: (value: string) => void; attachments: File[]; setAttachments: (files: File[]) => void;
  busy: boolean; onSubmit: (event: FormEvent<HTMLFormElement>) => void; followup: boolean; workflow: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const canSend = !busy && !!prompt.trim() && (!workflow || validCsv(attachments));
  return (
    <form className={`composer${followup ? " composer-followup" : ""}`} aria-label="交办任务" onSubmit={onSubmit}>
      <textarea
        id="task-prompt"
        aria-label="描述要完成的任务"
        rows={followup ? 2 : 3}
        maxLength={limits.prompt}
        placeholder={followup ? "补充信息或继续交办…" : "描述你想要的结果…"}
        value={prompt}
        onChange={event => setPrompt(event.target.value)}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            if (canSend) event.currentTarget.form?.requestSubmit();
          }
        }}
      />
      {attachments.length > 0 && <div className="attachments">
        {attachments.map((file, index) => (
          <span className="attachment" key={filename(file, index)}>
            <FileText size={15} aria-hidden="true" /> {file.name}
            <button type="button" aria-label={`移除 ${file.name}`} onClick={() => setAttachments(attachments.filter((_, i) => i !== index))}>
              <X size={14} aria-hidden="true" />
            </button>
          </span>
        ))}
      </div>}
      <div className="composer-actions">
        <input ref={picker} type="file" accept={workflow ? ".csv" : ".txt,.md,.csv"} multiple={!workflow} hidden onChange={event => {
          const selected = Array.from(event.target.files ?? []);
          setAttachments(workflow ? selected.slice(0, 1) : [...attachments, ...selected].slice(0, limits.attachments));
          event.target.value = "";
        }} />
        <button className="button-quiet" type="button" onClick={() => picker.current?.click()} disabled={busy || attachments.length >= limits.attachments}>
          <Paperclip size={16} aria-hidden="true" /> {workflow ? "添加 CSV" : "添加附件"}
        </button>
        <button type="submit" className="button-main" disabled={!canSend}>
          {busy ? "任务处理中" : workflow ? "运行工作流" : followup ? "发送" : "开始任务"}
        </button>
      </div>
    </form>
  );
}

function RunProgress({ startedAt, outputting, paused }: { startedAt: number; outputting: boolean; paused: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (paused) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [paused]);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1_000));
  const time = seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, "0")} 秒`;
  return <div className={`run-progress${paused ? " run-progress-paused" : ""}`}>
    <h3 aria-live="polite" aria-atomic="true"><span className="run-progress-dot" aria-hidden="true" />
      {paused ? "等待继续" : outputting ? "正在输出" : "正在思考"}
    </h3>
    <span className="run-progress-time" role="timer">已用时 <time dateTime={`PT${seconds}S`}>{time}</time></span>
  </div>;
}

function ConversationRun({ run, liveText, openFile, retry, busy, paused }: {
  run: DisplayRun; liveText?: string; openFile: (file: FileSummary) => void; retry: () => void; busy: boolean; paused: boolean;
}) {
  const active = isActive(run.status);
  const reply = run.reply || liveText;
  const [workflowStatus, setWorkflowStatus] = useState("");
  const [savingWorkflow, setSavingWorkflow] = useState(false);
  return (
    <article className="turn">
      <div className="user-message">
        {run.attachments.length > 0 && <div className="message-attachments">{run.attachments.map(file => <span key={file.id}><Paperclip size={14} />{file.name}</span>)}</div>}
        <p>{run.prompt}</p>
      </div>
      <div className="agent-message">
        <h2 className="agent-name"><span className="mark mini" aria-hidden="true" /> Kiln</h2>
        {active && <RunProgress startedAt={run.startedAt} outputting={!!reply?.trim()} paused={paused} />}
        {run.events.length > 0 && <details className="trace">
          <summary>{`执行记录 · ${run.events.filter(event => event.kind.startsWith("tool.")).length} 项操作`}</summary>
          <ul>{run.events.map(event => <li key={event.seq} className={event.kind.endsWith("failed") ? "trace-error" : ""}>{event.message}</li>)}</ul>
        </details>}
        {reply && <Markdown content={reply} sources={run.sources} />}
        {!active && run.sources.length > 0 && <section className="web-sources" aria-label="搜索来源">
          <h3>搜索来源</h3>
          <ol>{run.sources.map(source => <li key={source.id} value={source.id}>
            <a href={source.url} target="_blank" rel="noreferrer">{source.title}</a>
            <small>{new URL(source.url).hostname}</small>
          </li>)}</ol>
        </section>}
        {run.status === "failed" && <div className="failure">
          <span>{run.error ?? "任务执行失败。"}</span>
          <button type="button" className="button-quiet" onClick={retry} disabled={busy}>重试任务</button>
        </div>}
        {!!run.files.length && <div className="result-files">
          {run.files.map(file => (
            <button className="file-card" type="button" key={file.id} onClick={() => openFile(file)}>
              {file.kind === "web" ? <LayoutTemplate size={19} /> : <FileText size={19} />}
              <span><strong>{file.name}</strong><small>第 {file.version} 版</small></span>
            </button>
          ))}
        </div>}
        {run.canSaveWorkflow && <div className="workflow-save">
          <button className="button-quiet" type="button" disabled={savingWorkflow || workflowStatus === "已保存"} onClick={async () => {
            setSavingWorkflow(true);
            try { await api<Workflow>(`runs/${run.id}/workflows`, post()); setWorkflowStatus("已保存"); }
            catch (error) { setWorkflowStatus(error instanceof Error ? error.message : "无法保存工作流。"); }
            finally { setSavingWorkflow(false); }
          }}><WorkflowIcon size={16} aria-hidden="true" />保存为 CSV 工作流</button>
          {workflowStatus && <span role="status">{workflowStatus}</span>}
        </div>}
      </div>
    </article>
  );
}

export function Workspace() {
  const router = useRouter();
  const pathname = usePathname();
  const threadId = pathname?.match(/^\/chat\/([^/]+)\/?$/)?.[1];
  const [thread, setThread] = useState<ThreadView | null>(null);
  const currentThread = useRef(threadId);
  const readyRoute = useRef<string | undefined>(undefined);
  const navigation = useRef(0);
  const [history, setHistory] = useState<ThreadItem[] | null>(null);
  const [workflows, setWorkflows] = useState<Workflow[] | null>(null);
  const [workflow, setWorkflow] = useState<Workflow | null>(null);
  const [prompt, setPrompt] = useState("");
  const [attachments, setAttachments] = useState<File[]>([]);
  const [submission, setSubmission] = useState(false);
  const [pendingTurn, setPendingTurn] = useState<DisplayRun | null>(null);
  const [live, setLive] = useState<{ id: string; text: string } | null>(null);
  const [loadingThread, setLoadingThread] = useState(!!threadId);
  const [error, setError] = useState("");
  const [file, setFile] = useState<OpenFile | null>(null);
  const [repair, setRepair] = useState<{ file: FileSummary; diagnostic?: string } | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [paused, setPaused] = useState(false);
  const submitLock = useRef(false);
  const requestId = useRef<{ signature: string; id: string; ids: string[] } | null>(null);
  const fileRequest = useRef(0);
  const threadSection = useRef<HTMLElement>(null);
  const scrollOnSend = useRef(false);
  const [showJump, setShowJump] = useState(false);
  const active = thread?.runs.find(run => isActive(run.status));
  const activeId = active?.id;
  const activeStep = active?.step;
  const inConversation = !!(thread || pendingTurn) && !loadingThread;

  useEffect(() => {
    if (threadId && readyRoute.current === threadId) {
      readyRoute.current = undefined;
      return;
    }
    navigation.current++;
    fileRequest.current++;
    currentThread.current = threadId;
    requestId.current = null;
    submitLock.current = false;
    scrollOnSend.current = false;
    setThread(null);
    setHistory(null);
    setWorkflows(null);
    setWorkflow(null);
    setPrompt("");
    setAttachments([]);
    setPendingTurn(null);
    setLive(null);
    setSubmission(false);
    setFile(null);
    setRepair(null);
    setRestoring(false);
    setError("");
    setPaused(false);
    setLoadingThread(!!threadId);
    if (!threadId) return;
    const controller = new AbortController();
    api<ThreadView>(`threads/${threadId}`, { signal: controller.signal })
      .then(setThread)
      .catch(error => { if (!controller.signal.aborted) setError(error.message); })
      .finally(() => { if (!controller.signal.aborted) setLoadingThread(false); });
    return () => controller.abort();
  }, [threadId]);

  useLayoutEffect(() => {
    if (!scrollOnSend.current || !(pendingTurn || activeId)) return;
    scrollOnSend.current = false;
    const latest = threadSection.current?.querySelector(".turn:last-of-type");
    const top = latest?.getBoundingClientRect().top;
    if (top !== undefined && (top < 0 || top > window.innerHeight * 0.7)) {
      latest?.scrollIntoView({ block: "start" });
    }
  }, [pendingTurn, activeId]);

  useEffect(() => {
    const section = threadSection.current;
    if (!section) return;
    const update = () => setShowJump(section.getBoundingClientRect().bottom > window.innerHeight + 80);
    const observer = new ResizeObserver(update);
    observer.observe(section);
    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [inConversation]);

  useEffect(() => {
    if (!activeId || activeStep === undefined || paused) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    const presentation = createReplyPresentation(text => setLive({ id: activeId, text }));
    const acceptView = (view: RunView) => {
      presentation.finish(view.reply ?? "", () => {
        setLive(null);
        setThread(previous => previous && { ...previous, runs: previous.runs.map(run => run.id === view.id ? view : run) });
        failures = 0;
        if (isActive(view.status) && view.step === activeStep) timer = setTimeout(runStep, 1_250);
      });
    };
    const runStep = async () => {
      try {
        const view = await advanceRun(activeId, activeStep, controller.signal, delta => {
          if (!controller.signal.aborted) presentation.append(delta);
        });
        if (controller.signal.aborted) return;
        acceptView(view);
      } catch (error) {
        if (controller.signal.aborted) return;
        presentation.reset();
        setLive(null);
        const canRecover = error instanceof TypeError || error instanceof SyntaxError || error instanceof RequestError
          && (error.code === "STEP_RETRY" || error.code === "STREAM_DISCONNECTED");
        if (canRecover && failures++ < 1) {
          const saved = await api<RunView>(`runs/${activeId}`, { signal: controller.signal }).catch(() => null);
          if (controller.signal.aborted) return;
          if (saved && (!isActive(saved.status) || saved.step !== activeStep)) {
            acceptView(saved);
            return;
          }
          timer = setTimeout(runStep, 950);
          return;
        }
        setError(error instanceof Error ? error.message : "暂时无法连接任务。");
        setPaused(true);
      }
    };
    timer = setTimeout(runStep, 60);
    return () => {
      clearTimeout(timer);
      presentation.reset();
      controller.abort();
    };
  }, [activeId, activeStep, paused]);

  async function send(retry?: Pick<RunView, "id" | "prompt" | "artifactFileId">) {
    if (submitLock.current || active || restoring || (!retry && !prompt.trim())) return;
    if (!retry && workflow && !validCsv(attachments)) { setError("请选择一份 CSV 以重跑工作流。"); return; }
    const revision = navigation.current;
    const here = () => navigation.current === revision;
    const text = retry?.prompt ?? prompt.trim();
    const artifactFileId = retry ? retry.artifactFileId : repair?.file.id;
    const previewDiagnostic = retry ? undefined : repair?.diagnostic;
    const workflowId = retry ? undefined : workflow?.id;
    submitLock.current = true;
    scrollOnSend.current = true;
    setSubmission(true);
    if (!retry) setPendingTurn({
      id: "unsent", status: "pending", step: 0, startedAt: Date.now(), prompt: text,
      attachments: attachments.map((item, index) => ({ id: filename(item, index), name: item.name })),
      files: [], events: [], sources: [], reply: null, error: null,
    });
    setError("");
    setPaused(false);
    try {
      let id = currentThread.current;
      if (!id) {
        id = (await api<{ id: string }>("threads", post())).id;
        if (!here()) return;
        currentThread.current = id;
      }
      const signature = JSON.stringify([text, retry?.id, artifactFileId, previewDiagnostic, workflowId, attachments.map(file => [file.name, file.size, file.lastModified])]);
      if (requestId.current?.signature !== signature) {
        requestId.current = { signature, id: crypto.randomUUID(), ids: [] };
      }
      const attempt = requestId.current;
      if (!retry) {
        for (const item of attachments.slice(attempt.ids.length)) {
          const data = new FormData();
          data.set("file", item);
          const uploaded = await api<FileSummary>(`threads/${id}/files`, { method: "POST", body: data });
          if (!here()) return;
          attempt.ids.push(uploaded.id);
        }
      }
      await api<{ runId: string }>(`threads/${id}/runs`, post({
        requestId: attempt.id, text, attachmentIds: retry ? [] : attempt.ids, ...(retry && { retryOf: retry.id }),
        ...(artifactFileId && { artifactFileId }),
        ...(previewDiagnostic && { previewDiagnostic }),
        ...(workflowId && { workflowId }),
      }));
      if (!here()) return;
      const updated = await api<ThreadView>(`threads/${id}`);
      if (!here()) return;
      setThread(updated);
      requestId.current = null;
      if (!retry) { setPrompt(""); setAttachments([]); setRepair(null); setWorkflow(null); }
      setHistory(null);
      if (!threadId) {
        readyRoute.current = id;
        router.push(`/chat/${id}`, { scroll: false });
      }
    } catch (error) {
      if (!here()) return;
      setError(error instanceof Error ? error.message : "提交任务失败。");
      if (error instanceof RequestError && error.code === "RUN_ACTIVE" && currentThread.current) {
        await api<ThreadView>(`threads/${currentThread.current}`).then(updated => {
          if (here()) setThread(updated);
        }).catch(() => {});
      }
    } finally {
      if (here()) {
        setPendingTurn(null);
        setSubmission(false);
        submitLock.current = false;
      }
    }
  }

  async function openFile(summary: FileSummary) {
    const request = ++fileRequest.current;
    setError("");
    try {
      const result = await api<OpenFile>(`files/${summary.id}`);
      if (fileRequest.current === request) setFile(result);
    } catch (error) {
      if (fileRequest.current === request) setError(error instanceof Error ? error.message : "无法打开文件。");
    }
  }

  async function restoreFile(previous: OpenFile) {
    if (restoring || submission || active || !thread) return;
    const revision = navigation.current;
    const previewRequest = fileRequest.current;
    setRestoring(true);
    setError("");
    try {
      const restored = await api<FileSummary>(`files/${previous.id}/restore`, post());
      const updated = await api<ThreadView>(`threads/${thread.id}`);
      if (navigation.current !== revision) return;
      setThread(updated);
      if (fileRequest.current === previewRequest) await openFile(restored);
    } catch (error) {
      if (navigation.current === revision) setError(error instanceof Error ? error.message : "无法恢复成果版本。");
    } finally {
      if (navigation.current === revision) setRestoring(false);
    }
  }

  function prepareRepair(selected: OpenFile, issue: string) {
    const diagnostic = issue.trim().slice(0, 400) || undefined;
    setWorkflow(null);
    setRepair({ file: selected, diagnostic });
    setPrompt(current => current || `请修复所选成果中的实际交互问题。${diagnostic ? "" : "\n\n复现步骤："}`);
    requestAnimationFrame(() => document.getElementById("task-prompt")?.focus());
  }

  const busy = submission || !!active || restoring;
  const runs = [...(thread?.runs ?? []), ...(pendingTurn ? [pendingTurn] : [])];
  const restorations = thread?.restoredFiles ?? [];
  const hasNewerVersion = file && file.artifactId && [...restorations, ...runs.flatMap(run => run.files)]
    .some(other => other.artifactId === file.artifactId && other.version > file.version);
  const composer = <>
    {workflow && <div className="repair-target workflow-target">
      <span>{describeWorkflow(workflow.spec)}<small>添加一份具备这些列的 CSV</small></span>
      <button type="button" className="button-quiet icon-button" aria-label="取消工作流" onClick={() => { setWorkflow(null); setPrompt(""); }} disabled={busy}><X size={16} /></button>
    </div>}
    <Composer prompt={prompt} setPrompt={setPrompt} attachments={attachments} setAttachments={setAttachments}
      busy={busy} workflow={!!workflow} followup={inConversation} onSubmit={event => { event.preventDefault(); void send(); }} />
  </>;
  return (
    <div className="workspace">
      <header className="topbar">
        <WorkspaceLink className="brand" href="/" aria-label="Kiln 首页"><span className="mark" aria-hidden="true" />Kiln</WorkspaceLink>
        <nav aria-label="主导航">
          {!inConversation && !loadingThread && <a className="button-quiet" href="#examples">任务示例</a>}
          <button className="button-quiet" type="button" aria-expanded={history !== null} onClick={async () => {
            if (history) { setHistory(null); return; }
            try { setHistory(await api<ThreadItem[]>("threads")); }
            catch (error) { setError(error instanceof Error ? error.message : "无法加载历史对话。"); }
          }}><History size={16} />对话记录</button>
          <button className="button-quiet" type="button" aria-expanded={workflows !== null} onClick={async () => {
            if (workflows) { setWorkflows(null); return; }
            try { setWorkflows(await api<Workflow[]>("workflows")); }
            catch (error) { setError(error instanceof Error ? error.message : "无法加载工作流。"); }
          }}><WorkflowIcon size={16} />工作流</button>
          {threadId && <WorkspaceLink href="/" className="button-quiet"><Plus size={16} />新任务</WorkspaceLink>}
        </nav>
      </header>
      {history !== null && <section className="history" aria-label="历史对话">
        <h2>对话记录</h2>
        {history.length ? <ul>{history.map(item => <li key={item.id}><WorkspaceLink href={`/chat/${item.id}`} onClick={() => setHistory(null)}>{item.title}</WorkspaceLink></li>)}</ul> : <p>还没有对话。</p>}
      </section>}
      {workflows !== null && <section className="history workflow-library" aria-label="已保存的工作流">
        <h2>CSV 工作流</h2>
        {workflows.length ? <ul>{workflows.map(item => <li key={item.id}><button className="example" type="button" disabled={busy} onClick={() => {
          setWorkflow(item); setRepair(null); setAttachments([]); setPrompt(`复跑 CSV 工作流「${item.name}」`); setWorkflows(null);
          document.getElementById("task-prompt")?.focus();
        }}><WorkflowIcon size={17} aria-hidden="true" /><span><strong>{item.name}</strong><small>{describeWorkflow(item.spec)}</small></span></button></li>)}</ul>
          : <p>完成一个 CSV 看板任务后，可以把统计参数保存到这里。</p>}
      </section>}
      {loadingThread ? <main className="loading" role="status">正在找回对话…</main> : inConversation ? (
        <main className={file ? "task-layout with-preview" : "task-layout"}>
          <section ref={threadSection} className="thread" aria-label="任务对话">
            <h1>{thread?.title || "新任务"}</h1>
            {runs.map(run => <ConversationRun key={run.id} run={run} busy={busy} paused={paused && run.id === activeId} liveText={live?.id === run.id ? live.text : undefined}
              openFile={summary => void openFile(summary)} retry={() => void send(run)} />)}
            {restorations.length > 0 && <section className="restored-results" aria-label="已恢复的成果版本">
              <h2>版本恢复</h2>
              <div className="result-files">{restorations.map(result => <button className="file-card" key={result.id} type="button" onClick={() => void openFile(result)}>
                <History size={18} aria-hidden="true" /><span><strong>{result.name}</strong><small>第 {result.version} 版</small></span>
              </button>)}</div>
            </section>}
            {error && <div className="notice" role="alert">{error}{paused && active && <button className="button-quiet" type="button"
              onClick={() => { setError(""); setPaused(false); }}>继续执行</button>}</div>}
            <div className="thread-composer">
              {showJump && <button type="button" className="jump-latest" onClick={() => {
                window.scrollTo({ top: window.scrollY + (threadSection.current?.getBoundingClientRect().bottom ?? 0) - window.innerHeight + 10 });
              }}><ArrowDown size={16} aria-hidden="true" /> 回到最新</button>}
              {repair && <div className="repair-target">
                <span>修改 {repair.file.name} · 第 {repair.file.version} 版{repair.diagnostic && " · 已附运行诊断"}</span>
                <button type="button" className="button-quiet icon-button" aria-label="取消关联成果" onClick={() => setRepair(null)} disabled={busy}><X size={16} /></button>
              </div>}
              {composer}
            </div>
          </section>
          {file && <FilePreview key={file.id} file={file} close={() => { fileRequest.current++; setFile(null); }}
            busy={busy} restore={hasNewerVersion ? () => void restoreFile(file) : undefined}
            requestRepair={file.kind === "web" && file.artifactId ? issue => prepareRepair(file, issue) : undefined} />}
        </main>
      ) : (
        <main>
          <section className="hero" aria-labelledby="home-title">
            <div className="hero-heading">
              <h1 id="home-title">今天想完成什么？</h1>
              <p>联网查资料、分析文件，或把想法做成可运行的网页。</p>
            </div>
            {composer}
            {error && <p className="notice" role="alert">{error} {threadId && <WorkspaceLink href="/"><ArrowLeft size={14} />返回首页</WorkspaceLink>}</p>}
            <p className="hero-note">无需注册，直接开始</p>
          </section>
          <section id="examples" className="examples" aria-labelledby="example-heading">
            <h2 id="example-heading">从一个任务开始</h2>
            <div className="example-grid">
              {examples.map(example => {
                const Icon = { web: Search, notes: FileText, sales: BarChart3, app: LayoutTemplate }[example.id];
                return <button key={example.id} type="button" className="example" onClick={() => {
                  setWorkflow(null);
                  setPrompt(example.prompt);
                  setAttachments("attachment" in example ? [new File([example.attachment.content], example.attachment.name, { type: "text/plain" })] : []);
                  document.getElementById("task-prompt")?.focus();
                }}>
                  <span className="example-icon"><Icon size={19} aria-hidden="true" /></span>
                  <span><strong>{example.title}</strong><small>{example.description}</small></span>
                </button>;
              })}
            </div>
          </section>
        </main>
      )}
    </div>
  );
}
