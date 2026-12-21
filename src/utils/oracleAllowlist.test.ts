import { describe, expect, it, vi } from "vitest";
import { createPublicClient, custom, encodeAbiParameters, encodeErrorResult, encodeFunctionResult, ExecutionRevertedError, HttpRequestError, multicall3Abi, type Address, type PublicClient } from "viem";
import { sepolia } from "viem/chains";
import { ALLOWED_ORACLES, checkPoolOracle, CUSTOM_ORACLE, DENIED_ORACLES, DENIED_POOLS, getOracleVerdict, getPriceSource, recheckInterval, isNamedFeed, keepCheckedSource, UNKNOWN_PRICE_SOURCE } from "@/utils/oracleAllowlist";

// Real Sepolia values: pool 0xA052... uses the ETH / USD adapter from the Fate adapter factory.
const POOL: Address = "0xA0521aEEa7CcbeBefaAb86c89d91A4C818006e3C";
const ADAPTER: Address = "0x452dD35C7411Ec72aC33c2C7129e34ADDBe8060a";
const ETH_USD_FEED: Address = "0x694AA1769357215DE4FAC081bf1f309aDC325306";
const ZERO: Address = "0x0000000000000000000000000000000000000000";
const OTHER: Address = "0x00000000000000000000000000000000000000aa";

const reverted = () => new ExecutionRevertedError();
const rateLimited = () => new HttpRequestError({ url: "https://rpc.test", status: 429 });
const encodeAddress = (address: Address) => encodeAbiParameters([{ type: "address" }], [address]);

// Answers priceFeed() per oracle and priceFeedToAdapter() per feed, like the chain does.
const stubClient = (feeds: Record<string, Address>, adapters: Record<string, Address>, fail?: () => Error) =>
  ({
    call: async ({ to }: { to: Address }) => {
      if (fail) throw fail();
      const feed = feeds[to.toLowerCase()];
      return { data: feed ? encodeAddress(feed) : undefined };
    },
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly Address[] }) => {
      if (fail) throw fail();
      if (functionName === "priceFeedToAdapter") return adapters[(args?.[0] ?? ZERO).toLowerCase()] ?? ZERO;
      throw new Error(`unexpected ${functionName}`);
    },
  }) as unknown as PublicClient;

const chain = stubClient({ [ADAPTER.toLowerCase()]: ETH_USD_FEED }, { [ETH_USD_FEED.toLowerCase()]: ADAPTER });

describe("checkPoolOracle", () => {
  it("does not open a pool with a missing oracle", async () => {
    expect((await checkPoolOracle(chain, 11155111, POOL, ZERO)).listed).toBe(false);
  });

  it("trusts the Fate adapter for a listed Chainlink feed", async () => {
    expect(await checkPoolOracle(chain, 11155111, POOL, ADAPTER)).toEqual({ listed: true, name: "ETH / USD", feed: ETH_USD_FEED });
  });

  it("flags an oracle that claims a listed feed but is not the Fate adapter for it", async () => {
    const client = stubClient({ [OTHER]: ETH_USD_FEED }, { [ETH_USD_FEED.toLowerCase()]: ADAPTER });
    expect(await checkPoolOracle(client, 11155111, POOL, OTHER)).toEqual({ listed: true, name: CUSTOM_ORACLE, feed: null });
  });

  it("flags a Fate adapter that wraps a feed outside the list", async () => {
    const unlistedFeed: Address = "0x00000000000000000000000000000000000000cc";
    const client = stubClient({ [OTHER]: unlistedFeed }, { [unlistedFeed]: OTHER });
    expect(await checkPoolOracle(client, 11155111, POOL, OTHER)).toEqual({ listed: true, name: CUSTOM_ORACLE, feed: null });
  });

  it("flags an oracle with no price feed", async () => {
    expect(await checkPoolOracle(chain, 11155111, POOL, OTHER)).toEqual({ listed: true, name: CUSTOM_ORACLE, feed: null });
    expect(await checkPoolOracle(stubClient({}, {}, reverted), 11155111, POOL, OTHER)).toEqual({ listed: true, name: CUSTOM_ORACLE, feed: null });
  });

  it("does not trust a feed on a chain without the Fate adapter factory", async () => {
    expect(await checkPoolOracle(chain, 1, POOL, ADAPTER)).toEqual({ listed: true, name: CUSTOM_ORACLE, feed: null });
  });

  it("keeps the pool open with an Unknown price source when the RPC fails", async () => {
    expect(await checkPoolOracle(stubClient({}, {}, rateLimited), 11155111, POOL, ADAPTER)).toEqual({ listed: true, name: UNKNOWN_PRICE_SOURCE, feed: null });
  });

  it("does not list a pool or an oracle that Fate denies", async () => {
    const pools = DENIED_POOLS as Record<number, Address[]>;
    const oracles = DENIED_ORACLES as Record<number, Address[]>;
    const previousPools = pools[11155111];
    const previousOracles = oracles[11155111];
    pools[11155111] = [POOL];
    try {
      expect((await checkPoolOracle(chain, 11155111, POOL, ADAPTER)).listed).toBe(false);
    } finally {
      pools[11155111] = previousPools;
    }
    oracles[11155111] = [ADAPTER];
    try {
      expect((await checkPoolOracle(chain, 11155111, POOL, ADAPTER)).listed).toBe(false);
    } finally {
      oracles[11155111] = previousOracles;
    }
  });
});

// With an allowlist set, an oracle outside it is listed only when it is a Fate adapter.
const withAllowlist = async (run: () => Promise<void>) => {
  const allowed = ALLOWED_ORACLES as Record<number, Address[]>;
  const previous = allowed[11155111];
  allowed[11155111] = [OTHER];
  try {
    await run();
  } finally {
    allowed[11155111] = previous;
  }
};

describe("getOracleVerdict with an allowlist", () => {
  it("trusts the Fate adapter for its feed", () => withAllowlist(async () => {
    expect(await getOracleVerdict(chain, 11155111, ADAPTER)).toEqual({ trusted: true, reason: "known-factory" });
  }));

  it("does not list an oracle whose priceFeed() reverts or is not the adapter", () => withAllowlist(async () => {
    const claimant: Address = "0x00000000000000000000000000000000000000bb";
    expect(await getOracleVerdict(stubClient({}, {}, reverted), 11155111, claimant)).toEqual({ trusted: false, reason: "not-listed" });
    expect(await getOracleVerdict(stubClient({ [claimant]: ETH_USD_FEED }, { [ETH_USD_FEED.toLowerCase()]: ADAPTER }), 11155111, claimant))
      .toEqual({ trusted: false, reason: "not-listed" });
  }));

  it("reports an RPC failure as unavailable, not as unlisted", () => withAllowlist(async () => {
    expect(await getOracleVerdict(stubClient({}, {}, rateLimited), 11155111, ADAPTER)).toEqual({ trusted: false, reason: "unavailable" });
  }));

  it("makes checkPoolOracle throw on an RPC failure so a recheck keeps the checked result", () => withAllowlist(async () => {
    await expect(checkPoolOracle(stubClient({}, {}, rateLimited), 11155111, POOL, ADAPTER)).rejects.toThrow();
    expect(await checkPoolOracle(stubClient({}, {}, reverted), 11155111, POOL, ADAPTER)).toEqual({ listed: false, name: UNKNOWN_PRICE_SOURCE, feed: null });
  }));
});

describe("recheckInterval", () => {
  it("rechecks an Unknown price source however long it stays Unknown", () => {
    expect(recheckInterval({ oracle: ADAPTER, name: UNKNOWN_PRICE_SOURCE })).toBe(15_000);
  });

  it("stops once the price source is named or the pool is not listed", () => {
    expect(recheckInterval({ oracle: ADAPTER, name: "ETH / USD" })).toBe(false);
    expect(recheckInterval({ oracle: ADAPTER, name: CUSTOM_ORACLE })).toBe(false);
    expect(recheckInterval(null)).toBe(false);
    expect(recheckInterval(undefined)).toBe(false);
  });
});

describe("keepCheckedSource", () => {
  const named = { oracle: ADAPTER, name: "ETH / USD" };
  const unknown = { oracle: ADAPTER, name: UNKNOWN_PRICE_SOURCE };

  it("keeps a checked name when a recheck cannot reach the price source", () => {
    expect(keepCheckedSource(named, unknown)).toBe(named);
  });

  it("closes a listed pool when a recheck says it is not listed", () => {
    expect(keepCheckedSource(named, null)).toBeNull();
    expect(keepCheckedSource(unknown, null)).toBeNull();
  });

  it("takes the new result when the oracle changed or the lookup worked", () => {
    const other = { oracle: OTHER, name: UNKNOWN_PRICE_SOURCE };
    expect(keepCheckedSource(named, other)).toBe(other);
    expect(keepCheckedSource(unknown, named)).toBe(named);
    expect(keepCheckedSource(undefined, unknown)).toBe(unknown);
    expect(keepCheckedSource(undefined, null)).toBeNull();
  });
});

describe("getPriceSource", () => {
  it("names the Fate adapter of a listed Chainlink feed", async () => {
    expect(await getPriceSource(chain, 11155111, ADAPTER)).toEqual({ name: "ETH / USD", feed: ETH_USD_FEED });
  });

  it("calls an oracle custom when it only claims a listed feed", async () => {
    const claimant = stubClient({ [OTHER]: ETH_USD_FEED }, { [ETH_USD_FEED.toLowerCase()]: ADAPTER });
    expect(await getPriceSource(claimant, 11155111, OTHER)).toEqual({ name: CUSTOM_ORACLE, feed: null });
  });

  it("calls a Fate adapter on an unlisted feed custom", async () => {
    const unlistedFeed: Address = "0x00000000000000000000000000000000000000cc";
    const client = stubClient({ [OTHER]: unlistedFeed }, { [unlistedFeed]: OTHER });
    expect(await getPriceSource(client, 11155111, OTHER)).toEqual({ name: CUSTOM_ORACLE, feed: null });
  });

  it("calls an oracle custom when priceFeed() is empty or reverts", async () => {
    expect(await getPriceSource(chain, 11155111, OTHER)).toEqual({ name: CUSTOM_ORACLE, feed: null });
    expect(await getPriceSource(stubClient({}, {}, reverted), 11155111, ADAPTER)).toEqual({ name: CUSTOM_ORACLE, feed: null });
  });

  it("gives no feed name on a chain without the Fate adapter factory", async () => {
    expect(await getPriceSource(chain, 1, ADAPTER)).toEqual({ name: CUSTOM_ORACLE, feed: null });
  });

  it("says Unknown when the pool's oracle() read failed", async () => {
    expect(await getPriceSource(chain, 11155111, ZERO)).toEqual({ name: UNKNOWN_PRICE_SOURCE, feed: null });
    expect(await getPriceSource(chain, 11155111, undefined)).toEqual({ name: UNKNOWN_PRICE_SOURCE, feed: null });
  });

  it("says Unknown, not custom, when the RPC fails", async () => {
    expect(await getPriceSource(stubClient({}, {}, rateLimited), 11155111, ADAPTER)).toEqual({ name: UNKNOWN_PRICE_SOURCE, feed: null });
  });

  it("says Unknown when only the adapter lookup fails", async () => {
    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === "priceFeedToAdapter") throw rateLimited();
      throw new Error(`unexpected ${functionName}`);
    });
    const client = {
      call: async () => ({ data: encodeAddress(ETH_USD_FEED) }),
      readContract,
    } as unknown as PublicClient;
    expect(await getPriceSource(client, 11155111, ADAPTER)).toEqual({ name: UNKNOWN_PRICE_SOURCE, feed: null });
    expect(readContract).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      address: FACTORY, functionName: "priceFeedToAdapter", args: [ETH_USD_FEED],
    }));
  });

  it("keeps custom and unknown sources out of the feed filter", () => {
    expect(isNamedFeed("ETH / USD")).toBe(true);
    expect(isNamedFeed(CUSTOM_ORACLE)).toBe(false);
    expect(isNamedFeed(UNKNOWN_PRICE_SOURCE)).toBe(false);
  });
});

const FACTORY: Address = "0xe6afb97bab25bb9623246cc18ce624a9821cc2bd";
type EthCall = { to: string; data: string };
const MULTICALL3 = sepolia.contracts.multicall3.address.toLowerCase();
const nodeClient = (answer: (call: EthCall) => unknown, multicall = false) =>
  createPublicClient({
    chain: sepolia,
    batch: multicall ? { multicall: true } : undefined,
    ccipRead: false,
    transport: custom({ request: async ({ method, params }) => (method === "eth_call" ? answer((params as [EthCall])[0]) : null) }, { retryCount: 0 }),
  }) as PublicClient;
const rpcError = (code: number, message: string, data?: string) => () => { throw Object.assign(new Error(message), { code, data }); };
const aggregate3 = (results: { success: boolean; returnData: `0x${string}` }[]) =>
  encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results });

describe("getPriceSource with viem's error mapping", () => {
  it("names a real Fate adapter", async () => {
    const node = nodeClient(({ to }) => (to.toLowerCase() === FACTORY ? encodeAddress(ADAPTER) : encodeAddress(ETH_USD_FEED)));
    expect(await getPriceSource(node, 11155111, ADAPTER)).toEqual({ name: "ETH / USD", feed: ETH_USD_FEED });
  });

  it("calls empty, short, reverted or out of gas priceFeed() calls custom", async () => {
    const answers = [() => "0x", () => "0x1234", rpcError(3, "execution reverted", "0x"), rpcError(-32000, "execution reverted"), rpcError(-32000, "out of gas")];
    for (const answer of answers) expect((await getPriceSource(nodeClient(answer), 11155111, OTHER)).name).toBe(CUSTOM_ORACLE);
  });

  it("reads priceFeed() alone with a gas cap so a costly oracle cannot hold up the batch", async () => {
    const calls: (EthCall & { gas?: string })[] = [];
    const node = nodeClient((call) => {
      calls.push(call);
      return call.to.toLowerCase() === MULTICALL3 ? aggregate3([{ success: true, returnData: encodeAddress(ADAPTER) }]) : encodeAddress(ETH_USD_FEED);
    }, true);
    expect((await getPriceSource(node, 11155111, ADAPTER)).name).toBe("ETH / USD");
    expect(BigInt(calls.find((call) => call.to.toLowerCase() === ADAPTER.toLowerCase())?.gas ?? 0)).toBe(BigInt(100_000));
  });

  it("says Unknown for RPC errors that readContract files as reverts", async () => {
    for (const answer of [rpcError(-32603, "Internal error"), rpcError(-32603, "Internal error", "0x"), rpcError(-32603, "busy", "busy")]) {
      expect((await getPriceSource(nodeClient(answer), 11155111, ADAPTER)).name).toBe(UNKNOWN_PRICE_SOURCE);
      expect((await getPriceSource(nodeClient(answer, true), 11155111, ADAPTER)).name).toBe(UNKNOWN_PRICE_SOURCE);
    }
  });

  it("says Unknown when the batched adapter lookup comes back broken", async () => {
    const node = nodeClient(({ to }) => (to.toLowerCase() === MULTICALL3 ? "0x1234" : encodeAddress(ETH_USD_FEED)), true);
    expect((await getPriceSource(node, 11155111, ADAPTER)).name).toBe(UNKNOWN_PRICE_SOURCE);
  });

  it("does not follow an OffchainLookup revert to the oracle's URL", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const lookup = encodeErrorResult({
      abi: [{ type: "error", name: "OffchainLookup", inputs: [{ type: "address" }, { type: "string[]" }, { type: "bytes" }, { type: "bytes4" }, { type: "bytes" }] }],
      errorName: "OffchainLookup",
      args: [OTHER, ["https://example.test/{data}"], "0x", "0x12345678", "0x"],
    });
    try {
      expect((await getPriceSource(nodeClient(rpcError(3, "execution reverted", lookup)), 11155111, OTHER)).name).toBe(CUSTOM_ORACLE);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
