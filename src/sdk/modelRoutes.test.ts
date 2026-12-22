/** The sans-IO helpers in `modelRoutes.ts`: model/request id parsing, route
 * filling, and `routerRunQuery` — the alt-provider query string for a model run,
 * present only when set, in a fixed order, `strict_mode` as `true`/`false`. */
import { describe, expect, it } from "vitest";

import {
  MAX_REQUEST_ID_LENGTH,
  fillRoute,
  parseModelId,
  parseRequestId,
  routerRunQuery,
} from "./modelRoutes.js";

describe("parseModelId", () => {
  it("splits a canonical id into provider and model", () => {
    expect(parseModelId("bfl/flux-pro")).toEqual({ provider: "bfl", model: "flux-pro" });
  });

  it("leaves characters other than the separator for the server to judge", () => {
    expect(parseModelId("a b/c%d")).toEqual({ provider: "a b", model: "c%d" });
  });

  it("rejects a non-string, naming the method and the received type", () => {
    expect(() => parseModelId(42 as unknown as string)).toThrow(
      new TypeError(
        'models.run(model): expected a canonical "{provider}/{model}" model ID, got number',
      ),
    );
    expect(() => parseModelId(undefined as unknown as string, "submit")).toThrow(
      /models\.submit\(model\).*got undefined/,
    );
  });

  it.each(["", "flux", "/flux", "bfl/", "/"])("rejects %j as not two non-empty segments", (id) => {
    expect(() => parseModelId(id)).toThrow(TypeError);
    expect(() => parseModelId(id)).toThrow(JSON.stringify(id));
    expect(() => parseModelId(id)).not.toThrow(/variant/);
  });

  it("rejects a third, variant segment with an explanatory note", () => {
    expect(() => parseModelId("bfl/flux/dev")).toThrow(TypeError);
    expect(() => parseModelId("bfl/flux/dev")).toThrow(/third, variant segment is not addressable/);
  });

  it.each(["./model", "../model", "provider/.", "provider/.."])(
    "rejects the dot segment in %j",
    (id) => {
      expect(() => parseModelId(id)).toThrow(TypeError);
      expect(() => parseModelId(id)).toThrow(/"\." or "\.\." segment cannot name a model/);
    },
  );

  it("uses the caller's method name in the message", () => {
    expect(() => parseModelId("nope", "handle")).toThrow(/^models\.handle\(model\)/);
  });

  it("accepts a segment that merely contains dots", () => {
    expect(parseModelId("a.b/..c")).toEqual({ provider: "a.b", model: "..c" });
  });
});

describe("parseRequestId", () => {
  it("returns a valid id unchanged", () => {
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    expect(parseRequestId(uuid)).toBe(uuid);
    expect(parseRequestId("with space")).toBe("with space");
    expect(parseRequestId("...")).toBe("...");
  });

  it("accepts an id of exactly the maximum length and rejects one longer", () => {
    const atLimit = "a".repeat(MAX_REQUEST_ID_LENGTH);
    expect(MAX_REQUEST_ID_LENGTH).toBe(256);
    expect(parseRequestId(atLimit)).toBe(atLimit);
    expect(() => parseRequestId(atLimit + "a")).toThrow(
      "models.handle(model, requestId): requestId must be at most 256 characters; got 257",
    );
  });

  it("rejects a non-string", () => {
    expect(() => parseRequestId(7 as unknown as string)).toThrow(
      new TypeError("models.handle(model, requestId): requestId must be a string, got number"),
    );
  });

  it("rejects an empty id", () => {
    expect(() => parseRequestId("")).toThrow(
      new TypeError("models.handle(model, requestId): requestId must not be empty"),
    );
  });

  it("rejects an id containing a slash", () => {
    expect(() => parseRequestId("a/b")).toThrow(TypeError);
    expect(() => parseRequestId("a/b")).toThrow(/must be a single path segment.*"a\/b"/);
  });

  it.each([".", ".."])("rejects the dot segment %j", (id) => {
    expect(() => parseRequestId(id)).toThrow(TypeError);
    expect(() => parseRequestId(id)).toThrow(/must not be "\." or "\.\."/);
  });

  it.each([
    ["newline", "abc\ndef"],
    ["NUL", "abc\u0000"],
    ["tab", "a\tb"],
    ["DEL", "a\u007fb"],
    ["no-break space", "a\u00a0b"],
    ["line separator", "a\u2028b"],
    ["zero-width space", "a\u200bb"],
  ])("rejects an id with a %s", (_label, id) => {
    expect(() => parseRequestId(id)).toThrow(TypeError);
    expect(() => parseRequestId(id)).toThrow(/must not contain control characters/);
  });

  it("labels messages with the caller-supplied `where`", () => {
    expect(() => parseRequestId("", "submit response: request_id")).toThrow(
      "submit response: request_id must not be empty",
    );
    expect(() => parseRequestId("a/b", "submit response: request_id")).toThrow(
      /^submit response: request_id must be a single path segment/,
    );
  });
});

describe("fillRoute", () => {
  it("substitutes each placeholder with its value", () => {
    expect(fillRoute("/v2/models/{provider}/{model}", { provider: "bfl", model: "flux-pro" })).toBe(
      "/v2/models/bfl/flux-pro",
    );
  });

  it("returns a template with no placeholders unchanged", () => {
    expect(fillRoute("/v2/models", {})).toBe("/v2/models");
  });

  it("percent-encodes values per segment so a slash cannot add a path segment", () => {
    expect(fillRoute("/m/{model}", { model: "a/b c?d" })).toBe("/m/a%2Fb%20c%3Fd");
  });

  it("substitutes a placeholder that appears more than once", () => {
    expect(fillRoute("/{id}/x/{id}", { id: "7" })).toBe("/7/x/7");
  });

  it("ignores extra values that the template does not name", () => {
    expect(fillRoute("/m/{model}", { model: "a", unused: "b" })).toBe("/m/a");
  });

  it("throws, naming the template and placeholder, when a value is missing", () => {
    expect(() => fillRoute("/m/{provider}/{model}", { provider: "p" })).toThrow(
      new Error('route template "/m/{provider}/{model}" has no value for {model}'),
    );
  });

  it("throws for a non-string value rather than pasting it into the path", () => {
    expect(() => fillRoute("/m/{n}", { n: 5 as unknown as string })).toThrow(/no value for \{n\}/);
  });

  it("composes with parseModelId and parseRequestId into a request route", () => {
    const { provider, model } = parseModelId("bfl/flux-pro");
    const requestId = parseRequestId("req 1");
    expect(
      fillRoute("/v2/models/{provider}/{model}/requests/{request_id}", {
        provider,
        model,
        request_id: requestId,
      }),
    ).toBe("/v2/models/bfl/flux-pro/requests/req%201");
  });
});

describe("routerRunQuery", () => {
  it("is empty when the caller named no control, so the request is unchanged", () => {
    // The whole point: a run that sets none of the three appends no query at
    // all, and is byte-for-byte the request this route has always made.
    expect(routerRunQuery({})).toBe("");
    expect(routerRunQuery({ modelProvider: undefined })).toBe("");
    expect(
      routerRunQuery({
        modelProvider: undefined,
        strictMode: undefined,
        fallbackProvider: undefined,
      }),
    ).toBe("");
  });

  it("emits each control only when it is set", () => {
    expect(routerRunQuery({ modelProvider: "fal" })).toBe("model_provider=fal");
    expect(routerRunQuery({ fallbackProvider: "false" })).toBe("fallback_provider=false");
  });

  it("renders strict_mode as the spec's true/false, including the default-shaped false", () => {
    // `false` is emitted when the caller passes it — that is the caller asking
    // for the default explicitly, which is still a value they set — and it
    // renders as `false`, not `0` or the omitted case.
    expect(routerRunQuery({ strictMode: true })).toBe("strict_mode=true");
    expect(routerRunQuery({ strictMode: false })).toBe("strict_mode=false");
  });

  it("orders the three model_provider, strict_mode, fallback_provider", () => {
    expect(
      routerRunQuery({ modelProvider: "fal", strictMode: false, fallbackProvider: "false" }),
    ).toBe("model_provider=fal&strict_mode=false&fallback_provider=false");
    // Insertion order is fixed regardless of the object's own key order.
    expect(
      routerRunQuery({ fallbackProvider: "false", strictMode: true, modelProvider: "replicate" }),
    ).toBe("model_provider=replicate&strict_mode=true&fallback_provider=false");
  });

  it("percent-encodes a provider value rather than letting it break the query", () => {
    expect(routerRunQuery({ modelProvider: "a b&c" })).toBe("model_provider=a+b%26c");
  });

  it("renders a boolean fallbackProvider as the spec spelling, not JS's", () => {
    // The spec reads this parameter as "omitted, or ANY value other than
    // `false`, turns fallback on". A boolean is the only spelling a caller
    // cannot get wrong, so it must render as the exact literal the server
    // looks for — `String(false)` happens to be right here, but pinning it
    // stops a future refactor reaching for something that isn't.
    expect(routerRunQuery({ fallbackProvider: false })).toBe("fallback_provider=false");
    expect(routerRunQuery({ fallbackProvider: true })).toBe("fallback_provider=true");
    // A string still passes through verbatim: "false" keeps working, and a
    // future non-boolean vocabulary needs no change here.
    expect(routerRunQuery({ fallbackProvider: "false" })).toBe("fallback_provider=false");
  });

  it("does not let a truthy string invert strict_mode", () => {
    // The regression this guards: `strictMode ? "true" : "false"` maps the
    // STRING "false" — which is truthy in JS, and is the exact spelling the
    // sibling fallbackProvider option asks for — to `strict_mode=true`,
    // inverting the one flag that decides whether the body is translated or
    // passed through raw. Typed `boolean`, but this SDK is consumed from plain
    // JS and from config files, where that value arrives as a string.
    expect(routerRunQuery({ strictMode: "false" as unknown as boolean })).toBe("strict_mode=false");
    expect(routerRunQuery({ strictMode: "true" as unknown as boolean })).toBe("strict_mode=false");
    expect(routerRunQuery({ strictMode: 1 as unknown as boolean })).toBe("strict_mode=false");
  });
});
