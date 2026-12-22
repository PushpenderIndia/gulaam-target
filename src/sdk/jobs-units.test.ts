import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../low/errors.js";
import type { ComfyLow, Job as LowJob, JobListItem } from "../low/index.js";
import type { RawEvent } from "../low/sse.js";
import { abortableSleep } from "./abortable-sleep.js";
import { ComfyError, Forbidden, NotFound, Unauthorized } from "./exceptions.js";
import { Job, JobFactory, jobSummary } from "./jobs.js";

// Unit tests over a fake transport: no server, no network, and no real sleeps.
vi.mock("./abortable-sleep.js", () => ({
  abortableSleep: vi.fn(async () => undefined),
}));

type Low = {
  getJob: ReturnType<typeof vi.fn>;
  cancelJob: ReturnType<typeof vi.fn>;
  getJobEvents: ReturnType<typeof vi.fn>;
  getJobLogs: ReturnType<typeof vi.fn>;
  getJobWorkflow: ReturnType<typeof vi.fn>;
};

function makeLow(): Low {
  return {
    getJob: vi.fn(),
    cancelJob: vi.fn(),
    getJobEvents: vi.fn(),
    getJobLogs: vi.fn(),
    getJobWorkflow: vi.fn(),
  };
}

function asLow(low: Low): ComfyLow {
  return low as unknown as ComfyLow;
}

function lowJob(overrides: Record<string, unknown> = {}): LowJob {
  return {
    id: "job_1",
    status: "running",
    outputs: [],
    error: null,
    created_at: "2026-01-01T00:00:00Z",
    started_at: null,
    completed_at: null,
    expires_at: "2026-02-01T00:00:00Z",
    progress: null,
    queue_position: null,
    urls: {
      self: "/api/v2/jobs/job_1",
      events: "/api/v2/jobs/job_1/events",
      cancel: "/api/v2/jobs/job_1/cancel",
    },
    ...overrides,
  } as unknown as LowJob;
}

function output(nodeId: string, name: string): Record<string, unknown> {
  return { node_id: nodeId, name, kind: "image" };
}

async function* frames(items: RawEvent[], then?: unknown): AsyncGenerator<RawEvent, void, void> {
  for (const item of items) yield item;
  if (then !== undefined) throw then;
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

describe("jobSummary", () => {
  it("maps a full list item to the SDK summary", () => {
    const item = {
      id: "job_9",
      status: "succeeded",
      create_time: "2026-01-01T00:00:00Z",
      update_time: "2026-01-02T00:00:00Z",
      deployment_id: "dep_1",
      metadata: { team: "blue", n: 3 },
    } as unknown as JobListItem;
    expect(jobSummary(item)).toEqual({
      id: "job_9",
      status: "succeeded",
      createTime: "2026-01-01T00:00:00Z",
      updateTime: "2026-01-02T00:00:00Z",
      deploymentId: "dep_1",
      metadata: { team: "blue" },
    });
  });

  it("reads absent or null timestamps, a non-string deployment id and string metadata as none", () => {
    const item = {
      id: "job_9",
      status: "queued",
      create_time: null,
      deployment_id: 42,
      metadata: "proxy-metadata",
    } as unknown as JobListItem;
    expect(jobSummary(item)).toEqual({
      id: "job_9",
      status: "queued",
      createTime: null,
      updateTime: null,
      deploymentId: null,
      metadata: {},
    });
  });

  it.each([
    ["an array", ["a"]],
    ["null", null],
    ["undefined", undefined],
  ])("reads %s metadata as an empty object", (_label, metadata) => {
    const item = { id: "j", status: "queued", metadata } as unknown as JobListItem;
    expect(jobSummary(item).metadata).toEqual({});
  });
});

describe("Job (fake transport)", () => {
  let low: Low;

  beforeEach(() => {
    low = makeLow();
    vi.mocked(abortableSleep).mockClear();
    vi.mocked(abortableSleep).mockImplementation(async () => undefined);
  });

  describe("getOutputs", () => {
    it("returns only the outputs of the named node, in server order", () => {
      const job = new Job(
        asLow(low),
        lowJob({
          status: "succeeded",
          outputs: [output("1", "a"), output("2", "b"), output("1", "c")],
        }),
      );
      const got = job.getOutputs("1");
      expect(got).toHaveLength(2);
      expect(got.map((o) => (o as unknown as { name: string }).name)).toEqual(["a", "c"]);
      expect(job.outputs).toHaveLength(3);
    });

    it("gives an empty array for an unknown node", () => {
      const job = new Job(asLow(low), lowJob({ outputs: [output("1", "a")] }));
      expect(job.getOutputs("missing")).toEqual([]);
    });
  });

  describe("wait", () => {
    it("rejects with a timeout error naming the job and status once the deadline passes", async () => {
      low.getJob.mockResolvedValue(lowJob({ status: "running" }));
      const job = new Job(asLow(low), lowJob());
      await expect(job.wait(0)).rejects.toThrow(
        "job job_1 not terminal after 0ms (status=running)",
      );
      expect(abortableSleep).not.toHaveBeenCalled();
    });

    it("sleeps with a growing backoff between polls and resolves with the handle", async () => {
      low.getJob
        .mockResolvedValueOnce(lowJob({ status: "queued" }))
        .mockResolvedValueOnce(lowJob({ status: "running" }))
        .mockResolvedValueOnce(lowJob({ status: "succeeded" }));
      const job = new Job(asLow(low), lowJob());
      const signal = new AbortController().signal;
      await expect(job.wait(60_000, signal)).resolves.toBe(job);
      expect(job.status).toBe("succeeded");
      expect(low.getJob).toHaveBeenCalledTimes(3);
      expect(vi.mocked(abortableSleep).mock.calls).toEqual([
        [500, signal],
        [750, signal],
      ]);
    });

    it("returns at once, without sleeping, when the first poll is already terminal", async () => {
      low.getJob.mockResolvedValue(lowJob({ status: "failed" }));
      const job = new Job(asLow(low), lowJob());
      await expect(job.wait()).resolves.toBe(job);
      expect(abortableSleep).not.toHaveBeenCalled();
    });
  });

  describe("refresh and cancel link fallbacks", () => {
    it("polls the job's own self link, passing the signal", async () => {
      low.getJob.mockResolvedValue(lowJob({ status: "running" }));
      const job = new Job(asLow(low), lowJob());
      const signal = new AbortController().signal;
      await job.refresh(signal);
      expect(low.getJob).toHaveBeenCalledWith("/api/v2/jobs/job_1", { signal });
    });

    it("falls back to the job id when the self link is empty", async () => {
      low.getJob.mockResolvedValue(lowJob());
      const job = new Job(asLow(low), lowJob({ urls: { self: "", events: "", cancel: "" } }));
      await job.refresh();
      expect(low.getJob).toHaveBeenCalledWith("job_1", { signal: undefined });
    });

    it("cancels through the cancel link and adopts the returned state", async () => {
      low.cancelJob.mockResolvedValue(lowJob({ status: "canceling" }));
      const job = new Job(asLow(low), lowJob());
      await expect(job.cancel()).resolves.toBe(job);
      expect(low.cancelJob).toHaveBeenCalledWith("/api/v2/jobs/job_1/cancel", {
        signal: undefined,
      });
      expect(job.status).toBe("canceling");
    });

    it("cancels by job id when the cancel link is empty", async () => {
      low.cancelJob.mockResolvedValue(lowJob({ status: "canceling" }));
      const job = new Job(asLow(low), lowJob({ urls: { self: "", events: "", cancel: "" } }));
      await job.cancel();
      expect(low.cancelJob).toHaveBeenCalledWith("job_1", { signal: undefined });
    });

    it("translates a protocol error from refresh into the SDK's typed error", async () => {
      low.getJob.mockRejectedValue(
        new ApiError("gone", { code: "job_not_found", httpStatus: 404 }),
      );
      const job = new Job(asLow(low), lowJob());
      await expect(job.refresh()).rejects.toBeInstanceOf(NotFound);
    });
  });

  describe("getLogs and getWorkflow", () => {
    it("returns null without a request when the job offers no logs link", async () => {
      const job = new Job(asLow(low), lowJob());
      await expect(job.getLogs()).resolves.toBeNull();
      expect(low.getJobLogs).not.toHaveBeenCalled();
    });

    it("follows the logs link when there is one", async () => {
      const logs = { text: "hello", truncated: false };
      low.getJobLogs.mockResolvedValue(logs);
      const job = new Job(
        asLow(low),
        lowJob({
          urls: {
            self: "/s",
            events: "/e",
            cancel: "/c",
            logs: "/api/v2/jobs/job_1/logs",
          },
        }),
      );
      await expect(job.getLogs()).resolves.toEqual(logs);
      expect(low.getJobLogs).toHaveBeenCalledWith("/api/v2/jobs/job_1/logs", {
        signal: undefined,
      });
    });

    it("fetches the workflow by job id", async () => {
      const result = { format: "api", workflow: {} };
      low.getJobWorkflow.mockResolvedValue(result);
      const job = new Job(asLow(low), lowJob());
      await expect(job.getWorkflow()).resolves.toBe(result);
      expect(low.getJobWorkflow).toHaveBeenCalledWith("job_1", { signal: undefined });
    });
  });

  describe("accessor edge cases", () => {
    it("reads created_at as a Date and rejects an absent one naming the field", () => {
      const ok = new Job(asLow(low), lowJob());
      expect(ok.createdAt.toISOString()).toBe("2026-01-01T00:00:00.000Z");
      const missing = new Job(asLow(low), lowJob({ created_at: undefined }));
      expect(() => missing.createdAt).toThrow(/created_at=undefined/);
      const bad = new Job(asLow(low), lowJob({ expires_at: "not a date" }));
      expect(() => bad.expiresAt).toThrow(ComfyError);
      expect(() => bad.expiresAt).toThrow(/expires_at="not a date"/);
    });

    it("reads non-string nullable timestamps as none", () => {
      const job = new Job(asLow(low), lowJob({ started_at: 12345, completed_at: undefined }));
      expect(job.startedAt).toBeNull();
      expect(job.completedAt).toBeNull();
    });

    it("reads an absent queue_position as null and a numeric one verbatim", () => {
      expect(new Job(asLow(low), lowJob({ queue_position: undefined })).queuePosition).toBeNull();
      expect(new Job(asLow(low), lowJob({ queue_position: 0 })).queuePosition).toBe(0);
    });

    it("reads null metrics as undefined and copies present ones", () => {
      expect(new Job(asLow(low), lowJob({ metrics: null })).metrics).toBeUndefined();
      const source = { queue_ms: 5, execution_ms: null };
      const metrics = new Job(asLow(low), lowJob({ metrics: source })).metrics;
      expect(metrics).toEqual(source);
      expect(metrics).not.toBe(source);
    });

    it("reads a non-object metadata as empty", () => {
      expect(new Job(asLow(low), lowJob({ metadata: "plain" })).metadata).toEqual({});
      expect(new Job(asLow(low), lowJob({ metadata: ["x"] })).metadata).toEqual({});
      expect(new Job(asLow(low), lowJob({ metadata: null })).metadata).toEqual({});
    });

    it("lifts a wire progress snapshot with defaults for unsent fields", () => {
      const job = new Job(asLow(low), lowJob({ progress: { value: 0.5, nodes_total: 4 } }));
      expect(job.progress).toEqual({
        kind: "progress",
        value: 0.5,
        message: null,
        nodesDone: null,
        nodesTotal: 4,
        currentNode: null,
        currentNodeClass: null,
        step: null,
        steps: null,
      });
    });
  });

  describe("result", () => {
    it("throws JobFailed carrying the job's error for a non-success terminal state", async () => {
      const error = { code: "node_execution_error", message: "boom" };
      low.getJob.mockResolvedValue(lowJob({ status: "failed", error }));
      const job = new Job(asLow(low), lowJob());
      const thrown = await job.result().catch((exc: unknown) => exc);
      expect((thrown as Error).message).toBe("job job_1 ended failed");
      expect((thrown as { error: unknown }).error).toBe(error);
    });

    it("resolves with the handle when the job succeeded", async () => {
      low.getJob.mockResolvedValue(lowJob({ status: "succeeded" }));
      const job = new Job(asLow(low), lowJob());
      await expect(job.result()).resolves.toBe(job);
    });
  });

  describe("events", () => {
    const status = (s: string): RawEvent => ({ event: "status", data: { status: s } });
    const progress = (value: number): RawEvent => ({ event: "progress", data: { value } });

    it("falls back to the job id when the events link is empty", async () => {
      low.getJobEvents.mockReturnValue(frames([status("succeeded")]));
      const job = new Job(asLow(low), lowJob({ urls: { self: "", events: "", cancel: "" } }));
      await collect(job.events());
      expect(low.getJobEvents.mock.calls[0]?.[0]).toBe("job_1");
    });

    it("skips unknown frames, lifts typed ones and drops a regressing progress value", async () => {
      low.getJobEvents.mockReturnValue(
        frames([
          { event: "mystery", data: {} },
          progress(0.5),
          progress(0.2),
          progress(0.5),
          { event: "log", data: { level: "warn", message: "hi" } },
          {
            event: "preview",
            data: { node_id: "n", content_type: "image/png", data_base64: "AQI=" },
          },
          { event: "output", data: output("3", "o") },
          status("succeeded"),
        ]),
      );
      const job = new Job(asLow(low), lowJob());
      const got = await collect(job.events());
      expect(got.map((e) => e.kind)).toEqual([
        "progress",
        "progress",
        "log",
        "preview",
        "outputReady",
        "statusChange",
      ]);
      expect(
        got.filter((e) => e.kind === "progress").map((e) => (e as { value: number }).value),
      ).toEqual([0.5, 0.5]);
      const preview = got.find((e) => e.kind === "preview") as { data: Uint8Array };
      expect(Array.from(preview.data)).toEqual([1, 2]);
    });

    it("surfaces a terminal error frame as the typed SDK error without reconnecting", async () => {
      low.getJobEvents.mockReturnValue(
        frames([
          { event: "error", data: { error: { code: "credential_expired", message: "expired" } } },
        ]),
      );
      const job = new Job(asLow(low), lowJob());
      const thrown = await collect(job.events()).catch((exc: unknown) => exc);
      expect(thrown).toBeInstanceOf(Unauthorized);
      expect((thrown as Unauthorized).code).toBe("credential_expired");
      expect(low.getJobEvents).toHaveBeenCalledTimes(1);
      expect(low.getJob).not.toHaveBeenCalled();
    });

    it("surfaces a terminal error frame even when closing the stream then rejects", async () => {
      async function* closeFails(): AsyncGenerator<RawEvent, void, void> {
        try {
          yield { event: "error", data: { error: { code: "forbidden", message: "no" } } };
        } finally {
          // eslint-disable-next-line no-unsafe-finally
          throw new Error("body already errored");
        }
      }
      low.getJobEvents.mockReturnValue(closeFails());
      const job = new Job(asLow(low), lowJob());
      const thrown = await collect(job.events()).catch((exc: unknown) => exc);
      expect(thrown).toBeInstanceOf(Forbidden);
      expect(low.getJobEvents).toHaveBeenCalledTimes(1);
    });

    it("rethrows the original error, untranslated, when the caller aborted", async () => {
      const controller = new AbortController();
      const boom = new Error("fetch aborted");
      low.getJobEvents.mockImplementation(() => {
        controller.abort();
        return frames([], boom);
      });
      const job = new Job(asLow(low), lowJob());
      await expect(collect(job.events(controller.signal))).rejects.toBe(boom);
      expect(low.getJob).not.toHaveBeenCalled();
    });

    it("ends quietly on a 501 without polling or reconnecting", async () => {
      low.getJobEvents.mockReturnValue(
        frames([], new ApiError("nope", { code: "not_implemented", httpStatus: 501 })),
      );
      const job = new Job(asLow(low), lowJob());
      await expect(collect(job.events())).resolves.toEqual([]);
      expect(low.getJobEvents).toHaveBeenCalledTimes(1);
      expect(low.getJob).not.toHaveBeenCalled();
    });

    it("translates any other ApiError instead of reconnecting", async () => {
      low.getJobEvents.mockReturnValue(
        frames([], new ApiError("gone", { code: "job_not_found", httpStatus: 404 })),
      );
      const job = new Job(asLow(low), lowJob());
      await expect(collect(job.events())).rejects.toBeInstanceOf(NotFound);
      expect(low.getJobEvents).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["a 2s default when Retry-After is absent", null, 2_000],
      ["the server's Retry-After in ms", 3, 3_000],
      ["a ceiling of 60s on an absurd Retry-After", 86_400, 60_000],
    ])("pauses %s before reconnecting after a 429", async (_label, retryAfter, expectedMs) => {
      low.getJobEvents
        .mockReturnValueOnce(
          frames(
            [],
            new ApiError("slow down", { code: "rate_limited", httpStatus: 429, retryAfter }),
          ),
        )
        .mockReturnValueOnce(frames([status("succeeded")]));
      low.getJob.mockResolvedValue(lowJob({ status: "running" }));
      const job = new Job(asLow(low), lowJob());
      const got = await collect(job.events());
      expect(got.map((e) => e.kind)).toEqual(["statusChange"]);
      expect(low.getJobEvents).toHaveBeenCalledTimes(2);
      expect(vi.mocked(abortableSleep).mock.calls[0]?.[0]).toBe(expectedMs);
    });

    it("reconnects after a non-API drop with the short default pause", async () => {
      low.getJobEvents
        .mockReturnValueOnce(frames([progress(0.1)], new TypeError("terminated")))
        .mockReturnValueOnce(frames([status("succeeded")]));
      low.getJob.mockResolvedValue(lowJob({ status: "running" }));
      const job = new Job(asLow(low), lowJob());
      const got = await collect(job.events());
      expect(got.map((e) => e.kind)).toEqual(["progress", "statusChange"]);
      expect(vi.mocked(abortableSleep).mock.calls[0]?.[0]).toBe(100);
    });

    it("yields a synthesised success status from the poll backstop, with no error key", async () => {
      low.getJobEvents.mockReturnValue(frames([]));
      low.getJob.mockResolvedValue(lowJob({ status: "succeeded" }));
      const job = new Job(asLow(low), lowJob());
      const got = await collect(job.events());
      expect(got).toEqual([{ kind: "statusChange", status: "succeeded", queuePosition: null }]);
      expect(got[0]).not.toHaveProperty("error");
    });

    it("yields a synthesised failure status carrying the handle's error from the backstop", async () => {
      const error = { code: "node_execution_error", message: "boom" };
      low.getJobEvents.mockReturnValue(frames([]));
      low.getJob.mockResolvedValue(lowJob({ status: "failed", error }));
      const job = new Job(asLow(low), lowJob());
      const got = await collect(job.events());
      expect(got).toEqual([{ kind: "statusChange", status: "failed", queuePosition: null, error }]);
    });

    it("re-raises a read failure from the backstop poll as the typed error", async () => {
      low.getJobEvents.mockReturnValue(frames([]));
      low.getJob.mockRejectedValue(
        new ApiError("gone", { code: "job_not_found", httpStatus: 404 }),
      );
      const job = new Job(asLow(low), lowJob());
      await expect(collect(job.events())).rejects.toBeInstanceOf(NotFound);
    });

    it("re-raises a read failure after an abort rather than swallowing it on a terminal frame", async () => {
      const controller = new AbortController();
      const boom = new Error("aborted read");
      low.getJobEvents.mockReturnValue(frames([status("failed")]));
      low.getJob.mockImplementation(async () => {
        controller.abort();
        throw boom;
      });
      const job = new Job(asLow(low), lowJob());
      await expect(collect(job.events(controller.signal))).rejects.toBe(boom);
    });

    it("keeps the frame and the handle when the terminal-frame read fails without an abort", async () => {
      low.getJobEvents.mockReturnValue(frames([status("failed")]));
      low.getJob.mockRejectedValue(new Error("network down"));
      const job = new Job(asLow(low), lowJob());
      const got = await collect(job.events());
      expect(got).toHaveLength(1);
      expect(got[0]).toEqual({ kind: "statusChange", status: "failed", queuePosition: null });
      expect(job.status).toBe("running");
    });

    it("reads a failed terminal frame's error by job id when the self link is empty", async () => {
      low.getJobEvents.mockReturnValue(frames([status("failed")]));
      low.getJob.mockResolvedValue(lowJob({ status: "failed" }));
      const job = new Job(asLow(low), lowJob({ urls: { self: "", events: "/e", cancel: "" } }));
      await collect(job.events());
      expect(low.getJob).toHaveBeenCalledWith("job_1", { signal: undefined });
    });

    it("adopts the read state and its error on a failed terminal frame", async () => {
      const error = { code: "node_execution_error", message: "oom", category: "out_of_gpu_memory" };
      low.getJobEvents.mockReturnValue(frames([status("failed")]));
      low.getJob.mockResolvedValue(lowJob({ status: "failed", error }));
      const job = new Job(asLow(low), lowJob());
      const got = await collect(job.events());
      expect(got).toEqual([{ kind: "statusChange", status: "failed", queuePosition: null, error }]);
      expect(job.status).toBe("failed");
      expect(job.failureCategory).toBe("out_of_gpu_memory");
    });

    it("stops at the reconnect pause when the signal aborts there", async () => {
      const controller = new AbortController();
      const reason = new Error("stop");
      low.getJobEvents.mockReturnValue(frames([]));
      low.getJob.mockResolvedValue(lowJob({ status: "running" }));
      vi.mocked(abortableSleep).mockImplementation(async () => {
        controller.abort(reason);
        throw reason;
      });
      const job = new Job(asLow(low), lowJob());
      await expect(collect(job.events(controller.signal))).rejects.toBe(reason);
      expect(low.getJobEvents).toHaveBeenCalledTimes(1);
    });
  });
});

describe("JobFactory (fake transport)", () => {
  it("fetches a job by id and wraps it in a handle", async () => {
    const low = makeLow();
    low.getJob.mockResolvedValue(lowJob({ id: "job_7", status: "succeeded" }));
    const job = await new JobFactory(asLow(low)).get("job_7");
    expect(low.getJob).toHaveBeenCalledWith("job_7");
    expect(job).toBeInstanceOf(Job);
    expect(job.id).toBe("job_7");
    expect(job.status).toBe("succeeded");
  });

  it("translates a protocol error from the fetch into the SDK's typed error", async () => {
    const low = makeLow();
    low.getJob.mockRejectedValue(new ApiError("gone", { code: "job_not_found", httpStatus: 404 }));
    await expect(new JobFactory(asLow(low)).get("nope")).rejects.toBeInstanceOf(NotFound);
  });
});
