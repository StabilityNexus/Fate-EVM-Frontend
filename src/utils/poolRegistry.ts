import { isAddressEqual, type Address } from "viem";
import { structuralSharing } from "wagmi/query";

export type PoolCheck = "verified" | "checking" | "unregistered" | "error";

// The factory only ever adds pools, so a shorter list comes from a node that is behind. The query keeps
// the longer list it already has, so a verified pool stays verified.
export const keepLongerList = (prev: unknown, next: unknown): unknown =>
  Array.isArray(prev) && Array.isArray(next) && next.length < prev.length ? prev : structuralSharing(prev, next);

// A pool in the loaded list stays verified while the list refreshes or a refresh fails.
export const checkPool = (
  poolId: Address,
  factoryPools: readonly Address[] | undefined,
  { isError, isFetching }: { isError: boolean; isFetching: boolean },
): PoolCheck => {
  if (factoryPools?.some((pool) => isAddressEqual(pool, poolId))) return "verified";
  if (isFetching) return "checking";
  if (isError) return "error";
  return factoryPools === undefined ? "checking" : "unregistered";
};

// A failed read leaves the address ambiguous, even if another factory matched.
export function findPoolNetwork(
  poolId: Address,
  networks: readonly { chainId: number; pools: readonly Address[] | undefined }[],
): number | "incomplete" | "ambiguous" | "unregistered" {
  if (!networks.length || networks.some(({ pools }) => !pools)) return "incomplete";
  const matches = networks.filter(({ pools }) => pools?.some((pool) => isAddressEqual(pool, poolId)));
  if (matches.length === 0) return "unregistered";
  return matches.length === 1 ? matches[0].chainId : "ambiguous";
}

// Only a finished lookup with no failed read picks the network, never a cached match.
export const foundPoolNetwork = (
  result: ReturnType<typeof findPoolNetwork> | null,
  { isFetching, isError }: { isFetching: boolean; isError: boolean },
): number | undefined => (typeof result === "number" && !isFetching && !isError ? result : undefined);
