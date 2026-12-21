import { structuralSharing } from "wagmi/query";

export type Reads = readonly { status: "success" | "failure" }[] | undefined;

// True when any of the given entries is missing or failed (all entries when none are given).
export const readFailed = (reads: Reads, indexes?: readonly number[]): boolean =>
  !!reads && (indexes ?? reads.map((_, i) => i)).some((i) => reads[i]?.status !== "success");

// True when every given entry failed, as when the RPC call itself fails.
export const allReadsFailed = (reads: Reads, indexes?: readonly number[]): boolean =>
  !!reads?.length && (indexes ?? reads.map((_, i) => i)).every((i) => reads[i]?.status === "failure");

// True when a refetch failed as a whole after a read that worked, so the page can keep that read.
// A single failed entry is a real answer (an oracle that reverts) and replaces the old read.
export const isFailedRefetch = (prev: Reads, next: Reads, indexes?: readonly number[]): boolean =>
  !!prev && !allReadsFailed(prev, indexes) && allReadsFailed(next, indexes);

// Reads that keepLastGoodRead kept after a failed refetch. The query data looks fine, so this
// is how a refetchInterval knows the last refetch failed.
const keptReads = new WeakSet<object>();

// True when the data is an earlier read kept after the last refetch failed as a whole.
export const isKeptRead = (reads: unknown): boolean => typeof reads === "object" && reads !== null && keptReads.has(reads);

// True when a read should be tried again: an entry failed, or the last refetch failed as a whole.
export const shouldRetryRead = (reads: Reads, indexes?: readonly number[]): boolean =>
  readFailed(reads, indexes) || isKeptRead(reads);

// Query structuralSharing that keeps the last read that worked when a refetch fails as a whole,
// so an RPC outage does not blank the page. Anything else is shared the way wagmi does it.
export const keepLastGoodRead = (indexes?: readonly number[]) => (prev: unknown, next: unknown): unknown => {
  if (isFailedRefetch(prev as Reads, next as Reads, indexes)) {
    keptReads.add(prev as object);
    return prev;
  }
  if (typeof prev === "object" && prev !== null) keptReads.delete(prev);
  return structuralSharing(prev, next);
};
