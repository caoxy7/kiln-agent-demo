"use client";

import { Code2, Download, RotateCcw, Wrench, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FileContent, FileSummary, WebSource } from "../lib/kiln/contracts";
import { previewDocument, previewSandbox, readPreviewStorage } from "../lib/kiln/preview";
import { maxAcceptanceSteps, stepSchema, type AcceptanceStep } from "../lib/kiln/acceptance";
import { Markdown } from "./markdown";
import { ArtifactWorkbench } from "./artifact-workbench";

export type OpenFile = FileSummary & { content: FileContent };
type PreviewState = { state: "loading" | "loaded" } | { state: "error"; message: string };
type PreviewMessage = { type?: unknown; instanceId?: unknown; state?: unknown; phase?: unknown; message?: unknown; line?: unknown; serialized?: unknown; step?: unknown };

const temporaryStorage = new Map<string, string>();

function readStorage(key: string) {
  try { return readPreviewStorage(temporaryStorage.get(key) ?? window.localStorage.getItem(key)) ?? []; }
  catch { return readPreviewStorage(temporaryStorage.get(key)) ?? []; }
}

function saveStorage(key: string, serialized: unknown) {
  const entries = readPreviewStorage(serialized);
  if (!entries || typeof serialized !== "string") return;
  try {
    if (entries.length) window.localStorage.setItem(key, serialized);
    else window.localStorage.removeItem(key);
    temporaryStorage.delete(key);
  } catch {
    temporaryStorage.set(key, serialized);
  }
}

function EmbeddedPreview({ name, source, artifactId, requestRepair, busy, recording, onRecord }: {
  name: string; source: WebSource; artifactId: string; requestRepair?: (issue: string) => void; busy?: boolean;
  recording: boolean; onRecord: (step: AcceptanceStep) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const frameId = useRef("");
  const recordHandler = useRef(onRecord);
  const [report, setReport] = useState<PreviewState>({ state: "loading" });
  useEffect(() => { recordHandler.current = onRecord; }, [onRecord]);
  useEffect(() => {
    if (report.state === "loading") return;
    frame.current?.contentWindow?.postMessage({ type: "kiln-record", instanceId: frameId.current, enabled: recording }, "*");
  }, [recording, report.state]);
  useEffect(() => {
    const iframe = frame.current;
    if (!iframe) return;
    const instanceId = crypto.randomUUID();
    frameId.current = instanceId;
    const storageKey = `kiln.preview.${artifactId}`;
    const timeout = window.setTimeout(() => setReport(previous => previous.state === "loading"
      ? { state: "error", message: "预览未收到启动确认。请重新打开成果或请求修复。" } : previous), 8_000);
    const receive = (event: MessageEvent<PreviewMessage>) => {
      if (event.origin !== "null" || event.source !== frame.current?.contentWindow ||
        event.data?.type !== "kiln-preview" || event.data.instanceId !== instanceId) return;
      const { state, message, phase, line, serialized } = event.data;
      if (state === "storage") saveStorage(storageKey, serialized);
      if (state === "record") {
        const validated = stepSchema.safeParse(event.data.step);
        if (validated.success && ["click", "input", "key", "select"].includes(validated.data.type)) recordHandler.current(validated.data);
      }
      if (state === "loaded") {
        window.clearTimeout(timeout);
        setReport(previous => previous.state === "error" ? previous : { state: "loaded" });
      }
      if (state === "error" && typeof message === "string") {
        window.clearTimeout(timeout);
        const label = phase === "startup" ? "启动失败" : "网页运行错误";
        const location = typeof line === "number" && Number.isSafeInteger(line) && line > 0 ? `（JavaScript 第 ${line} 行）` : "";
        setReport({ state: "error", message: `${label}${location}：${message.slice(0, 300)}` });
      }
    };
    window.addEventListener("message", receive);
    iframe.srcdoc = previewDocument(source, crypto.randomUUID(), { instanceId, storage: readStorage(storageKey) });
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener("message", receive);
    };
  }, [artifactId, source]);

  return <>
    <div className={`preview-state preview-state-${report.state}`}>
      <span role="status">{report.state === "error" ? report.message : report.state === "loading" ? "正在加载预览…" : "网页已加载。使用键盘前，请先点击预览区域。"}</span>
      {requestRepair && <button type="button" className="button-quiet" disabled={busy}
        onClick={() => requestRepair(report.state === "error" ? report.message : "")}>
        <Wrench size={16} aria-hidden="true" />修复预览
      </button>}
    </div>
    <iframe ref={frame} title={`预览 ${name}`} sandbox={previewSandbox} referrerPolicy="no-referrer" />
  </>;
}

export function FilePreview({ file, close, restore, requestRepair, busy }: {
  file: OpenFile; close: () => void; restore?: () => void; requestRepair?: (issue: string) => void; busy?: boolean;
}) {
  const source = typeof file.content === "string" ? null : file.content;
  const [code, setCode] = useState(false);
  const [recording, setRecording] = useState(false);
  const [captured, setCaptured] = useState<AcceptanceStep[]>([]);
  return (
    <aside className="preview" aria-label="成果预览">
      <div className="preview-head">
        <div><h2>{file.name}</h2><small>第 {file.version} 版</small></div>
        <div className="preview-actions">
          {source && <button type="button" className="button-quiet" aria-pressed={code} onClick={() => { setRecording(false); setCode(!code); }}>
            <Code2 size={16} aria-hidden="true" />{code ? "预览" : "源码"}
          </button>}
          {restore && <button type="button" className="button-quiet" onClick={restore} disabled={busy}>
            <RotateCcw size={16} aria-hidden="true" />恢复此版本
          </button>}
          <a className="button-quiet" href={`/api/files/${file.id}?download=1`} download><Download size={16} aria-hidden="true" />下载</a>
          <button type="button" className="button-quiet icon-button" onClick={close} aria-label="关闭预览"><X size={18} /></button>
        </div>
      </div>
      {source && !code ? <>
        <EmbeddedPreview name={file.name} source={source} artifactId={file.artifactId ?? file.id}
          requestRepair={requestRepair} busy={busy} recording={recording} onRecord={step => {
            if (recording) setCaptured(steps => steps.length >= maxAcceptanceSteps - 4 ? steps : [...steps, step]);
          }} />
        {file.artifactId && <ArtifactWorkbench fileId={file.id} source={source} recording={recording} captured={captured}
          setRecording={enabled => { if (enabled) setCaptured([]); setRecording(enabled); }} repair={busy ? undefined : requestRepair} />}
      </> : file.kind === "markdown" && typeof file.content === "string" ?
        <div className="preview-markdown"><Markdown content={file.content} /></div> :
        <pre className="preview-text">{typeof file.content === "string" ? file.content : [
          "HTML", file.content.html, "CSS", file.content.css, "JavaScript", file.content.javascript,
        ].join("\n\n")}</pre>}
    </aside>
  );
}
