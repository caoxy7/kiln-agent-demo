import { z } from "zod";
import { KilnError, limits, type ModelMessage, type SearchSource } from "./contracts.ts";

const searchResultSchema = z.object({
  url: z.string(),
  title: z.string().nullable().optional(),
  snippet: z.string().nullable().optional(),
  published_at: z.string().nullable().optional(),
});
const searchResponseSchema = z.object({
  choices: z.array(z.object({
    message: z.object({
      annotations: z.array(z.object({ url_citation: searchResultSchema.optional() })).optional(),
      server_tool_calls: z.array(z.object({
        calls: z.array(z.object({ status: z.string(), sources: z.array(searchResultSchema).optional() })),
      })).optional(),
    }),
  })).min(1),
});
const sourceSchema = z.object({
  id: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  date: z.string().nullable(),
});
const reportedSearchSchema = z.object({ webSources: z.array(sourceSchema) });
type SearchHit = Omit<SearchSource, "id"> & { excerpt: string };
export type WebSearch = (query: string, signal: AbortSignal) => Promise<SearchHit[]>;
export type SearchEvidence = SearchSource & { excerpt: string };

function publicLink(value: string) {
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || value.length > 2_048) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

export function deepSeekSearch(apiKey: string): WebSearch {
  return async (query, signal) => {
    let response: Response;
    try {
      // Provider web tools cannot be mixed with client-side function tools.
      response = await fetch("https://api.deepseek.com/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "deepseek-flash",
          thinking: { type: "disabled" },
          tools: [{ type: "deepseek_web_search" }],
          messages: [{ role: "user", content: `请立即联网搜索以下查询。优先找一手来源，回答简明且准确，并附上来源引用。查询：${query}` }],
          max_tokens: 600,
        }),
        signal,
      });
    } catch {
      throw new KilnError("SEARCH_UNAVAILABLE", "联网搜索暂时无法连接，请稍后重试。", 503);
    }
    if (!response.ok) {
      await response.body?.cancel();
      const message = response.status === 429 ? "联网搜索暂时达到限速，请稍后重试。"
        : [401, 402, 403].includes(response.status) ? "搜索服务拒绝了请求，请检查该账号的搜索权限或余额。"
        : "联网搜索暂时失败，请稍后重试。";
      throw new KilnError("SEARCH_UNAVAILABLE", message, 503);
    }
    const parsed = searchResponseSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new KilnError("SEARCH_RESPONSE", "搜索服务返回了无法识别的结果。", 502);
    const message = parsed.data.choices[0].message;
    const calls = (message.server_tool_calls ?? []).flatMap(step => step.calls);
    const results = calls.flatMap(call => call.status === "completed" ? (call.sources ?? []) : []);
    const byUrl = new Map(results.flatMap(hit => {
      const url = publicLink(hit.url);
      return url ? [[url, hit] as const] : [];
    }));
    const cited = (message.annotations ?? []).flatMap(annotation => annotation.url_citation ? [annotation.url_citation] : []);
    if (!results.length && !cited.length && !calls.some(call => call.status === "completed")) {
      throw new KilnError("SEARCH_UNAVAILABLE", "DeepSeek 没有返回可核实的搜索结果。", 503);
    }
    const seen = new Set<string>();
    const hits: SearchHit[] = [];
    for (const hit of [...cited, ...results]) {
      const url = publicLink(hit.url);
      if (!url || seen.has(url)) continue;
      const match = byUrl.get(url);
      const title = (match?.title?.trim() || hit.title?.trim() || new URL(url).hostname).slice(0, 240);
      seen.add(url);
      hits.push({ title, url, date: (match?.published_at ?? hit.published_at)?.slice(0, 10) ?? null,
        excerpt: (match?.snippet || hit.snippet || "").trim().slice(0, 850) });
      if (hits.length === 5) break;
    }
    return hits;
  };
}

export function collectSearchSources(messages: ModelMessage[]): SearchSource[] {
  const sources = new Map<number, SearchSource>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    let payload: unknown;
    try { payload = JSON.parse(message.content); } catch { continue; }
    const result = reportedSearchSchema.safeParse(payload);
    if (!result.success) continue;
    for (const source of result.data.webSources) {
      const url = publicLink(source.url);
      if (url && !sources.has(source.id)) sources.set(source.id, { ...source, url });
    }
  }
  return [...sources.values()].sort((a, b) => a.id - b.id);
}

export function createRunSearch(search: WebSearch, messages: ModelMessage[], signal: AbortSignal) {
  const prior = collectSearchSources(messages);
  const seen = new Map(prior.map(source => [source.url, source.id]));
  let lastId = prior.at(-1)?.id ?? 0;
  let used = messages.reduce((total, message) => total + (message.role === "assistant"
    ? (message.tool_calls ?? []).filter(call => call.function.name === "web_search").length : 0), 0);
  return async (query: string): Promise<SearchEvidence[]> => {
    if (used >= limits.webSearches) throw new KilnError("SEARCH_LIMIT", "本次任务已达到联网搜索次数上限，请使用现有结果。");
    used++;
    const hits = await search(query, signal);
    return hits.map(hit => {
      let id = seen.get(hit.url);
      if (id === undefined) {
        id = ++lastId;
        seen.set(hit.url, id);
      }
      return { ...hit, id };
    });
  };
}
