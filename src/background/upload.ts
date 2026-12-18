// Send to my agent: the last KEEP_DAYS days of daily scores, posted as JSON to the person's own receiver after each
// background sync (src/background/task.ts) or from Settings › Send to my agent. This is the one addition the fork makes
// to Pulse: upstream only exports a file through the share sheet (src/actions/export.ts), which needs a person's tap.
//
// Nothing here knows where the data goes: the address and the token are the person's, typed on the phone. The receiver
// answers 200 only for its own bearer token; the token lives in SecureStore (never AsyncStorage, never a log).
// WorkManager may wake Pulse with no network (patches/expo-background-task@57.0.21.patch), so a failed post is not an
// error: the window is re-sent on the next run and the receiver upserts one file per day, so a missed night repairs
// itself. LAST_KEY records the last success, for Settings.
//
// The native modules are imported inside the functions, so this file (and its test) loads in Node.
import type { Store } from "@/data/store";
import type { Profile } from "@/data/types";
import { localDay } from "@/lib/time";
import type { QueryCtx } from "@/queries/ctx";
import { APP_VERSION, exportFile } from "@/queries/settings";
import { appendLog } from "./log";

/** AsyncStorage: the receiver's URL ("http://host:port/pulse"). Not a secret. */
export const ENDPOINT_KEY = "pulse.agent.endpoint";
/** SecureStore: the bearer token the receiver checks. */
export const TOKEN_KEY = "pulse.agent.token";
/** AsyncStorage: the last successful upload ({ at, days }), shown in Settings. */
export const LAST_KEY = "pulse.agent.last";
/** How many days one upload carries. A window, not only today: an offline night is repaired by the next run. */
export const KEEP_DAYS = 14;
/** The placeholder the address field shows: the example in receiver/README.md, on a private network. */
export const SUGGESTED_ENDPOINT = "http://192.168.1.10:8787/pulse";
export const TIMEOUT_MS = 30_000;
/** A network that was not there gets one more try in the same run; a 4xx (a wrong token) is final. */
export const ATTEMPTS = 2;

export type AgentConfig = { endpoint: string; token: string };
/** One daily export row: the column name (recovery_pct, hrv_ms, …) to its value. */
export type DayRow = Record<string, string | number | null>;
export type AgentPayload = { source: "pulse-mobile"; version: string; exportedAt: string; timeZone: string; days: DayRow[] };
export type AgentLastUpload = { at: number; days: number };
/** `error` is a short code ("not_configured", "no_data", "network", "timeout", "http_401"); the screen translates it. */
export type UploadResult = { ok: true; days: number; at: number } | { ok: false; error: string };

/**
 * The address as `new URL` reads it, or null when it cannot be one this app posts to. Parsing, never hand-written
 * string work: a hand-written host parser read "http://010.010.010.010/pulse" (octal 8.8.8.8), "http://134744072/pulse"
 * (the same, as one integer) and "http://8.8.8.8\@127.0.0.1/pulse" (a backslash ends the authority, so the host is
 * 8.8.8.8) as private, while fetch went to the public address. Every rule below reads this one canonical hostname,
 * which is the host fetch itself resolves.
 */
export function parseEndpoint(raw: string): URL | null {
  const address = raw.trim();
  if (!address || /\s/.test(address)) return null;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  // "http://user@host/pulse" is not an address a person types on purpose here, and userinfo hides where the body goes.
  if (url.username || url.password) return null;
  if (!url.hostname) return null;
  return url;
}

/** https:// anywhere; http:// only where the network is private, so a typed address can never cross the internet in the clear. */
function isAllowed(url: URL): boolean {
  return url.protocol === "https:" || isLocalHost(url.hostname);
}

/**
 * A URL the app can post to, or "" for anything else. The canonical form `new URL` writes, so what was checked is
 * exactly what fetch is given ("http://010.010.010.010/pulse" becomes "http://8.8.8.8/pulse", and is refused).
 * Trailing slashes go: the receiver answers one path.
 */
export function normalizeEndpoint(raw: string): string {
  const url = parseEndpoint(raw);
  return url && isAllowed(url) ? url.href.replace(/\/+$/, "") : "";
}

/** Why an address cannot be used, or null when it can: not an http(s) address, or plain http to a public host. */
export type EndpointProblem = "scheme" | "insecure";

/** `new URL` writes IPv4 as four decimal octets, so a match here is already the canonical dotted form. */
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isLocalV4(h: string): boolean {
  const m = IPV4.exec(h);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 127) return true; // loopback: the phone itself
  if (a === 10) return true; // 10/8
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10: a Tailscale (CGNAT) address
  return false;
}

/**
 * Whether a canonical IPv6 literal (brackets already off, lowercase and compressed as `new URL` writes it) is private:
 * ::1 loopback, fc00::/7 unique-local, fe80::/10 link-local. Anything else, including an IPv4-mapped literal such as
 * ::ffff:7f00:1, is not classified as local: https or nothing, rather than a guess.
 */
function isLocalV6(ip: string): boolean {
  if (ip === "::1") return true;
  if (/^f[cd]/.test(ip)) return true; // fc00::/7
  if (/^fe[89ab]/.test(ip)) return true; // fe80::/10
  return false;
}

/**
 * Whether plain http:// to this canonical hostname stays on the phone or on a private network: localhost, the phone's
 * own address, a home or office LAN, a Tailscale (or CGNAT) address, a ULA or link-local IPv6 address, or a `.local` /
 * `.ts.net` name. Everything else needs https://, because the token and the health data would otherwise cross the
 * internet in the clear.
 */
function isLocalHost(hostname: string): boolean {
  // A trailing dot is the root anchor ("localhost." is "localhost"), so it must not decide the answer either way.
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h.endsWith(".local") || h.endsWith(".ts.net")) return true;
  if (h.startsWith("[") && h.endsWith("]")) return isLocalV6(h.slice(1, -1));
  return isLocalV4(h);
}

/**
 * Why the address in `raw` cannot be posted to, or null when it can. https:// is fine anywhere; http:// only where the
 * network is private, so a typed address can never send the token over the open internet in the clear.
 */
export function endpointProblem(raw: string): EndpointProblem | null {
  const url = parseEndpoint(raw);
  if (!url) return "scheme";
  return isAllowed(url) ? null : "insecure";
}

/** The last `keep` rows. The export is oldest first, so the window is its tail. */
export function trimDays(days: readonly DayRow[], keep: number = KEEP_DAYS): DayRow[] {
  const n = Math.max(0, Math.floor(keep));
  // slice(-0) is slice(0), which is the whole list: ask for none and you get none.
  return n === 0 ? [] : days.slice(-n);
}

/** The JSON body the receiver takes: the export's rows, trimmed, plus where they came from. */
export function buildPayload(exported: { timeZone?: unknown; days?: unknown }, opts: { at: number; version?: string; keep?: number }): AgentPayload {
  const days = Array.isArray(exported.days) ? (exported.days as DayRow[]) : [];
  return {
    source: "pulse-mobile",
    version: opts.version ?? APP_VERSION,
    exportedAt: new Date(opts.at).toISOString(),
    timeZone: typeof exported.timeZone === "string" ? exported.timeZone : "",
    days: trimDays(days, opts.keep ?? KEEP_DAYS),
  };
}

export type PostOutcome = { ok: true; status: number } | { ok: false; error: string };

/** POSTs `body` to the receiver. `fetchImpl` is a parameter so the test needs no network. */
export async function postToAgent(cfg: AgentConfig, body: string, fetchImpl: typeof fetch = fetch): Promise<PostOutcome> {
  let last = "network";
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await fetchImpl(cfg.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.token}` },
        body,
        signal: ctl.signal,
        // Never let fetch follow a 3xx: a 307/308 would resend the health body and the bearer token to whatever host
        // Location names. A redirect is a wrong address, not a moved receiver, so it is reported and nothing follows it.
        redirect: "manual",
      });
      // With redirect: "manual" a browser answers opaqueredirect (status 0); a runtime that follows anyway still leaves
      // the 3xx visible here. Both are final: no retry, no second request.
      if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) return { ok: false, error: "redirect" };
      if (res.ok) return { ok: true, status: res.status };
      last = `http_${res.status}`;
      // 401, 400, 413: the setup is wrong. Sending the same body again would only repeat the answer.
      if (res.status < 500) return { ok: false, error: last };
    } catch (e) {
      last = e instanceof Error && e.name === "AbortError" ? "timeout" : "network";
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, error: last };
}

// ── Stored settings ─────────────────────────────────────────────────────────

const storage = () => import("@react-native-async-storage/async-storage").then((m) => m.default);
const secrets = () => import("expo-secure-store");

export async function readEndpoint(): Promise<string> {
  try {
    return normalizeEndpoint((await (await storage()).getItem(ENDPOINT_KEY)) ?? "");
  } catch {
    return "";
  }
}

/**
 * Stores the address, or "" and nothing at all when the rule in `endpointProblem` refuses it (Settings then says why).
 * Returns what is stored, so the screen never shows an address that will not be used.
 */
export async function writeEndpoint(url: string): Promise<string> {
  const endpoint = normalizeEndpoint(url);
  try {
    await (await storage()).setItem(ENDPOINT_KEY, endpoint);
  } catch {
    // ignored: Settings shows the unsaved value
  }
  return endpoint;
}

export async function readToken(): Promise<string> {
  try {
    return (await (await secrets()).getItemAsync(TOKEN_KEY)) ?? "";
  } catch {
    return "";
  }
}

/** An empty `token` forgets the stored one. */
export async function writeToken(token: string): Promise<void> {
  try {
    const s = await secrets();
    if (token) await s.setItemAsync(TOKEN_KEY, token, { keychainAccessible: s.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
    else await s.deleteItemAsync(TOKEN_KEY).catch(() => {});
  } catch {
    // ignored
  }
}

export const readConfig = async (): Promise<AgentConfig> => ({ endpoint: await readEndpoint(), token: await readToken() });

export async function readLastUpload(): Promise<AgentLastUpload | null> {
  try {
    const raw = await (await storage()).getItem(LAST_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<AgentLastUpload>;
    return typeof v.at === "number" && typeof v.days === "number" ? { at: v.at, days: v.days } : null;
  } catch {
    return null;
  }
}

async function writeLastUpload(v: AgentLastUpload): Promise<void> {
  try {
    await (await storage()).setItem(LAST_KEY, JSON.stringify(v));
  } catch {
    // ignored
  }
}

// ── The upload ──────────────────────────────────────────────────────────────

/** The context the upload reads through, built as the screens build theirs (src/state/app.ts queryCtx). */
export async function agentCtx(store: Store, profile: Profile, nowS: number = Math.floor(Date.now() / 1000)): Promise<QueryCtx> {
  return { store, profile, timeZone: profile.timeZone, today: localDay(nowS, profile.timeZone), now: nowS, sync: await store.getSyncState() };
}

/** One upload, no logging: for Settings' Send now (which shows the outcome itself) and for sendToAgent. */
export async function upload(ctx: QueryCtx, now = Math.floor(Date.now() / 1000)): Promise<UploadResult> {
  const cfg = await readConfig();
  if (!cfg.endpoint || !cfg.token) return { ok: false, error: "not_configured" };
  let payload: AgentPayload;
  try {
    const file = await exportFile(ctx, "daily", "json");
    payload = buildPayload(JSON.parse(file.body) as { timeZone?: unknown; days?: unknown }, { at: now * 1000 });
  } catch {
    return { ok: false, error: "export_failed" };
  }
  if (!payload.days.length) return { ok: false, error: "no_data" };
  const r = await postToAgent(cfg, JSON.stringify(payload));
  if (!r.ok) return r;
  const at = Date.now();
  await writeLastUpload({ at, days: payload.days.length });
  return { ok: true, days: payload.days.length, at };
}

/** The background task's call: one upload, then one line in the run log (Settings › Notifications & background). */
export async function sendToAgent(ctx: QueryCtx, now = Math.floor(Date.now() / 1000)): Promise<UploadResult> {
  const t0 = Date.now();
  let result: UploadResult;
  try {
    result = await upload(ctx, now);
  } catch (e) {
    result = { ok: false, error: e instanceof Error ? e.message : "failed" };
  }
  await appendLog({ at: t0, result: result.ok ? "ok" : "failed", ms: Date.now() - t0, note: result.ok ? `Agent: ${result.days} days sent` : `Agent: ${result.error}` });
  return result;
}