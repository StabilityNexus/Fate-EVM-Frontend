'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { RefreshCw, Wrench, TrendingUp, TrendingDown } from 'lucide-react';
import {
  useAccount,
  useWalletClient,
  useReadContract,
  useReadContracts,
  useWriteContract,
  useWaitForTransactionReceipt,
  useBalance,
  usePublicClient,
  useSignTypedData,
  useConfig
} from 'wagmi';
import { formatUnits, parseUnits, type Address, type PublicClient, createPublicClient, isAddress, BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError } from 'viem';
import { PredictionPoolABI } from '@/utils/abi/PredictionPool';
import { CoinABI } from '@/utils/abi/Coin';
import { ERC20ABI } from '@/utils/abi/ERC20';
import { IOracleABI } from '@/utils/abi/IOracle';
import { PredictionPoolFactoryABI } from '@/utils/abi/PredictionPoolFactory';
import { checkPool, findPoolNetwork, foundPoolNetwork, keepLongerList } from '@/utils/poolRegistry';
import { isRetryingAfterError, keepLastGoodRead, readFailed, readsOutOfDate, refreshFailed, retryOnError, retryReadInterval } from '@/utils/readResults';
import { checkPoolOracle, isPoolDenied, isNamedFeed, keepCheckedSource, recheckInterval, CUSTOM_ORACLE, type CheckedSource } from '@/utils/oracleAllowlist';
import { NativeCurrencyHelperABI } from '@/utils/abi/NativeCurrencyHelper';
import { toast } from 'sonner';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Loading } from '@/components/ui/loading';
import { formatNumber, formatNumberDown } from '@/utils/format';
import { validateTransactionInput } from '@/lib/validation';
import { withErrorHandling, createTransactionError, getShortErrorMessage, isChainMismatchError } from '@/lib/errorHandler';
import { estimateBuy, DENOMINATOR, type BuyQuoteFailure } from '@/lib/estimateBuy';
import { estimateSell, type SellQuoteFailure } from '@/lib/estimateSell';
import { applySlippage, isSlippageError, SLIPPAGE_LABEL, SLIPPAGE_MESSAGE } from '@/lib/slippage';

import TradingViewWidget from '@/components/ui/TradingViewWidget';
import Navbar from '@/components/layout/Navbar';
import { useTheme } from "next-themes";
import { Info } from 'lucide-react';
import { logger } from "@/lib/logger";
import { getChainConfig } from "@/utils/chainConfig";
import { FatePoolFactories, WrappedNatives, NativeHelpers, NATIVE_BUY_GAS, NATIVE_SELL_GAS } from "@/utils/addresses";
import { buildPermitTypedData, splitPermitSignature, permitDeadline } from "@/lib/permit";
import { getTransport, getScanTransport, getScanChunkSize } from "@/utils/rpcTransport";
import { scanLogsChunked, getAbiEvent } from "@/lib/scanLogs";
import { isWrongNetwork, networkChoices, poolHref, resolvePoolChainId } from "@/utils/poolRoute";
import { config } from "@/utils/wagmiConfig";
import { getConnectorClient } from "wagmi/actions";

// Coin reverts pass through the helper unchanged, so viem needs the coin's errors to name them.
const NATIVE_HELPER_CALL_ABI = [
  ...NativeCurrencyHelperABI,
  ...CoinABI.filter((item) => item.type === 'error'),
];

// Every contract read and balance on the page, for a refresh after a trade, rebalance or click.
const isPageRead = (query: { queryKey: readonly unknown[] }) =>
  ['readContract', 'readContracts', 'balance'].includes(query.queryKey[0] as string);



// Positions of baseToken, bullCoin, bearCoin and oracle in the pool read.
const POOL_CORE_READS = [0, 1, 2, 4] as const;

// Each read names the pool's chain (useReadContracts ignores a top-level chainId).
const usePool = (poolId: Address, chainId: number, isConnected: boolean) => {
  const { address } = useAccount();

  const [pool, setPool] = useState<{
    id: { id: string };
    name: string;
    asset_address: string;
    oracle_address: string;
    current_price: number;
    bull_reserve: bigint;
    bear_reserve: bigint;
    bull_token: { id: string; fields: { symbol: string; total_supply: bigint; name: string } };
    bear_token: { id: string; fields: { symbol: string; total_supply: bigint; name: string } };
    vault_creator: string;
    creator_fee: number;
    mint_fee: number;
    burn_fee: number;
    treasury_fee: number;
    mint_fee_rate?: bigint;
    burn_fee_rate?: bigint;
    creator_fee_rate?: bigint;
    treasury_fee_rate?: bigint;
    previous_price?: bigint;
    oracle_price?: bigint;
    leverage?: bigint;
    bull_percentage: number;
    bear_percentage: number;
    base_decimals: number;
    base_symbol: string;
    chainId: number;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const poolQuery = useReadContracts({
    contracts: [
      { address: poolId, abi: PredictionPoolABI, functionName: 'baseToken', chainId },
      { address: poolId, abi: PredictionPoolABI, functionName: 'bullCoin', chainId },
      { address: poolId, abi: PredictionPoolABI, functionName: 'bearCoin', chainId },
      { address: poolId, abi: PredictionPoolABI, functionName: 'previousPrice', chainId },
      { address: poolId, abi: PredictionPoolABI, functionName: 'oracle', chainId },
      { address: poolId, abi: PredictionPoolABI, functionName: 'poolName', chainId },
      { address: poolId, abi: PredictionPoolABI, functionName: 'leverage', chainId },
    ],
    query: {
      structuralSharing: keepLastGoodRead(POOL_CORE_READS),
      // A failed read is tried again on the same schedule as the token reads below.
      refetchInterval: retryReadInterval(POOL_CORE_READS),
    },
  });
  const { data: poolData, error: poolQueryError, refetch: refetchPool } = poolQuery;
  const loadedRef = useRef(false);

  const baseToken = poolData?.[0]?.result as Address;
  const bullAddr = poolData?.[1]?.result as Address;
  const bearAddr = poolData?.[2]?.result as Address;
  const oracle = poolData?.[4]?.result as Address;
  const poolName = poolData?.[5]?.result as string;
  const leverage = poolData?.[6]?.result as bigint | undefined;
  // baseToken, bullCoin, bearCoin and oracle are what the rest of the page is built from; if any
  // of them fails, tokenData below never loads. A revert or empty return means the address is not
  // a pool on this network. Anything else (the RPC itself failing, including the whole multicall
  // failing as a query) is reported separately.
  const poolReadError = poolQueryError ?? (poolData === undefined
    ? undefined
    : POOL_CORE_READS.map((i) => poolData[i]).find((r) => r?.status === 'failure')?.error);
  const poolNotFound = poolReadError instanceof BaseError && poolReadError.walk(
    (e) => e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError
  ) !== null;

  // The four rebalance-simulation inputs (both reserves, previousPrice, oraclePrice) share one
  // multicall so they resolve at the same block; splitting them risks a stale oldPrice.
  const tokenQuery = useReadContracts({
    contracts: bullAddr && bearAddr && oracle ? [
      { address: bullAddr, abi: CoinABI, functionName: 'name', chainId },
      { address: bullAddr, abi: CoinABI, functionName: 'symbol', chainId },
      { address: bullAddr, abi: CoinABI, functionName: 'totalSupply', chainId },
      { address: bearAddr, abi: CoinABI, functionName: 'name', chainId },
      { address: bearAddr, abi: CoinABI, functionName: 'symbol', chainId },
      { address: bearAddr, abi: CoinABI, functionName: 'totalSupply', chainId },
      { address: baseToken, abi: ERC20ABI, functionName: 'balanceOf', args: [bullAddr], chainId },
      { address: baseToken, abi: ERC20ABI, functionName: 'balanceOf', args: [bearAddr], chainId },
      { address: baseToken, abi: ERC20ABI, functionName: 'decimals', chainId },
      { address: baseToken, abi: ERC20ABI, functionName: 'symbol', chainId },
      { address: oracle, abi: IOracleABI, functionName: 'readValue', chainId },
      { address: poolId as Address, abi: PredictionPoolABI, functionName: 'previousPrice', chainId },
    ] : [],
    query: {
      enabled: !!(bullAddr && bearAddr && oracle),
      structuralSharing: keepLastGoodRead(),
      // Keeps the quote, and so the slippage bound, close to the chain on a page left open.
      refetchInterval: 15_000,
    }
  });
  const { data: tokenData, error: tokenQueryError, refetch: refetchTokens } = tokenQuery;

  const { data: userBalancesData } = useReadContracts({
    contracts: address && bullAddr && bearAddr ? [
      { address: bullAddr, abi: CoinABI, functionName: 'balanceOf', args: [address], chainId },
      { address: bearAddr, abi: CoinABI, functionName: 'balanceOf', args: [address], chainId },
    ] : [],
    query: {
      enabled: !!(address && bullAddr && bearAddr),
      structuralSharing: keepLastGoodRead(),
      // Refreshed like the token reads, so a balance that failed to load after a trade catches up.
      refetchInterval: 15_000,
    }
  });

  const { data: vaultCreatorData } = useReadContracts({
    contracts: bullAddr ? [
      { address: bullAddr, abi: CoinABI, functionName: 'vaultCreator', chainId },
    ] : [],
    query: {
      enabled: !!bullAddr,
      structuralSharing: keepLastGoodRead(),
      refetchInterval: retryReadInterval(),
    }
  });

  // Read fee data from prediction pool contract
  const feeQuery = useReadContracts({
    contracts: poolId ? [
      { address: poolId, abi: PredictionPoolABI, functionName: 'mintFee', chainId },
      { address: poolId, abi: PredictionPoolABI, functionName: 'burnFee', chainId },
      { address: poolId, abi: PredictionPoolABI, functionName: 'creatorFee', chainId },
      { address: poolId, abi: PredictionPoolABI, functionName: 'devFee', chainId },
    ] : [],
    query: {
      structuralSharing: keepLastGoodRead(),
      refetchInterval: retryReadInterval(),
    },
  });
  const { data: poolFeeData } = feeQuery;


  const vaultCreator = vaultCreatorData?.[0]?.result as Address;


  useEffect(() => {
    // A loaded page stays up: the factory never removes a pool, and some RPC errors look like reverts.
    if (poolReadError && !loadedRef.current) {
      setError(poolNotFound
        ? `No pool was found at this address on ${getChainConfig(chainId)?.name ?? "this network"}.`
        : "Could not load this pool. Check your connection and try again.");
      setLoading(false);
      return;
    }
    // A failed refetch keeps the last data, so one RPC hiccup does not replace the page.
    if (tokenQueryError && !tokenData) {
      setError("Could not load this pool. Check your connection and try again.");
      setLoading(false);
      return;
    }
    if (!tokenData) {
      setLoading(true);
      return;
    }
    // Supplies, reserves and decimals must come from the chain: placeholders would skew quotes and amounts.
    if (readFailed(tokenData, [2, 5, 6, 7, 8])) {
      if (!loadedRef.current) {
        setError("Could not load this pool. Check your connection and try again.");
        setLoading(false);
      }
      return;
    }
    setError(null);

    try {
      const bullName = tokenData?.[0]?.result as string || 'Bull Token';
      const bullSymbol = tokenData?.[1]?.result as string || 'BULL';
      const bullSupply = tokenData[2]?.result as bigint;
      const bearName = tokenData?.[3]?.result as string || 'Bear Token';
      const bearSymbol = tokenData?.[4]?.result as string || 'BEAR';
      const bearSupply = tokenData[5]?.result as bigint;
      const bullReserve = tokenData[6]?.result as bigint;
      const bearReserve = tokenData[7]?.result as bigint;
      // Reserves are base-token balances, denominated in base-token decimals (not 18).
      const baseDecimals = Number(tokenData[8]?.result);
      const baseSymbol = tokenData?.[9]?.result as string || 'tokens';
      const oraclePrice = tokenData?.[10]?.result as bigint | undefined;
      const previousPrice = tokenData?.[11]?.result as bigint | undefined;

      const totalReserves = Number(formatUnits(bullReserve, baseDecimals)) + Number(formatUnits(bearReserve, baseDecimals));
      const bullPercentage = totalReserves > 0 ? (Number(formatUnits(bullReserve, baseDecimals)) / totalReserves) * 100 : 50;
      const bearPercentage = 100 - bullPercentage;

      // const userBullBalance = userBalancesData?.[0]?.result as bigint || BigInt(0);
      // const userBearBalance = userBalancesData?.[1]?.result as bigint || BigInt(0);

      const newPool = {
        id: { id: poolId },
        name: poolName || "Prediction Pool",
        asset_address: baseToken,
        oracle_address: oracle, // Add the actual oracle address
        current_price: totalReserves > 0 ? totalReserves * 1e18 : 0,
        bull_reserve: bullReserve,
        bear_reserve: bearReserve,
        bull_token: {
          id: bullAddr,
          fields: {
            symbol: bullSymbol,
            total_supply: bullSupply,
            name: bullName
          }
        },
        bear_token: {
          id: bearAddr,
          fields: {
            symbol: bearSymbol,
            total_supply: bearSupply,
            name: bearName
          }
        },
        vault_creator: vaultCreator,
        creator_fee: poolFeeData?.[2]?.result ? Number(poolFeeData[2].result) / 1000 : 0,
        mint_fee: poolFeeData?.[0]?.result ? Number(poolFeeData[0].result) / 1000 : 0,
        burn_fee: poolFeeData?.[1]?.result ? Number(poolFeeData[1].result) / 1000 : 0,
        treasury_fee: poolFeeData?.[3]?.result ? Number(poolFeeData[3].result) / 1000 : 0,
        // The *_fee fields above are lossy display percentages; the estimate needs raw rates.
        mint_fee_rate: poolFeeData?.[0]?.result as bigint | undefined,
        burn_fee_rate: poolFeeData?.[1]?.result as bigint | undefined,
        creator_fee_rate: poolFeeData?.[2]?.result as bigint | undefined,
        treasury_fee_rate: poolFeeData?.[3]?.result as bigint | undefined,
        previous_price: previousPrice,
        oracle_price: oraclePrice,
        leverage,
        bull_percentage: bullPercentage,
        bear_percentage: bearPercentage,
        base_decimals: baseDecimals,
        base_symbol: baseSymbol,
        chainId,
      };

      setPool(newPool);
      loadedRef.current = true;
      setLoading(false);
    } catch (e: unknown) {
      setError((e as Error).message || "Failed to load pool data");
      setLoading(false);
    }
  }, [poolId, poolReadError, poolNotFound, tokenQueryError, tokenData, userBalancesData, isConnected, poolName, baseToken, bullAddr, bearAddr, vaultCreator, chainId, poolFeeData, oracle, leverage]);

  const userBalances = {
    bull_tokens: userBalancesData?.[0]?.result as bigint || BigInt(0),
    bear_tokens: userBalancesData?.[1]?.result as bigint || BigInt(0),
  };
  const userAvgPrices = { bull_avg_price: 0, bear_avg_price: 0 };

  // Quotes must not use values kept after a failed refresh, so trades wait for a fresh read.
  // Each check runs on every render so every query's dataUpdatedAt is read and tracked.
  const poolRefreshFailed = refreshFailed(poolQuery);
  const tokenRefreshFailed = refreshFailed(tokenQuery);
  const feeRefreshFailed = refreshFailed(feeQuery);
  const outdated = !!pool && (poolRefreshFailed || !!poolReadError || tokenRefreshFailed
    || readFailed(tokenData, [2, 5, 6, 7, 8]) || feeRefreshFailed);
  const pricesReadAt = tokenQuery.dataUpdatedAt;

  // Join a read already running so repeated clicks cannot keep restarting it.
  const refetch = useCallback(
    () => Promise.all([
      refetchPool({ cancelRefetch: false }),
      ...(bullAddr && bearAddr && oracle ? [refetchTokens({ cancelRefetch: false })] : []),
    ]),
    [refetchPool, refetchTokens, bullAddr, bearAddr, oracle],
  );
  return { pool, userBalances, userAvgPrices, loading, error, outdated, pricesReadAt, refetch };
};


const formatValue = (value: number, symbol: string) => `${formatNumber(value, 3)} ${symbol}`;

// Timeout duration for stuck transactions (5 minutes)
const TX_TIMEOUT_MS = 5 * 60 * 1000;

// Prices are scaled by DENOMINATOR; derived from it so the two cannot drift.
const PRICE_DECIMALS = DENOMINATOR.toString().length - 1;

const BUY_QUOTE_MESSAGES: Record<BuyQuoteFailure, string> = {
  'amount-below-fees': 'Too small to trade: fees round up to more than this amount.',
  'cannot-quote': 'Cannot quote this amount at the current pool state.',
};

const STALE_MESSAGE = 'Prices could not be refreshed. Trading is paused until they load again. Retrying...';
const STALE_LABEL = 'Waiting for fresh prices';
// Prices are polled every 15 seconds while the tab is visible.
const MAX_QUOTE_AGE_MS = 45_000;
const OLD_PRICES_MESSAGE = 'Refreshing prices. Try again in a moment.';
const MOVED_BELOW_MINIMUM_MESSAGE = 'The price moved below your minimum while you signed. Sell again for a new quote.';

const SELL_QUOTE_MESSAGES: Record<SellQuoteFailure, string> = {
  'amount-below-fees': 'Too small to sell: fees round up to more than it is worth.',
  'rounds-to-zero': 'Too small to sell: it rounds to nothing in the base token.',
  'supply-would-be-zero': 'A pool cannot sell its whole supply. Leave at least a little behind.',
  'cannot-quote': 'Cannot quote this amount at the current pool state.',
};


// Display only; the arithmetic is done in bigint upstream.
const DISPLAY_DECIMALS = 6;

// DENOMINATOR-scaled: a thousandth is a percent, and a quote fails past 100%, so Number is safe.
const formatFeeRate = (rate: bigint): string =>
  `${(Number(rate) / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 })}%`;
const MIN_DISPLAY = `<${(10 ** -DISPLAY_DECIMALS).toFixed(DISPLAY_DECIMALS)}`;

// Show a nonzero amount below the display cap as "<0.000001", not a "0" that hides a real charge.
const formatAmount = (v: bigint, decimals: number) => {
  const s = formatNumber(Number(formatUnits(v, decimals)), DISPLAY_DECIMALS);
  return v !== BigInt(0) && s === '0' ? MIN_DISPLAY : s;
};
const formatBase = (v: bigint, decimals: number) => formatAmount(v, decimals);
const formatCoin = (v: bigint) => formatAmount(v, 18);
const formatPrice = (v: bigint) => formatAmount(v, PRICE_DECIMALS);

function VaultSection({ isBull, poolData, userTokens, price, value, symbol, connected, reserve, supply, tokenAddress, baseDecimals, baseSymbol, payNative, stale, pricesReadAt, refreshPrices }: {
  isBull: boolean;
  poolData: {
    id: { id: string };
    name: string;
    asset_address: string;
    oracle_address: string;
    current_price: number;
    bull_reserve: bigint;
    bear_reserve: bigint;
    bull_token: { id: string; fields: { symbol: string; total_supply: bigint; name: string } };
    bear_token: { id: string; fields: { symbol: string; total_supply: bigint; name: string } };
    vault_creator: string;
    creator_fee: number;
    mint_fee: number;
    burn_fee: number;
    treasury_fee: number;
    mint_fee_rate?: bigint;
    burn_fee_rate?: bigint;
    creator_fee_rate?: bigint;
    treasury_fee_rate?: bigint;
    previous_price?: bigint;
    oracle_price?: bigint;
    leverage?: bigint;
    bull_percentage: number;
    bear_percentage: number;
    chainId: number;
  };
  userTokens: bigint;
  price: number;
  value: number;
  symbol: string;
  connected: boolean;
  reserve: number;
  supply: number;
  tokenAddress: string;
  baseDecimals: number;
  baseSymbol: string;
  payNative: boolean;
  stale: boolean;
  pricesReadAt: number;
  refreshPrices: () => void;
}) {
  const { address, chainId: walletChainId } = useAccount();
  // Writes name the pool's chain and fail off it, so trades are disabled off the pool's chain.
  const wrongNetwork = isWrongNetwork(walletChainId, poolData.chainId);
  const poolChainName = getChainConfig(poolData.chainId)?.chain.name ?? 'the pool network';
  const switchToTrade = `Switch to ${poolChainName} to trade`;
  const { writeContractAsync, data: hash, isPending: isTransactionPending } = useWriteContract();
  const { isLoading: isConfirming, isSuccess: isConfirmed, isError: isReceiptError, error: receiptError } = useWaitForTransactionReceipt({ hash, chainId: poolData.chainId });
  const isTransacting = isTransactionPending || isConfirming;
  const publicClient = usePublicClient({ chainId: poolData.chainId });
  const { signTypedDataAsync } = useSignTypedData();
  const wagmiConfig = useConfig();

  const wrappedNative = WrappedNatives[poolData.chainId];
  const nativeHelper = NativeHelpers[poolData.chainId];
  const nativeAvailable = !!wrappedNative && !!nativeHelper
    && poolData.asset_address.toLowerCase() === wrappedNative.toLowerCase();
  const useNative = nativeAvailable && payNative;
  const nativeSymbol = getChainConfig(poolData.chainId)?.chain.nativeCurrency.symbol ?? 'ETH';
  const spendSymbol = useNative ? nativeSymbol : baseSymbol;

  const [buyAmount, setBuyAmount] = useState('');
  const [sellAmount, setSellAmount] = useState('');
  const [baseTokenBalance, setBaseTokenBalance] = useState<bigint>(BigInt(0));
  const [allowance, setAllowance] = useState<bigint>(BigInt(0));
  const [pendingApproval, setPendingApproval] = useState<{ amount: string; type: 'buy' | 'sell' } | null>(null);
  const [pendingTransactionType, setPendingTransactionType] = useState<'buy' | 'sell' | null>(null);
  // Set before the permit signature too, which isTransacting does not cover.
  const isTrading = isTransacting || pendingTransactionType !== null;
  const pendingTransactionToastIdRef = useRef<string | number | null>(null);
  const txTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Cleanup timeout on unmount
  useEffect(() => {
    return () => {
      if (txTimeoutRef.current) clearTimeout(txTimeoutRef.current);
    };
  }, []);

  const isUserRejectedError = (error: unknown): boolean => {
    if (!error || typeof error !== 'object') return false;

    const errorLike = error as { code?: number | string; name?: string; message?: string; cause?: unknown };
    const message = (errorLike.message || '').toLowerCase();
    const name = (errorLike.name || '').toLowerCase();
    const code = errorLike.code;

    if (code === 4001 || code === 'ACTION_REJECTED') return true;
    if (name.includes('userrejectedrequest')) return true;
    if (message.includes('user rejected') || message.includes('rejected the request') || message.includes('cancelled')) {
      return true;
    }

    const cause = errorLike.cause as { message?: string; name?: string; code?: number | string } | undefined;
    if (!cause) return false;

    const causeMessage = (cause.message || '').toLowerCase();
    const causeName = (cause.name || '').toLowerCase();
    const causeCode = cause.code;

    return causeCode === 4001
      || causeCode === 'ACTION_REJECTED'
      || causeName.includes('userrejectedrequest')
      || causeMessage.includes('user rejected')
      || causeMessage.includes('rejected the request')
      || causeMessage.includes('cancelled');
  };

  // Get base token balance for MAX calculation
  const { data: baseTokenBalanceData } = useReadContracts({
    contracts: address && poolData?.asset_address ? [
      { address: poolData.asset_address as `0x${string}`, abi: ERC20ABI, functionName: 'balanceOf', args: [address as `0x${string}`], chainId: poolData.chainId },
    ] : [],
    query: {
      enabled: !!(address && poolData?.asset_address),
    }
  });

  const queryClient = useQueryClient();
  const { data: nativeBalance } = useBalance({
    address,
    chainId: poolData.chainId,
    query: { enabled: !!address && nativeAvailable },
  });

  // Get allowance for the token
  const { data: allowanceData, refetch: refetchAllowance } = useReadContracts({
    contracts: address && poolData?.asset_address && tokenAddress ? [
      { address: poolData.asset_address as `0x${string}`, abi: ERC20ABI, functionName: 'allowance', args: [address as `0x${string}`, tokenAddress as `0x${string}`], chainId: poolData.chainId },
    ] : [],
    query: {
      enabled: !!(address && poolData?.asset_address && tokenAddress),
    }
  });

  useEffect(() => {
    // A zero result is real (all spent or sold), so only a missing one keeps the old value.
    if (baseTokenBalanceData?.[0]?.result !== undefined) {
      setBaseTokenBalance(baseTokenBalanceData[0].result as bigint);
    }
  }, [baseTokenBalanceData]);

  useEffect(() => {
    if (allowanceData?.[0]?.result !== undefined) {
      setAllowance(allowanceData[0].result as bigint);
    }
  }, [allowanceData]);

  // Post-rebalance price is independent of the amount, so re-quote locally per keystroke, no RPC.
  // Also called at send time: after an approval, the amount sent may differ from the input box.
  const quoteBuy = useCallback((amountIn: bigint) => {
    const {
      mint_fee_rate, treasury_fee_rate, creator_fee_rate, previous_price, oracle_price, leverage,
    } = poolData;
    if (
      mint_fee_rate === undefined || treasury_fee_rate === undefined || creator_fee_rate === undefined ||
      previous_price === undefined || oracle_price === undefined || leverage === undefined
    ) {
      return null;
    }
    if (amountIn <= BigInt(0)) return null;

    return estimateBuy({
      amountIn,
      isBull,
      bullReserve: poolData.bull_reserve,
      bearReserve: poolData.bear_reserve,
      totalSupply: isBull
        ? poolData.bull_token.fields.total_supply
        : poolData.bear_token.fields.total_supply,
      previousPrice: previous_price,
      oraclePrice: oracle_price,
      leverage,
      mintFee: mint_fee_rate,
      treasuryFee: treasury_fee_rate,
      creatorFee: creator_fee_rate,
      baseDecimals,
    });
  }, [baseDecimals, isBull, poolData]);

  const buyQuote = useMemo(() => {
    try {
      return quoteBuy(parseUnits(buyAmount, baseDecimals));
    } catch {
      return null;
    }
  }, [buyAmount, baseDecimals, quoteBuy]);

  // Same shape as quoteBuy, but coins go in and base tokens come out, so fees are taken off the output.
  const quoteSell = useCallback((amountIn: bigint) => {
    const {
      burn_fee_rate, treasury_fee_rate, creator_fee_rate, previous_price, oracle_price, leverage,
    } = poolData;
    if (
      burn_fee_rate === undefined || treasury_fee_rate === undefined || creator_fee_rate === undefined ||
      previous_price === undefined || oracle_price === undefined || leverage === undefined
    ) {
      return null;
    }
    if (amountIn <= BigInt(0)) return null;

    return estimateSell({
      amountIn,
      isBull,
      bullReserve: poolData.bull_reserve,
      bearReserve: poolData.bear_reserve,
      totalSupply: isBull
        ? poolData.bull_token.fields.total_supply
        : poolData.bear_token.fields.total_supply,
      previousPrice: previous_price,
      oraclePrice: oracle_price,
      leverage,
      burnFee: burn_fee_rate,
      treasuryFee: treasury_fee_rate,
      creatorFee: creator_fee_rate,
      baseDecimals,
    });
  }, [baseDecimals, isBull, poolData]);

  const sellQuote = useMemo(() => {
    try {
      return quoteSell(parseUnits(sellAmount, 18));
    } catch {
      return null;
    }
  }, [sellAmount, quoteSell]);

  // The chain would burn the coins and pay nothing, so do not offer the transaction at all.
  const sellPaysNothing = sellQuote !== null && !sellQuote.ok && sellQuote.reason === 'rounds-to-zero';




  const pricesTooOld = useCallback(() => {
    if (stale) return true;
    if (!readsOutOfDate(pricesReadAt, Date.now(), MAX_QUOTE_AGE_MS)) return false;
    refreshPrices();
    return true;
  }, [stale, pricesReadAt, refreshPrices]);

  const latestPricing = useRef({ pricesTooOld, quoteSell });
  useEffect(() => { latestPricing.current = { pricesTooOld, quoteSell }; });

  const pricesNotReady = useCallback(() => {
    if (!pricesTooOld()) return false;
    if (stale) toast.error(STALE_MESSAGE);
    else toast.info(OLD_PRICES_MESSAGE);
    return true;
  }, [pricesTooOld, stale]);

  const handleBuyTransaction = useCallback(async (amount: string, native: boolean = useNative) => {
    if (pricesNotReady()) return;
    try {
      const amountWei = parseUnits(amount, baseDecimals);
      const quote = quoteBuy(amountWei);
      if (!quote?.ok) {
        toast.error('Could not price this trade. Refresh the pool and try again.');
        return;
      }

      setPendingTransactionType('buy');

      // Show pre-wallet toast so the user gets immediate feedback
      const walletToastId = toast.loading('Confirm transaction in your wallet...');
      pendingTransactionToastIdRef.current = walletToastId;

      const minCoinOut = applySlippage(quote.quote.coinsOut);
      if (native) {
        await writeContractAsync({
          address: nativeHelper,
          abi: NATIVE_HELPER_CALL_ABI,
          chainId: poolData.chainId,
          functionName: 'buyNative',
          args: [tokenAddress! as `0x${string}`, address!, minCoinOut],
          value: amountWei,
        });
      } else {
        await writeContractAsync({
          address: tokenAddress! as `0x${string}`,
          abi: CoinABI,
          chainId: poolData.chainId,
          functionName: 'buy',
          args: [address!, amountWei, minCoinOut],
        });
      }

      // Tx submitted — update the same toast to show on-chain wait
      toast.loading('Waiting for on-chain confirmation...', { id: walletToastId });

      // Start timeout for stuck transactions
      if (txTimeoutRef.current) clearTimeout(txTimeoutRef.current);
      txTimeoutRef.current = setTimeout(() => {
        if (pendingTransactionToastIdRef.current === walletToastId) {
          toast.warning('Transaction is taking longer than expected. It may still complete.', { id: walletToastId });
        }
      }, TX_TIMEOUT_MS);
    } catch (err: unknown) {
      setPendingTransactionType(null);
      if (txTimeoutRef.current) clearTimeout(txTimeoutRef.current);
      logger.error("Buy transaction error:", err instanceof Error ? err : undefined);
      const currentToastId = pendingTransactionToastIdRef.current;
      if (isUserRejectedError(err)) {
        if (currentToastId !== null) {
          toast.info('Transaction cancelled in wallet.', { id: currentToastId });
        } else {
          toast.info('Transaction cancelled in wallet.');
        }
      } else {
        const message = isChainMismatchError(err) ? switchToTrade : isSlippageError(err) ? SLIPPAGE_MESSAGE : getShortErrorMessage(err, "Failed to buy tokens");
        if (currentToastId !== null) {
          toast.error(message, { id: currentToastId });
        } else {
          toast.error(message);
        }
      }
      pendingTransactionToastIdRef.current = null;
    }
  }, [tokenAddress, address, writeContractAsync, baseDecimals, quoteBuy, useNative, nativeHelper, poolData.chainId, pricesNotReady, switchToTrade]);

  const handleBuy = withErrorHandling(async () => {
    if (!address || !connected) {
      const errorMessage = "Please connect your wallet";
      toast.error(errorMessage);
      throw createTransactionError(errorMessage);
    }

    if (!tokenAddress || !poolData?.asset_address) {
      const errorMessage = "Token information not available";
      toast.error(errorMessage);
      throw createTransactionError(errorMessage);
    }

    // Validate input with new validation system
    let validatedInput;
    try {
      validatedInput = validateTransactionInput({
        amount: buyAmount,
        poolId: poolData?.asset_address as Address,
        chainId: poolData.chainId,
        userAddress: address
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Invalid transaction input";
      toast.error(errorMessage);
      throw createTransactionError(errorMessage);
    }

    const amountWei = parseUnits(validatedInput.amount.toString(), baseDecimals);

    const spendable = useNative ? (nativeBalance?.value ?? BigInt(0)) : (baseTokenBalance || BigInt(0));
    if (spendable < amountWei) {
      const errorMessage = `Insufficient balance. You have ${formatBase(spendable, baseDecimals)} ${spendSymbol} available.`;
      toast.error(errorMessage);
      throw createTransactionError(errorMessage);
    }

    // The helper wraps and approves inside the buy, so only the wrapped path needs an allowance.
    const currentAllowance = allowance || BigInt(0);
    if (!useNative && currentAllowance < amountWei) {
      if (pricesNotReady()) return;
      const approvalToast = toast.loading("Approving tokens...");
      pendingTransactionToastIdRef.current = approvalToast;
      setPendingApproval({ amount: buyAmount, type: 'buy' });
      try {
        await writeContractAsync({
          address: poolData.asset_address as `0x${string}`,
          abi: ERC20ABI,
          chainId: poolData.chainId,
          functionName: 'approve',
          args: [tokenAddress, amountWei],
        });
      } catch (err: unknown) {
        setPendingApproval(null);
        if (isUserRejectedError(err)) {
          toast.info('Approval cancelled in wallet.', { id: approvalToast });
        } else {
          toast.error(isChainMismatchError(err) ? switchToTrade : getShortErrorMessage(err, 'Approval failed'), { id: approvalToast });
        }
        pendingTransactionToastIdRef.current = null;
        return;
      }
      // Approval submitted — keep toast alive through mining
      toast.loading('Waiting for approval confirmation...', { id: approvalToast });
      return;
    }

    await handleBuyTransaction(buyAmount);
  }, { functionName: 'handleBuy' });

  const handleSell = async () => {
    if (!address || !connected) {
      toast.error('Please connect your wallet');
      return;
    }

    if (!sellAmount || isNaN(Number(sellAmount)) || Number(sellAmount) <= 0) {
      toast.error("Please enter a valid amount greater than zero");
      return;
    }

    if (!tokenAddress) {
      toast.error("Token information not available");
      return;
    }

    if (pricesNotReady()) return;

    try {
      const amountWei = parseUnits(sellAmount, 18);

      // Check user's token balance
      if (userTokens < amountWei) {
        toast.error(`Insufficient ${symbol} balance. You have ${formatCoin(userTokens)} ${symbol} available.`);
        return;
      }

      const quote = quoteSell(amountWei);
      if (!quote?.ok) {
        toast.error(quote ? SELL_QUOTE_MESSAGES[quote.reason] : 'Could not price this trade. Refresh the pool and try again.');
        return;
      }

      const minOut = applySlippage(quote.quote.amountOut);
      setPendingTransactionType('sell');

      let walletToastId: string | number;
      if (useNative) {
        if (!publicClient) throw new Error('No RPC connection');
        walletToastId = toast.loading('Sign the permit in your wallet...');
        pendingTransactionToastIdRef.current = walletToastId;
        // Signing does not check the wallet's chain, and the permit names the pool's chain.
        await getConnectorClient(wagmiConfig, { chainId: poolData.chainId });

        // Nonce and domain are read right before signing, so a permit never names a stale nonce.
        const coin = tokenAddress as `0x${string}`;
        const [nonce, domainData, block] = await Promise.all([
          publicClient.readContract({ address: coin, abi: CoinABI, functionName: 'nonces', args: [address] }) as Promise<bigint>,
          publicClient.readContract({ address: coin, abi: CoinABI, functionName: 'eip712Domain' }) as Promise<readonly [string, string, string, bigint, `0x${string}`, `0x${string}`, readonly bigint[]]>,
          publicClient.getBlock(),
        ]);
        const deadline = permitDeadline(Number(block.timestamp) * 1000);
        const signature = await signTypedDataAsync(buildPermitTypedData(
          { name: domainData[1], version: domainData[2], chainId: Number(domainData[3]), verifyingContract: coin },
          { owner: address, spender: nativeHelper, value: amountWei, nonce, deadline },
        ));
        const { v, r, s } = splitPermitSignature(signature);

        const signedQuote = latestPricing.current.pricesTooOld() ? null : latestPricing.current.quoteSell(amountWei);
        if (!signedQuote?.ok || signedQuote.quote.amountOut < minOut) {
          setPendingTransactionType(null);
          toast.info(!signedQuote ? OLD_PRICES_MESSAGE : !signedQuote.ok ? SELL_QUOTE_MESSAGES[signedQuote.reason] : MOVED_BELOW_MINIMUM_MESSAGE, { id: walletToastId });
          pendingTransactionToastIdRef.current = null;
          return;
        }

        toast.loading('Confirm transaction in your wallet...', { id: walletToastId });
        await writeContractAsync({
          address: nativeHelper,
          abi: NATIVE_HELPER_CALL_ABI,
          chainId: poolData.chainId,
          functionName: 'sellNativeWithPermit',
          args: [coin, amountWei, address, minOut, deadline, v, r, s],
        });
      } else {
        walletToastId = toast.loading('Confirm transaction in your wallet...');
        pendingTransactionToastIdRef.current = walletToastId;

        await writeContractAsync({
          address: tokenAddress as `0x${string}`,
          abi: CoinABI,
          chainId: poolData.chainId,
          functionName: 'sell',
          args: [amountWei, minOut],
        });
      }

      // Tx submitted — update the same toast to show on-chain wait
      toast.loading('Waiting for on-chain confirmation...', { id: walletToastId });

      // Start timeout for stuck transactions
      if (txTimeoutRef.current) clearTimeout(txTimeoutRef.current);
      txTimeoutRef.current = setTimeout(() => {
        if (pendingTransactionToastIdRef.current === walletToastId) {
          toast.warning('Transaction is taking longer than expected. It may still complete.', { id: walletToastId });
        }
      }, TX_TIMEOUT_MS);
    } catch (err: unknown) {
      setPendingTransactionType(null);
      if (txTimeoutRef.current) clearTimeout(txTimeoutRef.current);
      logger.error('Sell error:', err instanceof Error ? err : undefined);
      const currentToastId = pendingTransactionToastIdRef.current;
      if (isUserRejectedError(err)) {
        if (currentToastId !== null) {
          toast.info('Transaction cancelled in wallet.', { id: currentToastId });
        } else {
          toast.info('Transaction cancelled in wallet.');
        }
      } else {
        const message = isChainMismatchError(err) ? switchToTrade : isSlippageError(err) ? SLIPPAGE_MESSAGE : getShortErrorMessage(err, 'Failed to sell tokens');
        if (currentToastId !== null) {
          toast.error(message, { id: currentToastId });
        } else {
          toast.error(message);
        }
      }
      pendingTransactionToastIdRef.current = null;
    }
  };

  const spendableBalance = useNative ? (nativeBalance?.value ?? BigInt(0)) : baseTokenBalance;

  // In native mode Max keeps back the gas for this buy and one later sell, at the current fee.
  const handleBuyMax = async () => {
    let spendable = spendableBalance;
    if (useNative && publicClient) {
      try {
        const fees = await publicClient.estimateFeesPerGas();
        const reserve = (NATIVE_BUY_GAS + NATIVE_SELL_GAS) * fees.maxFeePerGas;
        spendable = spendable > reserve ? spendable - reserve : BigInt(0);
      } catch (err: unknown) {
        logger.error('Fee estimate failed:', err instanceof Error ? err : undefined);
        toast.error('Could not estimate the gas to keep back. Enter an amount instead.');
        return;
      }
    }
    setBuyAmount(formatNumberDown(Number(formatUnits(spendable, baseDecimals)), 4));
  };

  // Receipt flags stay set for the last hash, so refs handle each hash once. A receipt that failed to load and confirms later only refreshes the reads.
  const handledHashRef = useRef<string | undefined>(undefined);
  const failedHashRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (isConfirmed && !isTransactionPending && hash && handledHashRef.current !== hash) {
      handledHashRef.current = hash;
      if (failedHashRef.current === hash) {
        queryClient.invalidateQueries({ predicate: isPageRead });
        return;
      }
      // Clear stuck-transaction timeout on any confirmation
      if (txTimeoutRef.current) clearTimeout(txTimeoutRef.current);

      if (pendingApproval && pendingApproval.type === 'buy') {
        const approvalToastId = pendingTransactionToastIdRef.current;
        setPendingApproval(null);
        pendingTransactionToastIdRef.current = null;
        // If the follow-up buy is cancelled, the next one must still see the new allowance.
        refetchAllowance();
        if (pricesTooOld()) {
          toast.success('Approval confirmed. Buy again once prices refresh.', approvalToastId !== null ? { id: approvalToastId } : undefined);
          return;
        }
        if (approvalToastId !== null) {
          toast.success('Approval confirmed. Submitting buy transaction...', { id: approvalToastId });
        } else {
          toast.success('Approval confirmed. Submitting buy transaction...');
        }
        // Only a WETH buy needs approval, so the follow-up stays on WETH even if the toggle moved.
        handleBuyTransaction(pendingApproval.amount, false);
      } else {
        const currentToastId = pendingTransactionToastIdRef.current;
        if (pendingTransactionType === 'buy') {
          if (currentToastId !== null) {
            toast.success(`${symbol} buy confirmed on-chain.`, { id: currentToastId });
          } else {
            toast.success(`${symbol} buy confirmed on-chain.`);
          }
        }
        if (pendingTransactionType === 'sell') {
          if (currentToastId !== null) {
            toast.success(`${symbol} sell confirmed on-chain.`, { id: currentToastId });
          } else {
            toast.success(`${symbol} sell confirmed on-chain.`);
          }
        }
        setPendingTransactionType(null);
        pendingTransactionToastIdRef.current = null;
        // Clear input fields on confirmed success
        setBuyAmount('');
        setSellAmount('');
        // Re-read every balance, supply and reserve on the page, not only the pool details.
        queryClient.invalidateQueries({ predicate: isPageRead });
      }
    }
  }, [isConfirmed, isTransactionPending, hash, pendingApproval, pendingTransactionType, handleBuyTransaction, pricesTooOld, poolData.id.id, symbol, queryClient, refetchAllowance]);

  // Handle on-chain transaction failure (reverted tx)
  useEffect(() => {
    if (isReceiptError && hash && handledHashRef.current !== hash && failedHashRef.current !== hash) {
      failedHashRef.current = hash;
      if (txTimeoutRef.current) clearTimeout(txTimeoutRef.current);

      const currentToastId = pendingTransactionToastIdRef.current;

      if (pendingApproval) {
        // Approval reverted on-chain
        const errorMsg = getShortErrorMessage(receiptError, 'Token approval failed on-chain.');
        if (currentToastId !== null) {
          toast.error(errorMsg, { id: currentToastId });
        } else {
          toast.error(errorMsg);
        }
        setPendingApproval(null);
      } else if (pendingTransactionType) {
        // Buy/sell reverted on-chain
        const errorMsg = isSlippageError(receiptError)
          ? SLIPPAGE_MESSAGE
          : getShortErrorMessage(receiptError, 'Transaction failed on-chain.');
        if (currentToastId !== null) {
          toast.error(errorMsg, { id: currentToastId });
        } else {
          toast.error(errorMsg);
        }
        setPendingTransactionType(null);
      }

      pendingTransactionToastIdRef.current = null;
    }
  }, [isReceiptError, receiptError, hash, pendingTransactionType, pendingApproval]);

  const vaultTitle = isBull ? 'Bull Vault' : 'Bear Vault';
  const vaultIcon = isBull ? (
    <TrendingUp className="w-5 h-5 text-white" />
  ) : (
    <TrendingDown className="w-5 h-5 text-white" />
  );
  // const vaultColor = isBull ? 'text-green-600' : 'text-red-600';
  const buttonColor = isBull ? 'bg-green-600 hover:bg-green-700' : 'bg-red-600 hover:bg-red-700';

  return (
    <div className="bg-white dark:bg-neutral-900 border border-gray-200 dark:border-neutral-700 rounded-xl p-6 shadow-sm">
      {/* Header */}
      <div className="flex items-center gap-3 mb-4">
        <div className={`w-8 h-8 rounded flex items-center justify-center ${isBull ? 'bg-black' : 'bg-gray-400'}`}>
          {vaultIcon}
        </div>
        <h3 className="text-sm md:text-lg font-bold text-black dark:text-white">{vaultTitle}</h3>
      </div>

      {/* Divider */}
      <div className="border-b border-gray-200 dark:border-neutral-700 mb-4"></div>

      {/* Vault Stats */}
      <div className="space-y-2 mb-4">
        <div className="flex justify-between text-sm">
          <span className="text-gray-600 dark:text-gray-400">Reserve</span>
          <span className="font-medium text-black dark:text-white">{formatNumber(reserve, 6)} {baseSymbol}</span>
        </div>
        <div className="flex justify-between text-sm">
          <span className="text-gray-600 dark:text-gray-400">Supply</span>
          <span className="font-medium text-black dark:text-white">{formatNumber(supply, 6)} {symbol}</span>
        </div>
        <div className="flex justify-between text-sm">
          <span className="text-gray-600 dark:text-gray-400">Price</span>
          <span className="font-medium text-black dark:text-white">{formatNumber(price, 6)} {baseSymbol}</span>
        </div>
      </div>

      {/* Connect Wallet Section - Show when wallet is not connected */}
      {!connected ? (
        <div className="bg-gray-100 dark:bg-neutral-800 rounded-lg p-4 border-2 border-dashed border-gray-300 dark:border-neutral-600">
          <div className="text-center">
            <p className="text-gray-600 dark:text-gray-400 font-medium">
              Connect your wallet to start trading
            </p>
          </div>
        </div>
      ) : (
        <>
          {/* Your Position */}
          <div className="bg-gray-50 dark:bg-neutral-800 rounded-lg p-4 mb-4">
            <h4 className="font-bold text-sm md:text-base text-black dark:text-white mb-3">YOUR POSITION</h4>
            <div className="space-y-2">
              <div className="flex justify-between text-sm">
                <span className="text-gray-600 dark:text-gray-400">Tokens</span>
                <span className="font-medium text-black dark:text-white">{formatNumber(Number(formatUnits(userTokens, 18)), 4)} {symbol}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-gray-600 dark:text-gray-400">Value</span>
                <span className="font-medium text-black dark:text-white">{formatNumber(value, 4)} {baseSymbol}</span>
              </div>
            </div>
          </div>

          {/* Buy Section */}
          <div className="mb-4">
            <h4 className="font-bold text-sm md:text-base text-black dark:text-white mb-3">BUY {symbol}</h4>
            <div className="space-y-2">
              <div>
                <Input
                  type="number"
                  placeholder={`Enter ${spendSymbol} amount`}
                  value={buyAmount}
                  onChange={(e) => setBuyAmount(e.target.value)}
                  className="w-full"
                  disabled={isTransacting}
                />
                <button
                  type="button"
                  className="mt-1 text-xs text-gray-500 dark:text-gray-400 cursor-pointer bg-transparent border-none p-0 text-left"
                  onClick={() => handleBuyMax()}
                >
                  Max: {formatNumberDown(Number(formatUnits(spendableBalance, baseDecimals)), 4)} {spendSymbol}
                </button>
              </div>

              {buyQuote && (
                <div className="rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-800/50 p-3 text-xs">
                  {!buyQuote.ok ? (
                    <p className="text-amber-700 dark:text-amber-500">{BUY_QUOTE_MESSAGES[buyQuote.reason]}</p>
                  ) : (
                    <div className="space-y-1.5">
                      <div className="flex justify-between">
                        <span className="text-gray-600 dark:text-gray-400">You pay</span>
                        <span className="font-medium text-black dark:text-white">
                          {formatBase(buyQuote.quote.amountIn, baseDecimals)} {spendSymbol}
                        </span>
                      </div>

                      <div className="flex justify-between">
                        <span className="text-gray-600 dark:text-gray-400">Fees</span>
                        <span className="font-medium text-black dark:text-white">
                          {formatBase(buyQuote.quote.totalFees, baseDecimals)} {baseSymbol}
                        </span>
                      </div>
                      <div className="space-y-1 pl-3 text-gray-500 dark:text-gray-500">
                        <div className="flex justify-between">
                          <span>Stays in reserve</span>
                          <span>{formatBase(buyQuote.quote.vaultAmount, baseDecimals)}</span>
                        </div>
                        <div className="flex justify-between">
                          <span>Dev fee</span>
                          <span>{formatBase(buyQuote.quote.treasuryAmount, baseDecimals)}</span>
                        </div>
                        <div className="flex justify-between">
                          <span>Creator</span>
                          <span>{formatBase(buyQuote.quote.creatorAmount, baseDecimals)}</span>
                        </div>
                      </div>

                      {buyQuote.quote.feeRoundingInflated && (
                        <p className="text-amber-700 dark:text-amber-500">
                          Due to rounding of small values, this transaction will incur a fee of{" "}
                          {formatFeeRate(buyQuote.quote.effectiveFeeRate)} instead of the typical{" "}
                          {formatFeeRate(buyQuote.quote.nominalFeeRate)}.
                        </p>
                      )}

                      <div className="flex justify-between border-t border-neutral-200 pt-1.5 dark:border-neutral-700">
                        <span className="text-gray-600 dark:text-gray-400">You receive</span>
                        <span className="font-medium text-black dark:text-white">
                          {formatCoin(buyQuote.quote.coinsOut)} {symbol}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-gray-600 dark:text-gray-400">Minimum received ({SLIPPAGE_LABEL} slippage)</span>
                        <span className="font-medium text-black dark:text-white">
                          {formatCoin(applySlippage(buyQuote.quote.coinsOut))} {symbol}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-gray-600 dark:text-gray-400">Effective price</span>
                        <span className="font-medium text-black dark:text-white">
                          {formatPrice(buyQuote.quote.effectivePrice)} {baseSymbol}
                        </span>
                      </div>

                      <p className="pt-1 text-gray-500 dark:text-gray-500">
                        Estimate. The oracle can move before your transaction confirms, which changes
                        how many coins you get. Their value is unaffected. Below the minimum, the trade
                        is cancelled instead.
                      </p>
                    </div>
                  )}
                </div>
              )}

              <Button
                onClick={() => handleBuy()}
                className={`w-full ${buttonColor} text-white`}
                disabled={!buyAmount || !connected || isTrading || wrongNetwork || stale}
              >
                {wrongNetwork ? switchToTrade : isTrading ? 'Processing...' : stale ? STALE_LABEL : `Buy ${symbol} Tokens`}
              </Button>
            </div>
          </div>

          {/* Sell Section */}
          <div>
            <h4 className="font-bold text-sm md:text-base text-black dark:text-white mb-3">SELL {symbol}</h4>
            <div className="space-y-2">
              <div>
                <Input
                  type="number"
                  placeholder="Enter token amount"
                  value={sellAmount}
                  onChange={(e) => setSellAmount(e.target.value)}
                  className="w-full"
                  disabled={isTransacting}
                />
                <button
                  type="button"
                  className="mt-1 text-xs text-gray-500 dark:text-gray-400 cursor-pointer bg-transparent border-none p-0 text-left"
                  onClick={() => setSellAmount(formatNumberDown(Number(formatUnits(userTokens, 18)), 4))}
                >
                  Max: {formatNumberDown(Number(formatUnits(userTokens, 18)), 4)} {symbol}
                </button>
              </div>
              {sellQuote && (
                <div className="rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-800/50 p-3 text-xs">
                  {!sellQuote.ok ? (
                    <p className="text-amber-700 dark:text-amber-500">{SELL_QUOTE_MESSAGES[sellQuote.reason]}</p>
                  ) : (
                    <div className="space-y-1.5">
                      <div className="flex justify-between">
                        <span className="text-gray-600 dark:text-gray-400">You sell</span>
                        <span className="font-medium text-black dark:text-white">
                          {formatCoin(sellQuote.quote.amountIn)} {symbol}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-gray-600 dark:text-gray-400">Worth</span>
                        <span className="font-medium text-black dark:text-white">
                          {formatBase(sellQuote.quote.amountBeforeFees, baseDecimals)} {baseSymbol}
                        </span>
                      </div>

                      <div className="flex justify-between">
                        <span className="text-gray-600 dark:text-gray-400">Fees</span>
                        <span className="font-medium text-black dark:text-white">
                          {formatBase(sellQuote.quote.totalFees, baseDecimals)} {baseSymbol}
                        </span>
                      </div>
                      <div className="space-y-1 pl-3 text-gray-500 dark:text-gray-500">
                        <div className="flex justify-between">
                          <span>To the other side&apos;s reserve</span>
                          <span>{formatBase(sellQuote.quote.vaultAmount, baseDecimals)}</span>
                        </div>
                        <div className="flex justify-between">
                          <span>Dev fee</span>
                          <span>{formatBase(sellQuote.quote.treasuryAmount, baseDecimals)}</span>
                        </div>
                        <div className="flex justify-between">
                          <span>Creator</span>
                          <span>{formatBase(sellQuote.quote.creatorAmount, baseDecimals)}</span>
                        </div>
                      </div>

                      {sellQuote.quote.feeRoundingInflated && (
                        <p className="text-amber-700 dark:text-amber-500">
                          Due to rounding of small values, this transaction will incur a fee of{" "}
                          {formatFeeRate(sellQuote.quote.effectiveFeeRate)} instead of the typical{" "}
                          {formatFeeRate(sellQuote.quote.nominalFeeRate)}.
                        </p>
                      )}

                      <div className="flex justify-between border-t border-neutral-200 pt-1.5 dark:border-neutral-700">
                        <span className="text-gray-600 dark:text-gray-400">You receive</span>
                        <span className="font-medium text-black dark:text-white">
                          {formatBase(sellQuote.quote.amountOut, baseDecimals)} {spendSymbol}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-gray-600 dark:text-gray-400">Minimum received ({SLIPPAGE_LABEL} slippage)</span>
                        <span className="font-medium text-black dark:text-white">
                          {formatBase(applySlippage(sellQuote.quote.amountOut), baseDecimals)} {spendSymbol}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-gray-600 dark:text-gray-400">Effective price</span>
                        <span className="font-medium text-black dark:text-white">
                          {formatPrice(sellQuote.quote.effectivePrice)} {baseSymbol}
                        </span>
                      </div>

                      <p className="pt-1 text-gray-500 dark:text-gray-500">
                        Estimate. The oracle can move before your transaction confirms, which changes
                        what you receive. Below the minimum, the trade is cancelled instead.
                      </p>
                    </div>
                  )}
                </div>
              )}

              <Button
                onClick={() => handleSell()}
                className="w-full bg-gray-100 hover:bg-gray-200 text-black border border-gray-300 dark:bg-neutral-800 dark:hover:bg-neutral-700 dark:text-white dark:border-neutral-600"
                disabled={!sellAmount || !connected || isTrading || sellPaysNothing || wrongNetwork || stale}
              >
                {wrongNetwork ? switchToTrade : isTrading ? 'Processing...' : stale ? STALE_LABEL : `Sell ${symbol} Tokens`}
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

// const formatAddress = (address: Address | string | undefined): string => {
//   if (!address) return 'N/A';
//   if (typeof address !== 'string' || address.length < 10) {
//     return address;
//   }
//   return `${address.substring(0, 6)}...${address.substring(address.length - 4)}`;
// };

// Remount per pool and chain in the link, so nothing from the previous pool is shown or acted on.
export default function InteractionClient() {
  const params = useSearchParams();
  const poolIdParam = params.get("id");
  const chainParam = params.get("chainId");
  if (!poolIdParam || !isAddress(poolIdParam)) return <PoolLoadError message="This link does not include a valid pool address." />;
  if (!chainParam) return <FindPool key={poolIdParam} poolId={poolIdParam} />;
  const chainId = resolvePoolChainId(chainParam);
  if (chainId === null) return <PoolLoadError message="This link points to a network the app does not support." />;
  const factory = FatePoolFactories[chainId];
  if (!factory || isPoolDenied(chainId, poolIdParam)) return <PoolLoadError message="Fate does not list this pool on this network." />;
  return <VerifiedPool key={`${chainId}:${poolIdParam}`} poolId={poolIdParam} chainId={chainId} factory={factory} />;
}

// Some links only include an address. Never use the wallet to break a tie.
const factories = config.chains.filter(({ id }) => FatePoolFactories[id]).map(({ id }) => ({
  address: FatePoolFactories[id],
  abi: PredictionPoolFactoryABI,
  functionName: "getAllPools",
  chainId: id,
} as const));

function FindPool({ poolId }: { poolId: Address }) {
  const router = useRouter();
  const { data, isError, isPending, isFetching, refetch } = useReadContracts({
    contracts: factories,
    query: { staleTime: 0 },
  });
  const result = isPending ? null : findPoolNetwork(poolId, factories.map(({ chainId }, i) => ({
    chainId,
    pools: isError ? undefined : data?.[i]?.result as readonly Address[] | undefined,
  })));
  // Once found, use the pool's own link, so a later failed read on another network cannot replace the page.
  const found = foundPoolNetwork(result, { isFetching, isError });
  useEffect(() => {
    if (found !== undefined) router.replace(poolHref(poolId, found));
  }, [found, poolId, router]);
  // A cached list may predate the pool, so wait for the fresh one before saying no pool was found.
  if (result === null || typeof result === "number" || isFetching) return <PoolLoading />;
  if (result === "unregistered") {
    return <PoolLoadError message="No Fate pool was found on the supported networks." retry={() => void refetch()} />;
  }
  return (
    <div className="min-h-screen flex items-center justify-center bg-white dark:bg-neutral-900">
      <div className="text-center">
        <h2 className="text-lg md:text-xl font-semibold mb-2 text-neutral-900 dark:text-white">
          Choose a network
        </h2>
        <p className="text-neutral-600 dark:text-neutral-400">
          {result === "incomplete"
            ? "Some networks could not be checked. Choose a network to verify this address."
            : "This address is registered on more than one network."}
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-3">
          {networkChoices(poolId, config.chains.map((chain) => chain.id)).map((choice) => (
            <Button key={choice.chainId} asChild variant="outline">
              <Link href={choice.href}>{choice.name}</Link>
            </Button>
          ))}
        </div>
      </div>
    </div>
  );
}

function VerifiedPool({ poolId, chainId, factory }: { poolId: Address; chainId: number; factory: Address }) {
  const { data: factoryPools, isError, fetchStatus, errorUpdatedAt, dataUpdatedAt, refetch } = useReadContract({
    address: factory,
    abi: PredictionPoolFactoryABI,
    functionName: 'getAllPools',
    chainId,
    query: { staleTime: 0, structuralSharing: keepLongerList, refetchInterval: retryOnError },
  });
  const status = checkPool(poolId, factoryPools as readonly Address[] | undefined, { isError, isFetching: fetchStatus !== "idle" });
  const retrying = status === "checking" && isRetryingAfterError({ isFetching: fetchStatus !== "idle", errorUpdatedAt, dataUpdatedAt });
  if (status === "checking" && !retrying) return <PoolLoading />;
  if (status === "error" || retrying) return <PoolLoadError message="Could not check this pool with the Fate factory. Check your connection and try again." retry={() => void refetch()} retrying={retrying} />;
  if (status === "unregistered") return <PoolLoadError message={`No Fate pool exists at this address on ${getChainConfig(chainId)?.name ?? "this network"}.`} retry={() => void refetch()} />;
  return <CheckedOracle poolId={poolId} chainId={chainId} />;
}

function CheckedOracle({ poolId, chainId }: { poolId: Address; chainId: number }) {
  const { data, isLoadingError, fetchStatus, errorUpdatedAt, dataUpdatedAt, refetch } = useQuery({
    queryKey: ['poolOracle', chainId, poolId],
    queryFn: async () => {
      const chain = getChainConfig(chainId)?.chain;
      if (!chain) throw new Error("Unsupported network");
      const client = createPublicClient({ chain, transport: getTransport(chainId), ccipRead: false }) as PublicClient;
      const oracle = await client.readContract({ address: poolId, abi: PredictionPoolABI, functionName: 'oracle' }) as Address;
      const { listed, name } = await checkPoolOracle(client, chainId, poolId, oracle);
      return listed ? { oracle, name } : null;
    },
    structuralSharing: (prev, next) => keepCheckedSource(prev as CheckedSource | undefined, next as CheckedSource),
    refetchInterval: (query) => retryOnError(query) || recheckInterval(query.state.data),
  });
  const retrying = data === undefined && isRetryingAfterError({ isFetching: fetchStatus !== "idle", errorUpdatedAt, dataUpdatedAt });
  if (isLoadingError || retrying) return <PoolLoadError message="Could not check whether Fate lists this pool." retry={() => void refetch()} retrying={retrying} />;
  if (data === undefined) return <PoolLoading />;
  if (data === null) return <PoolLoadError message="Fate does not list this pool." retry={() => void refetch()} />;
  return <PoolPageContent poolId={poolId} poolChainId={chainId} checkedOracle={data.oracle} priceFeedName={data.name} />;
}

function PoolLoading() {
  return (
    <div className="flex items-center justify-center h-screen bg-white dark:bg-black">
      <Loading size="xl" />
    </div>
  );
}

function PoolLoadError({ message, retry, retrying = false }: { message: string; retry?: () => void; retrying?: boolean }) {
  return (
    <div className="min-h-screen flex items-center justify-center bg-white dark:bg-neutral-900">
      <div className="text-center">
        <h2 className="text-lg md:text-xl font-semibold mb-2 text-neutral-900 dark:text-white">
          Error Loading Pool
        </h2>
        <p className="text-neutral-600 dark:text-neutral-400">{message}</p>
        <div className="mt-6 flex justify-center gap-3">
          {retry && <Button onClick={retry} disabled={retrying}>{retrying ? 'Retrying...' : 'Try again'}</Button>}
          <Button asChild variant="outline">
            <Link href="/explorePools">Browse pools</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}

function PoolPageContent({ poolId, poolChainId, checkedOracle, priceFeedName }: {
  poolId: Address; poolChainId: number; checkedOracle: Address; priceFeedName: string;
}) {
  const { resolvedTheme: theme } = useTheme();
  const { address, isConnected, chainId: walletChainId } = useAccount();
  const { pool, userBalances, loading, error, outdated, pricesReadAt, refetch: refetchPool } = usePool(poolId, poolChainId, isConnected);
  const refreshPrices = useCallback(() => void refetchPool(), [refetchPool]);
  const wrongNetwork = isWrongNetwork(walletChainId, poolChainId);
  const switchToRebalance = `Switch to ${getChainConfig(poolChainId)?.chain.name ?? 'the pool network'} to rebalance`;
  const queryClient = useQueryClient();
  const { data: walletClient } = useWalletClient();

  // Read oracle prices from prediction pool contract
  const oraclePriceQuery = useReadContracts({
    contracts: poolId ? [
      { address: poolId, abi: PredictionPoolABI, functionName: 'getCurrentPrice', chainId: poolChainId },
      { address: poolId, abi: PredictionPoolABI, functionName: 'previousPrice', chainId: poolChainId },
    ] : [],
    query: {
      structuralSharing: keepLastGoodRead(),
      refetchInterval: retryReadInterval(),
    },
  });
  const { data: oraclePriceData } = oraclePriceQuery;
  const priceRefreshFailed = refreshFailed(oraclePriceQuery);
  const stale = outdated || priceRefreshFailed;

  const [isDistributeLoading, setIsDistributeLoading] = useState(false);
  const [distributeError, setDistributeError] = useState("");
  // const [lastUpdateTime, setLastUpdateTime] = useState<Date>(new Date());
  const [lastRebalanceTime, setLastRebalanceTime] = useState<Date | null>(null);

  const cacheKey = `${poolChainId}:${poolId.toLowerCase()}`;
  // const [gasEstimate, setGasEstimate] = useState<bigint>(BigInt(150000));
  // const [gasPrice, setGasPrice] = useState<bigint>(BigInt(0));
  const [isFetchingRebalanceEvents, setIsFetchingRebalanceEvents] = useState(false);
  const isFetchingRebalanceRef = useRef(false);
  const [rebalanceOutOfRange, setRebalanceOutOfRange] = useState(false);

  // const POLLING_INTERVAL = 5000;
  const [pollingEnabledState, setPollingEnabledState] = useState(true);
  const [payNative, setPayNative] = useState(true);

  const poolLoaded = pool !== null;

  // Fetch the last rebalance event from blockchain
  const fetchLastRebalanceEvent = useCallback(async () => {
    if (!poolId) {
      logger.debug('fetchLastRebalanceEvent: Missing poolId', { poolId });
      return;
    }

    // Prevent concurrent scans
    if (isFetchingRebalanceRef.current) {
      logger.debug('fetchLastRebalanceEvent: Already in progress, skipping');
      return;
    }

    const activeChain = poolLoaded ? getChainConfig(poolChainId)?.chain : undefined;
    if (!activeChain) {
      logger.debug('fetchLastRebalanceEvent: Pool not loaded yet', { poolId });
      return;
    }

    try {
      logger.debug('fetchLastRebalanceEvent: Starting to fetch events for pool:', { poolId });
      isFetchingRebalanceRef.current = true;
      setIsFetchingRebalanceEvents(true);
      const publicClient = createPublicClient({
        chain: activeChain,
        transport: getScanTransport(activeChain.id)
      });

      logger.debug('fetchLastRebalanceEvent: Created public client for chain:', { chainName: activeChain.name });

      // The old inline copy had 9 params instead of 12, so it never matched a real log.
      const rebalancedEventABI = getAbiEvent(PredictionPoolABI, 'Rebalanced');

      const CHUNK_SIZE = getScanChunkSize(activeChain.id);
      const MAX_PAGES = 10;

      const cachedBlockStr = localStorage.getItem(`lastRebalanceBlock_${cacheKey}`);
      const cachedTimestampStr = localStorage.getItem(`lastRebalance_${cacheKey}`);
      const cacheAgeMs = cachedTimestampStr
        ? Date.now() - new Date(cachedTimestampStr).getTime()
        : Infinity;
      const FAST_PATH_MAX_AGE_MS = 30 * 60 * 60 * 1000; // 30h ≈ 9,000 blocks, fits within 10k range limit
      const AVG_BLOCK_TIME_MS = 12_000; // fallback estimate for fast path B block estimation

      // Measures real avg block time from two known boundary blocks and interpolates
      // event timestamps — works for any chain without hardcoded PoS/PoW lists.
      const makeTimestampResolver = (
        lb: { number: bigint; timestamp: bigint },
        boundary: { number: bigint; timestamp: bigint }
      ) => {
        const blockSpan = Number(lb.number - boundary.number);
        const timeSpan  = Number(lb.timestamp - boundary.timestamp);
        const avgBlockTimeS = blockSpan > 0 && timeSpan > 0 ? timeSpan / blockSpan : 12; // fallback: 12s/block
        return (eventBlockNumber: bigint): Date => {
          const blocksDiff = Number(lb.number - eventBlockNumber);
          return new Date((Number(lb.timestamp) - blocksDiff * avgBlockTimeS) * 1000);
        };
      };

      // Reused across paths to avoid redundant getBlock('latest') calls
      let sharedLatestBlock: { number: bigint; timestamp: bigint } | null = null;

      // Fast path A: scan from cached block — getBlock + getLogs in parallel
      if (cachedBlockStr && cacheAgeMs < FAST_PATH_MAX_AGE_MS) {
        try {
          logger.debug('fetchLastRebalanceEvent: Trying fast path A (cached block, parallel fetch)', {
            cachedBlock: cachedBlockStr
          });
          const [lb, logs] = await Promise.all([
            publicClient.getBlock({ blockTag: 'latest' }),
            publicClient.getLogs({
              address: poolId as Address,
              event: rebalancedEventABI,
              fromBlock: BigInt(cachedBlockStr),
              toBlock: 'latest',
            }),
          ]);
          sharedLatestBlock = lb;

          if (logs.length > 0) {
            const latestEvent = logs[logs.length - 1];
            const cachedBoundary = {
              number: BigInt(cachedBlockStr),
              timestamp: BigInt(Math.floor(new Date(cachedTimestampStr!).getTime() / 1000)),
            };
            const resolveTs = makeTimestampResolver(lb, cachedBoundary);
            const rebalanceTime = resolveTs(latestEvent.blockNumber!);
            setLastRebalanceTime(rebalanceTime);
            setRebalanceOutOfRange(false);
            localStorage.setItem(`lastRebalance_${cacheKey}`, rebalanceTime.toISOString());
            localStorage.setItem(`lastRebalanceBlock_${cacheKey}`, latestEvent.blockNumber!.toString());
            logger.debug('fetchLastRebalanceEvent: Fast path A found newer event', {
              blockNumber: latestEvent.blockNumber?.toString(),
              rebalanceTime: rebalanceTime.toLocaleString()
            });
          } else {
            logger.debug('fetchLastRebalanceEvent: Fast path A confirmed no newer events');
          }
          return;
        } catch (fastPathError) {
          logger.warn('fetchLastRebalanceEvent: Fast path A failed, falling back', {
            message: (fastPathError as Error)?.message
          });
        }
      }

      if (!sharedLatestBlock) {
        try {
          sharedLatestBlock = await publicClient.getBlock({ blockTag: 'latest' });
        } catch (blockNumError) {
          logger.warn('fetchLastRebalanceEvent: Failed to get latest block', {
            message: (blockNumError as Error)?.message
          });
          return;
        }
      }
      const latestBlock = sharedLatestBlock.number;

      // Fast path B: estimate event block from cached timestamp, scan ±1,500 block window
      if (cachedTimestampStr && cacheAgeMs < FAST_PATH_MAX_AGE_MS) {
        try {
          const estimatedBlocksAgo = BigInt(Math.round(cacheAgeMs / AVG_BLOCK_TIME_MS));
          const BUFFER = BigInt(1500);
          const estimatedBlock = latestBlock > estimatedBlocksAgo
            ? latestBlock - estimatedBlocksAgo
            : BigInt(0);
          const fromBlock = estimatedBlock > BUFFER ? estimatedBlock - BUFFER : BigInt(0);
          const toBlock = estimatedBlock + BUFFER < latestBlock ? estimatedBlock + BUFFER : latestBlock;

          logger.debug('fetchLastRebalanceEvent: Trying fast path B (timestamp estimate, parallel fetch)', {
            estimatedBlock: estimatedBlock.toString(), fromBlock: fromBlock.toString(), toBlock: toBlock.toString()
          });

          const [fromBlockData, logs] = await Promise.all([
            publicClient.getBlock({ blockNumber: fromBlock }),
            publicClient.getLogs({ address: poolId as Address, event: rebalancedEventABI, fromBlock, toBlock }),
          ]);

          if (logs.length > 0) {
            const latestEvent = logs[logs.length - 1];
            const resolveTs = makeTimestampResolver(sharedLatestBlock, fromBlockData);
            const rebalanceTime = resolveTs(latestEvent.blockNumber!);
            setLastRebalanceTime(rebalanceTime);
            setRebalanceOutOfRange(false);
            localStorage.setItem(`lastRebalance_${cacheKey}`, rebalanceTime.toISOString());
            localStorage.setItem(`lastRebalanceBlock_${cacheKey}`, latestEvent.blockNumber!.toString());
            logger.debug('fetchLastRebalanceEvent: Fast path B found event', {
              blockNumber: latestEvent.blockNumber?.toString(),
              rebalanceTime: rebalanceTime.toLocaleString()
            });
            return;
          }
          logger.debug('fetchLastRebalanceEvent: Fast path B found no event in window, falling back to full scan');
        } catch (fastPathBError) {
          logger.warn('fetchLastRebalanceEvent: Fast path B failed, falling back', {
            message: (fastPathBError as Error)?.message
          });
        }
      }

      const scanDepth = CHUNK_SIZE * BigInt(MAX_PAGES);
      const scanFrom = latestBlock > scanDepth ? latestBlock - scanDepth + BigInt(1) : BigInt(0);

      logger.debug('fetchLastRebalanceEvent: Starting reverse-paginated scan', {
        latestBlock: latestBlock.toString(),
        chunkSize: CHUNK_SIZE.toString(),
        maxPages: MAX_PAGES
      });

      const scan = await scanLogsChunked({
        client: publicClient,
        chainId: activeChain.id,
        address: poolId as Address,
        event: rebalancedEventABI,
        fromBlock: scanFrom,
        toBlock: latestBlock,
        chunkSize: CHUNK_SIZE,
        direction: 'backward',
        stopOnFirstMatch: true,
        maxChunks: MAX_PAGES,
        label: `rebalance:${poolId.slice(0, 10)}`
      });

      // A partial scan can surface an older event, which would cache a stale rebalance.
      if (scan.scanFailed) {
        logger.warn('fetchLastRebalanceEvent: scan incomplete, keeping cached value', {
          poolId,
          requests: scan.requests
        });
        return;
      }

      let foundEvent = false;
      const reachedEarliestBlock = scanFrom === BigInt(0) && scan.reachedEnd;

      if (scan.logs.length > 0) {
        const latestEvent = scan.logs[scan.logs.length - 1];

        const boundaryNumber = scan.scannedSpan?.from ?? scanFrom;
        let boundary = { number: boundaryNumber, timestamp: sharedLatestBlock.timestamp };
        try {
          const boundaryBlock = await publicClient.getBlock({ blockNumber: boundaryNumber });
          boundary = { number: boundaryBlock.number, timestamp: boundaryBlock.timestamp };
        } catch {
        }

        const rebalanceTime = makeTimestampResolver(sharedLatestBlock, boundary)(latestEvent.blockNumber!);
        setLastRebalanceTime(rebalanceTime);
        setRebalanceOutOfRange(false);
        localStorage.setItem(`lastRebalance_${cacheKey}`, rebalanceTime.toISOString());
        localStorage.setItem(`lastRebalanceBlock_${cacheKey}`, latestEvent.blockNumber!.toString());

        logger.debug('fetchLastRebalanceEvent: Found last Rebalanced event', {
          blockNumber: latestEvent.blockNumber?.toString(),
          rebalanceTime: rebalanceTime.toLocaleString(),
          requests: scan.requests
        });
        foundEvent = true;
      }

      if (!foundEvent) {
        logger.debug('fetchLastRebalanceEvent: No Rebalanced events found after scanning', {
          pagesScanned: MAX_PAGES,
          blocksScanned: (CHUNK_SIZE * BigInt(MAX_PAGES)).toString(),
          reachedEarliestBlock
        });
        const storedTime = localStorage.getItem(`lastRebalance_${cacheKey}`);
        if (storedTime) {
          setLastRebalanceTime(new Date(storedTime));
          setRebalanceOutOfRange(false);
        } else if (reachedEarliestBlock) {
          setLastRebalanceTime(null);
          setRebalanceOutOfRange(false);
        } else {
          setLastRebalanceTime(null);
          setRebalanceOutOfRange(true);
        }
      }

    } catch (error) {
      logger.error('Error fetching rebalance events:', error instanceof Error ? error : undefined);
      // Don't set to null on error, keep existing value
    } finally {
      isFetchingRebalanceRef.current = false;
      setIsFetchingRebalanceEvents(false);
    }
  }, [poolId, poolChainId, poolLoaded, cacheKey]);

  // Fetch gas data
  useEffect(() => {
    const fetchGasData = async () => {
      if (!walletClient) return;

      try {
        // const publicClient = createPublicClient({
        //   chain: walletClient.chain,
        //   transport: http()
        // });

        // const gasPrice = await publicClient.getGasPrice();
        // setGasPrice(gasPrice);

        // Estimate gas for a typical buy transaction
        if (poolId) {
          try {
            // const gasEstimate = await publicClient.estimateContractGas({
            //   address: poolId,
            //   abi: PredictionPoolABI,
            //   functionName: 'rebalance',
            //   account: address,
            // });
            // setGasEstimate(gasEstimate);
          } catch {
            // Use default estimate if specific estimation fails
            // setGasEstimate(BigInt(150000));
          }
        }
      } catch (error) {
        logger.error('Error fetching gas data:', error instanceof Error ? error : undefined);
      }
    };

    fetchGasData();
  }, [walletClient, poolId, address]);

  // Initialize from localStorage on mount
  useEffect(() => {
    if (poolId) {
      const storedTime = localStorage.getItem(`lastRebalance_${cacheKey}`);
      if (storedTime) {
        try {
          const parsedTime = new Date(storedTime);
          if (!isNaN(parsedTime.getTime())) {
            logger.debug('Loaded last rebalance time from localStorage:', { rebalanceTime: parsedTime.toLocaleString() });
            setLastRebalanceTime(parsedTime);
          }
        } catch (error) {
          logger.error('Error parsing stored rebalance time:', error instanceof Error ? error : undefined);
        }
      }
    }
  }, [poolId, cacheKey]);

  // Fetch the last rebalance event on mount and again once the pool has loaded.
  useEffect(() => {
    if (poolId) {
      fetchLastRebalanceEvent();
    }
  }, [poolId, fetchLastRebalanceEvent]);

  const handlePoll = useCallback(async () => {
    if (!pool?.id?.id || loading) return;

    try {
      // The oracle prices and reserves are separate reads, so the pool details alone are not enough.
      await queryClient.invalidateQueries({ predicate: isPageRead });
    } catch (err) {
      logger.error("Polling error:", err instanceof Error ? err : undefined);
    }
  }, [pool?.id?.id, loading, queryClient]);

  const { writeContractAsync, isPending, data: rebalanceHash } = useWriteContract();
  const { isLoading: isConfirming, isSuccess: isRebalanceConfirmed, isError: isRebalanceFailed, data: rebalanceReceipt } = useWaitForTransactionReceipt({ hash: rebalanceHash, chainId: poolChainId });
  const isTransactionPending = isPending || isConfirming;

  const handleDistribute = async () => {
    if (!isConnected || !address || !poolId) {
      toast.error('Please connect your wallet');
      return;
    }
    // rebalance() takes no amounts but also waits while the page cannot show current prices.
    if (stale) {
      toast.error(STALE_MESSAGE);
      return;
    }

    const loadingToast = toast.loading("Rebalancing pool...");
    try {
      setIsDistributeLoading(true);
      setDistributeError("");

      await writeContractAsync({
        address: poolId,
        abi: PredictionPoolABI,
        chainId: poolChainId,
        functionName: 'rebalance',
      });
      toast.dismiss(loadingToast);
      // Loading state cleared in confirmation useEffect once tx is confirmed
    } catch (err: unknown) {
      toast.dismiss(loadingToast);
      logger.error('Rebalance error:', err instanceof Error ? err : undefined);
      let errorMessage = 'Failed to rebalance pool';
      if ((err as Error & { code?: number }).code === 4001
          || (err as Error).message?.toLowerCase().includes("user rejected")
          || (err as Error).message?.toLowerCase().includes("rejected transaction")) {
        errorMessage = "Transaction cancelled";
      } else if (isChainMismatchError(err)) {
        errorMessage = switchToRebalance;
      } else if ((err as Error).message?.includes("insufficient funds")) {
        errorMessage = "Insufficient funds";
      }
      toast.error(errorMessage);
      setIsDistributeLoading(false);
    }
  };

  const poolData = useMemo(() => pool
    ? {
      id: { id: pool.id?.id || "" },
      name: pool.name || "Prediction Pool",
      asset_address: pool.asset_address || "0x...",
      oracle_address: pool.oracle_address || "0x...", // Use actual oracle address
      current_price: pool.current_price || 0,
      bull_reserve: pool.bull_reserve || BigInt(0),
      bear_reserve: pool.bear_reserve || BigInt(0),
      bull_token: pool.bull_token || { id: "0x...", fields: { symbol: "BULL", total_supply: BigInt(0), name: "Bull Token" } },
      bear_token: pool.bear_token || { id: "0x...", fields: { symbol: "BEAR", total_supply: BigInt(0), name: "Bear Token" } },
      vault_creator: pool.vault_creator || "",
      creator_fee: pool.creator_fee || 0,
      mint_fee: pool.mint_fee || 0,
      burn_fee: pool.burn_fee || 0,
      treasury_fee: pool.treasury_fee || 0,
      mint_fee_rate: pool.mint_fee_rate,
      burn_fee_rate: pool.burn_fee_rate,
      creator_fee_rate: pool.creator_fee_rate,
      treasury_fee_rate: pool.treasury_fee_rate,
      previous_price: pool.previous_price,
      oracle_price: pool.oracle_price,
      leverage: pool.leverage,
      bull_percentage: pool.bull_percentage || 50,
      bear_percentage: pool.bear_percentage || 50,
      base_decimals: pool.base_decimals ?? 18,
      base_symbol: pool.base_symbol || 'tokens',
      chainId: poolChainId,
    }
    : {
      id: { id: "" },
      name: "Loading...",
      asset_address: "0x...",
      oracle_address: "0x...",
      current_price: 0,
      bull_reserve: BigInt(0),
      bear_reserve: BigInt(0),
      bull_token: { id: "0x...", fields: { symbol: "BULL", total_supply: BigInt(0), name: "Bull Token" } },
      bear_token: { id: "0x...", fields: { symbol: "BEAR", total_supply: BigInt(0), name: "Bear Token" } },
      vault_creator: "",
      creator_fee: 0,
      mint_fee: 0,
      burn_fee: 0,
      treasury_fee: 0,
      mint_fee_rate: undefined as bigint | undefined,
      burn_fee_rate: undefined as bigint | undefined,
      creator_fee_rate: undefined as bigint | undefined,
      treasury_fee_rate: undefined as bigint | undefined,
      previous_price: undefined as bigint | undefined,
      oracle_price: undefined as bigint | undefined,
      bull_percentage: 50,
      bear_percentage: 50,
      base_decimals: 18,
      base_symbol: 'tokens',
      chainId: poolChainId,
    }, [pool, poolChainId]);

  const calculations = useMemo(() => {
    const bullReserveNum = Number(formatUnits(poolData.bull_reserve, poolData.base_decimals));
    const bearReserveNum = Number(formatUnits(poolData.bear_reserve, poolData.base_decimals));
    const bullSupplyNum = Number(formatUnits(poolData.bull_token.fields.total_supply, 18));
    const bearSupplyNum = Number(formatUnits(poolData.bear_token.fields.total_supply, 18));
    const userBullTokens = Number(formatUnits(userBalances.bull_tokens, 18));
    const userBearTokens = Number(formatUnits(userBalances.bear_tokens, 18));

    const totalReserves = bullReserveNum + bearReserveNum;
    const bullPercentage = pool?.bull_percentage || (totalReserves > 0 ? (bullReserveNum / totalReserves) * 100 : 50);
    const bearPercentage = pool?.bear_percentage || (totalReserves > 0 ? (bearReserveNum / totalReserves) * 100 : 50);

    const bullPrice = bullSupplyNum > 0 ? bullReserveNum / bullSupplyNum : 1;
    const bearPrice = bearSupplyNum > 0 ? bearReserveNum / bearSupplyNum : 1;

    const userBullValue = userBullTokens * bullPrice;
    const userBearValue = userBearTokens * bearPrice;

    const userBullReturns = 0;
    const userBearReturns = 0;

    return {
      totalReserves,
      bullPercentage,
      bearPercentage,
      bullPrice,
      bearPrice,
      userBullTokens,
      userBearTokens,
      userBullValue,
      userBearValue,
      userBullReturns,
      userBearReturns,
      bullReserveNum,
      bearReserveNum,
      bullSupplyNum,
      bearSupplyNum,
    };
  }, [poolData, userBalances, pool]);

  const chainId = poolChainId;

  const hasPriceFeed = isNamedFeed(priceFeedName);
  const isCustomOracle = priceFeedName === CUSTOM_ORACLE;
  // The native toggle exists only on a wrapped-native pool with a helper deployed on its chain.
  const wrappedNative = WrappedNatives[chainId];
  const nativeAvailable = !!wrappedNative && !!NativeHelpers[chainId]
    && poolData.asset_address.toLowerCase() === wrappedNative.toLowerCase();
  const nativeSymbol = getChainConfig(chainId)?.chain.nativeCurrency.symbol ?? 'ETH';

  // Create asset configuration based on the price feed
  const asset = {
    name: priceFeedName,
    color: '#627EEA', // Default color
    coinId: priceFeedName.toLowerCase().replace(' / ', '').replace(' ', '') // Convert "ETH / USD" to "ethusd"
  };

  const previousPoolData = useRef(poolData);
  const changes = useMemo(() => {
    return {
      bull_reserve: poolData.bull_reserve !== previousPoolData.current.bull_reserve,
      bear_reserve: poolData.bear_reserve !== previousPoolData.current.bear_reserve,
    };
  }, [poolData]);

  // Handle rebalance transaction confirmation
  useEffect(() => {
    logger.debug('Rebalance confirmation effect:', {
      isRebalanceConfirmed,
      isTransactionPending,
      rebalanceHash
    });

    if (isRebalanceConfirmed && !isTransactionPending) {
      logger.debug('Rebalance confirmed! Setting current time as last rebalance time...');
      toast.success('Pool rebalanced successfully!');
      setIsDistributeLoading(false);

      // Immediately set the current time as the last rebalance time
      const currentTime = new Date();
      setLastRebalanceTime(currentTime);
      localStorage.setItem(`lastRebalance_${cacheKey}`, currentTime.toISOString());
      // Also cache the confirmed block number so the next page load uses the fast path
      if (rebalanceReceipt?.blockNumber) {
        localStorage.setItem(`lastRebalanceBlock_${cacheKey}`, rebalanceReceipt.blockNumber.toString());
      }
      logger.debug('Updated last rebalance time to current time:', { rebalanceTime: currentTime.toLocaleString() });

      // Re-read the whole page, with a small delay for blockchain propagation
      setTimeout(async () => {
        await queryClient.invalidateQueries({ predicate: isPageRead });
        logger.debug('Pool data refreshed after rebalance confirmation');
      }, 1000);

    }
  }, [isRebalanceConfirmed, isTransactionPending, queryClient, rebalanceHash, rebalanceReceipt, cacheKey]);

  // The receipt can also fail on an RPC error or timeout, so the tx may still have gone through.
  useEffect(() => {
    if (isRebalanceFailed) {
      toast.error('Rebalance did not confirm. Check the transaction in your wallet.');
      setIsDistributeLoading(false);
    }
  }, [isRebalanceFailed]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      setPollingEnabledState(!document.hidden);
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  if (loading && !pool) return <PoolLoading />;
  if (error) return <PoolLoadError message={error} retry={() => void refetchPool()} />;
  if (pool?.oracle_address?.toLowerCase() !== checkedOracle.toLowerCase()) {
    return <PoolLoadError message="The pool’s price source changed. Reload the page to check it again." />;
  }

  return (
    <div className="min-h-screen bg-white dark:bg-black text-neutral-900 dark:text-white">
      <Navbar />

      <div className="container mx-auto px-5 py-4">
        {stale && (
          <div role="status" className="mb-6 p-4 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg text-amber-800 dark:text-amber-200 text-sm font-medium">
            {STALE_MESSAGE}
          </div>
        )}
        {distributeError && (
          <div className="mb-6 p-4 bg-red-50 dark:bg-red-900/20 border-2 border-red-200 dark:border-red-800 rounded-lg text-red-700 dark:text-red-300 font-medium">
            {distributeError}
          </div>
        )}

        <div className="border rounded-xl border-black dark:border-neutral-600 p-3 bg-white dark:bg-neutral-900 mb-6 shadow-sm">
          <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-6">
            <div className="flex-2 p-1">
              <div className="flex items-center space-x-3">
                <h1 className="text-xl md:text-3xl font-bold text-neutral-900 dark:text-white">
                  {poolData.name}
                </h1>
                <div className="flex items-center space-x-2">
                  <div
                    className={`w-2 h-2 rounded-full ${pollingEnabledState ? "bg-green-500" : "bg-red-500"
                      } ${pollingEnabledState ? "animate-pulse" : ""}`}
                  ></div>
                  <span className="text-sm font-medium text-neutral-700 dark:text-neutral-300">
                    {pollingEnabledState ? "Live Updates" : "Updates Paused"}
                  </span>
                </div>
              </div>
              <p className="text-neutral-600 dark:text-neutral-400 text-sm mb-2">
                Prediction Pool
              </p>

              <div className="flex items-center space-x-2">
                <span className="text-sm font-medium text-neutral-600 dark:text-neutral-400">
                  Price: {priceFeedName}
                </span>
                <span className="text-sm font-medium text-neutral-600 dark:text-neutral-400">
                  |
                </span>
                <span className="text-sm font-medium text-neutral-600 dark:text-neutral-400 flex items-center space-x-1">
                  <span>Fees</span>
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Info className="w-4 h-4 text-neutral-400 dark:text-neutral-600 hover:text-neutral-600 dark:hover:text-neutral-400 cursor-pointer transition-colors" />
                      </TooltipTrigger>
                      <TooltipContent side="right" align="center">
                        <div className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900 px-3 py-2 rounded-xl shadow-lg text-sm space-y-1">
                          <div className="flex justify-between">
                            <span className="font-medium">Creator Fee:</span>
                            <span>{poolData.creator_fee}%</span>
                          </div>
                          <div className="flex justify-between">
                            <span className="font-medium">Dev Fee:</span>
                            <span>{poolData.treasury_fee}%</span>
                          </div>
                          <div className="flex justify-between">
                            <span className="font-medium">Mint Fee:</span>
                            <span>{poolData.mint_fee}%</span>
                          </div>
                          <div className="flex justify-between">
                            <span className="font-medium">Burn Fee:</span>
                            <span>{poolData.burn_fee}%</span>
                          </div>
                          {poolData.leverage !== undefined && (
                            <div className="flex justify-between">
                              <span className="font-medium">Leverage:</span>
                              <span>{formatUnits(poolData.leverage, 18)}x</span>
                            </div>
                          )}
                        </div>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </span>
              </div>
              {!hasPriceFeed && (
                <p className="mt-2 max-w-xl text-sm text-amber-700 dark:text-amber-400">
                  {isCustomOracle
                    ? "This pool uses a custom oracle. Its prices determine how funds move between vaults."
                    : "This pool’s price source could not be checked. Its prices determine how funds move between vaults."}
                </p>
              )}
              {nativeAvailable && (
                <div className="flex items-center space-x-2 mt-2 text-sm">
                  <span className="font-medium text-neutral-600 dark:text-neutral-400">Trade with</span>
                  <div className="inline-flex rounded-md border border-neutral-300 dark:border-neutral-700 overflow-hidden">
                    {[{ native: true, label: nativeSymbol }, { native: false, label: poolData.base_symbol }].map(({ native, label }) => (
                      <button
                        key={label}
                        type="button"
                        onClick={() => setPayNative(native)}
                        aria-pressed={payNative === native}
                        className={`px-3 py-1 text-xs font-medium ${payNative === native
                          ? 'bg-black text-white dark:bg-white dark:text-black'
                          : 'bg-transparent text-neutral-600 dark:text-neutral-400'}`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="flex items-center space-x-2 mt-2 text-xs text-neutral-600 dark:text-neutral-400">
                <span>
                  Last rebalanced: {(isFetchingRebalanceEvents && !lastRebalanceTime) ? 'Loading...' : (lastRebalanceTime ? lastRebalanceTime.toLocaleString() : (rebalanceOutOfRange ? 'Older than ~2 weeks' : 'Never'))}
                </span>
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <RefreshCw
                        className={`w-3 h-3 cursor-pointer ${isTransactionPending || isFetchingRebalanceEvents ? "animate-spin" : ""
                          }`}
                        onClick={() => {
                          handlePoll();
                          fetchLastRebalanceEvent();
                        }}
                      />
                    </TooltipTrigger>
                    <TooltipContent>
                      <p>Refresh data and rebalance time</p>
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </div>
            </div>
            <div className="lg:min-w-[300px] mt-1 mr-1">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-3">
                <div className="bg-neutral-200 dark:bg-neutral-800 rounded-lg p-3 justify-center items-center flex flex-col">
                  <div className="text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1">
                    Total Value Locked
                  </div>
                  <div className="text-sm md:text-lg font-bold transition-all duration-300">
                    {formatValue(calculations.totalReserves, poolData.base_symbol)}
                  </div>
                  <div className="w-full rounded-full h-2 my-2 flex overflow-hidden bg-neutral-200 dark:bg-neutral-700">
                    <div
                      className="h-2 transition-all duration-500 ease-in-out"
                      style={{
                        width: `${calculations.bullPercentage}%`,
                        backgroundColor: theme === "dark" ? "#f5f5f5" : "#333",
                      }}
                    ></div>
                    <div
                      className="h-2 transition-all duration-500 ease-in-out"
                      style={{
                        width: `${calculations.bearPercentage}%`,
                        backgroundColor: theme === "dark" ? "#737373" : "#fff",
                        borderLeft: theme === "dark" ? "1px solid #888" : "1px solid #ddd",
                      }}
                    ></div>
                  </div>
                  <div className="flex justify-between w-full text-xs font-medium">
                    <span className={`text-black dark:text-white transition-colors duration-300 ${changes.bull_reserve ? "font-bold" : ""}`}>
                      {calculations.bullPercentage.toFixed(1)}% Bull
                    </span>
                    <span className={`text-gray-500 dark:text-white transition-colors duration-300 ${changes.bear_reserve ? "font-bold" : ""}`}>
                      {calculations.bearPercentage.toFixed(1)}% Bear
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-4 gap-6 mb-16 mt-3">
          <VaultSection
            isBull={true}
            poolData={poolData}
            userTokens={userBalances.bull_tokens}
            price={calculations.bullPrice}
            value={calculations.userBullValue}
            symbol={poolData.bull_token.fields.symbol}
            connected={isConnected}
            reserve={calculations.bullReserveNum}
            supply={calculations.bullSupplyNum}
            tokenAddress={poolData.bull_token.id}
            baseDecimals={poolData.base_decimals}
            baseSymbol={poolData.base_symbol}
            payNative={payNative}
            stale={stale}
            pricesReadAt={pricesReadAt}
            refreshPrices={refreshPrices}
          />

          <div className="lg:col-span-2">
            <div className="border rounded-xl border-black dark:border-neutral-600 bg-white dark:bg-neutral-900 shadow-sm">
              <div className="p-6">
                {hasPriceFeed ? (
                  <TradingViewWidget
                    assetId={asset.coinId}
                    theme={theme === "dark" ? "dark" : "light"}
                    heightPx={453}
                  />
                ) : (
                  <div className="flex h-[453px] items-center justify-center rounded-lg border border-dashed border-neutral-300 p-6 text-center text-sm text-neutral-600 dark:border-neutral-700 dark:text-neutral-400">
                    {isCustomOracle
                      ? "This pool uses a custom oracle, so there is no market chart for it."
                      : "This pool’s price source could not be checked, so there is no market chart."}
                  </div>
                )}

                <div className="mt-6 p-4 md:p-6 border rounded-xl border-black dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-800">
                  <h4 className="font-bold mb-3 text-sm md:text-lg text-neutral-900 dark:text-white">
                    Rebalance Pool
                  </h4>
                  <p className="text-xs md:text-sm text-neutral-600 dark:text-neutral-400 mb-4 md:mb-6 leading-relaxed">
                    Fetch the current oracle price and move funds from the losing vault to the winning vault.
                  </p>

                  {/* Token Information Section */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4 md:gap-6 mb-4 md:mb-6">
                    {/* Bull Token */}
                    <div className="space-y-2">
                      <h5 className="font-bold text-sm md:text-base text-green-600 dark:text-green-400">Bull Token ({poolData.bull_token.fields.symbol})</h5>
                      <div className="text-xs md:text-sm">
                        <div className="flex justify-between">
                          <span className="text-neutral-600 dark:text-neutral-400">Current price:</span>
                          <span className="font-medium text-right">{calculations.bullPrice.toFixed(4)} {poolData.base_symbol}</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-neutral-600 dark:text-neutral-400">Base token:</span>
                          <span className="font-medium">{poolData.base_symbol}</span>
                        </div>
                      </div>
                    </div>

                    {/* Bear Token */}
                    <div className="space-y-2">
                      <h5 className="font-bold text-sm md:text-base text-red-600 dark:text-red-400">Bear Token ({poolData.bear_token.fields.symbol})</h5>
                      <div className="text-xs md:text-sm">
                        <div className="flex justify-between">
                          <span className="text-neutral-600 dark:text-neutral-400">Current price:</span>
                          <span className="font-medium text-right">{calculations.bearPrice.toFixed(4)} {poolData.base_symbol}</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-neutral-600 dark:text-neutral-400">Base token:</span>
                          <span className="font-medium">{poolData.base_symbol}</span>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Oracle Price Information */}
                  <div className="bg-white dark:bg-neutral-900 p-3 md:p-4 rounded-lg border border-black dark:border-neutral-600 mb-4 md:mb-6">
                    <div className="flex justify-between items-center mb-3">
                      <h5 className="font-bold text-xs md:text-sm text-neutral-900 dark:text-white">Oracle Price Information</h5>
                      <RefreshCw
                        className="w-4 h-4 text-neutral-600 dark:text-neutral-400 cursor-pointer hover:text-neutral-900 dark:hover:text-white"
                        onClick={handlePoll}
                      />
                    </div>
                    <div className="space-y-2 text-xs md:text-sm">
                      <div className="flex justify-between items-center">
                        <span className="text-neutral-600 dark:text-neutral-400">Current price:</span>
                        <span className="font-medium text-right">
                          {oraclePriceData?.[0]?.result
                            ? (Number(oraclePriceData[0].result) / 1e18).toFixed(4)
                            : 'Loading...'
                          }
                        </span>
                      </div>
                      <div className="flex justify-between items-center">
                        <span className="text-neutral-600 dark:text-neutral-400">Previous price:</span>
                        <span className="font-medium text-right">
                          {oraclePriceData?.[1]?.result
                            ? (Number(oraclePriceData[1].result) / 1e18).toFixed(4)
                            : 'Loading...'
                          }
                        </span>
                      </div>
                      <div className="flex justify-between items-center">
                        <span className="text-neutral-600 dark:text-neutral-400">Price change:</span>
                        <span className={`font-medium text-right flex items-center gap-1 ${oraclePriceData?.[0]?.result && oraclePriceData?.[1]?.result
                          ? (Number(oraclePriceData[0].result) > Number(oraclePriceData[1].result)
                            ? 'text-green-600 dark:text-green-400'
                            : 'text-red-600 dark:text-red-400')
                          : 'text-neutral-600 dark:text-neutral-400'
                          }`}>
                          {oraclePriceData?.[0]?.result && oraclePriceData?.[1]?.result ? (
                            <>
                              <span>{Number(oraclePriceData[0].result) > Number(oraclePriceData[1].result) ? '▲' : '▼'}</span>
                              {(((Number(oraclePriceData[0].result) - Number(oraclePriceData[1].result)) / Number(oraclePriceData[1].result)) * 100).toFixed(2)}%
                            </>
                          ) : (
                            'Loading...'
                          )}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Rebalance Button */}
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <div className="w-full">
                          <Button
                            className="w-full bg-black hover:bg-gray-800 dark:bg-white dark:hover:bg-gray-200 text-white dark:text-black font-semibold py-2 md:py-3 text-sm md:text-base transition-all duration-200 shadow-lg hover:shadow-xl"
                            onClick={handleDistribute}
                            disabled={
                              !isConnected ||
                              !address ||
                              isDistributeLoading ||
                              isTransactionPending ||
                              wrongNetwork ||
                              stale
                            }
                          >
                            {(isDistributeLoading || isTransactionPending) && (
                              <RefreshCw className="w-4 h-4 animate-spin mr-2" />
                            )}
                            {wrongNetwork ? switchToRebalance : stale && !isDistributeLoading && !isTransactionPending ? STALE_LABEL : 'Rebalance Pool'}
                          </Button>
                        </div>
                      </TooltipTrigger>
                      {!isConnected && (
                        <TooltipContent>
                          <p className="bg-neutral-900 text-white dark:bg-white dark:text-neutral-900 p-2 rounded-md text-xs md:text-sm">
                            Connect your wallet to rebalance this pool
                          </p>
                        </TooltipContent>
                      )}
                    </Tooltip>
                  </TooltipProvider>
                </div>

              </div>
            </div>
          </div>

          <VaultSection
            isBull={false}
            poolData={poolData}
            userTokens={userBalances.bear_tokens}
            price={calculations.bearPrice}
            value={calculations.userBearValue}
            symbol={poolData.bear_token.fields.symbol}
            connected={isConnected}
            reserve={calculations.bearReserveNum}
            supply={calculations.bearSupplyNum}
            tokenAddress={poolData.bear_token.id}
            baseDecimals={poolData.base_decimals}
            baseSymbol={poolData.base_symbol}
            payNative={payNative}
            stale={stale}
            pricesReadAt={pricesReadAt}
            refreshPrices={refreshPrices}
          />
        </div>

        {/* Creator Tools Section - Full Width at Bottom */}
        {address === pool?.vault_creator && (
          <div className="w-full mt-8 p-6 border rounded-xl border-black dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-800">
            <h4 className="font-bold mb-4 text-lg md:text-xl text-neutral-900 dark:text-white flex items-center gap-2">
              <Wrench className="w-6 h-6" />
              Creator Tools
            </h4>
            <div className="space-y-6">
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 text-sm">
                <div className="bg-white dark:bg-neutral-900 p-4 rounded-lg border border-black dark:border-neutral-600">
                  <div className="font-medium text-neutral-600 dark:text-neutral-400 mb-1">Mint Fee</div>
                  <div className="font-bold text-sm md:text-lg text-neutral-900 dark:text-white">{poolData.mint_fee}%</div>
                  <div className="text-xs text-neutral-500 dark:text-neutral-400">Charged when buying tokens</div>
                </div>
                <div className="bg-white dark:bg-neutral-900 p-4 rounded-lg border border-black dark:border-neutral-600">
                  <div className="font-medium text-neutral-600 dark:text-neutral-400 mb-1">Burn Fee</div>
                  <div className="font-bold text-sm md:text-lg text-neutral-900 dark:text-white">{poolData.burn_fee}%</div>
                  <div className="text-xs text-neutral-500 dark:text-neutral-400">Charged when selling tokens</div>
                </div>
                <div className="bg-white dark:bg-neutral-900 p-4 rounded-lg border border-black dark:border-neutral-600">
                  <div className="font-medium text-neutral-600 dark:text-neutral-400 mb-1">Creator Fee</div>
                  <div className="font-bold text-sm md:text-lg text-neutral-900 dark:text-white">{poolData.creator_fee}%</div>
                  <div className="text-xs text-neutral-500 dark:text-neutral-400">Paid to pool creator</div>
                </div>
                <div className="bg-white dark:bg-neutral-900 p-4 rounded-lg border border-black dark:border-neutral-600">
                  <div className="font-medium text-neutral-600 dark:text-neutral-400 mb-1">Dev Fee</div>
                  <div className="font-bold text-sm md:text-lg text-neutral-900 dark:text-white">{poolData.treasury_fee}%</div>
                  <div className="text-xs text-neutral-500 dark:text-neutral-400">Paid to the protocol</div>
                </div>
              </div>
              <div className="text-sm text-neutral-500 dark:text-neutral-400 bg-neutral-100 dark:bg-neutral-800 p-4 rounded-lg">
                <strong>Note:</strong> Fees are set during pool creation and cannot be changed. They are immutable for the lifetime of the pool.
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
