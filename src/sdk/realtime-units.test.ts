import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { config } from "./credentials.js";
import { ComfyError, MissingCredentials, NotFound, RealtimeUpgradeFailed } from "./exceptions.js";
import { connect, REALTIME_SUBPROTOCOL, type RealtimeSession } from "./realtime.js";
import * as routerErrors from "./routerErrors.js";

// Unit tests for `connect` that drive it with scripted sockets and a stubbed
// `fetch`: no listener is opened, so the transport and refusal paths a real
// `ws` server cannot be made to take (array headers, a body over the cap, a
// runtime with no `process.versions.node`) are reachable. The loopback
// integration tests live in `realtime.test.ts`.

const CREDENTIAL = "comfyui-realtime-units-key";
const BASE_URL = "http://router.test";
const GENIE_URL = "ws://router.test/v2/realtime/google/google/genie-4";
const ALL_AUTH = ["x-api-key", "comfy-realtime.v1", "comfy-bearer"];

const GENIE = {
  id: "google/genie-4",
  provider: "google",
  model: "genie-4",
  billing: {},
  realtime: {
    connect_url: "/v2/realtime/google/google/genie-4",
    method: "GET",
    transport: "websocket",
    wire_format: "json",
    auth: ALL_AUTH,
    billing_unit: "per_second",
    max_session_seconds: 120,
  },
};

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

function stubFetch(respond: (url: URL) => Response) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((input) => Promise.resolve(respond(new URL(String(input)))));
}

/** Serve only `google/genie-4` on the two-segment detail route. */
const serveGenie = () =>
  stubFetch((url) =>
    url.pathname === "/v2/models/google/genie-4"
      ? jsonResponse(GENIE)
      : new Response("{}", { status: 404 }),
  );

/** A `ws`-shaped socket: an EventEmitter with the methods `connect` drives. */
class FakeWs extends EventEmitter {
  static instances: FakeWs[] = [];
  protocol = REALTIME_SUBPROTOCOL;
  readyState = 1;
  binaryType = "nodebuffer";
  terminated = 0;
  paused = 0;
  resumed = 0;
  closes: [number | undefined, string | undefined][] = [];
  constructor(
    readonly url: string,
    readonly protocols: string[],
    readonly options: { headers: Record<string, string> },
  ) {
    super();
    FakeWs.instances.push(this);
  }
  send(): void {}
  close(code?: number, reason?: string): void {
    this.closes.push([code, reason]);
  }
  terminate(): void {
    this.terminated += 1;
  }
  pause(): void {
    this.paused += 1;
  }
  resume(): void {
    this.resumed += 1;
  }
  addEventListener(type: string, listener: (...args: never[]) => void): void {
    this.on(type, listener);
  }
  removeEventListener(type: string, listener: (...args: never[]) => void): void {
    this.off(type, listener);
  }
}

/** The refused upgrade's `http.IncomingMessage`, as far as `connect` reads it. */
class FakeRes extends EventEmitter {
  destroyed = 0;
  constructor(
    readonly statusCode: number | undefined,
    readonly headers: Record<string, string | string[] | undefined>,
  ) {
    super();
  }
  destroy(): void {
    this.destroyed += 1;
  }
}

/** A WHATWG-shaped socket (no `on`), which never answers its handshake. */
class PendingWhatwg extends EventTarget {
  static instances: PendingWhatwg[] = [];
  protocol = REALTIME_SUBPROTOCOL;
  readonly readyState = 0;
  binaryType = "blob";
  closes = 0;
  constructor(
    readonly url: string,
    readonly init: unknown,
  ) {
    super();
    PendingWhatwg.instances.push(this);
  }
  send(): void {}
  close(): void {
    this.closes += 1;
  }
}

class OpeningWhatwg extends PendingWhatwg {
  constructor(url: string, init: unknown) {
    super(url, init);
    setTimeout(() => this.dispatchEvent(new Event("open")), 0);
  }
}

class FailingWhatwg extends PendingWhatwg {
  constructor(url: string, init: unknown) {
    super(url, init);
    setTimeout(() => {
      this.dispatchEvent(new Event("error"));
      this.dispatchEvent(new Event("close"));
    }, 0);
  }
}

/** Keeps its listeners after `removeEventListener`, so a second event reaches `settle` again. */
class StickyFailingWhatwg extends FailingWhatwg {
  override removeEventListener(): void {}
}

/** Drive `connect` on a {@link FakeWs} and hand back the socket and the settled outcome. */
async function startFake(model = "google/genie-4", options: Parameters<typeof connect>[1] = {}) {
  const outcome: Promise<unknown> = connect(model, { WebSocket: FakeWs, ...options }).then(
    (session) => session,
    (err: unknown) => err,
  );
  await vi.waitFor(() => expect(FakeWs.instances).toHaveLength(1));
  return { socket: FakeWs.instances[0], outcome };
}

/** A runtime that defines no `process.versions.node`: a browser, or a standards-only host. */
function stubNonNode() {
  vi.stubGlobal(
    "process",
    Object.create(process, { versions: { value: {}, enumerable: true } }) as unknown,
  );
}

beforeEach(() => {
  FakeWs.instances = [];
  PendingWhatwg.instances = [];
  config({ credentials: CREDENTIAL, baseUrl: BASE_URL });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  config({ credentials: undefined, baseUrl: undefined });
});

describe("transport selection", () => {
  it("refuses an injected WebSocket that is not a constructor, before any catalog read", async () => {
    const fetchSpy = serveGenie();
    const err = await connect("google/genie-4", { WebSocket: "nope" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect((err as Error).message).toContain("options.WebSocket must be a WebSocket constructor");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects with the abort reason when the signal fires while the transport is selected", async () => {
    const fetchSpy = serveGenie();
    const controller = new AbortController();
    const pending = connect("google/genie-4", { signal: controller.signal, WebSocket: FakeWs });
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
    expect(FakeWs.instances).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("catalog read", () => {
  it("rejects a 200 whose body is not JSON with unexpected_response", async () => {
    stubFetch(() => new Response("<html>gateway</html>", { status: 200 }));
    const err = (await connect("google/genie-4", { WebSocket: FakeWs }).catch(
      (e: unknown) => e,
    )) as ComfyError;
    expect(err).toBeInstanceOf(ComfyError);
    expect(err.code).toBe("unexpected_response");
    expect(err.httpStatus).toBe(200);
    expect(err.message).toContain("whose body is not JSON");
    expect(err.cause).toBeInstanceOf(SyntaxError);
    expect(FakeWs.instances).toHaveLength(0);
  });

  it("treats a catalog page without a data array as holding no entries", async () => {
    stubFetch(() => jsonResponse({ data: "not-an-array", has_more: false }));
    const err = await connect("acme/voice/realtime", { WebSocket: FakeWs }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(NotFound);
    expect((err as NotFound).code).toBe("model_not_found");
    expect((err as Error).message).toContain("acme/voice/realtime");
  });

  it("treats a JSON null catalog page as holding no entries", async () => {
    stubFetch(() => jsonResponse(null));
    await expect(connect("acme/voice/realtime", { WebSocket: FakeWs })).rejects.toBeInstanceOf(
      NotFound,
    );
  });

  it("stops walking the catalog when a page repeats its cursor", async () => {
    const fetchSpy = stubFetch(() =>
      jsonResponse({ data: [{ id: "other/model" }, null, 7], has_more: true, next_cursor: "same" }),
    );
    await expect(connect("acme/voice/realtime", { WebSocket: FakeWs })).rejects.toBeInstanceOf(
      NotFound,
    );
    // First page, then the page `cursor=same` named; its repeat ends the walk.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(new URL(String(fetchSpy.mock.calls[1][0])).searchParams.get("cursor")).toBe("same");
  });
});

describe("a refused upgrade on a ws-shaped socket", () => {
  it("takes a header given as an array from its first entry", async () => {
    serveGenie();
    const { socket, outcome } = await startFake();
    const res = new FakeRes(429, {
      "x-comfy-error-type": ["concurrency_limit_exceeded", "internal_error"],
      "retry-after": ["3", "9"],
      "x-comfy-request-id": ["req-array"],
    });
    socket.emit("unexpected-response", {}, res);
    res.emit("data", Buffer.from(JSON.stringify({ detail: "slow down", code: "router.busy" })));
    res.emit("end");

    const err = (await outcome) as routerErrors.RouterError;
    expect(err).toBeInstanceOf(routerErrors.ConcurrencyLimitExceeded);
    expect(err.httpStatus).toBe(429);
    expect(err.retryAfter).toBe(3);
    expect(err.requestId).toBe("req-array");
    expect(err.refusalCode).toBe("router.busy");
    expect(err.message).toBe("slow down");
    expect(socket.terminated).toBe(1);
  });

  it("falls back to a bucket-less RouterError for an empty header array and no status", async () => {
    serveGenie();
    const { socket, outcome } = await startFake();
    const res = new FakeRes(undefined, { "x-comfy-error-type": [] });
    socket.emit("unexpected-response", {}, res);
    res.emit("end");

    const err = (await outcome) as routerErrors.RouterError;
    expect(err).toBeInstanceOf(routerErrors.RouterError);
    expect(err.constructor).toBe(routerErrors.RouterError);
    expect(err.errorType).toBe("");
    expect(err.httpStatus).toBe(0);
    expect(err.requestId).toBeNull();
    expect(err.refusalCode).toBeNull();
  });

  it("keeps the body read so far when the socket errors mid-refusal", async () => {
    serveGenie();
    const { socket, outcome } = await startFake();
    const res = new FakeRes(402, { "x-comfy-error-type": "insufficient_credits" });
    socket.emit("unexpected-response", {}, res);
    res.emit("data", Buffer.from(JSON.stringify({ detail: "out of credits", code: "router.c1" })));
    socket.emit("error", new Error("connection reset"));

    const err = (await outcome) as routerErrors.RouterError;
    expect(err).toBeInstanceOf(routerErrors.InsufficientCredits);
    expect(err.message).toBe("out of credits");
    expect(err.refusalCode).toBe("router.c1");
    expect(err.httpStatus).toBe(402);
  });

  it("answers with the status alone when the socket closes before any body arrives", async () => {
    serveGenie();
    const { socket, outcome } = await startFake();
    const res = new FakeRes(402, { "x-comfy-error-type": "insufficient_credits" });
    socket.emit("unexpected-response", {}, res);
    socket.emit("close", 1006);

    const err = (await outcome) as routerErrors.RouterError;
    expect(err).toBeInstanceOf(routerErrors.InsufficientCredits);
    expect(err.message).toBe("HTTP 402");
    expect(err.refusalCode).toBeNull();
  });

  it("caps the body it reads, destroys the response and ignores later chunks", async () => {
    serveGenie();
    const { socket, outcome } = await startFake();
    const res = new FakeRes(429, { "x-comfy-error-type": "concurrency_limit_exceeded" });
    socket.emit("unexpected-response", {}, res);
    // A valid envelope, then whitespace past the 64 KiB cap: JSON.parse accepts the
    // trailing blanks, so the envelope survives only if the overflow is cut at the cap.
    res.emit("data", Buffer.from(JSON.stringify({ detail: "capped", code: "router.cap" })));
    res.emit("data", Buffer.alloc(70_000, 0x20));
    res.emit("data", Buffer.from("garbage after the cap"));

    const err = (await outcome) as routerErrors.RouterError;
    expect(err).toBeInstanceOf(routerErrors.ConcurrencyLimitExceeded);
    expect(err.message).toBe("capped");
    expect(err.refusalCode).toBe("router.cap");
    expect(res.destroyed).toBe(1);
    expect(socket.terminated).toBe(1);
  });

  it("treats a refusal body that is not JSON as no body", async () => {
    serveGenie();
    const { socket, outcome } = await startFake();
    const res = new FakeRes(429, { "x-comfy-error-type": "concurrency_limit_exceeded" });
    socket.emit("unexpected-response", {}, res);
    res.emit("data", Buffer.from("<html>nope</html>"));
    res.emit("close");

    const err = (await outcome) as routerErrors.RouterError;
    expect(err).toBeInstanceOf(routerErrors.ConcurrencyLimitExceeded);
    expect(err.message).toBe("HTTP 429");
  });
});

describe("a failed upgrade on a ws-shaped socket", () => {
  it("rejects with RealtimeUpgradeFailed naming the error, and ignores the close that follows", async () => {
    serveGenie();
    const { socket, outcome } = await startFake();
    const cause = new Error("boom");
    socket.emit("error", cause);
    socket.emit("close", 1006);

    const err = (await outcome) as RealtimeUpgradeFailed;
    expect(err).toBeInstanceOf(RealtimeUpgradeFailed);
    expect(err.code).toBe("realtime_upgrade_failed");
    expect(err.message).toContain(GENIE_URL);
    expect(err.message).toContain("failed: boom");
    expect(err.cause).toBe(cause);
  });

  it("rejects with the close code when the socket closes before it opens", async () => {
    serveGenie();
    const { socket, outcome } = await startFake();
    socket.emit("close", 1006);

    const err = (await outcome) as RealtimeUpgradeFailed;
    expect(err).toBeInstanceOf(RealtimeUpgradeFailed);
    expect(err.message).toContain("closed (1006) before it opened");
  });
});

describe("an opened ws-shaped session", () => {
  it("reports the catalog block, the 101's request id and the headers it sent", async () => {
    serveGenie();
    const { socket, outcome } = await startFake();
    socket.emit("upgrade", { headers: { "x-comfy-request-id": "req-101" } });
    socket.emit("open");

    const session = (await outcome) as RealtimeSession;
    expect(session.socket).toBe(socket);
    expect(session.url).toBe(GENIE_URL);
    expect(session.model).toBe("google/genie-4");
    expect(session.wireFormat).toBe("json");
    expect(session.transport).toBe("websocket");
    expect(session.subprotocol).toBe(REALTIME_SUBPROTOCOL);
    expect(session.requestId).toBe("req-101");
    expect(session.realtime.connectUrl).toBe("/v2/realtime/google/google/genie-4");
    expect(session.realtime.maxSessionSeconds).toBe(120);
    expect(socket.url).toBe(GENIE_URL);
    expect(socket.protocols).toEqual([REALTIME_SUBPROTOCOL]);
    expect(socket.options.headers["X-API-Key"]).toBe(CREDENTIAL);
    // Paused so a greeting is not lost, then resumed on a later task.
    expect(socket.paused).toBe(1);
    await vi.waitFor(() => expect(socket.resumed).toBe(1));
  });

  it("closes with 1000 by default and passes an explicit code and reason through", async () => {
    serveGenie();
    const { socket, outcome } = await startFake();
    socket.emit("open");
    const session = (await outcome) as RealtimeSession;

    session.close();
    session.close(4000, "done");
    expect(socket.closes).toEqual([
      [1000, undefined],
      [4000, "done"],
    ]);
  });

  it("closes with 1000 on abort, and stops listening once the socket has closed", async () => {
    serveGenie();
    const controller = new AbortController();
    const { socket, outcome } = await startFake("google/genie-4", { signal: controller.signal });
    socket.emit("open");
    await outcome;
    socket.emit("close", { type: "close", code: 1000, reason: "", wasClean: true });

    controller.abort();
    expect(socket.closes).toEqual([]);
  });

  it("closes the socket and rejects when the server selected no subprotocol", async () => {
    serveGenie();
    const { socket, outcome } = await startFake();
    socket.protocol = "";
    socket.emit("open");

    const err = (await outcome) as RealtimeUpgradeFailed;
    expect(err).toBeInstanceOf(RealtimeUpgradeFailed);
    expect(err.message).toContain("the server selected no subprotocol, not comfy-realtime.v1");
    expect(socket.closes).toEqual([[1000, undefined]]);
  });

  it("closes the socket and names a subprotocol the server selected in place of ours", async () => {
    serveGenie();
    const { socket, outcome } = await startFake();
    socket.protocol = "other.v9";
    socket.emit("open");

    const err = (await outcome) as RealtimeUpgradeFailed;
    expect(err).toBeInstanceOf(RealtimeUpgradeFailed);
    expect(err.message).toContain('the server selected "other.v9", not comfy-realtime.v1');
    expect(socket.closes).toEqual([[1000, undefined]]);
  });
});

describe("a runtime without process.versions.node", () => {
  it("authenticates with idToken, drops the headers and offers the protocol list", async () => {
    const fetchSpy = serveGenie();
    stubNonNode();
    const session = await connect("google/genie-4", {
      idToken: "tok",
      WebSocket: OpeningWhatwg,
    });
    const [instance] = PendingWhatwg.instances;
    expect(session.socket).toBe(instance);
    expect(instance.url).toBe(GENIE_URL);
    expect(instance.init).toEqual([REALTIME_SUBPROTOCOL, "comfy-bearer.tok"]);
    expect(session.requestId).toBeNull();
    expect(session.subprotocol).toBe(REALTIME_SUBPROTOCOL);
    const init = fetchSpy.mock.calls[0][1] as { headers: Record<string, string> };
    expect(init.headers.Authorization).toBe("Bearer tok");
  });

  it("refuses key mode before the catalog read: a browser cannot send X-API-Key", async () => {
    const fetchSpy = serveGenie();
    stubNonNode();
    const err = await connect("google/genie-4", { WebSocket: OpeningWhatwg }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(MissingCredentials);
    expect((err as Error).message).toContain("a browser must pass options.idToken");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(PendingWhatwg.instances).toHaveLength(0);
  });

  it("raises MissingCredentials in key mode even when no credential is configured", async () => {
    serveGenie();
    stubNonNode();
    config({ credentials: undefined });
    const err = await connect("google/genie-4", { WebSocket: OpeningWhatwg }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(MissingCredentials);
    expect((err as Error).message).toContain("a browser must pass options.idToken");
  });

  it("falls back to globalThis.WebSocket when none is injected", async () => {
    serveGenie();
    stubNonNode();
    vi.stubGlobal("WebSocket", OpeningWhatwg);
    const session = await connect("google/genie-4", { idToken: "tok" });
    expect(session.socket).toBe(PendingWhatwg.instances[0]);
    expect(session.url).toBe(GENIE_URL);
  });

  it("names the missing implementation when there is no global WebSocket either", async () => {
    const fetchSpy = serveGenie();
    stubNonNode();
    vi.stubGlobal("WebSocket", undefined);
    const err = (await connect("google/genie-4", { idToken: "tok" }).catch(
      (e: unknown) => e,
    )) as ComfyError;
    expect(err).toBeInstanceOf(ComfyError);
    expect(err.code).toBe("realtime_upgrade_failed");
    expect(err.message).toContain("no WebSocket implementation found");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not point a failed handshake at the ws package", async () => {
    serveGenie();
    stubNonNode();
    const err = (await connect("google/genie-4", {
      idToken: "tok",
      WebSocket: FailingWhatwg,
    }).catch((e: unknown) => e)) as RealtimeUpgradeFailed;
    expect(err).toBeInstanceOf(RealtimeUpgradeFailed);
    expect(err.message).toContain("does not expose the refusal's status");
    expect(err.message).not.toContain("install the `ws` package");
  });
});

describe("a WHATWG-shaped socket on Node", () => {
  it("points a failed handshake at the ws package and settles only once", async () => {
    serveGenie();
    const err = (await connect("google/genie-4", { WebSocket: StickyFailingWhatwg }).catch(
      (e: unknown) => e,
    )) as RealtimeUpgradeFailed;
    expect(err).toBeInstanceOf(RealtimeUpgradeFailed);
    expect(err.message).toContain("install the `ws` package to get the typed Router error");
    expect(err.message).toContain(GENIE_URL);
  });

  it("sends the init object with protocols and the credential header", async () => {
    serveGenie();
    const session = await connect("google/genie-4", { WebSocket: OpeningWhatwg });
    const init = PendingWhatwg.instances[0].init as {
      protocols: string[];
      headers: Record<string, string>;
    };
    expect(init.protocols).toEqual([REALTIME_SUBPROTOCOL]);
    expect(init.headers["X-API-Key"]).toBe(CREDENTIAL);
    expect(session.socket).toBe(PendingWhatwg.instances[0]);
  });

  it("closes the socket and rejects with the abort reason when aborted mid-handshake", async () => {
    serveGenie();
    const controller = new AbortController();
    const pending = connect("google/genie-4", {
      signal: controller.signal,
      WebSocket: PendingWhatwg,
    }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(PendingWhatwg.instances).toHaveLength(1));
    controller.abort(new Error("halt"));

    const err = await pending;
    expect((err as Error).message).toBe("halt");
    expect(PendingWhatwg.instances[0].closes).toBe(1);
  });
});
