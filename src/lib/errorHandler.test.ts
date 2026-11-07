import { describe, expect, it } from "vitest";
import { http, parseAbi } from "viem";
import { polygon, sepolia } from "viem/chains";
import { createConfig, createConnector } from "wagmi";
import { connect, getConnectorClient, writeContract } from "wagmi/actions";
import { isChainMismatchError } from "@/lib/errorHandler";

const WALLET = "0x0000000000000000000000000000000000000001";
const POOL = "0x9a89A1eC7BE0c6A5DeC5FB759420CBB230A456Ef";

// A wallet that sits on Sepolia, used through wagmi like the pool page does.
const walletOnSepolia = async () => {
  const provider = {
    request: async ({ method }: { method: string }) => {
      if (method === "eth_chainId") return `0x${sepolia.id.toString(16)}`;
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [WALLET];
      throw new Error(`unexpected ${method}`);
    },
  };
  const connector = createConnector(() => ({
    id: "test", name: "test", type: "injected",
    connect: async (parameters?: { chainId?: number }) => ({ accounts: [WALLET], chainId: parameters?.chainId ?? sepolia.id }) as never,
    disconnect: async () => {},
    getAccounts: async () => [WALLET],
    getChainId: async () => sepolia.id,
    getProvider: async () => provider,
    isAuthorized: async () => true,
    onAccountsChanged: () => {},
    onChainChanged: () => {},
    onDisconnect: () => {},
  }));
  const config = createConfig({ chains: [sepolia, polygon], connectors: [connector], transports: { [sepolia.id]: http(), [polygon.id]: http() } });
  await connect(config, { connector: config.connectors[0] });
  return config;
};

const errorOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error("expected a failure");
};

describe("isChainMismatchError", () => {
  it("spots a Polygon write from a wallet on Sepolia, inside the contract error", async () => {
    const config = await walletOnSepolia();
    const err = await errorOf(() => writeContract(config, { address: POOL, abi: parseAbi(["function rebalance()"]), functionName: "rebalance", chainId: polygon.id }));
    expect((err as Error).name).not.toBe("ChainMismatchError");
    expect(isChainMismatchError(err)).toBe(true);
  });

  it("spots the chain check done before signing a permit", async () => {
    const config = await walletOnSepolia();
    const err = await errorOf(() => getConnectorClient(config, { chainId: polygon.id }));
    expect(isChainMismatchError(err)).toBe(true);
  });

  it("leaves other failures to the existing messages", () => {
    expect(isChainMismatchError(new Error("User rejected the request."))).toBe(false);
    expect(isChainMismatchError({ name: "ContractFunctionExecutionError", cause: { name: "InsufficientFundsError" } })).toBe(false);
    expect(isChainMismatchError(undefined)).toBe(false);
  });

  it("stops on an error whose cause points back at itself", () => {
    const looped: { name: string; cause?: unknown } = { name: "Error" };
    looped.cause = looped;
    expect(isChainMismatchError(looped)).toBe(false);
  });
});
