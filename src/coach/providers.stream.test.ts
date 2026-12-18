// The coach's "Your own server" against a gateway that streams by default (an OpenAI-compatible gateway may): `generateText`
// — the connection test, memory extraction, a meal photo — sends a body with no `stream` field, such a server answers
// `text/event-stream`, and the SDK fails with "Invalid JSON response" (the app showed "That didn't work … (HTTP 200)").
// The wrapper adds `stream: false` to a JSON body that does not name it, and sends everything else untouched. No network.
import { describe, expect, it } from "vitest";
import { jsonUnlessStreamed, type Fetch } from "./providers";
import { testKey } from "./validate";

/** A model id and a local address, so the test names nothing in particular. */
const MODEL = "test-model";
const BASE = "http://127.0.0.1:8000/v1";
const CHAT = `${BASE}/chat/completions`;

/** A fetch that records what reached it and answers 200 with an empty JSON object. */
function recorder() {
  const sent: { url: string; body: string | null | undefined }[] = [];
  const inner = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(input), body: init?.body as string | null | undefined });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as Fetch;
  return { sent, fetch: jsonUnlessStreamed(inner) };
}

/** A gateway that streams unless the body says `stream: false`, then answers one plain JSON completion. */
function streamsByDefault() {
  const sent: Record<string, unknown>[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    sent.push(body);
    if (body.stream !== false) {
      const chunk = { id: "c1", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const completion = {
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1,
      model: MODEL,
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 8, completion_tokens: 1, total_tokens: 9 },
    };
    return new Response(JSON.stringify(completion), { status: 200, headers: { "content-type": "application/json" } });
  }) as Fetch;
  return { sent, fetch };
}

describe("your own server that streams by default", () => {
  it("adds stream: false to a JSON body that leaves it out, the way generateText sends it", async () => {
    const { sent, fetch } = recorder();
    const body = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 16 });
    await fetch(CHAT, { method: "POST", body });
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0].body!)).toEqual({ model: MODEL, messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 16, stream: false });
  });

  it("leaves a body that already names stream alone, so a streamed answer still streams", async () => {
    const { sent, fetch } = recorder();
    const streaming = JSON.stringify({ model: MODEL, stream: true, messages: [] });
    await fetch(CHAT, { method: "POST", body: streaming });
    expect(sent[0].body).toBe(streaming);
    const told = JSON.stringify({ model: MODEL, stream: false });
    await fetch(CHAT, { method: "POST", body: told });
    expect(sent[1].body).toBe(told);
  });

  it("leaves a body that is not JSON alone, and a request with no body", async () => {
    const { sent, fetch } = recorder();
    await fetch(CHAT, { method: "POST", body: "prompt=OK&stream=false" });
    expect(sent[0].body).toBe("prompt=OK&stream=false");
    // Starts like an object, but is not JSON: sent as it is rather than rewritten.
    await fetch(CHAT, { method: "POST", body: "{not json" });
    expect(sent[1].body).toBe("{not json");
    await fetch(`${BASE}/models`);
    expect(sent[2].body).toBeUndefined();
  });

  it("makes the connection test work against such a server, where the same request used to give Invalid JSON response", async () => {
    const server = streamsByDefault();
    const result = await testKey({ provider: "custom", model: MODEL, apiKey: "", baseUrl: BASE }, server.fetch);
    expect(result).toMatchObject({ ok: true, provider: "custom", model: MODEL, baseUrl: BASE });
    expect(server.sent[0]).toMatchObject({ model: MODEL, stream: false });
    expect(server.sent[0].messages).toEqual([{ role: "user", content: "Reply with OK." }]);
  });
});