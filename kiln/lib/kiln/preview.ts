import type { WebSource } from "./contracts.ts";
import type { AcceptanceStep } from "./acceptance.ts";
import { previewInteraction } from "./preview-interaction.ts";

export const previewSandbox = "allow-scripts allow-forms";
const storageQuota = 32 * 1024;
export type PreviewStorageEntries = [string, string][];
export type PreviewConnection = { instanceId: string; storage: PreviewStorageEntries; checks?: AcceptanceStep[] };

export function readPreviewStorage(serialized: unknown): PreviewStorageEntries | null {
  if (typeof serialized !== "string" || serialized.length > storageQuota ||
    new TextEncoder().encode(serialized).byteLength > storageQuota) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(serialized); } catch { return null; }
  if (!Array.isArray(parsed) || !parsed.every(entry => Array.isArray(entry) && entry.length === 2 &&
    typeof entry[0] === "string" && typeof entry[1] === "string")) return null;
  return parsed;
}

function encoded(value: string) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function previewDocument(source: WebSource, nonce: string, connection?: PreviewConnection) {
  const payload = JSON.stringify(encoded(JSON.stringify({ source, connection })));
  const safeNonce = nonce.replace(/[^a-z0-9]/gi, "");
  return String.raw`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${safeNonce}'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">
<title>Kiln 成果预览</title></head><body>
<script nonce="${safeNonce}">
(() => {
const { source, connection } = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(${payload}), c => c.charCodeAt(0))));
const parentWindow = window.parent;
const send = (state, detail) => {
  if (connection) parentWindow.postMessage({ type: "kiln-preview", instanceId: connection.instanceId, state, ...detail }, "*");
};
let failed = false;
let started = false;
const fail = (phase, reason, line) => {
  failed = true;
  const message = reason instanceof Error ? reason.name + ": " + reason.message : String(reason ?? "网页脚本运行失败");
  send("error", { phase, message: (message || "网页脚本运行失败").slice(0, 300), line });
};
window.addEventListener("error", event => fail(started ? "runtime" : "startup", event.error ?? event.message,
  event.filename === "kiln-artifact.js" ? event.lineno : undefined));
window.addEventListener("unhandledrejection", event => fail(started ? "runtime" : "startup", event.reason));

function installStorage() {
  // Downloaded files can use the browser's native storage where available.
  if (!connection) {
    try { if (window.localStorage) return; } catch {}
  }
  let entries = new Map(connection?.storage ?? []);
  const publish = next => {
    const serialized = JSON.stringify(Array.from(next));
    if (new TextEncoder().encode(serialized).byteLength > ${storageQuota}) {
      throw new DOMException("预览数据超过 32 KB", "QuotaExceededError");
    }
    entries = next;
    send("storage", { serialized });
  };
  const methods = Object.create(null);
  Object.defineProperties(methods, {
    length: { get: () => entries.size },
    key: { value: index => Array.from(entries.keys())[Number(index)] ?? null },
    getItem: { value: key => entries.get(String(key)) ?? null },
    setItem: { value: (key, value) => publish(new Map(entries).set(String(key), String(value))) },
    removeItem: { value: key => {
      const next = new Map(entries);
      if (next.delete(String(key))) publish(next);
    } },
    clear: { value: () => { if (entries.size) publish(new Map()); } },
  });
  const storage = new Proxy(methods, {
    get(target, key, receiver) {
      return typeof key !== "string" || Reflect.has(target, key) ? Reflect.get(target, key, receiver) : entries.get(key);
    },
    set(target, key, value) {
      if (typeof key !== "string" || Reflect.has(target, key)) return false;
      target.setItem(key, value);
      return true;
    },
    deleteProperty(target, key) {
      if (typeof key !== "string" || Reflect.has(target, key)) return false;
      target.removeItem(key);
      return true;
    },
  });
  Object.defineProperty(window, "localStorage", { value: storage });
}

${connection ? previewInteraction : ""}
try {
installStorage();
if (connection && !connection.checks) installRecorder();
const content = document.createElement("template");
content.innerHTML = source.html;
for (const item of content.content.querySelectorAll("script, style, link, meta, base, iframe, object, embed")) item.remove();
for (const item of content.content.querySelectorAll("*")) {
  for (const attr of Array.from(item.attributes)) {
    const name = attr.name.toLowerCase();
    if (name.startsWith("on") || name === "srcdoc" || name === "srcset" || name === "action" || name === "formaction"
      || ((name === "href" || name === "xlink:href") && !attr.value.startsWith("#"))
      || (name === "src" && !/^data:image\/(png|jpeg|gif|webp);base64,/i.test(attr.value))) item.removeAttribute(attr.name);
  }
}
const styles = document.createElement("style");
styles.textContent = source.css;
document.head.append(styles);
document.body.append(content.content);
const script = document.createElement("script");
script.nonce = document.currentScript.nonce;
script.textContent = source.javascript + "\n//# sourceURL=kiln-artifact.js";
document.body.append(script);
window.addEventListener("submit", event => event.preventDefault());
started = true;
if (!failed) send("loaded");
if (connection?.checks && !failed) void executeChecks(connection.checks);
} catch (error) {
  fail("startup", error);
}
})();
</script></body></html>`;
}
