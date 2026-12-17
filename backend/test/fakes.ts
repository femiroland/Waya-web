// Fake fetch for adapter tests: records every request exactly as the adapter formed it.
import type { Fetch } from '../src/gateway.ts';
export interface Call { url: string; method: string; headers: Record<string, string>; body: any; path: string; query: URLSearchParams }
export function fakeFetch(handler: (c: Call) => { status?: number; json?: any; text?: string; hang?: boolean } | Promise<any>) {
  const calls: Call[] = [];
  const f: Fetch = async (url, init = {}) => {
    const u = new URL(url), call: Call = { url, method: init.method ?? 'GET', headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)])), body: init.body ? JSON.parse(init.body) : undefined, path: u.pathname, query: u.searchParams };
    calls.push(call); const r: any = await handler(call);
    if (r.hang) return new Promise(() => {});
    const status = r.status ?? 200, text = r.text ?? JSON.stringify(r.json ?? {});
    return { status, ok: status >= 200 && status < 300, json: async () => JSON.parse(text), text: async () => text };
  };
  return { f, calls };
}
