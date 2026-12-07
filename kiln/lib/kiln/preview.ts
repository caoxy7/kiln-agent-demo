import type { WebSource } from "./contracts.ts";

function encoded(value: string) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function previewDocument(source: WebSource, nonce: string) {
  const payload = JSON.stringify(encoded(JSON.stringify(source)));
  const safeNonce = nonce.replace(/[^a-z0-9]/gi, "");
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${safeNonce}'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">
<title>Kiln 成果预览</title></head><body>
<script nonce="${safeNonce}">
(() => {
const source = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(${payload}), c => c.charCodeAt(0))));
const parentWindow = window.parent;
const send = (state, message) => parentWindow.postMessage({ type: "kiln-preview", state, message }, "*");
window.addEventListener("error", event => send("error", String(event.message ?? "预览加载失败")));
window.addEventListener("unhandledrejection", event => send("error", String(event.reason)));
const content = document.createElement("template");
content.innerHTML = source.html;
for (const item of content.content.querySelectorAll("script, style, link, meta, base, iframe, object, embed")) item.remove();
for (const item of content.content.querySelectorAll("*")) {
  for (const attr of Array.from(item.attributes)) {
    const name = attr.name.toLowerCase();
    if (name.startsWith("on") || name === "srcdoc" || name === "srcset" || name === "action" || name === "formaction"
      || ((name === "href" || name === "xlink:href") && !attr.value.startsWith("#"))
      || (name === "src" && !/^data:image\\/(png|jpeg|gif|webp);base64,/i.test(attr.value))) item.removeAttribute(attr.name);
  }
}
const styles = document.createElement("style");
styles.textContent = source.css;
document.head.append(styles);
document.body.append(content.content);
const script = document.createElement("script");
script.nonce = document.currentScript.nonce;
script.textContent = source.javascript;
document.body.append(script);
send("loaded");
})();
</script></body></html>`;
}
