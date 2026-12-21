import { describe, expect, it } from "vitest";
import { checkPool, findPoolNetwork, foundPoolNetwork, keepLongerList } from "@/utils/poolRegistry";

// Pools from the Sepolia factory in src/utils/addresses.ts.
const FACTORY_POOL = "0xA0521aEEa7CcbeBefaAb86c89d91A4C818006e3C";
const FACTORY_POOLS = ["0x75ae8295ddaDb8b27888AFDE5D0Ee29bBebF99dB", FACTORY_POOL] as const;
// A contract address the factory did not create.
const OTHER_CONTRACT = "0x1111111111111111111111111111111111111111";

const settled = { isError: false, isFetching: false };

describe("checkPool", () => {
  it("refuses a pool the factory did not create", () => {
    expect(checkPool(OTHER_CONTRACT, FACTORY_POOLS, settled)).toBe("unregistered");
  });

  it("opens a pool from the factory list", () => {
    expect(checkPool(FACTORY_POOL, FACTORY_POOLS, settled)).toBe("verified");
  });

  it("keeps a verified pool open while the list refreshes after a trade", () => {
    expect(checkPool(FACTORY_POOL, FACTORY_POOLS, { isError: false, isFetching: true })).toBe("verified");
  });

  it("matches the address whatever its letter case", () => {
    expect(checkPool(FACTORY_POOL.toLowerCase() as `0x${string}`, FACTORY_POOLS, settled)).toBe("verified");
  });

  it("waits while the factory list loads or refreshes", () => {
    expect(checkPool(OTHER_CONTRACT, undefined, { isError: false, isFetching: true })).toBe("checking");
    expect(checkPool(OTHER_CONTRACT, FACTORY_POOLS, { isError: false, isFetching: true })).toBe("checking");
  });

  it("waits when no list has arrived yet", () => {
    expect(checkPool(OTHER_CONTRACT, undefined, settled)).toBe("checking");
  });

  it("waits while a failed read is retried", () => {
    expect(checkPool(FACTORY_POOL, undefined, { isError: true, isFetching: true })).toBe("checking");
  });

  it("refuses when the factory cannot be read", () => {
    expect(checkPool(FACTORY_POOL, undefined, { isError: true, isFetching: false })).toBe("error");
    expect(checkPool(OTHER_CONTRACT, FACTORY_POOLS, { isError: true, isFetching: false })).toBe("error");
  });

  it("keeps a verified pool open when a later refresh fails", () => {
    expect(checkPool(FACTORY_POOL, FACTORY_POOLS, { isError: true, isFetching: false })).toBe("verified");
  });
});

describe("findPoolNetwork", () => {
  const sepolia = { chainId: 11155111, pools: FACTORY_POOLS };
  const polygon = { chainId: 137, pools: [OTHER_CONTRACT] } as const;

  it("opens the only matching factory regardless of order or address case", () => {
    expect(findPoolNetwork(OTHER_CONTRACT, [sepolia, polygon])).toBe(137);
    expect(findPoolNetwork(FACTORY_POOL.toLowerCase() as `0x${string}`, [polygon, sepolia])).toBe(11155111);
  });

  it("asks for a network when both factories contain the address", () => {
    expect(findPoolNetwork(FACTORY_POOL, [sepolia, { ...polygon, pools: FACTORY_POOLS }])).toBe("ambiguous");
  });

  it("does not infer a network from partial data", () => {
    const failed = { ...polygon, pools: undefined };
    expect(findPoolNetwork(FACTORY_POOL, [sepolia, failed])).toBe("incomplete");
    expect(findPoolNetwork(OTHER_CONTRACT, [sepolia, failed])).toBe("incomplete");
    expect(findPoolNetwork(OTHER_CONTRACT, [])).toBe("incomplete");
  });

  it("rejects addresses missing from all factory lists", () => {
    expect(findPoolNetwork(OTHER_CONTRACT, [sepolia, { ...polygon, pools: [] }])).toBe("unregistered");
  });
});

describe("keepLongerList", () => {
  it("keeps the longer list when a node that is behind answers with fewer pools", () => {
    const loaded = [...FACTORY_POOLS];
    expect(keepLongerList(loaded, [FACTORY_POOLS[0]])).toBe(loaded);
    expect(checkPool(FACTORY_POOL, keepLongerList(loaded, [FACTORY_POOLS[0]]) as readonly `0x${string}`[], settled)).toBe("verified");
  });

  it("takes a list with new pools or the first list", () => {
    const grown = [...FACTORY_POOLS, OTHER_CONTRACT];
    expect(keepLongerList([...FACTORY_POOLS], grown)).toEqual(grown);
    expect(keepLongerList(undefined, [...FACTORY_POOLS])).toEqual([...FACTORY_POOLS]);
  });
});

describe("foundPoolNetwork", () => {
  it("waits for the fresh lists before using a match", () => {
    expect(foundPoolNetwork(137, { isFetching: true, isError: false })).toBeUndefined();
    expect(foundPoolNetwork(137, { isFetching: false, isError: false })).toBe(137);
  });

  it("does not use a match from a lookup that failed", () => {
    expect(foundPoolNetwork(137, { isFetching: false, isError: true })).toBeUndefined();
  });

  it("has nothing to use without a single match", () => {
    for (const result of [null, "incomplete", "ambiguous", "unregistered"] as const) {
      expect(foundPoolNetwork(result, { isFetching: false, isError: false })).toBeUndefined();
    }
  });
});
