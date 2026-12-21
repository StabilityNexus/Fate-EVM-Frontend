import { describe, expect, it, vi } from "vitest";
import { createPublicClient, custom, encodeAbiParameters, encodeErrorResult, encodeFunctionResult, ExecutionRevertedError, HttpRequestError, multicall3Abi, type Address, type PublicClient } from "viem";
import { sepolia } from "viem/chains";
import { checkPoolOracle, CUSTOM_ORACLE, DENIED_ORACLES, DENIED_POOLS, getPriceSource, isNamedFeed, UNKNOWN_PRICE_SOURCE } from "@/utils/oracleAllowlist";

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
    expect(await checkPoolOracle(chain, 11155111, POOL, ADAPTER)).toEqual({ listed: true, feed: ETH_USD_FEED });
  });

  it("flags an oracle that claims a listed feed but is not the Fate adapter for it", async () => {
    const client = stubClient({ [OTHER]: ETH_USD_FEED }, { [ETH_USD_FEED.toLowerCase()]: ADAPTER });
    expect(await checkPoolOracle(client, 11155111, POOL, OTHER)).toEqual({ listed: true, feed: null });
  });

  it("flags a Fate adapter that wraps a feed outside the list", async () => {
    const fakeFeed: Address = "0x00000000000000000000000000000000000000cc";
    const client = stubClient({ [OTHER]: fakeFeed }, { [fakeFeed]: OTHER });
    expect(await checkPoolOracle(client, 11155111, POOL, OTHER)).toEqual({ listed: true, feed: null });
  });

  it("flags an oracle with no price feed", async () => {
    expect(await checkPoolOracle(chain, 11155111, POOL, OTHER)).toEqual({ listed: true, feed: null });
    expect(await checkPoolOracle(stubClient({}, {}, reverted), 11155111, POOL, OTHER)).toEqual({ listed: true, feed: null });
  });

  it("does not trust a feed on a chain without the Fate adapter factory", async () => {
    expect(await checkPoolOracle(chain, 1, POOL, ADAPTER)).toEqual({ listed: true, feed: null });
  });

  it("throws on an RPC failure so the page retries instead of warning", async () => {
    await expect(checkPoolOracle(stubClient({}, {}, rateLimited), 11155111, POOL, ADAPTER)).rejects.toThrow("HTTP request failed");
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

describe("getPriceSource", () => {
  it("names the Fate adapter of a listed Chainlink feed", async () => {
    expect(await getPriceSource(chain, 11155111, ADAPTER)).toEqual({ name: "ETH / USD", feed: ETH_USD_FEED });
  });

  it("calls an oracle custom when it only claims a listed feed", async () => {
    const spoof = stubClient({ [OTHER]: ETH_USD_FEED }, { [ETH_USD_FEED.toLowerCase()]: ADAPTER });
    expect(await getPriceSource(spoof, 11155111, OTHER)).toEqual({ name: CUSTOM_ORACLE, feed: null });
  });

  it("calls a Fate adapter on a fake feed custom", async () => {
    const fakeFeed: Address = "0x00000000000000000000000000000000000000cc";
    const client = stubClient({ [OTHER]: fakeFeed }, { [fakeFeed]: OTHER });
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

  it("calls empty, short or reverted priceFeed() data custom", async () => {
    const answers = [() => "0x", () => "0x1234", rpcError(3, "execution reverted", "0x"), rpcError(-32000, "execution reverted")];
    for (const answer of answers) expect((await getPriceSource(nodeClient(answer), 11155111, OTHER)).name).toBe(CUSTOM_ORACLE);
  });

  it("reads priceFeed() alone with a gas cap so a costly oracle cannot hold up the batch", async () => {
    const calls: (EthCall & { gas?: string })[] = [];
    const node = nodeClient((call) => {
      calls.push(call);
      return call.to.toLowerCase() === MULTICALL3 ? aggregate3([{ success: true, returnData: encodeAddress(ADAPTER) }]) : encodeAddress(ETH_USD_FEED);
    }, true);
    expect((await getPriceSource(node, 11155111, ADAPTER)).name).toBe("ETH / USD");
    expect(calls.find((call) => call.to.toLowerCase() === ADAPTER.toLowerCase())?.gas).toBeDefined();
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
