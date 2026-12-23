import { afterEach, describe, expect, it, vi } from "vitest";

import type { RawEvent } from "../low/index.js";
import { eventFromRaw, progressFrom } from "./events.js";
import type { Output } from "./outputs.js";

describe("eventFromRaw", () => {
  const bindOutput = (data: Record<string, unknown>) => ({ __raw: data }) as unknown as Output;

  it("lifts a progress frame", () => {
    const raw: RawEvent = {
      event: "progress",
      data: {
        value: 0.5,
        nodes_done: 5,
        nodes_total: 10,
        current_node: "3",
        current_node_class: "KSampler",
        step: 1,
        steps: 20,
      },
    };
    const event = eventFromRaw(raw, bindOutput);
    expect(event).toEqual({
      kind: "progress",
      value: 0.5,
      message: null,
      nodesDone: 5,
      nodesTotal: 10,
      currentNode: "3",
      currentNodeClass: "KSampler",
      step: 1,
      steps: 20,
    });
  });

  it("lifts a preview frame, base64-decoding the data", () => {
    const raw: RawEvent = {
      event: "preview",
      data: {
        node_id: "7",
        content_type: "image/jpeg",
        data_base64: Buffer.from("hi").toString("base64"),
      },
    };
    const event = eventFromRaw(raw, bindOutput);
    expect(event?.kind).toBe("preview");
    if (event?.kind === "preview") {
      expect(event.nodeId).toBe("7");
      expect(event.contentType).toBe("image/jpeg");
      expect(Buffer.from(event.data).toString()).toBe("hi");
    }
  });

  it("lifts a status frame into statusChange", () => {
    const event = eventFromRaw(
      { event: "status", data: { status: "running", queue_position: 2 } },
      bindOutput,
    );
    expect(event).toEqual({ kind: "statusChange", status: "running", queuePosition: 2 });
  });

  it("lifts a log frame", () => {
    const event = eventFromRaw(
      { event: "log", data: { level: "warn", message: "slow node" } },
      bindOutput,
    );
    expect(event).toEqual({ kind: "log", level: "warn", message: "slow node" });
  });

  it("binds an output frame via the provided binder", () => {
    const event = eventFromRaw({ event: "output", data: { id: "asset_1" } }, bindOutput);
    expect(event?.kind).toBe("outputReady");
  });

  it("returns null for an unknown event name", () => {
    expect(eventFromRaw({ event: "mystery", data: {} }, bindOutput)).toBeNull();
  });

  it("returns null for an `error` frame, which Job.events() handles upstream", () => {
    expect(eventFromRaw({ event: "error", data: { message: "boom" } }, bindOutput)).toBeNull();
  });

  it("passes the raw output data to the binder and returns its result", () => {
    const data = { id: "asset_1", name: "out.png" };
    const bound = vi.fn(bindOutput);
    const event = eventFromRaw({ event: "output", data }, bound);
    expect(bound).toHaveBeenCalledTimes(1);
    expect(bound).toHaveBeenCalledWith(data);
    expect(event).toEqual({ kind: "outputReady", output: { __raw: data } });
  });

  it("does not call the output binder for non-output frames", () => {
    const bound = vi.fn(bindOutput);
    eventFromRaw({ event: "log", data: {} }, bound);
    eventFromRaw({ event: "status", data: {} }, bound);
    expect(bound).not.toHaveBeenCalled();
  });
});

describe("progressFrom", () => {
  it("defaults every field when the snapshot is empty", () => {
    expect(progressFrom({})).toEqual({
      kind: "progress",
      value: 0,
      message: null,
      nodesDone: null,
      nodesTotal: null,
      currentNode: null,
      currentNodeClass: null,
      step: null,
      steps: null,
    });
  });

  it("falls back to 0 when value is not a number", () => {
    expect(progressFrom({ value: "0.5" }).value).toBe(0);
    expect(progressFrom({ value: null }).value).toBe(0);
  });

  it("keeps a zero value and zero counters rather than nulling them", () => {
    const progress = progressFrom({ value: 0, nodes_done: 0, step: 0, steps: 0 });
    expect(progress.value).toBe(0);
    expect(progress.nodesDone).toBe(0);
    expect(progress.step).toBe(0);
    expect(progress.steps).toBe(0);
  });

  it("maps a full snapshot including the message", () => {
    expect(
      progressFrom({
        value: 1,
        message: "done",
        nodes_done: 10,
        nodes_total: 10,
        current_node: "9",
        current_node_class: "SaveImage",
        step: 20,
        steps: 20,
      }),
    ).toEqual({
      kind: "progress",
      value: 1,
      message: "done",
      nodesDone: 10,
      nodesTotal: 10,
      currentNode: "9",
      currentNodeClass: "SaveImage",
      step: 20,
      steps: 20,
    });
  });

  it("normalises explicit nulls to null", () => {
    const progress = progressFrom({ message: null, nodes_done: null, current_node: null });
    expect(progress.message).toBeNull();
    expect(progress.nodesDone).toBeNull();
    expect(progress.currentNode).toBeNull();
  });
});

describe("eventFromRaw defaults for malformed frames", () => {
  const bindOutput = (data: Record<string, unknown>) => ({ __raw: data }) as unknown as Output;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("defaults a preview frame with no fields to an empty, octet-stream payload", () => {
    const event = eventFromRaw({ event: "preview", data: {} }, bindOutput);
    expect(event).toEqual({
      kind: "preview",
      nodeId: "",
      contentType: "application/octet-stream",
      data: new Uint8Array(0),
    });
  });

  it("defaults a preview frame whose fields have the wrong types", () => {
    const event = eventFromRaw(
      { event: "preview", data: { node_id: 7, content_type: 1, data_base64: 42 } },
      bindOutput,
    );
    expect(event).toEqual({
      kind: "preview",
      nodeId: "",
      contentType: "application/octet-stream",
      data: new Uint8Array(0),
    });
  });

  it("decodes preview bytes into a real Uint8Array", () => {
    const bytes = [0, 1, 2, 253, 254, 255];
    const event = eventFromRaw(
      {
        event: "preview",
        data: { data_base64: Buffer.from(bytes).toString("base64") },
      },
      bindOutput,
    );
    expect(event?.kind).toBe("preview");
    if (event?.kind === "preview") {
      expect(event.data).toBeInstanceOf(Uint8Array);
      expect(Array.from(event.data)).toEqual(bytes);
    }
  });

  it("yields an empty payload when base64 decoding throws", () => {
    vi.spyOn(Buffer, "from").mockImplementation(() => {
      throw new Error("decode failed");
    });
    const event = eventFromRaw(
      { event: "preview", data: { node_id: "3", data_base64: "AAAA" } },
      bindOutput,
    );
    expect(event).toEqual({
      kind: "preview",
      nodeId: "3",
      contentType: "application/octet-stream",
      data: new Uint8Array(0),
    });
  });

  it("defaults a status frame with no fields", () => {
    expect(eventFromRaw({ event: "status", data: {} }, bindOutput)).toEqual({
      kind: "statusChange",
      status: "",
      queuePosition: null,
    });
  });

  it("defaults a status frame with a non-string status and a null queue position", () => {
    expect(
      eventFromRaw({ event: "status", data: { status: 5, queue_position: null } }, bindOutput),
    ).toEqual({ kind: "statusChange", status: "", queuePosition: null });
  });

  it("keeps a queue position of 0", () => {
    const event = eventFromRaw(
      { event: "status", data: { status: "queued", queue_position: 0 } },
      bindOutput,
    );
    expect(event).toEqual({ kind: "statusChange", status: "queued", queuePosition: 0 });
  });

  it("does not set an error on a lifted status frame", () => {
    const event = eventFromRaw({ event: "status", data: { status: "failed" } }, bindOutput);
    expect(event).not.toHaveProperty("error");
  });

  it("defaults a log frame with no fields to level info and an empty message", () => {
    expect(eventFromRaw({ event: "log", data: {} }, bindOutput)).toEqual({
      kind: "log",
      level: "info",
      message: "",
    });
  });

  it("defaults a log frame whose fields have the wrong types", () => {
    expect(eventFromRaw({ event: "log", data: { level: 3, message: {} } }, bindOutput)).toEqual({
      kind: "log",
      level: "info",
      message: "",
    });
  });
});

describe("eventFromRaw exact shapes and falsy-but-present values", () => {
  const bindOutput = (data: Record<string, unknown>) => ({ __raw: data }) as unknown as Output;

  it("lifts a progress frame carrying a message, with exactly the documented keys", () => {
    const event = eventFromRaw(
      {
        event: "progress",
        data: {
          value: 0.75,
          message: "sampling",
          nodes_done: 3,
          nodes_total: 4,
          current_node: "11",
          current_node_class: "KSampler",
          step: 15,
          steps: 20,
          extra: "ignored",
        },
      },
      bindOutput,
    );
    expect(event).toStrictEqual({
      kind: "progress",
      value: 0.75,
      message: "sampling",
      nodesDone: 3,
      nodesTotal: 4,
      currentNode: "11",
      currentNodeClass: "KSampler",
      step: 15,
      steps: 20,
    });
  });

  it("keeps empty-string and zero progress fields instead of nulling them", () => {
    const progress = progressFrom({
      message: "",
      current_node: "",
      current_node_class: "",
      nodes_done: 0,
      nodes_total: 0,
    });
    expect(progress.message).toBe("");
    expect(progress.currentNode).toBe("");
    expect(progress.currentNodeClass).toBe("");
    expect(progress.nodesDone).toBe(0);
    expect(progress.nodesTotal).toBe(0);
  });

  it("treats explicitly undefined progress fields as null", () => {
    const progress = progressFrom({
      value: undefined,
      message: undefined,
      nodes_total: undefined,
      current_node_class: undefined,
      step: undefined,
      steps: undefined,
    });
    expect(progress).toStrictEqual({
      kind: "progress",
      value: 0,
      message: null,
      nodesDone: null,
      nodesTotal: null,
      currentNode: null,
      currentNodeClass: null,
      step: null,
      steps: null,
    });
  });

  it("maps each progress wire field to its own property", () => {
    const progress = progressFrom({
      nodes_done: 1,
      nodes_total: 2,
      step: 3,
      steps: 4,
      current_node: "five",
      current_node_class: "six",
    });
    expect(progress.nodesDone).toBe(1);
    expect(progress.nodesTotal).toBe(2);
    expect(progress.step).toBe(3);
    expect(progress.steps).toBe(4);
    expect(progress.currentNode).toBe("five");
    expect(progress.currentNodeClass).toBe("six");
  });

  it("returns a preview with exactly its four keys and a plain Uint8Array copy", () => {
    const event = eventFromRaw(
      {
        event: "preview",
        data: {
          node_id: "9",
          content_type: "image/png",
          data_base64: Buffer.from([10, 20, 30]).toString("base64"),
        },
      },
      bindOutput,
    );
    expect(event).toStrictEqual({
      kind: "preview",
      nodeId: "9",
      contentType: "image/png",
      data: new Uint8Array([10, 20, 30]),
    });
    if (event?.kind === "preview") {
      expect(Buffer.isBuffer(event.data)).toBe(false);
      expect(event.data.constructor).toBe(Uint8Array);
      expect(event.data.byteOffset).toBe(0);
      expect(event.data.buffer.byteLength).toBe(3);
    }
  });

  it("yields an empty payload for an empty base64 string", () => {
    const event = eventFromRaw({ event: "preview", data: { data_base64: "" } }, bindOutput);
    expect(event).toMatchObject({ kind: "preview", data: new Uint8Array(0) });
  });

  it("defaults each preview field independently of the others", () => {
    const onlyNode = eventFromRaw({ event: "preview", data: { node_id: "4" } }, bindOutput);
    expect(onlyNode).toStrictEqual({
      kind: "preview",
      nodeId: "4",
      contentType: "application/octet-stream",
      data: new Uint8Array(0),
    });
    const onlyType = eventFromRaw(
      { event: "preview", data: { content_type: "image/webp" } },
      bindOutput,
    );
    expect(onlyType).toStrictEqual({
      kind: "preview",
      nodeId: "",
      contentType: "image/webp",
      data: new Uint8Array(0),
    });
    const onlyData = eventFromRaw(
      { event: "preview", data: { data_base64: Buffer.from("z").toString("base64") } },
      bindOutput,
    );
    expect(onlyData).toStrictEqual({
      kind: "preview",
      nodeId: "",
      contentType: "application/octet-stream",
      data: new Uint8Array([0x7a]),
    });
  });

  it("lifts a status frame with exactly its three keys", () => {
    const event = eventFromRaw(
      { event: "status", data: { status: "succeeded", queue_position: undefined, error: "x" } },
      bindOutput,
    );
    expect(event).toStrictEqual({ kind: "statusChange", status: "succeeded", queuePosition: null });
  });

  it("defaults status and queue position independently", () => {
    expect(
      eventFromRaw({ event: "status", data: { queue_position: 5 } }, bindOutput),
    ).toStrictEqual({ kind: "statusChange", status: "", queuePosition: 5 });
    expect(eventFromRaw({ event: "status", data: { status: "queued" } }, bindOutput)).toStrictEqual(
      { kind: "statusChange", status: "queued", queuePosition: null },
    );
  });

  it("defaults log level and message independently, keeping empty strings", () => {
    expect(eventFromRaw({ event: "log", data: { message: "hi" } }, bindOutput)).toStrictEqual({
      kind: "log",
      level: "info",
      message: "hi",
    });
    expect(eventFromRaw({ event: "log", data: { level: "error" } }, bindOutput)).toStrictEqual({
      kind: "log",
      level: "error",
      message: "",
    });
    expect(
      eventFromRaw({ event: "log", data: { level: "", message: "" } }, bindOutput),
    ).toStrictEqual({ kind: "log", level: "", message: "" });
  });

  it("matches event names exactly: wrong case or empty names are skipped", () => {
    for (const name of ["Progress", "PREVIEW", "Status", "LOG", "outputs", ""]) {
      expect(eventFromRaw({ event: name, data: {} }, bindOutput)).toBeNull();
    }
  });
});
