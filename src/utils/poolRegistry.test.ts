import { describe, expect, it } from "vitest";
import { checkPool } from "@/utils/poolRegistry";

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
