import { EventEmitter } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

// `connect` loads the optional `ws` peer with a dynamic import held in a
// variable. These tests replace that module, so the fallbacks for a `ws` that
// is missing, broken or not what it claims to be can be reached. The module
// graph is reloaded per test, so the classes and `config` are the fresh
// graph's own.

const CREDENTIAL = "comfyui-realtime-transport-key";
const REALTIME_SUBPROTOCOL = "comfy-realtime.v1";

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
    auth: ["x-api-key", "comfy-realtime.v1", "comfy-bearer"],
    billing_unit: "per_second",
    max_session_seconds: 120,
  },
};

/** A `ws`-shaped class: an EventEmitter with `terminate`, which is what `isWsConstructor` checks. */
class FakeWs extends EventEmitter {
  static instances: FakeWs[] = [];
  protocol = REALTIME_SUBPROTOCOL;
  readyState = 1;
  binaryType = "nodebuffer";
  constructor(
    readonly url: string,
    readonly protocols: string[],
    readonly options: { headers: Record<string, string> },
  ) {
    super();
    FakeWs.instances.push(this);
  }
  send(): void {}
  close(): void {}
  terminate(): void {}
  addEventListener(type: string, listener: (...args: never[]) => void): void {
    this.on(type, listener);
  }
  removeEventListener(type: string, listener: (...args: never[]) => void): void {
    this.off(type, listener);
  }
}

/** A standards-shaped WebSocket (no `on`) that opens at once, standing in for the global one. */
class GlobalWebSocket extends EventTarget {
  static instances: GlobalWebSocket[] = [];
  readonly protocol = REALTIME_SUBPROTOCOL;
  readonly readyState = 0;
  binaryType = "blob";
  constructor(
    readonly url: string,
    readonly init: unknown,
  ) {
    super();
    GlobalWebSocket.instances.push(this);
    setTimeout(() => this.dispatchEvent(new Event("open")), 0);
  }
  send(): void {}
  close(): void {}
}

const moduleError = (code: string) =>
  Object.assign(new Error(`cannot load ws (${code})`), { code });

/** Load `connect` with the `ws` module replaced by `wsModule`, and a catalog that serves genie. */
async function loadWith(wsModule: unknown) {
  vi.resetModules();
  vi.doMock("ws", () => wsModule);
  vi.spyOn(globalThis, "fetch").mockImplementation(() =>
    Promise.resolve(
      new Response(JSON.stringify(GENIE), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
  const [{ connect }, { config }] = await Promise.all([
    import("./realtime.js"),
    import("./credentials.js"),
  ]);
  config({ credentials: CREDENTIAL, baseUrl: "http://router.test" });
  return { connect, config };
}

afterEach(() => {
  vi.doUnmock("ws");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  FakeWs.instances = [];
  GlobalWebSocket.instances = [];
});

describe("the optional ws peer", () => {
  it("drives a class found on the module's WebSocket export as ws", async () => {
    const { connect } = await loadWith({ WebSocket: FakeWs });
    const pending = connect("google/genie-4");
    await vi.waitFor(() => expect(FakeWs.instances).toHaveLength(1));
    FakeWs.instances[0].emit("open");

    const session = await pending;
    expect(session.socket).toBe(FakeWs.instances[0]);
    expect(FakeWs.instances[0].url).toBe("ws://router.test/v2/realtime/google/google/genie-4");
    expect(FakeWs.instances[0].options.headers["X-API-Key"]).toBe(CREDENTIAL);
  });

  it("falls back to the module's default export when it has no WebSocket export", async () => {
    const { connect } = await loadWith({ WebSocket: undefined, default: FakeWs });
    const pending = connect("google/genie-4");
    await vi.waitFor(() => expect(FakeWs.instances).toHaveLength(1));
    FakeWs.instances[0].emit("open");

    expect((await pending).socket).toBe(FakeWs.instances[0]);
  });

  it("uses the global WebSocket when the module's export is not a ws constructor", async () => {
    vi.stubGlobal("WebSocket", GlobalWebSocket);
    const { connect } = await loadWith({ WebSocket: undefined, default: 42 });
    const session = await connect("google/genie-4");

    expect(GlobalWebSocket.instances).toHaveLength(1);
    expect(session.socket).toBe(GlobalWebSocket.instances[0]);
    // Node's own WebSocket path: the init object carries the credential header.
    const init = GlobalWebSocket.instances[0].init as { headers: Record<string, string> };
    expect(init.headers["X-API-Key"]).toBe(CREDENTIAL);
  });

  it("uses the global WebSocket when the module's export is a plain function without ws's methods", async () => {
    vi.stubGlobal("WebSocket", GlobalWebSocket);
    const { connect } = await loadWith({ WebSocket: function Plain() {} });
    const session = await connect("google/genie-4");
    expect(session.socket).toBe(GlobalWebSocket.instances[0]);
  });

  it.each(["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"])(
    "falls back to the global WebSocket when ws is not installed (%s)",
    async (code) => {
      vi.stubGlobal("WebSocket", GlobalWebSocket);
      const { connect } = await loadWith({
        get WebSocket(): never {
          throw moduleError(code);
        },
      });
      const session = await connect("google/genie-4");
      expect(session.socket).toBe(GlobalWebSocket.instances[0]);
    },
  );

  it("rethrows a ws that is installed but fails to load, instead of losing its typed refusals", async () => {
    vi.stubGlobal("WebSocket", GlobalWebSocket);
    const { connect } = await loadWith({
      get WebSocket(): never {
        throw moduleError("ERR_BROKEN_INSTALL");
      },
    });
    const err = await connect("google/genie-4").catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe("ERR_BROKEN_INSTALL");
    expect(GlobalWebSocket.instances).toHaveLength(0);
  });

  it("rethrows a load failure that carries no code", async () => {
    vi.stubGlobal("WebSocket", GlobalWebSocket);
    const { connect } = await loadWith({
      get WebSocket(): never {
        throw new Error("plain failure");
      },
    });
    await expect(connect("google/genie-4")).rejects.toThrow("plain failure");
    expect(GlobalWebSocket.instances).toHaveLength(0);
  });
});
