export class RequestError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

export async function request(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(`/api/${path}`, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { code?: string; message?: string };
    throw new RequestError(body.code ?? "REQUEST_FAILED", body.message ?? "请求失败，请稍后重试。");
  }
  return response;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  return (await request(path, init)).json() as Promise<T>;
}

export function post(body?: object): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" }, ...(body && { body: JSON.stringify(body) }) };
}
