"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { ArrowDown, ArrowLeft, BarChart3, Code2, Download, FileText, History, LayoutTemplate, Paperclip, Plus, Search, X } from "lucide-react";
import { examples } from "../lib/kiln/examples";
import { isActive, limits, type FileContent, type FileSummary, type RunStreamEvent, type RunView, type ThreadView } from "../lib/kiln/contracts";
import { previewDocument } from "../lib/kiln/preview";
import { createReplyPresentation } from "../lib/kiln/reply-presentation";
import { readSse } from "../lib/kiln/sse";
import { Markdown } from "./markdown";

type OpenFile = FileSummary & { content: FileContent };
type ThreadItem = { id: string; title: string };
type DisplayRun = Omit<RunView, "attachments"> & { attachments: Pick<FileSummary, "id" | "name">[] };

class RequestError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(`/api/${path}`, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { code?: string; message?: string };
    throw new RequestError(body.code ?? "REQUEST_FAILED", body.message ?? "请求失败，请稍后重试。");
  }
  return response;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  return (await request(path, init)).json() as Promise<T>;
}

function post(body?: object): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" }, ...(body && { body: JSON.stringify(body) }) };
}

async function advanceRun(id: string, step: number, signal: AbortSignal, onText: (delta: string) => void): Promise<RunView> {
  const init = post({ step });
  const response = await request(`runs/${id}/advance`, {
    ...init, signal, headers: { ...init.headers, Accept: "text/event-stream" },
  });
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return response.json();
  if (response.body) {
    for await (const frame of readSse(response.body)) {
      const event = JSON.parse(frame) as RunStreamEvent;
      if (event.type === "text") onText(event.delta);
      if (event.type === "snapshot") return event.run;
      if (event.type === "error") throw new RequestError(event.code, event.message);
    }
  }
  throw new RequestError("STEP_RETRY", "连接中断，请继续执行。");
}

function filename(value: File, index: number) {
  return `${value.name}-${value.size}-${index}`;
}

function Composer({ prompt, setPrompt, attachments, setAttachments, busy, onSubmit, followup }: {
  prompt: string; setPrompt: (value: string) => void; attachments: File[]; setAttachments: (files: File[]) => void;
  busy: boolean; onSubmit: (event: FormEvent<HTMLFormElement>) => void; followup: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null);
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
            if (!busy && prompt.trim()) event.currentTarget.form?.requestSubmit();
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
        <input ref={picker} type="file" accept=".txt,.md,.csv" multiple hidden onChange={event => {
          const selected = Array.from(event.target.files ?? []);
          setAttachments([...attachments, ...selected].slice(0, limits.attachments));
          event.target.value = "";
        }} />
        <button className="button-quiet" type="button" onClick={() => picker.current?.click()} disabled={busy || attachments.length >= limits.attachments}>
          <Paperclip size={16} aria-hidden="true" /> 添加附件
        </button>
        <button type="submit" className="button-main" disabled={busy || !prompt.trim()}>
          {busy ? "任务处理中" : followup ? "发送" : "开始任务"}
        </button>
      </div>
    </form>
  );
}

function FilePreview({ file, close }: { file: OpenFile; close: () => void }) {
  const web = typeof file.content !== "string";
  const [code, setCode] = useState(false);
  const [report, setReport] = useState<{ state: "loading" | "loaded" | "error"; message?: string }>({ state: "loading" });
  const frame = useRef<HTMLIFrameElement>(null);
  const srcDoc = useMemo(() => typeof file.content === "string" ? undefined : previewDocument(file.content, crypto.randomUUID()), [file]);
  useEffect(() => {
    if (!web || code) return;
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.data?.type !== "kiln-preview") return;
      if (event.data.state === "error") setReport({ state: "error", message: String(event.data.message).slice(0, 300) });
      else if (event.data.state === "loaded") setReport(previous => previous.state === "error" ? previous : { state: "loaded" });
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [web, code]);
  return (
    <aside className="preview" aria-label="成果预览">
      <div className="preview-head">
        <div><h2>{file.name}</h2><small>第 {file.version} 版</small></div>
        <div className="preview-actions">
          {web && <button type="button" className="button-quiet" aria-pressed={code} onClick={() => {
            setReport({ state: "loading" });
            setCode(!code);
          }}><Code2 size={16} aria-hidden="true" />{code ? "预览" : "源码"}</button>}
          <a className="button-quiet" href={`/api/files/${file.id}?download=1`} download><Download size={16} aria-hidden="true" />下载</a>
          <button type="button" className="button-quiet icon-button" onClick={close} aria-label="关闭预览"><X size={18} /></button>
        </div>
      </div>
      {web && !code ? <>
        <p className={`preview-state preview-state-${report.state}`} role="status">
          {report.state === "loading" ? "正在加载预览…" : report.state === "loaded" ? "网页已加载，可以在下方操作。" : `网页运行错误：${report.message ?? "未知原因"}`}
        </p>
        <iframe ref={frame} title={`预览 ${file.name}`} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={srcDoc} />
      </> : file.kind === "markdown" && typeof file.content === "string" ?
        <div className="preview-markdown"><Markdown content={file.content} /></div> :
        <pre className="preview-text">{typeof file.content === "string" ? file.content : [
        "HTML", file.content.html, "CSS", file.content.css, "JavaScript", file.content.javascript,
      ].join("\n\n")}</pre>}
    </aside>
  );
}

function ConversationRun({ run, liveText, openFile, retry, busy }: {
  run: DisplayRun; liveText?: string; openFile: (file: FileSummary) => void; retry: () => void; busy: boolean;
}) {
  const active = isActive(run.status);
  const reply = run.reply || liveText;
  return (
    <article className="turn">
      <div className="user-message">
        {run.attachments.length > 0 && <div className="message-attachments">{run.attachments.map(file => <span key={file.id}><Paperclip size={14} />{file.name}</span>)}</div>}
        <p>{run.prompt}</p>
      </div>
      <div className="agent-message">
        <h2 className="agent-name"><span className="mark mini" aria-hidden="true" /> Kiln</h2>
        {run.events.length > 0 && <details className="trace">
          <summary>{`执行记录 · ${run.events.filter(event => event.kind.startsWith("tool.")).length} 项操作`}</summary>
          <ul>{run.events.map(event => <li key={event.seq} className={event.kind.endsWith("failed") ? "trace-error" : ""}>{event.message}</li>)}</ul>
        </details>}
        {active && !reply && <p className="running" role="status">正在处理任务…</p>}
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
  const [prompt, setPrompt] = useState("");
  const [attachments, setAttachments] = useState<File[]>([]);
  const [submission, setSubmission] = useState(false);
  const [pendingTurn, setPendingTurn] = useState<DisplayRun | null>(null);
  const [live, setLive] = useState<{ id: string; text: string } | null>(null);
  const [loadingThread, setLoadingThread] = useState(!!threadId);
  const [error, setError] = useState("");
  const [file, setFile] = useState<OpenFile | null>(null);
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
    setPrompt("");
    setAttachments([]);
    setPendingTurn(null);
    setLive(null);
    setSubmission(false);
    setFile(null);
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
    const runStep = async () => {
      try {
        const view = await advanceRun(activeId, activeStep, controller.signal, delta => {
          if (!controller.signal.aborted) presentation.append(delta);
        });
        if (controller.signal.aborted) return;
        presentation.finish(view.reply ?? "", () => {
          setLive(null);
          setThread(previous => previous && { ...previous, runs: previous.runs.map(run => run.id === view.id ? view : run) });
          failures = 0;
          if (isActive(view.status) && view.step === activeStep) timer = setTimeout(runStep, 1_250);
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        presentation.reset();
        setLive(null);
        if (error instanceof RequestError && error.code === "STEP_RETRY" && failures++ < 1) {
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

  async function send(retry?: Pick<RunView, "id" | "prompt">) {
    if (submitLock.current || active || (!retry && !prompt.trim())) return;
    const revision = navigation.current;
    const here = () => navigation.current === revision;
    const text = retry?.prompt ?? prompt.trim();
    submitLock.current = true;
    scrollOnSend.current = true;
    setSubmission(true);
    if (!retry) setPendingTurn({
      id: "unsent", status: "pending", step: 0, prompt: text,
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
      const signature = JSON.stringify([text, retry?.id, attachments.map(file => [file.name, file.size, file.lastModified])]);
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
      }));
      if (!here()) return;
      const updated = await api<ThreadView>(`threads/${id}`);
      if (!here()) return;
      setThread(updated);
      requestId.current = null;
      if (!retry) { setPrompt(""); setAttachments([]); }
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

  const busy = submission || !!active;
  const runs = [...(thread?.runs ?? []), ...(pendingTurn ? [pendingTurn] : [])];
  const composer = <Composer prompt={prompt} setPrompt={setPrompt} attachments={attachments} setAttachments={setAttachments}
    busy={busy} followup={inConversation} onSubmit={event => { event.preventDefault(); void send(); }} />;
  return (
    <div className="workspace">
      <header className="topbar">
        <Link className="brand" href="/" aria-label="Kiln 首页"><span className="mark" aria-hidden="true" />Kiln</Link>
        <nav aria-label="主导航">
          {!inConversation && !loadingThread && <a className="button-quiet" href="#examples">任务示例</a>}
          <button className="button-quiet" type="button" aria-expanded={history !== null} onClick={async () => {
            if (history) { setHistory(null); return; }
            try { setHistory(await api<ThreadItem[]>("threads")); }
            catch (error) { setError(error instanceof Error ? error.message : "无法加载历史对话。"); }
          }}><History size={16} />对话记录</button>
          {threadId && <Link href="/" className="button-quiet"><Plus size={16} />新任务</Link>}
        </nav>
      </header>
      {history !== null && <section className="history" aria-label="历史对话">
        <h2>对话记录</h2>
        {history.length ? <ul>{history.map(item => <li key={item.id}><Link href={`/chat/${item.id}`} onClick={() => setHistory(null)}>{item.title}</Link></li>)}</ul> : <p>还没有对话。</p>}
      </section>}
      {loadingThread ? <main className="loading" role="status">正在找回对话…</main> : inConversation ? (
        <main className={file ? "task-layout with-preview" : "task-layout"}>
          <section ref={threadSection} className="thread" aria-label="任务对话">
            <h1>{thread?.title || "新任务"}</h1>
            {runs.map(run => <ConversationRun key={run.id} run={run} busy={busy} liveText={live?.id === run.id ? live.text : undefined}
              openFile={summary => void openFile(summary)} retry={() => void send(run)} />)}
            {error && <div className="notice" role="alert">{error}{paused && active && <button className="button-quiet" type="button"
              onClick={() => { setError(""); setPaused(false); }}>继续执行</button>}</div>}
            <div className="thread-composer">
              {showJump && <button type="button" className="jump-latest" onClick={() => {
                window.scrollTo({ top: window.scrollY + (threadSection.current?.getBoundingClientRect().bottom ?? 0) - window.innerHeight + 10 });
              }}><ArrowDown size={16} aria-hidden="true" /> 回到最新</button>}
              {composer}
            </div>
          </section>
          {file && <FilePreview key={file.id} file={file} close={() => { fileRequest.current++; setFile(null); }} />}
        </main>
      ) : (
        <main>
          <section className="hero" aria-labelledby="home-title">
            <div className="hero-heading">
              <h1 id="home-title">今天想完成什么？</h1>
              <p>联网查资料、分析文件，或把想法做成可运行的网页。</p>
            </div>
            {composer}
            {error && <p className="notice" role="alert">{error} {threadId && <Link href="/"><ArrowLeft size={14} />返回首页</Link>}</p>}
            <p className="hero-note">无需注册，直接开始</p>
          </section>
          <section id="examples" className="examples" aria-labelledby="example-heading">
            <h2 id="example-heading">从一个任务开始</h2>
            <div className="example-grid">
              {examples.map(example => {
                const Icon = { web: Search, notes: FileText, sales: BarChart3, app: LayoutTemplate }[example.id];
                return <button key={example.id} type="button" className="example" onClick={() => {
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
