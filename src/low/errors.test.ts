import { describe, expect, it } from "vitest";

import {
  ApiError,
  BlobNotFound,
  Forbidden,
  HashMismatch,
  IdempotencyKeyReuse,
  InsufficientCredits,
  InvalidWorkflow,
  MissingAsset,
  NotFound,
  QueueFull,
  RateLimited,
  Unauthorized,
  WorkflowFormatUi,
  errorFromEnvelope,
  sseErrorFromFrame,
} from "./errors.js";

describe("errorFromEnvelope", () => {
  const cases: Array<[string, number, new (...args: never[]) => Error]> = [
    ["invalid_workflow", 422, InvalidWorkflow],
    ["workflow_format_ui", 422, WorkflowFormatUi],
    ["missing_asset", 422, MissingAsset],
    ["hash_mismatch", 409, HashMismatch],
    ["blob_not_found", 404, BlobNotFound],
    ["idempotency_key_reuse", 422, IdempotencyKeyReuse],
    ["queue_full", 429, QueueFull],
    ["rate_limited", 429, RateLimited],
    ["insufficient_credits", 402, InsufficientCredits],
    ["not_found", 404, NotFound],
    ["job_not_found", 404, NotFound],
    ["asset_not_found", 404, NotFound],
    ["unauthorized", 401, Unauthorized],
    ["forbidden", 403, Forbidden],
  ];

  it.each(cases)("maps code %s to %s", (code, status, expectedClass) => {
    const err = errorFromEnvelope(status, { error: { code, message: "boom" } });
    expect(err).toBeInstanceOf(expectedClass);
    expect(err.code).toBe(code);
    expect(err.httpStatus).toBe(status);
    expect(err.message).toBe("boom");
  });

  it("falls back to a status-derived code when the body is missing", () => {
    const err = errorFromEnvelope(401, null);
    expect(err).toBeInstanceOf(Unauthorized);
    expect(err.message).toBe("HTTP 401");
  });

  it("carries retryAfter through", () => {
    const err = errorFromEnvelope(
      429,
      { error: { code: "queue_full", message: "full" } },
      { retryAfter: 3 },
    );
    expect(err.retryAfter).toBe(3);
  });

  it("carries retryAfter onto RateLimited", () => {
    const err = errorFromEnvelope(
      429,
      { error: { code: "rate_limited", message: "slow down" } },
      { retryAfter: 7 },
    );
    expect(err).toBeInstanceOf(RateLimited);
    expect(err.retryAfter).toBe(7);
  });

  it("falls back to a bare ApiError for an unmapped code", () => {
    const err = errorFromEnvelope(500, { error: { code: "weird_new_code", message: "?" } });
    expect(err.constructor.name).toBe("ApiError");
  });

  // echo's HTTPError body: what a request-decoder 400 or a BodyLimit 413
  // writes instead of an ErrorEnvelope.
  it("keeps the message of a bare {message} body", () => {
    const decoder =
      "Unmarshal type error: expected=map[string]interface {}, got=string, field=workflow, offset=12";
    const err = errorFromEnvelope(400, { message: decoder });
    expect(err).toBeInstanceOf(ApiError);
    expect(err.constructor.name).toBe("ApiError");
    expect(err.code).toBe("error");
    expect(err.httpStatus).toBe(400);
    expect(err.message).toBe(decoder);
    expect(err.details).toBeNull();
  });

  it("keeps the message of a bare {message} 413", () => {
    const err = errorFromEnvelope(413, { message: "Request Entity Too Large" });
    expect(err.message).toBe("Request Entity Too Large");
    expect(err.code).toBe("error");
  });

  it("prefers the envelope's message over a top-level one", () => {
    const err = errorFromEnvelope(400, {
      error: { code: "invalid_request", message: "metadata is not an object" },
      message: "ignored",
    });
    expect(err.code).toBe("invalid_request");
    expect(err.message).toBe("metadata is not an object");
  });

  it.each([42, "", { x: 1 }])("ignores an envelope message of %j", (message) => {
    const err = errorFromEnvelope(422, { error: { code: "invalid_workflow", message } } as never);
    expect(err.code).toBe("invalid_workflow");
    expect(err.message).toBe("HTTP 422");
  });

  it("falls back to a top-level message when the envelope's is empty", () => {
    const err = errorFromEnvelope(400, { error: { code: "x", message: "" }, message: "diag" });
    expect(err.message).toBe("diag");
  });

  it.each([42, "", { x: 1 }])("ignores a top-level message of %j", (message) => {
    const err = errorFromEnvelope(400, { message } as never);
    expect(err.code).toBe("error");
    expect(err.message).toBe("HTTP 400");
    expect(err.details).toBeNull();
  });
});

describe("sseErrorFromFrame", () => {
  it.each([
    ["credential_expired", 401, Unauthorized],
    ["forbidden", 403, Forbidden],
    ["job_not_found", 404, NotFound],
    ["unauthorized", 401, Unauthorized],
    ["not_found", 404, NotFound],
  ] as const)("maps %s to its typed error at status %i", (code, status, cls) => {
    const err = sseErrorFromFrame({ error: { code, message: "x" } });
    expect(err).toBeInstanceOf(cls);
    expect(err.httpStatus).toBe(status);
    expect(err.code).toBe(code);
    expect(err.message).toBe("x");
  });

  it("falls back to a bare ApiError with httpStatus 0 for an unknown code", () => {
    const err = sseErrorFromFrame({ error: { code: "stream_gone", message: "x" } });
    expect(err.constructor).toBe(ApiError);
    expect(err.httpStatus).toBe(0);
    expect(err.code).toBe("stream_gone");
  });

  it("still yields an ApiError for a frame that is not an envelope, keeping its payload", () => {
    const err = sseErrorFromFrame({ raw: "not json" });
    expect(err.constructor).toBe(ApiError);
    expect(err.httpStatus).toBe(0);
    expect(err.code).toBe("error");
    expect(err.message).toBe("not json");
  });

  it("names the frame, not a nonexistent HTTP 0, when the envelope has no message", () => {
    const err = sseErrorFromFrame({ error: { code: "forbidden" } });
    expect(err).toBeInstanceOf(Forbidden);
    expect(err.message).not.toContain("HTTP 0");
    expect(err.message).toContain("forbidden");
  });

  it.each([
    ["a string `error`", { error: "gateway timeout" }, "gateway timeout"],
    ["a non-object JSON string", { value: "credential expired" }, "credential expired"],
    ["a non-object JSON number", { value: 42 }, "42"],
    ["an object with no envelope", { reason: "gone" }, '{"reason":"gone"}'],
  ])("keeps the server's reason from %s", (_label, data, message) => {
    const err = sseErrorFromFrame(data);
    expect(err.constructor).toBe(ApiError);
    expect(err.code).toBe("error");
    expect(err.message).toBe(message);
  });

  it("keeps object details and drops ill-typed ones instead of trusting the envelope", () => {
    const kept = sseErrorFromFrame({
      error: { code: "forbidden", message: "x", details: { a: 1 } },
    });
    expect(kept.details).toEqual({ a: 1 });
    for (const details of [["a"], "nope", 7]) {
      const err = sseErrorFromFrame({ error: { code: "forbidden", message: "x", details } });
      expect(err.details).toBeNull();
    }
  });

  it("does not read an array `error` as an envelope", () => {
    const err = sseErrorFromFrame({ error: ["gone"] });
    expect(err.constructor).toBe(ApiError);
    expect(err.code).toBe("error");
    expect(err.message).toBe('{"error":["gone"]}');
  });

  it("names the frame when its payload is empty", () => {
    const err = sseErrorFromFrame({ raw: "" });
    expect(err.message).toBe("event stream ended with an `error` frame (error)");
  });

  it("flattens line breaks and bounds the length of a server-stated reason", () => {
    const err = sseErrorFromFrame({ raw: `forged\r\nline ${"x".repeat(10_000)}` });
    expect(err.message).not.toMatch(/[\r\n]/);
    expect(err.message.startsWith("forged line x")).toBe(true);
    expect(err.message.length).toBe(501);
  });

  it("flattens and bounds the fallback when it names a server-stated code", () => {
    const code = `forged\nline${"x".repeat(1_000)}`;
    const err = sseErrorFromFrame({ error: { code } });
    expect(err.code).toBe(code);
    expect(err.message).not.toMatch(/[\r\n]/);
    expect(err.message.startsWith("event stream ended with an `error` frame (forged line")).toBe(
      true,
    );
    expect(err.message.length).toBe(501);
  });

  it.each(["constructor", "toString", "valueOf", "__proto__"])(
    "does not resolve the code %s through Object.prototype",
    (code) => {
      const err = sseErrorFromFrame({ error: { code, message: "x" } });
      expect(err.constructor).toBe(ApiError);
      expect(err.httpStatus).toBe(0);
      expect(err.code).toBe(code);
    },
  );
});

describe("ApiError construction", () => {
  it("defaults code to the class's static code and nullable fields to null", () => {
    const err = new InvalidWorkflow("bad", { httpStatus: 422 });
    expect(err.code).toBe("invalid_workflow");
    expect(err.name).toBe("InvalidWorkflow");
    expect(err.httpStatus).toBe(422);
    expect(err.details).toBeNull();
    expect(err.retryAfter).toBeNull();
    expect(err).toBeInstanceOf(Error);
  });

  it("uses the generic `error` code on a bare ApiError", () => {
    const err = new ApiError("x", { httpStatus: 500 });
    expect(ApiError.code).toBe("error");
    expect(err.code).toBe("error");
    expect(err.name).toBe("ApiError");
  });

  it("prefers an explicit code and keeps details and retryAfter", () => {
    const err = new ApiError("x", {
      code: "custom",
      httpStatus: 503,
      details: { a: 1 },
      retryAfter: 0,
    });
    expect(err.code).toBe("custom");
    expect(err.details).toEqual({ a: 1 });
    expect(err.retryAfter).toBe(0);
  });

  it("normalises explicit null details and retryAfter to null", () => {
    const err = new Forbidden("x", { httpStatus: 403, details: null, retryAfter: null });
    expect(err.details).toBeNull();
    expect(err.retryAfter).toBeNull();
  });
});

describe("errorFromEnvelope status and body fallbacks", () => {
  it.each([
    [401, Unauthorized, "unauthorized"],
    [402, InsufficientCredits, "insufficient_credits"],
    [403, Forbidden, "forbidden"],
    [404, NotFound, "not_found"],
    [409, HashMismatch, "hash_mismatch"],
    [422, InvalidWorkflow, "invalid_workflow"],
    [429, QueueFull, "queue_full"],
  ] as const)("derives the code for a bare %i", (status, cls, code) => {
    for (const body of [undefined, null, {}, { error: {} }]) {
      const err = errorFromEnvelope(status, body);
      expect(err).toBeInstanceOf(cls);
      expect(err.code).toBe(code);
      expect(err.message).toBe(`HTTP ${status}`);
    }
  });

  it("uses the generic code for a status with no mapping", () => {
    const err = errorFromEnvelope(500, undefined);
    expect(err.constructor).toBe(ApiError);
    expect(err.code).toBe("error");
    expect(err.message).toBe("HTTP 500");
    expect(err.retryAfter).toBeNull();
  });

  it("falls back to the status-derived code when the envelope code is empty", () => {
    const err = errorFromEnvelope(404, { error: { code: "", message: "gone" } });
    expect(err).toBeInstanceOf(NotFound);
    expect(err.code).toBe("not_found");
    expect(err.message).toBe("gone");
  });

  it.each(["nope", 7, true, ["a"]])("ignores a non-envelope `error` of %j", (error) => {
    const err = errorFromEnvelope(401, { error } as never);
    expect(err).toBeInstanceOf(Unauthorized);
    expect(err.message).toBe("HTTP 401");
    expect(err.details).toBeNull();
  });

  it.each(["a string body", 12])("ignores a non-object body of %j", (body) => {
    const err = errorFromEnvelope(403, body as never);
    expect(err).toBeInstanceOf(Forbidden);
    expect(err.message).toBe("HTTP 403");
  });

  it("keeps object details and drops ill-typed ones", () => {
    const kept = errorFromEnvelope(422, {
      error: { code: "invalid_workflow", message: "m", details: { node: "3" } },
    });
    expect(kept.details).toEqual({ node: "3" });
    for (const details of [null, "nope", 7]) {
      const err = errorFromEnvelope(422, {
        error: { code: "invalid_workflow", message: "m", details },
      } as never);
      expect(err.details).toBeNull();
    }
  });

  it("defaults retryAfter to null when options carry none", () => {
    expect(errorFromEnvelope(429, null).retryAfter).toBeNull();
    expect(errorFromEnvelope(429, null, { retryAfter: null }).retryAfter).toBeNull();
    expect(errorFromEnvelope(429, null, {}).retryAfter).toBeNull();
    expect(errorFromEnvelope(429, null, { retryAfter: 0 }).retryAfter).toBe(0);
  });

  it("maps credential_expired to Unauthorized while keeping the wire code", () => {
    const err = errorFromEnvelope(401, { error: { code: "credential_expired", message: "m" } });
    expect(err).toBeInstanceOf(Unauthorized);
    expect(err.code).toBe("credential_expired");
  });
});

describe("sseErrorFromFrame payload fallbacks", () => {
  it("treats an empty code as the generic code", () => {
    const err = sseErrorFromFrame({ error: { code: "", message: "x" } });
    expect(err.constructor).toBe(ApiError);
    expect(err.code).toBe("error");
    expect(err.httpStatus).toBe(0);
    expect(err.message).toBe("x");
  });

  it("treats a non-string code as the generic code", () => {
    const err = sseErrorFromFrame({ error: { code: 5, message: "x" } });
    expect(err.code).toBe("error");
    expect(err.httpStatus).toBe(0);
  });

  it("maps asset_not_found to NotFound at status 404", () => {
    const err = sseErrorFromFrame({ error: { code: "asset_not_found", message: "x" } });
    expect(err).toBeInstanceOf(NotFound);
    expect(err.httpStatus).toBe(404);
  });

  it("names the frame when the envelope message is empty or not a string", () => {
    for (const message of ["", 3, null]) {
      const err = sseErrorFromFrame({ error: { code: "forbidden", message } });
      expect(err).toBeInstanceOf(Forbidden);
      expect(err.message).toBe("event stream ended with an `error` frame (forbidden)");
    }
  });

  it("prefers the envelope message over the raw payload", () => {
    const err = sseErrorFromFrame({ error: { code: "forbidden", message: "m" }, raw: "r" });
    expect(err.message).toBe("m");
  });

  it("prefers `raw` over `value` when both are present", () => {
    const err = sseErrorFromFrame({ raw: "from raw", value: "from value" });
    expect(err.message).toBe("from raw");
  });

  it.each([
    ["a null value", { value: null }, "null"],
    ["an array value", { value: [1, 2] }, "[1,2]"],
    ["an empty object value", { value: {} }, "event stream ended with an `error` frame (error)"],
    ["an undefined value", { value: undefined }, "event stream ended with an `error` frame (error)"],
    ["an empty frame", {}, "event stream ended with an `error` frame (error)"],
    ["a boolean value", { value: false }, "false"],
  ])("serialises the payload for %s", (_label, data, message) => {
    const err = sseErrorFromFrame(data);
    expect(err.constructor).toBe(ApiError);
    expect(err.code).toBe("error");
    expect(err.message).toBe(message);
  });

  it("keeps a truncation-length message intact and bounds one char longer", () => {
    const exact = sseErrorFromFrame({ raw: "y".repeat(500) });
    expect(exact.message).toBe("y".repeat(500));
    const over = sseErrorFromFrame({ raw: "y".repeat(501) });
    expect(over.message).toBe(`${"y".repeat(500)}…`);
  });

  it("drops details when the envelope has none", () => {
    const err = sseErrorFromFrame({ error: { code: "forbidden", message: "x" } });
    expect(err.details).toBeNull();
    expect(err.retryAfter).toBeNull();
  });
});

describe("errorFromEnvelope prototype keys", () => {
  it.each(["constructor", "toString", "valueOf", "hasOwnProperty"])(
    "maps the server code %s to a bare ApiError",
    (code) => {
      const err = errorFromEnvelope(400, { error: { code, message: "x" } });
      expect(err.constructor).toBe(ApiError);
      expect(err.code).toBe(code);
    },
  );
});
