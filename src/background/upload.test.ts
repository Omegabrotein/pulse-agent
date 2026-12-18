// The fork's upload, without a phone: what the body looks like, which rows it keeps, what a fetch failure means, and
// which addresses it will post to (https anywhere, plain http only on a private network). postToAgent takes the fetch,
// so the network cases need no network.
import { describe, expect, it, vi } from "vitest";
import {
  ATTEMPTS,
  ENDPOINT_KEY,
  KEEP_DAYS,
  LAST_KEY,
  TOKEN_KEY,
  buildPayload,
  endpointProblem,
  normalizeEndpoint,
  postToAgent,
  trimDays,
} from "./upload";

const row = (i: number) => ({ day: `2026-01-${String(i).padStart(2, "0")}`, recovery_pct: i });

describe("the stored keys", () => {
  it("are plain names under pulse.agent", () => {
    expect([ENDPOINT_KEY, TOKEN_KEY, LAST_KEY]).toEqual(["pulse.agent.endpoint", "pulse.agent.token", "pulse.agent.last"]);
  });
});

describe("endpointProblem", () => {
  it("takes https:// anywhere", () => {
    expect(endpointProblem("https://agent.example.net/pulse")).toBeNull();
    expect(endpointProblem("https://192.168.1.10:8787/pulse")).toBeNull();
    expect(endpointProblem("HTTPS://Agent.Example.NET/pulse")).toBeNull();
  });

  it("takes http:// to the phone itself and to a private network", () => {
    for (const address of [
      "http://localhost:8787/pulse",
      "http://127.0.0.1:8787/pulse",
      "http://127.1.2.3:8787/pulse",
      "http://10.0.0.4:8787/pulse",
      "http://10.255.255.254:8787/pulse",
      "http://172.16.0.2:8787/pulse",
      "http://172.31.255.1:8787/pulse",
      "http://192.168.1.10:8787/pulse",
      "http://100.64.0.1:8787/pulse", // 100.64/10: a Tailscale (CGNAT) address
      "http://100.101.102.103:8787/pulse",
      "http://100.127.255.255:8787/pulse",
      "http://laptop.local:8787/pulse",
      "http://agent.tailnet-name.ts.net:8787/pulse",
      "http://[::1]:8787/pulse",
    ]) {
      expect(endpointProblem(address), address).toBeNull();
    }
  });

  it("refuses http:// anywhere else: the token and the health data would cross the internet in the clear", () => {
    for (const address of [
      "http://agent.example.net/pulse",
      "http://8.8.8.8:8787/pulse",
      "http://172.15.0.1:8787/pulse",
      "http://172.32.0.1:8787/pulse",
      "http://100.63.255.255:8787/pulse",
      "http://100.128.0.1:8787/pulse",
      "http://192.169.0.1:8787/pulse",
      "http://11.0.0.1:8787/pulse",
      "http://laptop.online:8787/pulse",
    ]) {
      expect(endpointProblem(address), address).toBe("insecure");
    }
  });

  it("names anything that is not an http(s) address", () => {
    for (const address of ["", "   ", "http://", "192.168.1.10:8787/pulse", "ftp://host/pulse", "https://", "http:// 192.168.1.10/pulse"]) {
      expect(endpointProblem(address), JSON.stringify(address)).toBe("scheme");
    }
    // An impossible IPv4 does not parse, so it is refused as an address rather than classified as public.
    expect(endpointProblem("http://999.1.1.1:8787/pulse")).toBe("scheme");
  });
});

// The rule reads what `new URL` reads. Before this, a hand-written host parser read the typed string: "010.010.010.010"
// looked like 10.10.10.10, and a backslash was not an authority separator, so both were called private while fetch went
// to 8.8.8.8. The hostname from `new URL` is the host fetch resolves, so the check and the request agree.
describe("endpointProblem reads the canonical host, not the typed string", () => {
  it("refuses the public host behind an octal, hex or integer IPv4 literal", () => {
    for (const address of [
      "http://010.010.010.010/pulse", // octal octets: 8.8.8.8
      "http://0x08080808/pulse", // one hex integer: 8.8.8.8
      "http://134744072/pulse", // one decimal integer: 8.8.8.8
      "http://010.010.010.010.:8787/pulse", // the same, with a trailing dot
    ]) {
      expect(endpointProblem(address), address).toBe("insecure");
    }
  });

  it("takes a literal that is really the phone, and stores the form fetch will use", () => {
    // 0x7f.1 and 2130706433 are 127.0.0.1: loopback, allowed, and normalised so the check and the request agree.
    expect(endpointProblem("http://0x7f.1:8787/pulse")).toBeNull();
    expect(normalizeEndpoint("http://0x7f.1:8787/pulse")).toBe("http://127.0.0.1:8787/pulse");
    expect(normalizeEndpoint("http://2130706433:8787/pulse")).toBe("http://127.0.0.1:8787/pulse");
  });

  it("refuses userinfo: it is not part of a receiver address, and it hides where the body goes", () => {
    for (const address of ["http://user@127.0.0.1/pulse", "http://user:pass@10.0.0.4/pulse", "https://user@agent.example.net/pulse"]) {
      expect(endpointProblem(address), address).toBe("scheme");
      expect(normalizeEndpoint(address), address).toBe("");
    }
  });

  it("refuses the backslash trick: a backslash ends the authority, so the host is not the private one", () => {
    // The hand parser stopped only at "/", "?" and "#", so it read the part after the last "@" (127.0.0.1) and allowed
    // it; fetch ends the authority at the backslash and connects to 8.8.8.8. Built from a code point so no editor or
    // paste can turn the literal into something else.
    const backslash = String.fromCharCode(92);
    const address = `http://8.8.8.8${backslash}@127.0.0.1/pulse`;
    expect(address).toContain(backslash);
    expect(endpointProblem(address), address).toBe("insecure");
    expect(normalizeEndpoint(address), address).toBe("");
  });

  it("reads a trailing-dot host as the host it is", () => {
    expect(endpointProblem("http://127.0.0.1.:8787/pulse")).toBeNull();
    expect(endpointProblem("http://localhost.:8787/pulse")).toBeNull();
    for (const address of ["http://8.8.8.8.:8787/pulse", "http://agent.example.net.:8787/pulse"]) {
      expect(endpointProblem(address), address).toBe("insecure");
    }
  });

  it("takes loopback, unique-local and link-local IPv6 over http, and nothing else", () => {
    for (const address of ["http://[::1]:8787/pulse", "http://[fc00::1]/pulse", "http://[fd12:3456::1]/pulse", "http://[fe80::1]:8787/pulse", "http://[febf::1]/pulse"]) {
      expect(endpointProblem(address), address).toBeNull();
    }
    for (const address of [
      "http://[2001:db8::1]/pulse",
      "http://[::2]/pulse",
      "http://[fec0::1]/pulse", // site-local, deprecated: not a private range we trust
      "http://[::ffff:127.0.0.1]/pulse", // IPv4-mapped: not classified as local, https or nothing
    ]) {
      expect(endpointProblem(address), address).toBe("insecure");
    }
  });
});

describe("normalizeEndpoint", () => {
  it("keeps an address it can post to and drops trailing slashes and space", () => {
    expect(normalizeEndpoint("  http://192.168.1.10:8787/pulse/  ")).toBe("http://192.168.1.10:8787/pulse");
    expect(normalizeEndpoint("https://agent.example.net/pulse")).toBe("https://agent.example.net/pulse");
  });

  it("refuses anything else, so a half-typed or unsafe address is never stored", () => {
    expect(normalizeEndpoint("")).toBe("");
    expect(normalizeEndpoint("192.168.1.10:8787/pulse")).toBe("");
    expect(normalizeEndpoint("ftp://host/pulse")).toBe("");
    expect(normalizeEndpoint("http://")).toBe("");
    expect(normalizeEndpoint("http://agent.example.net/pulse")).toBe("");
  });
});

describe("trimDays", () => {
  it("keeps the newest rows: a window, not the whole history", () => {
    const days = Array.from({ length: 30 }, (_, i) => row((i % 28) + 1));
    const kept = trimDays(days);
    expect(kept).toHaveLength(KEEP_DAYS);
    expect(kept.at(-1)).toBe(days.at(-1));
    expect(days.slice(-KEEP_DAYS)).toEqual(kept);
  });

  it("keeps everything when there is less than the window", () => {
    expect(trimDays([row(1), row(2)], 14)).toEqual([row(1), row(2)]);
    expect(trimDays([row(1)], 0)).toEqual([]);
  });
});

describe("buildPayload", () => {
  it("wraps the export's rows with where they came from", () => {
    const exported = { timeZone: "Europe/Lisbon", days: Array.from({ length: 20 }, (_, i) => row((i % 28) + 1)) };
    const p = buildPayload(exported, { at: 1_766_000_000_000, version: "1.0.0-agent.1" });
    expect(p.source).toBe("pulse-mobile");
    expect(p.version).toBe("1.0.0-agent.1");
    expect(p.timeZone).toBe("Europe/Lisbon");
    expect(p.exportedAt).toBe(new Date(1_766_000_000_000).toISOString());
    expect(p.days).toHaveLength(KEEP_DAYS);
    expect(p.days.at(-1)).toBe(exported.days.at(-1));
  });

  it("sends an empty window for a shape it cannot read, rather than failing", () => {
    expect(buildPayload({}, { at: 0 }).days).toEqual([]);
    expect(buildPayload({ days: "nope" }, { at: 0 }).days).toEqual([]);
    expect(buildPayload({}, { at: 0 }).timeZone).toBe("");
  });
});

/** A fetch that answers with each status in turn; the last one repeats. */
function fakeFetch(...answers: (number | Error)[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (a instanceof Error) throw a;
    return { ok: a >= 200 && a < 300, status: a } as Response;
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const cfg = { endpoint: "http://192.168.1.10:8787/pulse", token: "t0ken" };

describe("postToAgent", () => {
  it("posts the body with the token and reports the status", async () => {
    const { fn, calls } = fakeFetch(200);
    const r = await postToAgent(cfg, '{"days":[]}', fn);
    expect(r).toEqual({ ok: true, status: 200 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(cfg.endpoint);
    expect(calls[0].init?.method).toBe("POST");
    expect(calls[0].init?.body).toBe('{"days":[]}');
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer t0ken");
  });

  it("gives up on a refused token at once: the same body would get the same answer", async () => {
    const { fn, calls } = fakeFetch(401, 200);
    expect(await postToAgent(cfg, "{}", fn)).toEqual({ ok: false, error: "http_401" });
    expect(calls).toHaveLength(1);
  });

  it("tries once more when the network was not there, so one bad moment costs no night", async () => {
    const { fn, calls } = fakeFetch(new TypeError("Network request failed"), 200);
    expect(await postToAgent(cfg, "{}", fn)).toEqual({ ok: true, status: 200 });
    expect(calls).toHaveLength(ATTEMPTS);
  });

  it("reports the last failure after both tries", async () => {
    const { fn, calls } = fakeFetch(new TypeError("Network request failed"));
    expect(await postToAgent(cfg, "{}", fn)).toEqual({ ok: false, error: "network" });
    expect(calls).toHaveLength(ATTEMPTS);
  });

  it("retries a 5xx: the receiver may be restarting", async () => {
    const { fn, calls } = fakeFetch(500, 200);
    expect(await postToAgent(cfg, "{}", fn)).toEqual({ ok: true, status: 200 });
    expect(calls).toHaveLength(2);
  });

  it("never follows a redirect: a 3xx is a final failure, and nothing more is sent", async () => {
    // A 307/308 would resend the health body and the bearer token to whatever host Location names, so fetch is told
    // redirect: "manual" and any 3xx is the answer. The 200 behind it is never asked for.
    for (const status of [301, 302, 303, 307, 308]) {
      const { fn, calls } = fakeFetch(status, 200);
      expect(await postToAgent(cfg, '{"days":[]}', fn), String(status)).toEqual({ ok: false, error: "redirect" });
      expect(calls, String(status)).toHaveLength(1);
      expect(calls[0].init?.redirect, String(status)).toBe("manual");
    }
  });

  it("treats an opaqueredirect answer as the same failure, so a browser's hidden 3xx is not a success", async () => {
    const fn = vi.fn(async () => ({ type: "opaqueredirect", ok: false, status: 0 }) as unknown as Response);
    expect(await postToAgent(cfg, "{}", fn as unknown as typeof fetch)).toEqual({ ok: false, error: "redirect" });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("names a timeout as one", async () => {
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    const { fn } = fakeFetch(abort, abort);
    expect(await postToAgent(cfg, "{}", fn)).toEqual({ ok: false, error: "timeout" });
  });
});