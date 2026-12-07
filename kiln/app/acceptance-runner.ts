import { observationSchema, type AcceptancePlan, type AcceptanceStep, type Observation } from "../lib/kiln/acceptance";
import type { WebSource } from "../lib/kiln/contracts";
import { previewDocument, previewSandbox, readPreviewStorage, type PreviewStorageEntries } from "../lib/kiln/preview";

function checkFrame(source: WebSource, checks: AcceptanceStep[], initial: PreviewStorageEntries, signal: AbortSignal) {
  return new Promise<{ observations: Observation[]; storage: PreviewStorageEntries }>((resolve, reject) => {
    signal.throwIfAborted();
    const frame = document.createElement("iframe");
    const instanceId = crypto.randomUUID();
    let storage = initial;
    frame.sandbox.value = previewSandbox;
    frame.referrerPolicy = "no-referrer";
    frame.title = "独立验收预览";
    frame.tabIndex = -1;
    frame.setAttribute("aria-hidden", "true");
    frame.inert = true;
    frame.style.cssText = "position:fixed;left:-10000px;top:0;width:560px;height:700px;pointer-events:none;border:0";
    const cleanup = () => {
      clearTimeout(timeout);
      window.removeEventListener("message", receive);
      signal.removeEventListener("abort", cancel);
      frame.remove();
    };
    const finish = (observations: Observation[]) => { cleanup(); resolve({ observations, storage }); };
    const cancel = () => { cleanup(); reject(signal.reason); };
    const receive = (event: MessageEvent) => {
      const message = event.data;
      if (event.origin !== "null" || event.source !== frame.contentWindow || message?.type !== "kiln-preview" || message.instanceId !== instanceId) return;
      if (message.state === "storage") storage = readPreviewStorage(message.serialized) ?? storage;
      if (message.state === "error" && message.phase === "startup") {
        finish([{ status: "failed", detail: typeof message.message === "string" ? message.message.slice(0, 250) : "网页启动失败。" }]);
      }
      if (message.state === "checks") {
        const observations = observationSchema.array().min(1).max(checks.length).safeParse(message.observations);
        if (observations.success) finish(observations.data);
      }
    };
    const timeout = window.setTimeout(() => finish([{ status: "failed", detail: "等待网页验收超时。" }]), 16_000);
    window.addEventListener("message", receive);
    signal.addEventListener("abort", cancel, { once: true });
    frame.srcdoc = previewDocument(source, crypto.randomUUID(), { instanceId, storage, checks });
    document.querySelector("body")!.appendChild(frame);
  });
}

export async function runAcceptance(source: WebSource, plan: AcceptancePlan, signal: AbortSignal) {
  const observations: Observation[] = [];
  let storage: PreviewStorageEntries = [];
  let index = 0;
  while (index < plan.steps.length) {
    signal.throwIfAborted();
    const restart = plan.steps[index].type === "reload";
    const begin = index + Number(restart);
    const split = plan.steps.findIndex((step, i) => i >= begin && step.type === "reload");
    const end = split < 0 ? plan.steps.length : split;
    const checks = plan.steps.slice(begin, end);
    if (restart) checks.unshift({ type: "ready" });
    const result = await checkFrame(source, checks, storage, signal);
    storage = result.storage;
    if (restart && result.observations[0]?.status === "passed") {
      result.observations[0] = { status: "passed", detail: "已重新加载网页并带入本次验收的存储快照。" };
    }
    observations.push(...result.observations);
    if (result.observations.length !== checks.length || result.observations.some(item => item.status === "failed")) break;
    index = end;
  }
  while (observations.length < plan.steps.length) observations.push({ status: "skipped", detail: "前序检查未通过。" });
  return observations;
}
