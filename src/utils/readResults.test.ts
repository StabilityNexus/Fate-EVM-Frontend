import { describe, expect, it } from "vitest";
import { allReadsFailed, isFailedRefetch, isKeptRead, isRetryingAfterError, keepLastGoodRead, readFailed, readsOutOfDate, refreshFailed, retryOnError, retryReadInterval, shouldRetryRead } from "@/utils/readResults";

const ok = { status: "success" } as const;
const failed = { status: "failure" } as const;

describe("readFailed", () => {
  it("looks only at the given entries", () => {
    expect(readFailed([ok, failed, ok], [0, 2])).toBe(false);
    expect(readFailed([ok, failed, ok], [1])).toBe(true);
  });

  it("looks at every entry when none are given", () => {
    expect(readFailed([ok, ok, failed])).toBe(true);
    expect(readFailed([ok, ok])).toBe(false);
    expect(readFailed(undefined)).toBe(false);
  });

  it("counts a missing entry as failed", () => {
    expect(readFailed([], [0])).toBe(true);
    expect(readFailed([ok], [0, 1])).toBe(true);
  });
});

describe("allReadsFailed", () => {
  it("is true only when every given entry failed", () => {
    expect(allReadsFailed([failed, failed])).toBe(true);
    expect(allReadsFailed([failed, ok])).toBe(false);
    expect(allReadsFailed([failed, ok], [0])).toBe(true);
    expect(allReadsFailed([])).toBe(false);
    expect(allReadsFailed(undefined)).toBe(false);
  });
});

describe("isFailedRefetch", () => {
  it("keeps a read that worked when the whole refetch fails", () => {
    expect(isFailedRefetch([ok, ok], [failed, failed])).toBe(true);
  });

  it("takes a refetch that worked", () => {
    expect(isFailedRefetch([ok, ok], [ok, ok])).toBe(false);
  });

  it("takes a refetch where one entry fails, like an oracle that reverts", () => {
    expect(isFailedRefetch([ok, ok], [ok, failed])).toBe(false);
  });

  it("keeps a read with one lasting failed entry when the whole refetch fails", () => {
    expect(isFailedRefetch([failed, ok], [failed, failed])).toBe(true);
  });

  it("does not hold on to a first load that failed", () => {
    expect(isFailedRefetch(undefined, [failed, failed])).toBe(false);
    expect(isFailedRefetch([failed, failed], [failed, failed])).toBe(false);
  });

  it("looks only at the given entries", () => {
    expect(isFailedRefetch([ok, ok, ok], [failed, failed, ok], [0, 1])).toBe(true);
    expect(isFailedRefetch([ok, ok, ok], [ok, ok, failed], [0, 1])).toBe(false);
  });
});

describe("keepLastGoodRead", () => {
  it("returns the earlier read when the whole refetch fails", () => {
    const prev = [{ status: "success", result: BigInt(5) }];
    expect(keepLastGoodRead()(prev, [{ status: "failure" }])).toBe(prev);
  });

  it("returns the new values otherwise", () => {
    const prev = [{ status: "success", result: BigInt(5) }];
    expect(keepLastGoodRead()(prev, [{ status: "success", result: BigInt(6) }])).toEqual([{ status: "success", result: BigInt(6) }]);
    expect(keepLastGoodRead()(undefined, [{ status: "failure" }])).toEqual([{ status: "failure" }]);
  });
});

describe("shouldRetryRead", () => {
  it("asks for a retry while a kept read is shown, until a refetch works", () => {
    const keep = keepLastGoodRead();
    const prev = [{ status: "success", result: BigInt(5) }] as const;
    const kept = keep(prev, [{ status: "failure" }]);
    expect(kept).toBe(prev);
    expect(isKeptRead(kept)).toBe(true);
    expect(shouldRetryRead(kept as typeof prev)).toBe(true);

    expect(keep(kept, [{ status: "failure" }])).toBe(prev);
    expect(shouldRetryRead(prev)).toBe(true);

    const same = keep(kept, [{ status: "success", result: BigInt(5) }]);
    expect(same).toBe(prev);
    expect(shouldRetryRead(same as typeof prev)).toBe(false);
  });

  it("asks for a retry when an entry failed and not otherwise", () => {
    expect(shouldRetryRead([ok, failed])).toBe(true);
    expect(shouldRetryRead([ok, failed], [0])).toBe(false);
    expect(shouldRetryRead([ok, ok])).toBe(false);
    expect(shouldRetryRead(undefined)).toBe(false);
  });
});

describe("retryReadInterval", () => {
  it("retries a query that failed as a whole, even with earlier data", () => {
    expect(retryReadInterval()({ state: { error: new Error("rpc"), data: [ok] } })).toBe(15_000);
    expect(retryReadInterval()({ state: { error: new Error("rpc"), data: undefined } })).toBe(15_000);
  });

  it("retries a failed entry or a kept read and stops once the read works", () => {
    const keep = keepLastGoodRead();
    const prev = [{ status: "success", result: BigInt(5) }];
    const kept = keep(prev, [{ status: "failure" }]);
    expect(retryReadInterval()({ state: { error: null, data: kept } })).toBe(15_000);
    expect(retryReadInterval([0])({ state: { error: null, data: [failed, ok] } })).toBe(15_000);
    expect(retryReadInterval([1])({ state: { error: null, data: [failed, ok] } })).toBe(false);
    const fresh = keep(kept, [{ status: "success", result: BigInt(5) }]);
    expect(retryReadInterval()({ state: { error: null, data: fresh } })).toBe(false);
  });
});

describe("refreshFailed", () => {
  it("is true while a kept read is shown and false once a refetch works", () => {
    const keep = keepLastGoodRead();
    const prev = [{ status: "success", result: BigInt(5) }];
    const kept = keep(prev, [{ status: "failure" }]);
    expect(refreshFailed({ data: kept, error: null, dataUpdatedAt: 2 })).toBe(true);
    const fresh = keep(kept, [{ status: "success", result: BigInt(5) }]);
    expect(fresh).toBe(prev);
    expect(refreshFailed({ data: fresh, error: null, dataUpdatedAt: 3 })).toBe(false);
  });

  it("is true when a refetch errors while earlier data is shown", () => {
    expect(refreshFailed({ data: [ok], error: new Error("rpc"), dataUpdatedAt: 1 })).toBe(true);
  });

  it("is false before any data and for fresh data", () => {
    expect(refreshFailed({ data: undefined, error: new Error("rpc"), dataUpdatedAt: 0 })).toBe(false);
    expect(refreshFailed({ data: [ok], error: null, dataUpdatedAt: 1 })).toBe(false);
  });
});

describe("readsOutOfDate", () => {
  it("is true only past the given age or before any read", () => {
    expect(readsOutOfDate(1_000, 31_000, 45_000)).toBe(false);
    expect(readsOutOfDate(1_000, 46_000, 45_000)).toBe(false);
    expect(readsOutOfDate(1_000, 46_001, 45_000)).toBe(true);
    expect(readsOutOfDate(0, 1_000_000, 45_000)).toBe(true);
  });
});

describe("retryOnError", () => {
  it("retries every 15 seconds only while the query failed", () => {
    expect(retryOnError({ state: { error: new Error("rpc") } })).toBe(15_000);
    expect(retryOnError({ state: { error: null } })).toBe(false);
  });
});

describe("isRetryingAfterError", () => {
  it("is true while fetching again after a failed fetch, with or without earlier data", () => {
    expect(isRetryingAfterError({ isFetching: true, errorUpdatedAt: 5, dataUpdatedAt: 0 })).toBe(true);
    expect(isRetryingAfterError({ isFetching: true, errorUpdatedAt: 5, dataUpdatedAt: 3 })).toBe(true);
  });

  it("is false when idle, on a first fetch and after a fetch that worked", () => {
    expect(isRetryingAfterError({ isFetching: false, errorUpdatedAt: 5, dataUpdatedAt: 0 })).toBe(false);
    expect(isRetryingAfterError({ isFetching: true, errorUpdatedAt: 0, dataUpdatedAt: 0 })).toBe(false);
    expect(isRetryingAfterError({ isFetching: true, errorUpdatedAt: 3, dataUpdatedAt: 5 })).toBe(false);
  });
});
