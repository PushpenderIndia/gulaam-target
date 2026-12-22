/**
 * Unit tests for the exported helpers in `./models.ts` that `comfy.models.run`
 * is built from: the error mapping for a non-2xx response, the `maxBytes`
 * validation, and the capped body read. No server and no network — each case
 * builds the `Response` it needs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type RecordedRequest,
  RouterStubServer,
  withRouterStub,
} from "../../test/support/router-stub-server.js";
import {
  decodeUtf8,
  ERROR_TYPE_HEADER,
  errorFromResponse,
  isJsonMediaType,
  isTooLarge,
  mediaTypeOf,
  readBodyWithin,
  REQUEST_ID_HEADER,
  resolveMaxBytes,
} from "./models.js";
import {
  comfy,
  ComfyError,
  config,
  CREDENTIALS_ENV_VAR,
  Forbidden,
  InsufficientCredits,
  NotFound,
  Unauthorized,
} from "./index.js";
import { REFUSAL_SUBJECT_HEADER } from "./routerErrors.js";

const SUBJECT = 'models.run("a/b")';
const KIB = 1024;
const MIB = 1024 * KIB;

beforeEach(() => {
  vi.stubEnv(CREDENTIALS_ENV_VAR, undefined);
  config({ credentials: undefined, baseUrl: undefined });
});

afterEach(() => {
  config({ credentials: undefined, baseUrl: undefined });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function useStub(server: RouterStubServer): void {
  config({ credentials: "comfyui-test-credential", baseUrl: server.baseUrl });
}

/** A stream that delivers `chunks` one `read()` at a time, then closes, and
 * records whether the consumer cancelled it. */
function chunkedStream(chunks: Uint8Array[]): {
  stream: ReadableStream<Uint8Array>;
  state: { cancelled: boolean };
} {
  const state = { cancelled: false };
  let next = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (next < chunks.length) controller.enqueue(chunks[next++]);
        else controller.close();
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

function bytes(length: number, fill = 0x61): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

function streamed(
  chunks: Uint8Array[],
  init: ResponseInit = {},
): { response: Response; state: { cancelled: boolean } } {
  const { stream, state } = chunkedStream(chunks);
  return { response: new Response(stream, { status: 200, ...init }), state };
}

async function rejection(promise: Promise<unknown>): Promise<ComfyError> {
  const caught = await promise.then(
    () => undefined,
    (exc: unknown) => exc,
  );
  expect(caught).toBeInstanceOf(ComfyError);
  return caught as ComfyError;
}

describe("errorFromResponse", () => {
  function failure(status: number, headers: Record<string, string> = {}): Response {
    return new Response(null, { status, headers });
  }

  it("falls back to http_<status> and a status-line message for an empty body", () => {
    const err = errorFromResponse(failure(502), "", null);
    expect(err).toBeInstanceOf(ComfyError);
    expect(err.constructor).toBe(ComfyError);
    expect(err.code).toBe("http_502");
    expect(err.httpStatus).toBe(502);
    expect(err.message).toBe("HTTP 502");
    expect(err.details).toBeNull();
    expect(err.requestId).toBeNull();
    expect(err.idempotencyKey).toBeNull();
    expect(err.refusalSubject).toBeNull();
  });

  it("reads the code from the body error_type and the message from a string detail", () => {
    const err = errorFromResponse(
      failure(400),
      JSON.stringify({ detail: "bad prompt", error_type: "invalid_input" }),
      "key-1",
    );
    expect(err.code).toBe("invalid_input");
    expect(err.message).toBe("bad prompt");
    expect(err.idempotencyKey).toBe("key-1");
  });

  it("prefers the error-type header over the body, and carries the request id", () => {
    const err = errorFromResponse(
      failure(402, { [ERROR_TYPE_HEADER]: "insufficient_credits", [REQUEST_ID_HEADER]: "req-9" }),
      JSON.stringify({ detail: "out of credits", error_type: "something_else" }),
      null,
    );
    expect(err).toBeInstanceOf(InsufficientCredits);
    expect(err.code).toBe("insufficient_credits");
    expect(err.requestId).toBe("req-9");
    expect(err.message).toBe("out of credits");
  });

  it.each([
    ["unauthorized", 401, Unauthorized],
    ["forbidden", 403, Forbidden],
    ["insufficient_credits", 402, InsufficientCredits],
    ["model_not_found", 404, NotFound],
  ])("maps the %s bucket onto its own class", (code, status, cls) => {
    const err = errorFromResponse(failure(status, { [ERROR_TYPE_HEADER]: code }), "", null);
    expect(err).toBeInstanceOf(cls);
    expect(err.code).toBe(code);
    expect(err.httpStatus).toBe(status);
  });

  it("keeps an unknown bucket as a plain ComfyError with that code", () => {
    const err = errorFromResponse(
      failure(500, { [ERROR_TYPE_HEADER]: "brand_new_bucket" }),
      "",
      null,
    );
    expect(err.constructor).toBe(ComfyError);
    expect(err.code).toBe("brand_new_bucket");
  });

  it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])(
    "does not resolve the Object.prototype member %s into a class",
    (code) => {
      const err = errorFromResponse(failure(500, { [ERROR_TYPE_HEADER]: code }), "", null);
      expect(err).toBeInstanceOf(ComfyError);
      expect(err.constructor).toBe(ComfyError);
      expect(err.code).toBe(code);
    },
  );

  it.each([
    ["not JSON", "<html>bad gateway</html>"],
    ["a JSON array", "[1,2]"],
    ["JSON null", "null"],
    ["a JSON string", '"oops"'],
    ["a JSON number", "7"],
  ])("still raises a typed error when the body is %s", (_label, text) => {
    const err = errorFromResponse(failure(503), text, null);
    expect(err.code).toBe("http_503");
    expect(err.message).toBe("HTTP 503");
  });

  it("falls back to the status line for an empty or non-string detail", () => {
    expect(errorFromResponse(failure(500), JSON.stringify({ detail: "" }), null).message).toBe(
      "HTTP 500",
    );
    expect(errorFromResponse(failure(500), JSON.stringify({ detail: 12 }), null).message).toBe(
      "HTTP 500",
    );
    expect(
      errorFromResponse(failure(500), JSON.stringify({ detail: { a: 1 } }), null).message,
    ).toBe("HTTP 500");
  });

  it("ignores a body error_type that is not a string", () => {
    const err = errorFromResponse(failure(500), JSON.stringify({ error_type: 5 }), null);
    expect(err.code).toBe("http_500");
  });

  describe("a validation-failure detail[]", () => {
    function validation(detail: unknown[]): ComfyError {
      return errorFromResponse(
        failure(422, { [ERROR_TYPE_HEADER]: "invalid_input" }),
        JSON.stringify({ detail }),
        null,
      );
    }

    it("describes one failure with its dotted location and message", () => {
      const err = validation([
        { loc: ["body", "width"], msg: "must be at most 2048", type: "less_than_equal" },
      ]);
      expect(err.message).toBe("1 validation error: body.width: must be at most 2048");
      expect(err.code).toBe("invalid_input");
      expect(err.httpStatus).toBe(422);
    });

    it("counts and joins several failures", () => {
      const err = validation([
        { loc: ["body", "width"], msg: "too wide" },
        { loc: ["body", "prompt"], msg: "required" },
      ]);
      expect(err.message).toBe("2 validation errors: body.width: too wide; body.prompt: required");
    });

    it("keeps the raw detail[] on details", () => {
      const detail = [{ loc: ["body", "seed"], msg: "bad seed", type: "int_parsing" }];
      expect(validation(detail).details).toEqual({ detail });
    });

    it("uses the failure type when there is no msg", () => {
      expect(validation([{ loc: ["body"], type: "missing" }]).message).toBe(
        "1 validation error: body: missing",
      );
    });

    it("uses 'invalid' when there is neither msg nor type", () => {
      expect(validation([{ loc: ["body"] }]).message).toBe("1 validation error: body: invalid");
    });

    it("omits the location when loc is absent or not an array", () => {
      expect(validation([{ msg: "no location" }]).message).toBe("1 validation error: no location");
      expect(validation([{ loc: "body.x", msg: "string loc" }]).message).toBe(
        "1 validation error: string loc",
      );
    });

    it("tolerates null and non-object entries", () => {
      expect(validation([null, undefined]).message).toBe("2 validation errors: invalid; invalid");
    });

    it("reports an empty list as zero errors, with the list still on details", () => {
      const err = validation([]);
      expect(err.message).toBe("0 validation errors");
      expect(err.details).toEqual({ detail: [] });
    });

    it("treats a non-string msg as absent", () => {
      expect(validation([{ loc: ["x"], msg: 5, type: "t" }]).message).toBe(
        "1 validation error: x: t",
      );
    });
  });

  describe("refusal subject", () => {
    it("reads it from the header", () => {
      const err = errorFromResponse(
        failure(403, { [ERROR_TYPE_HEADER]: "forbidden", [REFUSAL_SUBJECT_HEADER]: "prompt" }),
        "",
        null,
      );
      expect(err.refusalSubject).toBe("prompt");
    });

    it("falls back to the body when the header names none", () => {
      const err = errorFromResponse(
        failure(403),
        JSON.stringify({ refusal_subject: "image" }),
        null,
      );
      expect(err.refusalSubject).toBe("image");
    });

    it("prefers the header over the body", () => {
      const err = errorFromResponse(
        failure(403, { [REFUSAL_SUBJECT_HEADER]: "prompt" }),
        JSON.stringify({ refusal_subject: "image" }),
        null,
      );
      expect(err.refusalSubject).toBe("prompt");
    });

    it("is null for a blank or non-string body value", () => {
      expect(
        errorFromResponse(failure(403), JSON.stringify({ refusal_subject: "  " }), null)
          .refusalSubject,
      ).toBeNull();
      expect(
        errorFromResponse(failure(403), JSON.stringify({ refusal_subject: 3 }), null)
          .refusalSubject,
      ).toBeNull();
    });
  });

  it("carries Retry-After on the error", () => {
    const err = errorFromResponse(failure(409, { "Retry-After": "7" }), "", "key-2");
    expect(err.retryAfter).toBe(7);
    expect(err.idempotencyKey).toBe("key-2");
  });
});

describe("resolveMaxBytes", () => {
  it("defaults an undefined cap to 64 MiB", () => {
    expect(resolveMaxBytes(undefined)).toBe(64 * MIB);
  });

  it("returns null for null, which disables the cap", () => {
    expect(resolveMaxBytes(null)).toBeNull();
  });

  it.each([0, 1, 1024, Number.MAX_SAFE_INTEGER])("accepts the whole number %d", (value) => {
    expect(resolveMaxBytes(value)).toBe(value);
  });

  it.each([
    [-1, "-1"],
    [1.5, "1.5"],
    [Number.NaN, "NaN"],
    [Number.POSITIVE_INFINITY, "Infinity"],
    [Number.NEGATIVE_INFINITY, "-Infinity"],
  ])("rejects the number %s, rendering it raw", (value, rendered) => {
    expect(() => resolveMaxBytes(value)).toThrow(TypeError);
    expect(() => resolveMaxBytes(value)).toThrow(`or null to disable the cap, got ${rendered}`);
  });

  it("rejects a non-number, keeping its quoting", () => {
    expect(() => resolveMaxBytes("10" as unknown as number)).toThrow(
      'or null to disable the cap, got "10"',
    );
    expect(() => resolveMaxBytes(true as unknown as number)).toThrow(
      "or null to disable the cap, got true",
    );
  });

  it("names models.run by default and the caller when one is given", () => {
    expect(() => resolveMaxBytes(-5)).toThrow("models.run(options.maxBytes):");
    expect(() => resolveMaxBytes(-5, "models.handle.get")).toThrow(
      "models.handle.get(options.maxBytes):",
    );
  });
});

describe("isTooLarge", () => {
  it("is false for anything that is not a ComfyError", () => {
    expect(isTooLarge(new Error("response_too_large"))).toBe(false);
    expect(isTooLarge(null)).toBe(false);
    expect(isTooLarge("response_too_large")).toBe(false);
  });

  it("is false for a server-declared response_too_large with no maxBytes detail", () => {
    const remote = errorFromResponse(
      new Response(null, { status: 413, headers: { [ERROR_TYPE_HEADER]: "response_too_large" } }),
      "",
      null,
    );
    expect(remote.code).toBe("response_too_large");
    expect(isTooLarge(remote)).toBe(false);
  });

  it("is true for a breach this module raised", async () => {
    const { response } = streamed([bytes(20)]);
    const err = await rejection(readBodyWithin(response, 10, SUBJECT, null));
    expect(isTooLarge(err)).toBe(true);
  });
});

describe("mediaTypeOf and isJsonMediaType", () => {
  it("strips parameters, repeats and case", () => {
    expect(mediaTypeOf("Audio/MPEG; charset=binary")).toBe("audio/mpeg");
    expect(mediaTypeOf("application/json, application/json")).toBe("application/json");
    expect(mediaTypeOf("")).toBe("");
  });

  it.each(["application/json", "text/json", "application/vnd.api+json"])("%s is JSON", (type) => {
    expect(isJsonMediaType(type)).toBe(true);
  });

  it.each(["image/png", "garbage+json", "application/jsonx", ""])("%s is not JSON", (type) => {
    expect(isJsonMediaType(type)).toBe(false);
  });
});

describe("decodeUtf8", () => {
  it("decodes multi-byte text", () => {
    expect(decodeUtf8(new TextEncoder().encode("héllo ✓"))).toBe("héllo ✓");
  });
});

describe("readBodyWithin", () => {
  describe("with no cap", () => {
    it("returns every byte, however large", async () => {
      const { response } = streamed([bytes(100), bytes(50, 0x62)]);
      const out = await readBodyWithin(response, null, SUBJECT, null);
      expect(out.byteLength).toBe(150);
      expect(out[0]).toBe(0x61);
      expect(out[149]).toBe(0x62);
    });
  });

  describe("within the cap", () => {
    it("returns the bytes of a small body in order", async () => {
      const { response } = streamed([
        new TextEncoder().encode("hel"),
        new TextEncoder().encode("lo"),
      ]);
      const out = await readBodyWithin(response, 1024, SUBJECT, null);
      expect(new TextDecoder().decode(out)).toBe("hello");
    });

    it("returns an empty array for an empty body", async () => {
      const out = await readBodyWithin(new Response(""), 1024, SUBJECT, null);
      expect(out.byteLength).toBe(0);
    });

    it("returns an empty array for a response with no body stream", async () => {
      const response = new Response(null, { status: 200 });
      expect(response.body).toBeNull();
      const out = await readBodyWithin(response, 1024, SUBJECT, null);
      expect(out.byteLength).toBe(0);
    });

    it("accepts a body exactly at the cap", async () => {
      const { response } = streamed([bytes(10)]);
      const out = await readBodyWithin(response, 10, SUBJECT, null);
      expect(out.byteLength).toBe(10);
    });

    it("accepts an empty body under a cap of zero", async () => {
      const { response } = streamed([]);
      const out = await readBodyWithin(response, 0, SUBJECT, null);
      expect(out.byteLength).toBe(0);
    });

    it("grows past the initial buffer for a body larger than it, losing nothing", async () => {
      const chunk = 40 * KIB;
      const { response } = streamed([bytes(chunk, 1), bytes(chunk, 2), bytes(chunk, 3)]);
      const out = await readBodyWithin(response, 10 * MIB, SUBJECT, null);
      expect(out.byteLength).toBe(3 * chunk);
      expect(out[0]).toBe(1);
      expect(out[chunk]).toBe(2);
      expect(out[3 * chunk - 1]).toBe(3);
    });

    it("grows by doubling when the final chunk is larger than the doubled buffer", async () => {
      const { response } = streamed([bytes(10, 1), bytes(300 * KIB, 2)]);
      const out = await readBodyWithin(response, 10 * MIB, SUBJECT, null);
      expect(out.byteLength).toBe(10 + 300 * KIB);
      expect(out[9]).toBe(1);
      expect(out[10]).toBe(2);
    });

    it("sizes the buffer from a truthful Content-Length for an exact fit", async () => {
      const length = 100 * KIB;
      const { response } = streamed([bytes(70 * KIB, 1), bytes(30 * KIB, 2)], {
        headers: { "Content-Length": String(length) },
      });
      const out = await readBodyWithin(response, 10 * MIB, SUBJECT, null);
      expect(out.byteLength).toBe(length);
      expect(out.buffer.byteLength).toBe(length);
      expect(out[70 * KIB - 1]).toBe(1);
      expect(out[70 * KIB]).toBe(2);
    });

    it("copies a small body out of a large buffer, rather than keeping the slack alive", async () => {
      const { response } = streamed([bytes(5)]);
      const out = await readBodyWithin(response, 10 * MIB, SUBJECT, null);
      expect(out.byteLength).toBe(5);
      expect(out.buffer.byteLength).toBe(5);
    });

    it("returns a view when the slack is under half the buffer", async () => {
      const { response } = streamed([bytes(40 * KIB)]);
      const out = await readBodyWithin(response, 10 * MIB, SUBJECT, null);
      expect(out.byteLength).toBe(40 * KIB);
      expect(out.buffer.byteLength).toBeGreaterThan(out.byteLength);
    });

    it("clamps a doubling step to a vetted Content-Length, ending on an exact fit", async () => {
      const length = MIB + 512 * KIB;
      const { response } = streamed([bytes(MIB, 1), bytes(512 * KIB, 2)], {
        headers: { "Content-Length": String(length) },
      });
      const out = await readBodyWithin(response, 64 * MIB, SUBJECT, null);
      expect(out.byteLength).toBe(length);
      expect(out.buffer.byteLength).toBe(length);
      expect(out[MIB - 1]).toBe(1);
      expect(out[MIB]).toBe(2);
    });

    it("does not pre-commit a declared length past the pre-size ceiling", async () => {
      const { response } = streamed([bytes(10)], {
        headers: { "Content-Length": String(8 * MIB) },
      });
      const out = await readBodyWithin(response, 64 * MIB, SUBJECT, null);
      expect(out.byteLength).toBe(10);
    });
  });

  describe("past the cap", () => {
    it("refuses a body that declares a Content-Length past it, without reading it", async () => {
      const { response, state } = streamed([bytes(10)], {
        headers: { "Content-Length": "5000", [REQUEST_ID_HEADER]: "req-1" },
      });
      const err = await rejection(readBodyWithin(response, 100, SUBJECT, "key-1"));
      expect(err.code).toBe("response_too_large");
      expect(err.httpStatus).toBe(200);
      expect(err.details).toEqual({ maxBytes: 100, contentLength: 5000 });
      expect(err.message).toBe(
        `${SUBJECT} response body declares a Content-Length of 5000 bytes, past the 100-byte maxBytes cap; ` +
          "raise maxBytes for this call, or pass maxBytes: null to disable the cap",
      );
      expect(err.idempotencyKey).toBe("key-1");
      expect(err.requestId).toBe("req-1");
      expect(state.cancelled).toBe(true);
    });

    it("tolerates a refused body with no stream to cancel", async () => {
      // A body-less response that still declares a length past the cap.
      const response = new Response(null, { status: 200, headers: { "Content-Length": "5000" } });
      const err = await rejection(readBodyWithin(response, 100, SUBJECT, null));
      expect(err.details).toEqual({ maxBytes: 100, contentLength: 5000 });
    });

    it("refuses a body read past the cap when it declares nothing", async () => {
      const { response, state } = streamed([bytes(6), bytes(6), bytes(6)]);
      const err = await rejection(readBodyWithin(response, 10, SUBJECT, "key-2"));
      expect(err.code).toBe("response_too_large");
      expect(err.details).toEqual({ maxBytes: 10, bytesRead: 12 });
      expect(err.message).toBe(
        `${SUBJECT} response body exceeds the 10-byte maxBytes cap (abandoned after 12 bytes); ` +
          "raise maxBytes for this call, or pass maxBytes: null to disable the cap",
      );
      expect(err.idempotencyKey).toBe("key-2");
      expect(state.cancelled).toBe(true);
    });

    it("refuses a body read past the cap when its declared length understated it", async () => {
      const { response } = streamed([bytes(50)], { headers: { "Content-Length": "5" } });
      const err = await rejection(readBodyWithin(response, 10, SUBJECT, null));
      expect(err.details).toEqual({ maxBytes: 10, bytesRead: 50 });
    });

    it("merges the caller's extra details into a breach", async () => {
      const { response } = streamed([bytes(50)]);
      const err = await rejection(
        readBodyWithin(response, 10, SUBJECT, null, { details: { queuedRequestId: "q-1" } }),
      );
      expect(err.details).toEqual({ queuedRequestId: "q-1", maxBytes: 10, bytesRead: 50 });
    });

    it("carries the Retry-After the response sent", async () => {
      const { response } = streamed([bytes(50)], { headers: { "Retry-After": "3" } });
      const err = await rejection(readBodyWithin(response, 10, SUBJECT, null));
      expect(err.retryAfter).toBe(3);
    });

    it("compares a gzip-encoded body's bytes, not its Content-Length", async () => {
      // `fetch` hands over the decoded bytes, so a wire length past the cap
      // says nothing about what the cap governs.
      const { response } = streamed([bytes(5)], {
        headers: { "Content-Encoding": "gzip", "Content-Length": "5000" },
      });
      const out = await readBodyWithin(response, 100, SUBJECT, null);
      expect(out.byteLength).toBe(5);
    });

    it.each(["GZIP, br", "x-gzip", "deflate", "zstd"])(
      "ignores Content-Length under Content-Encoding: %s",
      async (coding) => {
        const { response } = streamed([bytes(5)], {
          headers: { "Content-Encoding": coding, "Content-Length": "5000" },
        });
        const out = await readBodyWithin(response, 100, SUBJECT, null);
        expect(out.byteLength).toBe(5);
      },
    );

    it.each(["identity", "gzip, mystery", "gzip,", "   "])(
      "trusts Content-Length under Content-Encoding: %j, which fetch does not decode",
      async (coding) => {
        const { response } = streamed([bytes(5)], {
          headers: { "Content-Encoding": coding, "Content-Length": "5000" },
        });
        const err = await rejection(readBodyWithin(response, 100, SUBJECT, null));
        expect(err.details).toEqual({ maxBytes: 100, contentLength: 5000 });
      },
    );

    it.each([
      ["a repeated header", "5, 5"],
      ["a non-number", "lots"],
      ["a negative number", "-4"],
      ["a decimal", "4.5"],
    ])("does not act on %s as a Content-Length", async (_label, raw) => {
      const { response } = streamed([bytes(5)], { headers: { "Content-Length": raw } });
      // Whatever the header says is not a length to refuse over; the read counts.
      const out = await readBodyWithin(response, 100, SUBJECT, null);
      expect(out.byteLength).toBe(5);
    });

    it("acts on a Content-Length with surrounding whitespace", async () => {
      const { response } = streamed([bytes(5)], { headers: { "Content-Length": " 5000 " } });
      const err = await rejection(readBodyWithin(response, 100, SUBJECT, null));
      expect(err.details).toEqual({ maxBytes: 100, contentLength: 5000 });
    });

    it("propagates a failure of the stream and cancels it", async () => {
      let cancelled = false;
      let sent = false;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(bytes(3));
            } else {
              controller.error(new Error("socket reset"));
            }
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      const response = new Response(stream, { status: 200 });
      await expect(readBodyWithin(response, 100, SUBJECT, null)).rejects.toThrow("socket reset");
      // The stream errored itself, so there is nothing left to cancel; the
      // read must simply not hang or swallow the failure.
      expect(cancelled).toBe(false);
    });
  });

  describe("an error body", () => {
    it("is read in full while it fits under the error floor, whatever the cap", async () => {
      const { response } = streamed([bytes(500 * KIB)], { status: 500 });
      const out = await readBodyWithin(response, 10, SUBJECT, null);
      expect(out.byteLength).toBe(500 * KIB);
    });

    it("is truncated at the floor rather than refused, and the stream is cancelled", async () => {
      const { response, state } = streamed([bytes(700 * KIB, 1), bytes(700 * KIB, 2)], {
        status: 500,
      });
      const out = await readBodyWithin(response, 10, SUBJECT, null);
      expect(out.byteLength).toBe(MIB);
      expect(out[0]).toBe(1);
      expect(out[700 * KIB - 1]).toBe(1);
      expect(out[700 * KIB]).toBe(2);
      expect(out[MIB - 1]).toBe(2);
      expect(state.cancelled).toBe(true);
    });

    it("is truncated at a cap larger than the floor", async () => {
      const cap = 2 * MIB;
      const { response } = streamed([bytes(cap + 10)], { status: 502 });
      const out = await readBodyWithin(response, cap, SUBJECT, null);
      expect(out.byteLength).toBe(cap);
    });

    it("stops without copying when the body ends exactly at the limit and more arrives", async () => {
      const { response, state } = streamed([bytes(MIB, 1), bytes(10, 2)], { status: 500 });
      const out = await readBodyWithin(response, 10, SUBJECT, null);
      expect(out.byteLength).toBe(MIB);
      expect(out[MIB - 1]).toBe(1);
      expect(state.cancelled).toBe(true);
    });

    it("ignores a bogus Content-Length rather than allocating for it", async () => {
      const { response } = streamed([bytes(5)], {
        status: 500,
        headers: { "Content-Length": String(60 * MIB) },
      });
      const out = await readBodyWithin(response, 64 * MIB, SUBJECT, null);
      expect(out.byteLength).toBe(5);
    });

    it("is not refused for a Content-Length past the cap", async () => {
      const { response } = streamed([bytes(5)], {
        status: 500,
        headers: { "Content-Length": "5000" },
      });
      const out = await readBodyWithin(response, 100, SUBJECT, null);
      expect(out.byteLength).toBe(5);
    });
  });

  describe("when an allocation fails", () => {
    /** Make `new Uint8Array(n)` throw a RangeError once `n` reaches `threshold`. */
    function failAllocationsFrom(threshold: number): void {
      const Native = Uint8Array;
      class Limited extends Native {
        constructor(...args: ConstructorParameters<typeof Native>) {
          const [first] = args;
          if (typeof first === "number" && first >= threshold) {
            throw new RangeError(`Array buffer allocation failed for ${String(first)}`);
          }
          super(...args);
        }
      }
      vi.stubGlobal("Uint8Array", Limited);
    }

    it("raises the cap error for the initial buffer, and cancels the stream", async () => {
      const { response, state } = streamed([bytes(10)]);
      failAllocationsFrom(1);
      const err = await rejection(readBodyWithin(response, 1000, SUBJECT, "key-3"));
      expect(err.code).toBe("response_too_large");
      expect(err.details).toEqual({ maxBytes: 1000, bytesRead: 0, allocationFailedAt: 1000 });
      expect(err.message).toContain(
        "could not be buffered: allocating 1000 bytes failed 0 bytes in",
      );
      expect(err.message).toContain("lower maxBytes, or ask this model for a smaller result");
      expect(err.cause).toBeInstanceOf(RangeError);
      expect(err.idempotencyKey).toBe("key-3");
      expect(isTooLarge(err)).toBe(true);
      expect(state.cancelled).toBe(true);
    });

    it("raises the cap error when the buffer has to grow, reporting the bytes held", async () => {
      // The pre-size is MIB at most; the second chunk forces a doubling.
      const { response, state } = streamed([bytes(64 * KIB, 1), bytes(64 * KIB, 2)]);
      failAllocationsFrom(128 * KIB);
      const err = await rejection(readBodyWithin(response, 10 * MIB, SUBJECT, null));
      expect(err.code).toBe("response_too_large");
      expect(err.details).toEqual({
        maxBytes: 10 * MIB,
        bytesRead: 64 * KIB,
        allocationFailedAt: 128 * KIB,
      });
      expect(state.cancelled).toBe(true);
    });

    it("reports the applied limit, not the caller's cap, for an error body", async () => {
      const { response } = streamed([bytes(10)], { status: 500 });
      failAllocationsFrom(1);
      const err = await rejection(readBodyWithin(response, 10, SUBJECT, null));
      expect(err.details).toMatchObject({ maxBytes: MIB, allocationFailedAt: 64 * KIB });
    });
  });
});

describe("models.run: a respond-async handoff whose handle cannot be followed", () => {
  const RUN_PATH = "/v2/models/bfl/flux-2-pro";
  const QUEUED_ID = "0b6f3c1e-2a4d-4e8f-9c1b-7d5e3f2a1b0c";
  const HANDOFF_HEADERS = { "Preference-Applied": "respond-async" };

  async function runWithHandoffBody(body: unknown): Promise<ComfyError> {
    let caught: ComfyError | undefined;
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = (request: RecordedRequest) =>
        request.method === "POST" && request.path === RUN_PATH
          ? { status: 202, body, headers: HANDOFF_HEADERS }
          : null;
      caught = (await comfy.models
        .run("bfl/flux-2-pro", {}, { respondAsync: true, idempotencyKey: "key-h" })
        .catch((e: unknown) => e)) as ComfyError;
      // Nothing but the handoff POST was sent: there was no id to follow.
      expect(server.state.requests).toHaveLength(1);
    });
    expect(caught).toBeInstanceOf(ComfyError);
    return caught as ComfyError;
  }

  it("rejects a handle body that is not JSON, carrying the key to replay it", async () => {
    const err = await runWithHandoffBody("this is not json");
    expect(err.code).toBe("unexpected_response");
    expect(err.httpStatus).toBe(202);
    expect(err.idempotencyKey).toBe("key-h");
    expect(err.message).toContain("its body named no request_id");
  });

  it.each([
    ["a JSON array", [QUEUED_ID]],
    ["an empty request_id", { request_id: "" }],
    ["a non-string request_id", { request_id: 12 }],
  ])("rejects a handle body that is %s", async (_label, body) => {
    const err = await runWithHandoffBody(body);
    expect(err.code).toBe("unexpected_response");
    expect(err.message).toContain("its body named no request_id");
  });

  it.each([
    ["one with a path separator", "a/b"],
    ["a dot segment", ".."],
  ])("rejects a request_id that cannot address a route: %s", async (_label, requestId) => {
    const err = await runWithHandoffBody({ request_id: requestId });
    expect(err.code).toBe("unexpected_response");
    expect(err.httpStatus).toBe(202);
    expect(err.idempotencyKey).toBe("key-h");
    expect(err.message).toContain("it named a request_id that cannot address a route");
  });
});

describe("models.run: a transport failure after the handoff", () => {
  const RUN_PATH = "/v2/models/bfl/flux-2-pro";
  const QUEUED_ID = "0b6f3c1e-2a4d-4e8f-9c1b-7d5e3f2a1b0c";

  it("travels on as the transport error, carrying the queued request id", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.respond = (request: RecordedRequest) => {
        if (request.method === "POST" && request.path === RUN_PATH) {
          // From here on every request dies without an answer.
          server.state.resetTimes = 1_000;
          return {
            status: 202,
            body: { request_id: QUEUED_ID, status: "IN_QUEUE" },
            headers: { "Preference-Applied": "respond-async" },
          };
        }
        return null;
      };

      const err = (await comfy.models
        .run("bfl/flux-2-pro", {}, { respondAsync: true, retry: { budgetMs: 0 } })
        .catch((e: unknown) => e)) as Error & { details?: Record<string, unknown> };

      expect(err).toBeInstanceOf(Error);
      expect(err.details).toMatchObject({ queuedRequestId: QUEUED_ID });
      // The handoff POST and the one status read that failed; nothing else.
      expect(server.state.requests.map((r) => r.method)).toEqual(["POST", "GET"]);
    });
  });
});

describe("models.list: starting from a cursor", () => {
  function entry(id: string): Record<string, unknown> {
    const [provider, model] = id.split("/");
    return { id, provider, model, billing: { charges_on_policy_rejection: "unknown" } };
  }

  async function collect(iterable: AsyncIterable<{ id: string }>): Promise<string[]> {
    const ids: string[] = [];
    for await (const model of iterable) ids.push(model.id);
    return ids;
  }

  it("resumes the walk from the given cursor", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.catalogPages = [
        { cursor: null, data: [entry("bfl/flux-1")], has_more: false },
        { cursor: "c1", data: [entry("bfl/flux-2")], has_more: false },
      ];
      expect(await collect(comfy.models.list({ cursor: "c1" }))).toEqual(["bfl/flux-2"]);
      expect(server.state.catalogCursors).toEqual(["c1"]);
    });
  });

  it("walks from the start when the cursor is an empty string", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.catalogPages = [{ cursor: null, data: [entry("bfl/flux-1")], has_more: false }];
      expect(await collect(comfy.models.list({ cursor: "" }))).toEqual(["bfl/flux-1"]);
      expect(server.state.catalogCursors).toEqual([null]);
    });
  });

  it("refuses a next_cursor equal to the cursor the walk started with", async () => {
    await withRouterStub(async (server) => {
      useStub(server);
      server.state.catalogPages = [
        { cursor: "c1", data: [entry("bfl/flux-2")], has_more: true, next_cursor: "c1" },
      ];
      const seen: string[] = [];
      const err = (await (async () => {
        for await (const model of comfy.models.list({ cursor: "c1" })) seen.push(model.id);
      })().catch((e: unknown) => e)) as ComfyError;
      expect(err).toBeInstanceOf(ComfyError);
      expect(err.code).toBe("unexpected_response");
      expect(err.message).toContain("already followed");
      expect(seen).toEqual(["bfl/flux-2"]);
      expect(server.state.requestCount).toBe(1);
    });
  });
});
