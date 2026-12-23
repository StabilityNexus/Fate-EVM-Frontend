import { BaseError, decodeFunctionResult, encodeFunctionData, ExecutionRevertedError, isAddress, isAddressEqual, zeroAddress } from "viem";
import type { Address, Hex, PublicClient } from "viem";
import { ChainlinkAdapterFactories } from "./addresses";
import { ChainlinkAdapterFactoryABI } from "./abi/ChainlinkAdapterFactory";
import { ChainlinkOracleABI } from "./abi/ChainlinkOracle";
import { getPriceFeedName } from "./supportedChainFeed";
import { logger } from "@/lib/logger";

// The factory accepts any oracle, so the frontend decides which pools to show.
// Deny always wins. An empty allowlist shows every oracle that is not denied.
export const ALLOWED_ORACLES: Record<number, readonly Address[]> = {
  11155111: [],
  137: [],
};

export const DENIED_ORACLES: Record<number, readonly Address[]> = {
  11155111: [],
  137: [],
};

// Pools to hide even when their oracle is fine.
export const DENIED_POOLS: Record<number, readonly Address[]> = {
  11155111: [],
  137: [],
};

export type OracleVerdict =
  | { trusted: true; reason: "allowed" | "known-factory" | "open-list" }
  | { trusted: false; reason: "denied" | "not-listed" | "unavailable" };

const includes = (list: readonly Address[] | undefined, oracle: Address): boolean =>
  isAddress(oracle) && !!list?.some((entry) => isAddressEqual(entry, oracle));

// Price feed -> adapter, so pools that share a feed only ask the factory once.
const adapterByFeed = new Map<string, Promise<Address>>();

// Null when priceFeed() reverts, runs out of gas or returns bad data. readContract would call some RPC
// errors (-32603) reverts too. The gas cap keeps a costly oracle short and out of the shared multicall batch.
const readPriceFeed = async (client: PublicClient, oracle: Address): Promise<Address | null> => {
  let data: Hex | undefined;
  try {
    ({ data } = await client.call({ to: oracle, data: encodeFunctionData({ abi: ChainlinkOracleABI, functionName: "priceFeed" }), gas: BigInt(100_000) }));
  } catch (error) {
    if (error instanceof BaseError && (error.walk((e) => e instanceof ExecutionRevertedError) || /\bout of gas\b/i.test(error.details))) return null;
    throw error;
  }
  try {
    return decodeFunctionResult({ abi: ChainlinkOracleABI, functionName: "priceFeed", data: data ?? "0x" }) as Address;
  } catch {
    return null;
  }
};

// True when the oracle is the adapter our own factory created for its price feed.
// A revert or bad data means it is not; an RPC error is thrown.
const isFromKnownFactory = async (
  client: PublicClient,
  chainId: number,
  oracle: Address,
): Promise<boolean> => {
  const factory = ChainlinkAdapterFactories[chainId];
  if (!factory) return false;

  const feed = await readPriceFeed(client, oracle);
  if (!feed) return false;

  const key = `${chainId}:${feed.toLowerCase()}`;
  let adapter = adapterByFeed.get(key);
  if (!adapter) {
    adapter = client.readContract({
      address: factory,
      abi: ChainlinkAdapterFactoryABI,
      functionName: "priceFeedToAdapter",
      args: [feed],
    }) as Promise<Address>;
    adapterByFeed.set(key, adapter);
    // A failed or empty lookup must not stick, or the oracle stays untrusted after its adapter exists.
    adapter.then(
      (found) => { if (isAddressEqual(found, zeroAddress)) adapterByFeed.delete(key); },
      () => adapterByFeed.delete(key),
    );
  }

  const cached = await adapter;
  return !isAddressEqual(cached, zeroAddress) && isAddressEqual(cached, oracle);
};

export const isPoolDenied = (chainId: number, pool: Address): boolean => includes(DENIED_POOLS[chainId], pool);

export const getOracleVerdict = async (
  client: PublicClient,
  chainId: number,
  oracle: Address,
): Promise<OracleVerdict> => {
  if (includes(DENIED_ORACLES[chainId], oracle)) return { trusted: false, reason: "denied" };

  const allowed = ALLOWED_ORACLES[chainId] ?? [];
  if (allowed.length === 0) return { trusted: true, reason: "open-list" };
  if (includes(allowed, oracle)) return { trusted: true, reason: "allowed" };

  try {
    if (await isFromKnownFactory(client, chainId, oracle)) return { trusted: true, reason: "known-factory" };
  } catch (error) {
    logger.warn(`Could not check whether oracle ${oracle} is a Fate adapter`, { chainId, error });
    return { trusted: false, reason: "unavailable" };
  }
  return { trusted: false, reason: "not-listed" };
};

// The adapter factory wraps any contract, so the oracle must be our adapter for a listed feed.
// Returns that feed or null. A revert means a custom oracle; an RPC error is thrown.
const getAdaptedListedFeed = async (client: PublicClient, chainId: number, oracle: Address): Promise<Address | null> => {
  const factory = ChainlinkAdapterFactories[chainId];
  if (!factory) return null;
  const feed = await readPriceFeed(client, oracle);
  if (!feed) return null;
  if (getPriceFeedName(feed, chainId) === "Unknown") return null;
  const adapter = (await client.readContract({ address: factory, abi: ChainlinkAdapterFactoryABI, functionName: "priceFeedToAdapter", args: [feed] })) as Address;
  return isAddressEqual(adapter, oracle) ? feed : null;
};

export const CUSTOM_ORACLE = "Custom oracle";
export const UNKNOWN_PRICE_SOURCE = "Unknown";

export type PriceSource = { name: string; feed: Address | null };

// Explore, Portfolio and the pool page name a pool's price source with this. A failed read gives "Unknown", never "Custom oracle".
export const getPriceSource = async (client: PublicClient, chainId: number, oracle: Address | undefined): Promise<PriceSource> => {
  if (!oracle || !isAddress(oracle) || isAddressEqual(oracle, zeroAddress)) return { name: UNKNOWN_PRICE_SOURCE, feed: null }; // oracle() read failed
  try {
    const feed = await getAdaptedListedFeed(client, chainId, oracle);
    return feed ? { name: getPriceFeedName(feed, chainId), feed } : { name: CUSTOM_ORACLE, feed: null };
  } catch (error) {
    logger.warn(`Could not check the price feed of oracle ${oracle}`, { chainId, error });
    return { name: UNKNOWN_PRICE_SOURCE, feed: null };
  }
};

export const isNamedFeed = (name: string): boolean => name !== CUSTOM_ORACLE && name !== UNKNOWN_PRICE_SOURCE;

export type CheckedSource = { oracle: Address; name: string } | null;

// A recheck that cannot name the price source keeps the name already checked. A recheck that cannot
// tell whether the pool is listed throws, so the query keeps its data. Null is a real answer and replaces it.
export const keepCheckedSource = (prev: CheckedSource | undefined, next: CheckedSource): CheckedSource =>
  prev && next && isAddressEqual(prev.oracle, next.oracle) && next.name === UNKNOWN_PRICE_SOURCE ? prev : next;

// A price source shown as Unknown is checked again every 15 seconds until it can be named.
export const recheckInterval = (source: CheckedSource | undefined): number | false =>
  source?.name === UNKNOWN_PRICE_SOURCE ? 15_000 : false;

// The pool page opens only pools Explore would list. A price source that cannot be checked is
// named "Unknown" and does not block the pool, as in Explore and Portfolio. A listing check that
// cannot reach the chain throws instead of calling the pool unlisted.
export const checkPoolOracle = async (
  client: PublicClient,
  chainId: number,
  pool: Address,
  oracle: Address,
): Promise<{ listed: boolean } & PriceSource> => {
  const unlisted = { listed: false, name: UNKNOWN_PRICE_SOURCE, feed: null };
  if (!isAddress(oracle) || isAddressEqual(oracle, zeroAddress) || isPoolDenied(chainId, pool)) return unlisted;
  const verdict = await getOracleVerdict(client, chainId, oracle);
  if (verdict.reason === "unavailable") throw new Error(`Could not check whether oracle ${oracle} is listed`);
  if (!verdict.trusted) return unlisted;
  return { listed: true, ...(await getPriceSource(client, chainId, oracle)) };
};
