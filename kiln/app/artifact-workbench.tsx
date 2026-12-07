"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { acceptancePresets, maxAcceptanceSteps, stepLabel, type AcceptancePlan, type AcceptanceReport, type AcceptanceStep, type ArtifactQuality, type VersionComparison } from "../lib/kiln/acceptance";
import type { WebSource } from "../lib/kiln/contracts";
import { runAcceptance } from "./acceptance-runner";
import { api, post } from "./kiln-api";

const outcome = { passed: "通过", failed: "失败", skipped: "跳过" } as const;
const checkSummary = (report: AcceptanceReport | null) => report
  ? `${report.observations.filter(row => row.status === "passed").length} / ${report.observations.length} 项通过` : "未验收";
const samePlan = (left?: AcceptancePlan | null, right?: AcceptancePlan | null) => Boolean(left && right && JSON.stringify(left) === JSON.stringify(right));

function Comparison({ result }: { result: VersionComparison }) {
  const comparable = samePlan(result.before?.plan, result.after?.plan);
  return <section className="quality-comparison" aria-label="版本对比结果">
    <p>第 {result.base} 版 → 第 {result.current} 版</p>
    <ul className="quality-fields">{result.fields.map(field => <li key={field.name}>
      <strong>{{ html: "HTML", css: "CSS", javascript: "JavaScript" }[field.name]}</strong>
      {field.before === field.after ? <span>一致</span> : <details><summary>已修改</summary>
        <div className="quality-diff"><div><small>第 {result.base} 版</small><pre>{field.before.slice(0, 12_000)}</pre></div>
          <div><small>第 {result.current} 版</small><pre>{field.after.slice(0, 12_000)}</pre></div></div>
      </details>}
    </li>)}</ul>
    <p>{checkSummary(result.before)} → {checkSummary(result.after)}</p>
    {comparable && result.before && result.after ? <ul className="quality-execution">
      {result.after.plan.steps.map((step, index) => <li key={index}>
        <span>{stepLabel(step)}</span> <span>{outcome[result.before!.observations[index].status]} → {outcome[result.after!.observations[index].status]}</span>
      </li>)}
    </ul> : <p className="quality-help">对两个版本运行同一验收计划后，即可逐项比较行为。</p>}
  </section>;
}

export function ArtifactWorkbench({ fileId, source, recording, captured, setRecording, repair }: {
  fileId: string; source: WebSource; recording: boolean; captured: AcceptanceStep[];
  setRecording: (enabled: boolean) => void; repair?: (reason: string) => void;
}) {
  const [quality, setQuality] = useState<ArtifactQuality | null>(null);
  const [choice, setChoice] = useState("startup");
  const [expected, setExpected] = useState("");
  const [refreshCheck, setRefreshCheck] = useState(false);
  const [running, setRunning] = useState(false);
  const [baseId, setBaseId] = useState("");
  const [comparison, setComparison] = useState<VersionComparison | null>(null);
  const [message, setMessage] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const job = useRef<AbortController | null>(null);
  const comparisonJob = useRef<AbortController | null>(null);

  const run = useCallback(async (plan: AcceptancePlan, mode: "initialize" | "replace" | "verify") => {
    if (job.current) return;
    const controller = new AbortController();
    job.current = controller;
    setRunning(true);
    setMessage("");
    try {
      const observations = await runAcceptance(source, plan, controller.signal);
      const saved = await api<AcceptanceReport>(`files/${fileId}/quality`, { ...post({ plan, observations, mode }), signal: controller.signal });
      if (controller.signal.aborted) return;
      setQuality(current => current && { ...current, plan, report: saved });
      setComparison(null);
      setChoice(acceptancePresets.some(preset => preset.id === plan.id) ? plan.id : "saved");
    } catch (error) {
      if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : "验收未保存，请重试。");
    } finally {
      if (job.current === controller) job.current = null;
      if (!controller.signal.aborted) setRunning(false);
    }
  }, [fileId, source]);

  useEffect(() => {
    const controller = new AbortController();
    api<ArtifactQuality>(`files/${fileId}/quality`, { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return;
      setQuality(data);
      const preset = data.plan && acceptancePresets.find(option => option.id === data.plan?.id);
      setChoice(preset?.id ?? (data.plan ? "saved" : "startup"));
      setBaseId(data.versions.find(file => file.id !== fileId)?.id ?? "");
      const initial = source.html.includes('data-kiln-profile="dashboard"') ? acceptancePresets.find(plan => plan.id === "dashboard")! : acceptancePresets[0];
      if (!samePlan(data.plan, data.report?.plan)) void run(data.plan ?? initial, data.plan ? "verify" : "initialize");
    }).catch(error => { if (!controller.signal.aborted) setMessage(error.message); });
    return () => {
      controller.abort();
      job.current?.abort();
      job.current = null;
      comparisonJob.current?.abort();
    };
  }, [fileId, run, source.html, loadAttempt]);

  async function compare() {
    if (!baseId) return;
    comparisonJob.current?.abort();
    const controller = new AbortController();
    comparisonJob.current = controller;
    setMessage("");
    try {
      const value = await api<VersionComparison>(`files/${fileId}/compare?base=${encodeURIComponent(baseId)}`, { signal: controller.signal });
      if (!controller.signal.aborted) setComparison(value);
    } catch (error) {
      if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : "无法对比版本。");
    }
  }

  const expectation = expected.trim();
  const report = quality?.report;
  const firstFailure = report?.observations.findIndex(item => item.status === "failed") ?? -1;
  return <section className="quality-panel" aria-label="成果验收与回归">
    <div className="quality-heading"><h3>验收卡</h3><span role="status">{running ? "正在运行验收…" : checkSummary(report ?? null)}</span></div>
    {message && <p role="alert" className="trace-error">{message}</p>}
    {quality ? <details className="quality-tools" open={recording || !!captured.length || undefined}>
      <summary>验收步骤、回归录制与版本对比</summary>
      <div className="quality-actions">
        <label htmlFor="quality-plan">验收计划</label>
        <select id="quality-plan" value={choice} onChange={event => setChoice(event.target.value)} disabled={running || recording}>
          {acceptancePresets.map(plan => <option key={plan.id} value={plan.id}>{plan.title}</option>)}
          {quality.plan && !acceptancePresets.some(plan => plan.id === quality.plan?.id) && <option value="saved">{quality.plan.title}</option>}
        </select>
        <button type="button" className="button-quiet" disabled={running || recording} onClick={() => {
          const plan = choice === "saved" ? quality.plan : acceptancePresets.find(item => item.id === choice);
          if (plan) void run(plan, samePlan(plan, quality.plan) ? "verify" : "replace");
        }}>运行验收</button>
      </div>
      {report && <ol className="quality-observations" aria-label="验收结果">{report.observations.map((item, index) => <li key={index}>
        <strong>{stepLabel(report.plan.steps[index])}</strong> <span className={`quality-state-${item.status}`}>{outcome[item.status]}</span>
        <small>{item.detail}</small>
      </li>)}</ol>}
      {report && firstFailure >= 0 && repair && <button className="button-quiet" type="button" onClick={() => {
        repair(`验收「${report.plan.title}」第 ${firstFailure + 1} 步失败。${report.observations[firstFailure].detail}`);
      }}>按验收结果修复</button>}
      <div className="quality-actions quality-record">
        <button className="button-quiet" type="button" disabled={running} aria-pressed={recording} onClick={() => {
          if (!recording) setExpected("");
          setRecording(!recording);
        }}>{recording ? "结束录制" : "录制复现步骤"}</button>
        {recording && <span role="status">在上方预览操作，请使用示例数据。</span>}
      </div>
      {!!captured.length && <>
        <ol className="quality-execution" aria-label="已录制操作">{captured.map((step, index) => <li key={index}>{stepLabel(step)}</li>)}</ol>
        <label className="quality-expected">最后应出现的文字
          <input value={expected} onChange={event => setExpected(event.target.value)} maxLength={120} placeholder="例如：刚刚新增的任务" />
        </label>
        <label className="quality-checkbox"><input type="checkbox" checked={refreshCheck} onChange={event => setRefreshCheck(event.target.checked)} />刷新后仍应出现</label>
        <button className="button-quiet" type="button" disabled={running || recording || !expectation} onClick={() => {
          const check: AcceptanceStep = { type: "text", target: "body", value: expectation };
          const steps: AcceptanceStep[] = [{ type: "ready" }, ...captured.slice(0, maxAcceptanceSteps - 4), check];
          if (refreshCheck) steps.push({ type: "reload" }, check);
          void run({ id: crypto.randomUUID(), title: "录制回归", steps }, "replace");
        }}>保存并运行回归</button>
      </>}
      {quality.versions.length > 1 && <div className="quality-actions quality-version">
        <label htmlFor="quality-base">对比版本</label>
        <select id="quality-base" value={baseId} onChange={event => { comparisonJob.current?.abort(); setBaseId(event.target.value); setComparison(null); }}>
          {quality.versions.filter(version => version.id !== fileId).map(version => <option key={version.id} value={version.id}>第 {version.version} 版</option>)}
        </select>
        <button className="button-quiet" type="button" onClick={() => void compare()}>对比</button>
      </div>}
      {comparison && <Comparison result={comparison} />}
    </details> : message && <button className="button-quiet" type="button" onClick={() => { setMessage(""); setLoadAttempt(value => value + 1); }}>重新加载验收卡</button>}
  </section>;
}
