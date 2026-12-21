import { isAddressEqual, type Address } from "viem";

export type PoolCheck = "verified" | "checking" | "unregistered" | "error";

// The factory only ever adds pools, so a pool found in any loaded list stays verified.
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
