/**
 * Edge cases of `./modelRequests.ts` that `modelRequests.test.ts` leaves out:
 * the quote's dollar comparison, the handle's internal recovery and cleanup
 * hooks, and the transport branches (an unreadable body, a body that will not
 * cancel, an abort that lands mid-read) which a real socket cannot be made to
 * produce, so a stubbed `fetch` stands in for it. No test here opens a socket
 * to anything but the in-process router stub.
 */
import { costEstimateOf, RequestHandle } from "./modelRequests.js";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type RecordedRequest, withRouterStub } from "../../test/support/router-stub-server.js";
import { comfy, ComfyError, config, CREDENTIALS_ENV_VAR } from "./index.js";
import { RouterError } from "./routerErrors.js";

const CREDENTIAL = "comfyui-test-credential";
const MODEL = "bfl/flux-2-pro";
const REQUEST_ID = "6f1a1a6e-6a53-4a5f-9d3a-2b3b0a1f9c21";
const SUBMIT_PATH = "/v2/models/bfl/flux-2-pro/requests";
const REQUEST_PATH = `${SUBMIT_PATH}/${REQUEST_ID}`;
const STATUS_PATH = `${REQUEST_PATH}/status`;
const CANCEL_PATH = `${REQUEST_PATH}/cancel`;
const BASE_URL = "https://router.example.invalid";

const PAYLOAD = { images: [{ url: "https://example.invalid/out.png" }], seed: 7 };
const IN_PROGRESS = { request_id: REQUEST_ID, status: "IN_PROGRESS" };
const DONE = { request_id: REQUEST_ID, status: "COMPLETED" };

/** A router answer for every route, overridable per route by `overrides`. */
function route(overrides: {
  status?: (request: RecordedRequest) => ReturnType<typeof statusAnswer>;
  result?: ReturnType<typeof statusAnswer>;
  cancel?: ReturnType<typeof statusAnswer>;
  submit?: ReturnType<typeof statusAnswer>;
}) {
  return (request: RecordedRequest) => {
    if (request.method === "POST" && request.path === SUBMIT_PATH) {
      return (
        overrides.submit ?? { status: 201, body: { request_id: REQUEST_ID, status: "IN_QUEUE" } }
      );
    }
    if (request.method === "GET" && request.path === STATUS_PATH) {
      return overrides.status?.(request) ?? { status: 200, body: DONE };
    }
    if (request.method === "GET" && request.path === REQUEST_PATH) {
      return overrides.result ?? { status: 200, body: PAYLOAD };
    }
    if (request.method === "PUT" && request.path === CANCEL_PATH) {
      return (
        overrides.cancel ?? {
          status: 202,
          body: { request_id: REQUEST_ID, status: "CANCELLATION_REQUESTED" },
        }
      );
    }
    return { status: 404, body: { detail: `unscripted ${request.method} ${request.path}` } };
  };
}

function statusAnswer(status: number, body: unknown, headers?: Record<string, string>) {
  return { status, body, headers };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** A `fetch` stand-in that answers by method and path, never touching a socket. */
function stubFetch(
  answer: (method: string, path: string, call: number) => Response | Promise<Response>,
) {
  let call = 0;
  const spy = vi.fn((input: unknown, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : String(input));
    call += 1;
    return Promise.resolve(answer(init?.method ?? "GET", url.pathname, call));
  });
  vi.stubGlobal("fetch", spy);
  return spy;
}

function useFakeHost(): void {
  config({ credentials: CREDENTIAL, baseUrl: BASE_URL });
}

beforeEach(() => {
  vi.stubEnv(CREDENTIALS_ENV_VAR, undefined);
  config({ credentials: undefined, baseUrl: undefined });
});

afterEach(() => {
  config({ credentials: undefined, baseUrl: undefined });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("costEstimateOf: figures compared as decimal strings", () => {
  const BASE = {
    currency: "USD",
    provider: "bfl",
    model: MODEL,
    pricing_as_of: "2026-10-01T12:00:00Z",
  };

  it("reads a whitespace-only required field as missing, not as a blank value", () => {
    expect(
      costEstimateOf({ ...BASE, currency: "   ", source: "exact", amount: "0.04" }),
    ).toBeNull();
    expect(
      costEstimateOf({ ...BASE, provider: "\t\n", source: "exact", amount: "0.04" }),
    ).toBeNull();
  });

  it("trims a padded required field it does accept", () => {
    const estimate = costEstimateOf({
      ...BASE,
      currency: " USD ",
      source: "exact",
      amount: "0.04",
    });
    expect(estimate?.currency).toBe("USD");
  });

  it("rejects a range whose lower whole part is larger, at the same digit width", () => {
    expect(
      costEstimateOf({ ...BASE, source: "estimated", min_amount: "7.5", max_amount: "3.1" }),
    ).toBeNull();
  });

  it("accepts a range whose lower whole part is smaller, at the same digit width", () => {
    const estimate = costEstimateOf({
      ...BASE,
      source: "estimated",
      min_amount: "3.1",
      max_amount: "7.5",
    });
    expect(estimate).toMatchObject({ isEstimated: true, minAmount: "3.1", maxAmount: "7.5" });
  });

  it("rejects a reversed range when only the fractions differ", () => {
    expect(
      costEstimateOf({ ...BASE, source: "estimated", min_amount: "1.25", max_amount: "1.2" }),
    ).toBeNull();
  });

  it("rejects a range whose lower bound has more digits in its whole part", () => {
    expect(
      costEstimateOf({ ...BASE, source: "estimated", min_amount: "10", max_amount: "9.99" }),
    ).toBeNull();
  });

  it("treats trailing zeros and leading zeros as the same figure", () => {
    const estimate = costEstimateOf({
      ...BASE,
      source: "estimated",
      min_amount: "01.50",
      max_amount: "1.5",
    });
    expect(estimate).toMatchObject({ isEstimated: true, minAmount: "01.50", maxAmount: "1.5" });
  });
});

describe("RequestHandle.status", () => {
  it("accepts a caller-supplied timeout and still reports the queue's answer", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.respond = route({ status: () => statusAnswer(200, IN_PROGRESS) });
      const update = await comfy.models.handle(MODEL, REQUEST_ID).status({ timeoutMs: 5_000 });
      expect(update).toMatchObject({
        requestId: REQUEST_ID,
        status: "IN_PROGRESS",
        completed: false,
        queuePosition: null,
        errorType: null,
        retryAfterMs: null,
      });
    });
  });

  it("turns a deadline that has already run out into a request_timeout carrying the id", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.hang = true;
      const failure = await comfy.models
        .handle(MODEL, REQUEST_ID)
        .status({ timeoutMs: 50, retry: false })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ComfyError);
      expect(failure).toMatchObject({
        code: "request_timeout",
        details: { queuedRequestId: REQUEST_ID },
      });
    });
  });
});

function useFakeHostForStub(baseUrl: string): void {
  config({ credentials: CREDENTIAL, baseUrl });
}

describe("RequestHandle.cancel", () => {
  it("raises the status line's router error when a 409 refusal body is not JSON", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.respond = route({
        cancel: { status: 409, body: "<html>conflict</html>" },
      });
      const failure = await comfy.models
        .handle(MODEL, REQUEST_ID)
        .cancel({ retry: false })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(RouterError);
      expect(failure).toMatchObject({ httpStatus: 409 });
      // Not read as the recognised ALREADY_COMPLETED refusal.
      expect((failure as RouterError).message).not.toContain("ALREADY_COMPLETED");
    });
  });

  it("reads a 422 refusal naming this request as IN_FLIGHT", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.respond = route({
        cancel: { status: 422, body: { request_id: REQUEST_ID, status: "IN_FLIGHT" } },
      });
      const failure = await comfy.models
        .handle(MODEL, REQUEST_ID)
        .cancel({ retry: false })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(RouterError);
      expect(failure).toMatchObject({ errorType: "in_flight", httpStatus: 422 });
    });
  });
});

describe("RequestHandle.cancelBestEffort", () => {
  it("swallows a failed cancel instead of replacing the caller's own failure", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.respond = route({ cancel: { status: 500, body: { detail: "boom" } } });
      const handle = comfy.models.handle(MODEL, REQUEST_ID);
      await expect(handle.cancelBestEffort()).resolves.toBeUndefined();
      expect(server.state.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
    });
  });

  it("swallows a transport failure on the cancel too", async () => {
    useFakeHost();
    const fetchSpy = stubFetch(() => {
      throw new TypeError("fetch failed");
    });
    const handle = comfy.models.handle(MODEL, REQUEST_ID);
    await expect(handle.cancelBestEffort()).resolves.toBeUndefined();
    // One attempt only: cleanup does not retry.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("sends exactly one PUT when the cancel is accepted", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.respond = route({});
      await comfy.models.handle(MODEL, REQUEST_ID).cancelBestEffort();
      expect(server.state.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        `PUT ${CANCEL_PATH}`,
      ]);
    });
  });
});

describe("RequestHandle.collect", () => {
  it("refuses to collect from a poll loop that observed no completion", async () => {
    useFakeHost();
    const fetchSpy = forbid();
    const handle = comfy.models.handle(MODEL, REQUEST_ID);
    const failure = await handle
      .collect(null, { budgetMs: null, retry: false })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ComfyError);
    expect(failure).toMatchObject({ code: "invalid_response" });
    expect((failure as ComfyError).message).toContain("without observing a completion");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("reports a 2xx other than 200 from the result route, naming the status and the request", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.respond = route({ result: { status: 204 } });
      const handle = comfy.models.handle(MODEL, REQUEST_ID);
      const completion = await handle.status();
      const failure = await handle
        .collect(completion, { budgetMs: null, retry: false })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ComfyError);
      expect(failure).toMatchObject({
        code: "invalid_response",
        httpStatus: 204,
        details: { queuedRequestId: REQUEST_ID },
      });
      expect((failure as ComfyError).message).toContain("answered 204 where 200 was expected");
    });
  });

  it("still raises for a non-200 2xx when its unread body refuses to cancel", async () => {
    useFakeHost();
    const response = new Response("ignored", { status: 203 });
    const cancel = vi.spyOn(response.body!, "cancel").mockRejectedValue(new Error("cannot cancel"));
    stubFetch((method, path) => {
      if (method === "GET" && path === STATUS_PATH) return jsonResponse(200, DONE);
      if (method === "GET" && path === REQUEST_PATH) return response;
      return jsonResponse(404, { detail: "unscripted" });
    });
    const handle = comfy.models.handle(MODEL, REQUEST_ID);
    const completion = await handle.status();
    const failure = await handle
      .collect(completion, { budgetMs: null, retry: false })
      .catch((error: unknown) => error);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(failure).toMatchObject({ code: "invalid_response", httpStatus: 203 });
  });
});

describe("send: retried responses and unreadable bodies", () => {
  it("retries a 503 even when its unread body refuses to cancel", async () => {
    useFakeHost();
    const unavailable = new Response("busy", { status: 503 });
    const cancel = vi
      .spyOn(unavailable.body!, "cancel")
      .mockRejectedValue(new Error("cannot cancel"));
    const fetchSpy = stubFetch((_method, _path, call) =>
      call === 1 ? unavailable : jsonResponse(200, IN_PROGRESS),
    );
    const update = await comfy.models
      .handle(MODEL, REQUEST_ID)
      .status({ retry: { budgetMs: 5_000, baseDelayMs: 1, maxDelayMs: 1 } });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(update.status).toBe("IN_PROGRESS");
  });

  it("types an error from its status line when the error body cannot be held", async () => {
    useFakeHost();
    stubFetch(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new RangeError("Invalid string length"));
            },
          }),
          { status: 404 },
        ),
    );
    const failure = await comfy.models
      .handle(MODEL, REQUEST_ID)
      .status({ retry: false })
      .catch((error: unknown) => error);
    // The router error the status line implies, not the RangeError or a
    // synthetic invalid_response about the body.
    expect(failure).toBeInstanceOf(RouterError);
    expect(failure).toMatchObject({ httpStatus: 404 });
  });

  it("blames the response, not the transport, for a 2xx body that cannot be held", async () => {
    useFakeHost();
    const fetchSpy = stubFetch(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new RangeError("Invalid string length"));
            },
          }),
          { status: 200 },
        ),
    );
    const failure = await comfy.models
      .handle(MODEL, REQUEST_ID)
      .status({ retry: { budgetMs: 5_000, baseDelayMs: 1, maxDelayMs: 1 } })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ComfyError);
    expect(failure).toMatchObject({
      code: "invalid_response",
      httpStatus: 200,
      details: { queuedRequestId: REQUEST_ID },
    });
    expect((failure as ComfyError).message).toContain("could not be buffered");
    // Not re-sent as though the transport had failed.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("retries a 2xx whose body stream fails for a reason that is not about its size", async () => {
    useFakeHost();
    const fetchSpy = stubFetch((_method, _path, call) =>
      call === 1
        ? new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError("terminated"));
              },
            }),
            { status: 200 },
          )
        : jsonResponse(200, IN_PROGRESS),
    );
    const update = await comfy.models
      .handle(MODEL, REQUEST_ID)
      .status({ retry: { budgetMs: 5_000, baseDelayMs: 1, maxDelayMs: 1 } });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(update.status).toBe("IN_PROGRESS");
  });

  it("rethrows a mid-body transport failure when retries are off", async () => {
    useFakeHost();
    const failure = new TypeError("terminated");
    const fetchSpy = stubFetch(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(failure);
            },
          }),
          { status: 200 },
        ),
    );
    await expect(comfy.models.handle(MODEL, REQUEST_ID).status({ retry: false })).rejects.toBe(
      failure,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects a 2xx the call does not accept, naming the status and what was expected", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.respond = route({ cancel: { status: 201, body: { request_id: REQUEST_ID } } });
      const failure = await comfy.models
        .handle(MODEL, REQUEST_ID)
        .cancel({ retry: false })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ComfyError);
      expect(failure).toMatchObject({ code: "invalid_response", httpStatus: 201 });
      expect((failure as ComfyError).message).toContain(
        "answered 201 where one of 200, 202, 204 was expected",
      );
    });
  });

  it("rejects a submit answered 204, which is not an acceptance", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.respond = route({ submit: { status: 204 } });
      const failure = await comfy.models
        .submit(MODEL, {}, { retry: false })
        .catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "invalid_response", httpStatus: 204 });
      expect((failure as ComfyError).message).toContain("where one of 200, 201, 202 was expected");
    });
  });

  it("rethrows a caller's own abort untouched when it lands mid-read", async () => {
    useFakeHost();
    const reason = new RangeError("caller gave up");
    const controller = new AbortController();
    controller.abort(reason);
    const fetchSpy = stubFetch(
      () =>
        new Response(
          new ReadableStream({
            start(stream) {
              stream.error(reason);
            },
          }),
          { status: 200 },
        ),
    );
    const failure = await comfy.models
      .handle(MODEL, REQUEST_ID)
      .status({ signal: controller.signal, retry: false })
      .catch((error: unknown) => error);
    // Not re-dressed as a failed allocation (invalid_response).
    expect(failure).toBe(reason);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("RequestHandle.recoverTerminal", () => {
  it("returns undefined, without collecting, while the request is still running", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.respond = route({ status: () => statusAnswer(200, IN_PROGRESS) });
      const onCompleted = vi.fn();
      const outcome = await comfy.models
        .handle(MODEL, REQUEST_ID)
        .recoverTerminal({ retry: false }, onCompleted);
      expect(outcome).toBeUndefined();
      expect(onCompleted).not.toHaveBeenCalled();
      expect(server.state.requests.some((r) => r.path === REQUEST_PATH)).toBe(false);
    });
  });

  it("collects the result of a request verified as completed, reporting the completion first", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.respond = route({});
      const seen: string[] = [];
      const outcome = await comfy.models
        .handle(MODEL, REQUEST_ID)
        .recoverTerminal({ retry: false }, (update) => {
          seen.push(update.status);
        });
      expect(seen).toEqual(["COMPLETED"]);
      expect(outcome).toMatchObject({ kind: "json", data: PAYLOAD });
    });
  });

  it("returns undefined when the status read fails and the caller did not abort", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.respond = route({ status: () => statusAnswer(500, { detail: "boom" }) });
      const outcome = await comfy.models
        .handle(MODEL, REQUEST_ID)
        .recoverTerminal({ retry: false });
      expect(outcome).toBeUndefined();
    });
  });

  it("rethrows the failure of a status read when the caller has aborted", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.respond = route({});
      const reason = new Error("caller aborted");
      const controller = new AbortController();
      controller.abort(reason);
      await expect(
        comfy.models
          .handle(MODEL, REQUEST_ID)
          .recoverTerminal({ signal: controller.signal, retry: false }),
      ).rejects.toBe(reason);
    });
  });

  it("returns undefined when the result cannot be collected and the caller did not abort", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.respond = route({ result: { status: 503, body: { detail: "down" } } });
      const outcome = await comfy.models
        .handle(MODEL, REQUEST_ID)
        .recoverTerminal({ retry: false });
      expect(outcome).toBeUndefined();
      expect(server.state.requests.filter((r) => r.path === REQUEST_PATH)).toHaveLength(1);
    });
  });

  it("rethrows the abort that lands while the result is being collected", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      const reason = new Error("aborted during download");
      const controller = new AbortController();
      const script = route({});
      server.state.respond = (request) => {
        if (request.method === "GET" && request.path === REQUEST_PATH) {
          controller.abort(reason);
          server.state.delayMs = 200;
        }
        return script(request);
      };
      await expect(
        comfy.models
          .handle(MODEL, REQUEST_ID)
          .recoverTerminal({ signal: controller.signal, retry: false }),
      ).rejects.toBe(reason);
    });
  });

  it("returns undefined for a completion that carries an error_type, without collecting", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      server.state.respond = route({
        status: () => statusAnswer(200, { ...DONE, error_type: "provider_error" }),
      });
      const outcome = await comfy.models
        .handle(MODEL, REQUEST_ID)
        .recoverTerminal({ retry: false });
      expect(outcome).toBeUndefined();
      expect(server.state.requests.some((r) => r.path === REQUEST_PATH)).toBe(false);
    });
  });
});

describe("comfy.models.subscribe: a wait that ends while the cleanup cancel fails", () => {
  it("rethrows the caller's abort reason, not the cancel's failure", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      const reason = new Error("stop waiting");
      const controller = new AbortController();
      server.state.respond = route({
        status: () => statusAnswer(200, IN_PROGRESS, { "Retry-After": "30" }),
        cancel: { status: 500, body: { detail: "boom" } },
      });
      await expect(
        comfy.models.subscribe(
          MODEL,
          {},
          {
            signal: controller.signal,
            retry: false,
            onQueueUpdate: () => controller.abort(reason),
          },
        ),
      ).rejects.toBe(reason);
      expect(server.state.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
    });
  });

  it("rethrows the original wait failure when it was an abort the caller did not make", async () => {
    useFakeHost();
    const aborted = Object.assign(new Error("connection aborted"), { name: "AbortError" });
    stubFetch((method, path) => {
      if (method === "POST" && path === SUBMIT_PATH) {
        return jsonResponse(201, { request_id: REQUEST_ID, status: "IN_QUEUE" });
      }
      if (method === "GET" && path === STATUS_PATH) throw aborted;
      throw new TypeError("fetch failed");
    });
    const failure = await comfy.models
      .subscribe(MODEL, {}, { retry: false })
      .catch((error: unknown) => error);
    expect(failure).toBe(aborted);
  });

  it("rethrows the caller's abort reason when the cancel was accepted", async () => {
    await withRouterStub(async (server) => {
      useFakeHostForStub(server.baseUrl);
      const reason = new Error("stop waiting");
      const controller = new AbortController();
      server.state.respond = route({
        status: () => statusAnswer(200, IN_PROGRESS, { "Retry-After": "30" }),
      });
      await expect(
        comfy.models.subscribe(
          MODEL,
          {},
          {
            signal: controller.signal,
            detachOnTimeout: true,
            onQueueUpdate: () => controller.abort(reason),
          },
        ),
      ).rejects.toBe(reason);
    });
  });
});

describe("RequestHandle construction", () => {
  it("freezes the handle and a copy of the dropped-params disclosure", () => {
    const dropped = ["seed"];
    const handle = new RequestHandle(MODEL, REQUEST_ID, false, null, dropped);
    dropped.push("steps");
    expect(Object.isFrozen(handle)).toBe(true);
    expect(handle.droppedParams).toEqual(["seed"]);
    expect(Object.isFrozen(handle.droppedParams)).toBe(true);
    expect(handle.estimate).toBeNull();
  });
});

function forbid(): ReturnType<typeof vi.fn> {
  const spy = vi.fn(() => Promise.reject(new Error("network call attempted")));
  vi.stubGlobal("fetch", spy);
  return spy;
}
