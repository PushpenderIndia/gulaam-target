/**
 * Offline unit tests for `ComfyLow` (`./transport.ts`). Unlike
 * `transport.test.ts`, which drives the real-HTTP `StubServer`, these inject a
 * `fetch` so each test can pin the exact URL, headers and body a method sends
 * and feed it status/body combinations the stub server does not model.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, NotFound } from "./errors.js";
import { buildUserAgent, ComfyLow, type ComfyLowOptions } from "./transport.js";
import { SDK_VERSION } from "./version.js";

const BASE = "https://api.example.test";
const API = `${BASE}/api/v2`;

interface Call {
  url: string;
  init: RequestInit;
}

type Handler = (call: Call) => Response | Promise<Response>;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** A `ComfyLow` over an injected fetch; `calls` records every request it made. */
function harness(
  handler: Handler,
  options: { apiKey?: string; baseUrl?: string } & ComfyLowOptions = {},
): { low: ComfyLow; calls: Call[] } {
  const { apiKey, baseUrl = BASE, ...rest } = options;
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { low: new ComfyLow(baseUrl, apiKey, { fetch: fetchImpl, ...rest }), calls };
}

function headersOf(call: Call): Headers {
  return call.init.headers as Headers;
}

function bodyOf(call: Call): Record<string, unknown> {
  return JSON.parse(call.init.body as string) as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("buildUserAgent", () => {
  it("names the SDK and the node runtime", () => {
    expect(buildUserAgent()).toBe(`comfy-sdk-typescript/${SDK_VERSION} (node ${process.version})`);
  });

  it("appends app/{clientInfo} after the base token", () => {
    expect(buildUserAgent("my-app")).toBe(
      `comfy-sdk-typescript/${SDK_VERSION} (node ${process.version}) app/my-app`,
    );
  });

  it("treats an empty clientInfo as absent", () => {
    expect(buildUserAgent("")).toBe(buildUserAgent());
  });

  it("omits the runtime token where `process` does not exist (browser)", () => {
    vi.stubGlobal("process", undefined);
    let result: string;
    try {
      result = buildUserAgent();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(result).toBe(`comfy-sdk-typescript/${SDK_VERSION}`);
  });

  it.each(["a\rb", "a\nb", "a\r\nb"])("rejects clientInfo %j containing CR/LF", (bad) => {
    expect(() => buildUserAgent(bad)).toThrow("clientInfo must not contain CR or LF characters");
  });
});

describe("ComfyLow construction", () => {
  it("exposes the default project, or undefined when none is configured", () => {
    expect(new ComfyLow(BASE, undefined, { projectId: "proj-1" }).projectId).toBe("proj-1");
    expect(new ComfyLow(BASE).projectId).toBeUndefined();
    expect(new ComfyLow(BASE, undefined, { projectId: "" }).projectId).toBeUndefined();
  });

  it("rejects an invalid default project id up front", () => {
    expect(() => new ComfyLow(BASE, undefined, { projectId: "has space" })).toThrow(TypeError);
  });

  it("strips one trailing slash from the base URL", async () => {
    const { low, calls } = harness(() => jsonResponse({}), { baseUrl: `${BASE}/` });
    await low.request("GET", "/jobs/j1");
    expect(calls[0]?.url).toBe(`${API}/jobs/j1`);
  });

  it("adds undici inactivity limits when it owns the transport (platform fetch)", async () => {
    const spy = vi.fn(async () => jsonResponse({ id: "j1" }));
    vi.stubGlobal("fetch", spy);
    const low = new ComfyLow(BASE, undefined, { timeoutMs: 1000 });
    await low.getJob("j1");
    const init = (spy.mock.calls[0] as unknown as [string, RequestInit])[1];
    const dispatcher = Reflect.get(init, "dispatcher") as { headersTimeout: number } | undefined;
    expect(dispatcher).toBeDefined();
    expect(dispatcher?.headersTimeout).toBeGreaterThan(1000);
  });

  it("leaves the transport alone when the caller injected a fetch", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "j1" }));
    await low.getJob("j1");
    expect(Reflect.has(calls[0]?.init as RequestInit, "dispatcher")).toBe(false);
  });
});

describe("ComfyLow URL resolution and auth", () => {
  it("passes an absolute http(s) URL through untouched", async () => {
    const { low, calls } = harness(() => jsonResponse({}));
    await low.request("GET", "https://other.example.test/x?y=1");
    expect(calls[0]?.url).toBe("https://other.example.test/x?y=1");
  });

  it("resolves a server link containing /api/ against the origin, not the mount prefix", async () => {
    const { low, calls } = harness(() => jsonResponse({}), { baseUrl: `${BASE}/mount` });
    await low.request("GET", "/api/v2/jobs/j1");
    expect(calls[0]?.url).toBe(`${BASE}/api/v2/jobs/j1`);
  });

  it("prefixes a plain relative path with baseUrl + /api/v2", async () => {
    const { low, calls } = harness(() => jsonResponse({}), { baseUrl: `${BASE}/mount` });
    await low.request("GET", "/jobs/j1");
    expect(calls[0]?.url).toBe(`${BASE}/mount/api/v2/jobs/j1`);
  });

  it("falls back to plain concatenation when baseUrl is not a parseable URL", async () => {
    const { low, calls } = harness(() => jsonResponse({}), {
      baseUrl: "not-a-url",
      apiKey: "secret-key",
    });
    await low.request("GET", "/api/v2/jobs/j1");
    expect(calls[0]?.url).toBe("not-a-url/api/v2/jobs/j1");
    // An unparseable origin can never be proven same-origin: no bearer token.
    expect(headersOf(calls[0] as Call).has("Authorization")).toBe(false);
  });

  it("sends the bearer token to its own origin only", async () => {
    const { low, calls } = harness(() => jsonResponse({}), { apiKey: "secret-key" });
    await low.request("GET", "/jobs/j1");
    await low.request("GET", "https://other.example.test/jobs/j1");
    expect(headersOf(calls[0] as Call).get("Authorization")).toBe("Bearer secret-key");
    expect(headersOf(calls[1] as Call).has("Authorization")).toBe(false);
  });

  it("lets a caller header win over the default User-Agent and sets Content-Type for json", async () => {
    const { low, calls } = harness(() => jsonResponse({}));
    await low.request("POST", "/jobs", {
      headers: { "User-Agent": "custom/1.0", "X-Extra": "1" },
      json: { a: 1 },
    });
    const headers = headersOf(calls[0] as Call);
    expect(headers.get("User-Agent")).toBe("custom/1.0");
    expect(headers.get("X-Extra")).toBe("1");
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(calls[0]?.init.body).toBe('{"a":1}');
    expect(calls[0]?.init.redirect).toBe("follow");
  });

  it("sends a raw string body as-is and honours an explicit redirect mode", async () => {
    const { low, calls } = harness(() => jsonResponse({}));
    await low.request("POST", "/jobs", { body: "raw", redirect: "manual" });
    expect(calls[0]?.init.body).toBe("raw");
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(headersOf(calls[0] as Call).has("Content-Type")).toBe(false);
  });
});

describe("ComfyLow timeouts and abort signals", () => {
  it("applies a default deadline signal when none is given", async () => {
    const { low, calls } = harness(() => jsonResponse({}));
    await low.request("GET", "/jobs/j1");
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]?.init.signal?.aborted).toBe(false);
  });

  it("uses no signal at all for timeoutMs: null with no caller signal", async () => {
    const { low, calls } = harness(() => jsonResponse({}));
    await low.request("GET", "/jobs/j1", { timeoutMs: null });
    expect(calls[0]?.init.signal).toBeUndefined();
  });

  it("passes the caller signal straight through for timeoutMs: null", async () => {
    const { low, calls } = harness(() => jsonResponse({}));
    const controller = new AbortController();
    await low.request("GET", "/jobs/j1", { timeoutMs: null, signal: controller.signal });
    expect(calls[0]?.init.signal).toBe(controller.signal);
  });

  it("composes the caller signal with the deadline", async () => {
    const { low, calls } = harness(() => jsonResponse({}));
    const controller = new AbortController();
    await low.request("GET", "/jobs/j1", { signal: controller.signal });
    const signal = calls[0]?.init.signal as AbortSignal;
    expect(signal).not.toBe(controller.signal);
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect(signal.aborted).toBe(true);
  });

  it("a per-request timeoutMs overrides the client default", async () => {
    const { low, calls } = harness(() => jsonResponse({}), { timeoutMs: 60_000 });
    await low.request("GET", "/jobs/j1", { timeoutMs: 1 });
    const signal = calls[0]?.init.signal as AbortSignal;
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
  });
});

describe("ComfyLow response parsing", () => {
  it("returns {} for an empty 2xx body, with or without Content-Length: 0", async () => {
    const responses = [
      new Response("", { status: 201 }),
      new Response("", { status: 200, headers: { "Content-Length": "0" } }),
    ];
    const { low } = harness(() => responses.shift() as Response);
    await expect(low.createProject({ name: "p" })).resolves.toEqual({});
    await expect(low.createProject({ name: "p" })).resolves.toEqual({});
  });

  it("raises ApiError with the status and no Retry-After for a non-JSON error body", async () => {
    const { low } = harness(() => new Response("upstream exploded", { status: 500 }));
    const err = await low.getJob("j1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).httpStatus).toBe(500);
    expect((err as ApiError).message).toBe("HTTP 500");
    expect((err as ApiError).retryAfter).toBeNull();
  });

  it("carries a numeric Retry-After onto the raised error", async () => {
    const { low } = harness(() =>
      jsonResponse({ error: { code: "queue_full", message: "busy" } }, 503, {
        "Retry-After": "7",
      }),
    );
    const err = await low.getJob("j1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).httpStatus).toBe(503);
    expect((err as ApiError).message).toBe("busy");
    expect((err as ApiError).retryAfter).toBe(7);
  });

  it("treats a Retry-After of 0 as a real zero, not as absent", async () => {
    const { low } = harness(() => jsonResponse({}, 503, { "Retry-After": "0" }));
    const err = await low.getJob("j1").catch((e: unknown) => e);
    expect((err as ApiError).retryAfter).toBe(0);
  });
});

describe("ComfyLow project scoping", () => {
  it("sends the client default project on job submission and refuses redirects", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "j1" }, 201), {
      projectId: "proj-default",
    });
    await low.postJobs({ "1": {} });
    expect(headersOf(calls[0] as Call).get("X-Comfy-Project-ID")).toBe("proj-default");
    expect(calls[0]?.init.redirect).toBe("error");
  });

  it("a per-call projectId overrides the client default", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "j1" }, 201), {
      projectId: "proj-default",
    });
    await low.postJobs({ "1": {} }, { projectId: "proj-call" });
    expect(headersOf(calls[0] as Call).get("X-Comfy-Project-ID")).toBe("proj-call");
  });

  it("projectId: null sends no project header and keeps following redirects", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "j1" }, 201), {
      projectId: "proj-default",
    });
    await low.postJobs({ "1": {} }, { projectId: null });
    expect(headersOf(calls[0] as Call).has("X-Comfy-Project-ID")).toBe(false);
    expect(calls[0]?.init.redirect).toBe("follow");
  });

  it("sends no project header when neither the client nor the call names one", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "j1" }, 201));
    await low.postJobs({ "1": {} });
    expect(headersOf(calls[0] as Call).has("X-Comfy-Project-ID")).toBe(false);
  });

  it("rejects an invalid per-call project id before sending anything", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "j1" }, 201));
    await expect(low.postJobs({ "1": {} }, { projectId: "bad id" })).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it("does not send the project header on calls the server does not scope by project", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "j1" }), { projectId: "proj-default" });
    await low.getJob("j1");
    expect(headersOf(calls[0] as Call).has("X-Comfy-Project-ID")).toBe(false);
  });
});

describe("ComfyLow assets", () => {
  it("postAssets sends metadata fields before the file, with tags, hash and idempotency key", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "a1" }, 201), {
      projectId: "proj-1",
    });
    const asset = await low.postAssets(new Blob(["hi"]), "text/plain", "hi.txt", {
      expectedHash: "blake3:abc",
      tags: ["t1", "t2"],
      idempotencyKey: "idem-1",
    });
    expect(asset).toEqual({ id: "a1" });
    const call = calls[0] as Call;
    expect(call.url).toBe(`${API}/assets`);
    expect(call.init.method).toBe("POST");
    const form = call.init.body as FormData;
    expect([...form.keys()]).toEqual([
      "content_type",
      "file_path",
      "expected_hash",
      "tags",
      "tags",
      "file",
    ]);
    expect(form.getAll("tags")).toEqual(["t1", "t2"]);
    expect(form.get("expected_hash")).toBe("blake3:abc");
    expect(headersOf(call).get("Idempotency-Key")).toBe("idem-1");
    expect(headersOf(call).get("X-Comfy-Project-ID")).toBe("proj-1");
  });

  it("postAssets omits optional fields and the idempotency header when not given", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "a1" }, 202));
    await low.postAssets(new Blob(["hi"]), "text/plain", "hi.txt");
    const call = calls[0] as Call;
    expect([...(call.init.body as FormData).keys()]).toEqual(["content_type", "file_path", "file"]);
    expect(headersOf(call).has("Idempotency-Key")).toBe(false);
  });

  it("postAssets raises the typed error for a non-success status", async () => {
    const { low } = harness(() => jsonResponse({ error: { code: "not_found" } }, 404));
    const err = await low.postAssets(new Blob(["x"]), "text/plain", "x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFound);
  });

  it("assetFromHash sends only the hash when no options are given", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "a1" }));
    await low.assetFromHash("blake3:abc");
    expect(calls[0]?.url).toBe(`${API}/assets/from-hash`);
    expect(bodyOf(calls[0] as Call)).toEqual({ hash: "blake3:abc" });
  });

  it("assetFromHash copies filePath and tags into the body (tags are a fresh array)", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "a1" }, 201));
    const tags = ["x", "y"];
    await low.assetFromHash("blake3:abc", { filePath: "a.png", tags });
    expect(bodyOf(calls[0] as Call)).toEqual({
      hash: "blake3:abc",
      file_path: "a.png",
      tags: ["x", "y"],
    });
  });

  it("headAssetByHash issues an encoded HEAD and maps 200/404 to booleans", async () => {
    const statuses = [200, 404];
    const { low, calls } = harness(() => new Response(null, { status: statuses.shift() }));
    await expect(low.headAssetByHash("blake3:a/b")).resolves.toBe(true);
    await expect(low.headAssetByHash("blake3:a/b")).resolves.toBe(false);
    expect(calls[0]?.init.method).toBe("HEAD");
    expect(calls[0]?.url).toBe(`${API}/assets/by-hash/blake3%3Aa%2Fb`);
  });

  it("headAssetByHash raises for any other status", async () => {
    const { low } = harness(() => new Response(null, { status: 500 }));
    const err = await low.headAssetByHash("blake3:a").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).httpStatus).toBe(500);
  });

  it("getAsset encodes the id into the path", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "a/1" }));
    await expect(low.getAsset("a/1")).resolves.toEqual({ id: "a/1" });
    expect(calls[0]?.url).toBe(`${API}/assets/a%2F1`);
  });

  it("deleteAsset accepts 204 and rejects 200", async () => {
    const responses = [new Response(null, { status: 204 }), jsonResponse({}, 200)];
    const { low, calls } = harness(() => responses.shift() as Response);
    await expect(low.deleteAsset("a1")).resolves.toBeUndefined();
    expect(calls[0]?.init.method).toBe("DELETE");
    const err = await low.deleteAsset("a1").catch((e: unknown) => e);
    // 200 is outside deleteAsset's accepted set, so it falls to the error path.
    expect(err).toBeInstanceOf(ApiError);
  });

  it("getAssetContent sends a Range header and no deadline by default", async () => {
    const { low, calls } = harness(() => new Response("234", { status: 206 }));
    const response = await low.getAssetContent("a1", { range: [2, 4] });
    expect(await response.text()).toBe("234");
    expect(headersOf(calls[0] as Call).get("Range")).toBe("bytes=2-4");
    expect(calls[0]?.init.signal).toBeUndefined();
  });

  it("getAssetContent omits Range when none is requested and honours an explicit timeoutMs", async () => {
    const { low, calls } = harness(() => new Response("all", { status: 200 }));
    await low.getAssetContent("a1", { timeoutMs: 5000 });
    expect(headersOf(calls[0] as Call).has("Range")).toBe(false);
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("getAssetContent raises the typed error for a non-200/206 status", async () => {
    const { low } = harness(() => jsonResponse({ error: { code: "not_found" } }, 404));
    await expect(low.getAssetContent("a1")).rejects.toBeInstanceOf(NotFound);
  });

  it("getAssetContentUrl returns the Location of a redirect without following it", async () => {
    const location = "https://cdn.example.test/blob?token=opaque";
    const { low, calls } = harness(
      () => new Response(null, { status: 302, headers: { Location: location } }),
    );
    await expect(low.getAssetContentUrl("a1")).resolves.toEqual({ url: location, expiresAt: null });
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(calls[0]?.url).toBe(`${API}/assets/a1/content`);
  });

  it("getAssetContentUrl derives expiresAt from X-Goog-Date + X-Goog-Expires", async () => {
    const location =
      "https://storage.example.test/b?X-Goog-Date=20260101T000000Z&X-Goog-Expires=60&X-Goog-Signature=s";
    const { low } = harness(
      () => new Response(null, { status: 307, headers: { Location: location } }),
    );
    const result = await low.getAssetContentUrl("a1");
    expect(result.expiresAt).toEqual(new Date("2026-01-01T00:01:00.000Z"));
  });

  it.each([
    ["an unparseable Location", "not a url"],
    ["a missing X-Goog-Expires", "https://s.example.test/b?X-Goog-Date=20260101T000000Z"],
    ["a missing X-Goog-Date", "https://s.example.test/b?X-Goog-Expires=60"],
    [
      "a malformed X-Goog-Date",
      "https://s.example.test/b?X-Goog-Date=2026-01-01&X-Goog-Expires=60",
    ],
    [
      "a non-numeric X-Goog-Expires",
      "https://s.example.test/b?X-Goog-Date=20260101T000000Z&X-Goog-Expires=soon",
    ],
  ])("getAssetContentUrl degrades to a null expiresAt for %s", async (_label, location) => {
    const { low } = harness(
      () => new Response(null, { status: 302, headers: { Location: location } }),
    );
    const result = await low.getAssetContentUrl("a1");
    expect(result).toEqual({ url: location, expiresAt: null });
  });

  it("getAssetContentUrl returns its own endpoint URL for an inline 200 or 206", async () => {
    const statuses = [200, 206];
    const { low } = harness(() => new Response("bytes", { status: statuses.shift() }));
    const expected = { url: `${API}/assets/a1/content`, expiresAt: null };
    await expect(low.getAssetContentUrl("a1")).resolves.toEqual(expected);
    await expect(low.getAssetContentUrl("a1")).resolves.toEqual(expected);
  });

  it("getAssetContentUrl raises for a 3xx without a Location and for an error status", async () => {
    const responses = [
      new Response(null, { status: 302 }),
      jsonResponse({ error: { code: "not_found" } }, 404),
    ];
    const { low } = harness(() => responses.shift() as Response);
    const noLocation = await low.getAssetContentUrl("a1").catch((e: unknown) => e);
    expect(noLocation).toBeInstanceOf(ApiError);
    expect((noLocation as ApiError).httpStatus).toBe(302);
    await expect(low.getAssetContentUrl("a1")).rejects.toBeInstanceOf(NotFound);
  });
});

describe("ComfyLow jobs", () => {
  it("postJobs sends extra_data, metadata and the idempotency key when given", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "j1" }, 201));
    await low.postJobs(
      { "1": {} },
      {
        idempotencyKey: "idem-1",
        extraData: { api_key_comfy_org: "k" },
        metadata: { run: "r1" },
      },
    );
    expect(calls[0]?.url).toBe(`${API}/jobs`);
    expect(bodyOf(calls[0] as Call)).toEqual({
      workflow: { "1": {} },
      extra_data: { api_key_comfy_org: "k" },
      metadata: { run: "r1" },
    });
    expect(headersOf(calls[0] as Call).get("Idempotency-Key")).toBe("idem-1");
  });

  it("postJobs never sends an empty metadata or extra_data object", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "j1" }, 201));
    await low.postJobs({ "1": {} }, { metadata: {}, extraData: {} });
    expect(bodyOf(calls[0] as Call)).toEqual({ workflow: { "1": {} } });
    expect(headersOf(calls[0] as Call).has("Idempotency-Key")).toBe(false);
  });

  it("postJobs only accepts 201", async () => {
    const { low } = harness(() => jsonResponse({ id: "j1" }, 200));
    await expect(low.postJobs({ "1": {} })).rejects.toBeInstanceOf(ApiError);
  });

  it("listJobs requests the bare collection when no options are given", async () => {
    const page = { jobs: [] };
    const { low, calls } = harness(() => jsonResponse(page));
    await expect(low.listJobs()).resolves.toEqual(page);
    expect(calls[0]?.url).toBe(`${API}/jobs`);
    expect(calls[0]?.init.method).toBe("GET");
  });

  it("listJobs encodes metadata pairs, limit and cursor into the query string", async () => {
    const { low, calls } = harness(() => jsonResponse({ jobs: [], next_cursor: "n" }));
    await low.listJobs({ metadata: { run: "r 1", team: "a&b" }, limit: 5, cursor: "c/1" });
    const url = new URL((calls[0] as Call).url);
    expect(url.pathname).toBe("/api/v2/jobs");
    expect(url.searchParams.get("metadata[run]")).toBe("r 1");
    expect(url.searchParams.get("metadata[team]")).toBe("a&b");
    expect(url.searchParams.get("limit")).toBe("5");
    expect(url.searchParams.get("cursor")).toBe("c/1");
  });

  it("listJobs sends a limit of 0 rather than dropping it", async () => {
    const { low, calls } = harness(() => jsonResponse({ jobs: [] }));
    await low.listJobs({ limit: 0 });
    expect(new URL((calls[0] as Call).url).searchParams.get("limit")).toBe("0");
  });

  it("getJob builds a path from an id and follows a path or URL verbatim", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "j1" }));
    await low.getJob("a/b");
    await low.getJob("/api/v2/jobs/j1");
    await low.getJob("https://other.example.test/api/v2/jobs/j1");
    expect(calls.map((c) => c.url)).toEqual([
      `${API}/jobs/a%2Fb`,
      `${BASE}/api/v2/jobs/j1`,
      "https://other.example.test/api/v2/jobs/j1",
    ]);
  });

  it("getJobWorkflow appends /workflow to an id, a path and a trailing-slash URL", async () => {
    const result = { workflow: {}, format: "api" };
    const { low, calls } = harness(() => jsonResponse(result));
    await expect(low.getJobWorkflow("j 1")).resolves.toEqual(result);
    await low.getJobWorkflow("/api/v2/jobs/j1");
    await low.getJobWorkflow(`${API}/jobs/j1/`);
    expect(calls.map((c) => c.url)).toEqual([
      `${API}/jobs/j%201/workflow`,
      `${BASE}/api/v2/jobs/j1/workflow`,
      `${API}/jobs/j1/workflow`,
    ]);
  });

  it("getJobLogs returns null on 204, parses 200, and follows a logs link verbatim", async () => {
    const logs = { text: "hi", truncated: false, complete: true };
    const responses = [new Response(null, { status: 204 }), jsonResponse(logs), jsonResponse(logs)];
    const { low, calls } = harness(() => responses.shift() as Response);
    await expect(low.getJobLogs("j1")).resolves.toBeNull();
    await expect(low.getJobLogs("j/2")).resolves.toEqual(logs);
    await expect(low.getJobLogs("/api/v2/jobs/j3/logs")).resolves.toEqual(logs);
    expect(calls.map((c) => c.url)).toEqual([
      `${API}/jobs/j1/logs`,
      `${API}/jobs/j%2F2/logs`,
      `${BASE}/api/v2/jobs/j3/logs`,
    ]);
  });

  it("cancelJob POSTs to the cancel sub-resource, or to a supplied link", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "j1", status: "canceling" }));
    const job = await low.cancelJob("j1");
    await low.cancelJob("/api/v2/jobs/j1/cancel");
    expect(job).toEqual({ id: "j1", status: "canceling" });
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["POST", `${API}/jobs/j1/cancel`],
      ["POST", `${BASE}/api/v2/jobs/j1/cancel`],
    ]);
  });

  describe("getJobEvents", () => {
    async function drain(low: ComfyLow, id: string): Promise<string[]> {
      const names: string[] = [];
      for await (const event of low.getJobEvents(id)) names.push(event.event);
      return names;
    }

    it("streams decoded frames with an SSE Accept header and no deadline", async () => {
      const sse = "event: status\ndata: {}\n\nevent: output\ndata: {}\n\n";
      const { low, calls } = harness(
        () => new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
      );
      await expect(drain(low, "j1")).resolves.toEqual(["status", "output"]);
      expect(calls[0]?.url).toBe(`${API}/jobs/j1/events`);
      expect(headersOf(calls[0] as Call).get("Accept")).toBe("text/event-stream");
      expect(calls[0]?.init.signal).toBeUndefined();
    });

    it("follows an events link verbatim and honours an explicit timeoutMs", async () => {
      const { low, calls } = harness(() => new Response("", { status: 200 }));
      const iterator = low.getJobEvents("/api/v2/jobs/j1/events", { timeoutMs: 5000 });
      for await (const _event of iterator) {
        // drain
      }
      expect(calls[0]?.url).toBe(`${BASE}/api/v2/jobs/j1/events`);
      expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
    });

    it("yields nothing for a 200 with no body", async () => {
      const { low } = harness(() => new Response(null, { status: 200 }));
      await expect(drain(low, "j1")).resolves.toEqual([]);
    });

    it("raises the typed error for a non-200 status instead of yielding", async () => {
      const { low } = harness(() => jsonResponse({ error: { code: "not_found" } }, 404));
      await expect(drain(low, "j1")).rejects.toBeInstanceOf(NotFound);
    });
  });
});

describe("ComfyLow projects", () => {
  it("listProjects GETs the collection, never treating it as a server link", async () => {
    const list = { projects: [], quota: { max_active: 3, active: 0, can_create: true } };
    const { low, calls } = harness(() => jsonResponse(list), { apiKey: "secret-key" });
    await expect(low.listProjects()).resolves.toEqual(list);
    expect(calls[0]?.url).toBe(`${API}/projects`);
    expect(calls[0]?.init.method).toBe("GET");
    expect(headersOf(calls[0] as Call).get("Authorization")).toBe("Bearer secret-key");
  });

  it("createProject POSTs the body as JSON and accepts 200 or 201", async () => {
    const statuses = [200, 201];
    const { low, calls } = harness(() =>
      jsonResponse({ id: "p1", name: "Alpha" }, statuses.shift()),
    );
    const body = { name: "Alpha", description: "d" };
    await expect(low.createProject(body)).resolves.toEqual({ id: "p1", name: "Alpha" });
    await low.createProject(body);
    expect(calls[0]?.url).toBe(`${API}/projects`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(bodyOf(calls[0] as Call)).toEqual(body);
  });

  it("getProject encodes the id and a project id of `api` stays under the API prefix", async () => {
    const { low, calls } = harness(() => jsonResponse({ id: "x", name: "n" }), {
      apiKey: "secret-key",
    });
    await low.getProject("a/b");
    await low.getProject("api");
    expect(calls.map((c) => c.url)).toEqual([`${API}/projects/a%2Fb`, `${API}/projects/api`]);
    expect(headersOf(calls[1] as Call).get("Authorization")).toBe("Bearer secret-key");
  });

  it.each([
    ["an empty id", ""],
    ["a dot segment", "."],
    ["a dot-dot segment", ".."],
    ["an id with a space", "bad id"],
    ["a non-string id", 42 as unknown as string],
  ])("getProject and listProjectMembers reject %s before sending", async (_label, id) => {
    const { low, calls } = harness(() => jsonResponse({}));
    await expect(low.getProject(id)).rejects.toThrow(TypeError);
    await expect(low.listProjectMembers(id)).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it("listProjectMembers GETs the members sub-resource", async () => {
    const members = { members: [{ user_id: "u1", role: "viewer" }] };
    const { low, calls } = harness(() => jsonResponse(members));
    await expect(low.listProjectMembers("p1")).resolves.toEqual(members);
    expect(calls[0]?.url).toBe(`${API}/projects/p1/members`);
    expect(calls[0]?.init.method).toBe("GET");
  });

  it("setProjectMember PUTs the role to the member route with both segments encoded", async () => {
    const { low, calls } = harness(() => jsonResponse({ user_id: "u/1", role: "editor" }));
    await expect(low.setProjectMember("p/1", "u/1", "editor")).resolves.toEqual({
      user_id: "u/1",
      role: "editor",
    });
    expect(calls[0]?.url).toBe(`${API}/projects/p%2F1/members/u%2F1`);
    expect(calls[0]?.init.method).toBe("PUT");
    expect(bodyOf(calls[0] as Call)).toEqual({ role: "editor" });
  });

  it.each([
    ["an empty role", ""],
    ["a non-string role", 7 as unknown as string],
  ])("setProjectMember rejects %s before sending", async (_label, role) => {
    const { low, calls } = harness(() => jsonResponse({}));
    await expect(low.setProjectMember("p1", "u1", role)).rejects.toThrow(
      "role must be a non-empty string",
    );
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["an empty user id", "p1", ""],
    ["a `..` user id", "p1", ".."],
    ["a `.` user id", "p1", "."],
    ["a `..` project id", "..", "u1"],
    ["a project id with a space", "bad id", "u1"],
  ])("member routes reject %s before sending", async (_label, projectId, userId) => {
    const { low, calls } = harness(() => jsonResponse({}));
    await expect(low.setProjectMember(projectId, userId, "viewer")).rejects.toThrow(TypeError);
    await expect(low.removeProjectMember(projectId, userId)).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it("removeProjectMember DELETEs the member and accepts 200 or 204", async () => {
    const responses = [new Response(null, { status: 204 }), jsonResponse({}, 200)];
    const { low, calls } = harness(() => responses.shift() as Response);
    await expect(low.removeProjectMember("p1", "u1")).resolves.toBeUndefined();
    await expect(low.removeProjectMember("p1", "u1")).resolves.toBeUndefined();
    expect(calls[0]?.url).toBe(`${API}/projects/p1/members/u1`);
    expect(calls[0]?.init.method).toBe("DELETE");
  });

  it("project calls surface a typed error for an error status", async () => {
    const { low } = harness(() => jsonResponse({ error: { code: "not_found" } }, 404));
    await expect(low.getProject("p1")).rejects.toBeInstanceOf(NotFound);
    await expect(low.removeProjectMember("p1", "u1")).rejects.toBeInstanceOf(NotFound);
  });
});
