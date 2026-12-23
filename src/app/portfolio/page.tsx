/* eslint-disable @typescript-eslint/no-explicit-any */
"use client";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
  BarChart,
  Bar,
} from "recharts";
import {
  TrendingUp,
  TrendingDown,
  PieChartIcon,
  BarChart3,
  Wallet,
  Activity,
  DollarSign,
} from "lucide-react";
import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useAccount, useReadContracts } from "wagmi";
import { formatUnits, Address, isAddress, isAddressEqual } from "viem";
import { useRouter } from "next/navigation";
import { useFatePoolsStorage } from "@/lib/fatePoolHook";
import { PortfolioPosition, PortfolioTransaction, SupportedChainId, PortfolioCache, SUPPORTED_CHAIN_IDS } from "@/lib/indexeddb/config";
import { UseFatePoolsStorageReturn } from "@/lib/fatePoolHook";
import { FatePoolsIndexedDBManager } from "@/lib/indexeddb/manager";
import { PredictionPoolABI } from "@/utils/abi/PredictionPool";
import { CoinABI } from "@/utils/abi/Coin";
import { FatePoolFactories, FactoryDeploymentBlocks } from "@/utils/addresses";
import { getChainConfig } from "@/utils/chainConfig";
import { getTransport, getScanTransport } from "@/utils/rpcTransport";
import { poolHref } from "@/utils/poolRoute";
import { scanLogsChunked, getAbiEvent, mapWithConcurrency } from "@/lib/scanLogs";
import { readScanWatermark, writeScanWatermark } from "@/lib/scanWatermark";
import { logger } from "@/lib/logger";
import { getPriceSource, UNKNOWN_PRICE_SOURCE } from "@/utils/oracleAllowlist";
import { TradeHistoryCard } from "@/components/Portfolio/TradeHistoryCard";
import { PredictionPoolFactoryABI } from "@/utils/abi/PredictionPoolFactory";
import { ERC20ABI } from "@/utils/abi/ERC20";
import { createPublicClient, type PublicClient } from "viem";
import { toast } from "sonner";

// Helper function to get chain name
const getChainName = (chainId: number): string => {
  switch (chainId) {
    case 1: return 'Ethereum Mainnet';
    case 137: return 'Polygon';
    case 56: return 'BSC';
    case 8453: return 'Base';
    case 11155111: return 'Sepolia Testnet';
    default: return `Chain ${chainId}`;
  }
};

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;

const CHART_COLORS = [
  "#fff44f", // bright lemon yellow
  "#ffec1a", // vivid sunshine yellow
  "#ffd60a", // rich golden yellow
  "#ffca0a", // warm bright gold
  "#ffb703", // sunflower yellow
  "#f59e0b", // amber yellow
];

const BEAR_COLORS = [
  "#e5e7eb", // gray-200
  "#d1d5db", // gray-300
  "#9ca3af", // gray-400
  "#6b7280", // gray-500
];

// 4 decimals everywhere on this page, and never "-0.0000" for a loss too small to show.
const fixed4 = (n: number): string => {
  const s = n.toFixed(4);
  return s === "-0.0000" ? "0.0000" : s;
};
// The value as shown, so a loss too small to show is not signed or colored as a loss.
const shown = (n: number, digits = 4): number => Number(n.toFixed(digits)) || 0;
const closedReturn = (pool: { totalPnL: number; totalInvested: number }): number =>
  pool.totalInvested > 0 ? (pool.totalPnL / pool.totalInvested) * 100 : 0;

const BULL_COLORS = [
  "#4b5563", // gray-600
  "#374151", // gray-700
  "#1f2937", // gray-800
  "#111827", // gray-900
  "#0f172a", // slate-950
  "#000000", // pure black
];

// Safe number utility
const safeNumber = (value: any, fallback = 0): number => {
  const num = Number(value);
  return isFinite(num) && !isNaN(num) ? num : fallback;
};

// Quick balance check to filter pools with positions
const checkUserHasBalance = async (
  bullTokenAddress: string,
  bearTokenAddress: string,
  userAddress: string,
  chainId: number
): Promise<{ hasBull: boolean; hasBear: boolean; hasAny: boolean }> => {
  try {
    const chainConfig = getChainConfig(chainId);
    if (!chainConfig) {
      return { hasBull: false, hasBear: false, hasAny: false };
    }
    const publicClient = createPublicClient({
      chain: chainConfig.chain,
      transport: getTransport(chainId)
    });
    // Quick parallel balance checks (cheap RPC calls)
    const [bullBalance, bearBalance] = await Promise.all([
      publicClient.readContract({
        address: bullTokenAddress as Address,
        abi: ERC20ABI,
        functionName: 'balanceOf',
        args: [userAddress as Address]
      }),
      publicClient.readContract({
        address: bearTokenAddress as Address,
        abi: ERC20ABI,
        functionName: 'balanceOf',
        args: [userAddress as Address]
      })
    ]);
    const hasBull = Number(formatUnits(bullBalance as bigint, 18)) > 0;
    const hasBear = Number(formatUnits(bearBalance as bigint, 18)) > 0;
    return {
      hasBull,
      hasBear,
      hasAny: hasBull || hasBear
    };
  } catch (error) {
    console.warn('Balance check failed:', error);
    return { hasBull: false, hasBear: false, hasAny: false };
  }
};

// Enhanced token metrics calculation with maximum accuracy using all available data
const calculateTokenMetricsWithEvents = async (
  reserve: number,
  supply: number,
  userTokens: number,
  tokenAddress: string,
  userAddress: string,
  chainId: number,
  poolAddress: string,
  type: 'bull' | 'bear',
  baseTokenSymbol: string,
  storage: UseFatePoolsStorageReturn,
  baseTokenDecimals: number,
  head: bigint
) => {
  const currentPrice = safeNumber(supply > 0 ? reserve / supply : 0);
  const currentValue = userTokens * currentPrice;

  try {
    let transactions: any[] = [];
    let minBlock = 0;
    // 1. Load cached transactions from IndexedDB (safeReadOperation returns [] on failure, never throws)
    const allTransactions = await storage.getPortfolioTransactions(userAddress, chainId as SupportedChainId);

    // Filter for this specific pool and token type
    transactions = allTransactions
      .filter((tx: PortfolioTransaction) => tx.poolAddress === poolAddress && tx.tokenType === type)
      .map(t => ({
        type: t.action,  // Map 'action' to 'type' for consistency
        blockNumber: BigInt(t.blockNumber),
        amountAsset: t.value,
        amountCoin: t.amount,
        price: t.price,
        transactionHash: t.transactionHash,
        feePaid: t.fees,
        timestamp: t.timestamp,
        timestampSource: t.timestampSource
      }));
    // Get the highest block number from cached transactions
    if (transactions.length > 0) {
      minBlock = Math.max(...transactions.map(t => Number(t.blockNumber)));
      console.debug(`Loaded ${transactions.length} cached transactions for ${type}, highest block: ${minBlock}`);
    }
    // Truncation is only visible on the run that drops rows, and the dropped range is never
    // rescanned, so the marker has to be read back rather than recomputed.
    const cachedPositions = await storage.getPortfolioPositions(userAddress, chainId as SupportedChainId);
    const priorTruncated = cachedPositions.some(
      (p: PortfolioPosition) => p.id === `${userAddress}-${tokenAddress}-${chainId}` && p.historyTruncated === true
    );

    // A cached row keeps its block number, so a missing time can still be fetched back.
    const backfillBlocks = transactions
      .filter((t: any) => t.timestampSource !== 'block')
      .map((t: any) => t.blockNumber as bigint);

    // 2. Fetch NEW transactions from blockchain (incremental)
    // Use buffer to avoid missing transactions at block boundaries (reorgs, timing issues)
    const { transactions: newTransactions, scanFailed, scannedThrough, blockTimestamps } = await fetchUserTransactions(
      tokenAddress,
      userAddress,
      chainId,
      minBlock,
      baseTokenDecimals,
      head,
      backfillBlocks
    );

    // 3. Merge and deduplicate using stable IDs
    // Generate deterministic ID for transactions (handles missing transactionHash)
    const generateTxId = (tx: any): string => {
      if (tx.transactionHash) return tx.transactionHash;
      // Fallback: create deterministic ID from transaction properties
      const idString = `${tx.blockNumber}-${tx.amount || tx.amountCoin}-${tx.price}-${tx.timestamp || 0}`;
      return `generated-${idString}`;
    };

    const existingIds = new Set(transactions.map(t => generateTxId(t)));
    for (const tx of newTransactions) {
      const txId = generateTxId(tx);
      if (!existingIds.has(txId)) {
        transactions.push(tx);
        existingIds.add(txId);
      }
    }

    // After the ids are settled, so a corrected timestamp cannot change one and split a row in two.
    for (const tx of transactions) {
      if (tx.timestampSource === 'block') continue;
      const resolved = blockTimestamps.get(tx.blockNumber as bigint);
      if (resolved !== undefined) {
        tx.timestamp = resolved;
        tx.timestampSource = 'block';
      }
    }

    if (transactions.length === 0) {
      // The read failed and nothing was cached, so the cost basis is unknown: show it as unavailable.
      if (scanFailed) {
        return {
          price: currentPrice,
          currentValue,
          costBasis: 0,
          pnL: 0,
          returns: 0,
          totalFeesPaid: 0,
          netInvestment: 0,
          grossInvestment: 0,
          costBasisUnavailable: true,
          historyIncomplete: true,
          historyTruncated: false
        };
      }
      const costBasis = userTokens * currentPrice;
      return {
        price: currentPrice,
        currentValue,
        costBasis,
        pnL: 0,
        returns: 0,
        totalFeesPaid: 0,
        netInvestment: 0,
        grossInvestment: 0,
        costBasisUnavailable: false,
        historyIncomplete: false,
        historyTruncated: false
      };
    }

    // Correct FIFO-based P&L calculation - fees are transaction costs, not investment losses
    let totalCostBasis = 0;
    let totalFeesPaid = 0;
    let realizedPnL = 0;
    let grossInvestment = 0;

    // v4 Aggregated metrics for caching
    let totalBought = 0;
    let totalSold = 0;
    let totalInvested = 0;
    let totalReceived = 0;

    const buyQueue: Array<{
      amount: number;              // remaining tokens
      initialAmount: number;       // original tokens bought
      price: number;
      fees: number;
      grossAmount: number;         // investment incl. fees
      netAmount: number;           // investment excl. fees
      timestamp: number;
      blockNumber: number;
    }> = [];

    console.debug(`Starting correct FIFO calculation for ${userTokens} current tokens`);

    // Process transactions chronologically
    const sortedTxns = transactions.sort((a: any, b: any) => Number(a.blockNumber) - Number(b.blockNumber));

    for (const tx of sortedTxns) {
      if (tx.type === 'buy') {
        // The cost includes the buy fee, as brokers count it; the sell side already receives after fees.
        const feePaid = (tx as any).feePaid || 0;
        const netInvestment = tx.amountAsset - feePaid; // Actual investment amount

        grossInvestment += tx.amountAsset; // Total paid (including fees)
        totalFeesPaid += feePaid;
        totalCostBasis += tx.amountAsset;

        // Track v4 aggregated metrics
        totalBought += tx.amountCoin;
        totalInvested += netInvestment;

        buyQueue.push({
          amount: tx.amountCoin,
          initialAmount: tx.amountCoin,
          price: tx.price,
          fees: feePaid,
          grossAmount: tx.amountAsset,
          netAmount: netInvestment, // Add net amount for correct cost basis
          timestamp: (tx as any).timestamp || 0,
          blockNumber: Number(tx.blockNumber)
        });

        console.debug(`Buy: ${tx.amountCoin} tokens @ ${tx.price} WETH/token, Net invested: ${netInvestment} WETH (fees: ${feePaid} WETH)`, {
          amountCoin: tx.amountCoin,
          price: tx.price,
          netInvestment,
          feePaid
        });
      } else if (tx.type === 'sell') {
        let remainingToSell = tx.amountCoin;
        const sellValue = tx.amountAsset;
        let costOfSold = 0;
        const feesOnThisSale = (tx as any).feePaid || 0;

        // Track v4 aggregated metrics
        totalSold += tx.amountCoin;
        totalReceived += sellValue;

        console.debug(`Sell: ${tx.amountCoin} tokens for ${tx.amountAsset} WETH, Fees: ${feesOnThisSale} WETH`, {
          amountCoin: tx.amountCoin,
          amountAsset: tx.amountAsset,
          fees: feesOnThisSale
        });

        // FIFO: Sell from oldest purchases first
        while (remainingToSell > 0 && buyQueue.length > 0) {
          const oldestBuy = buyQueue[0];
          const amountFromThisBuy = Math.min(remainingToSell, oldestBuy.amount);

          const costPerToken = oldestBuy.grossAmount / oldestBuy.initialAmount;
          costOfSold += amountFromThisBuy * costPerToken;

          remainingToSell -= amountFromThisBuy;
          oldestBuy.amount -= amountFromThisBuy;

          console.debug(`FIFO: Sold ${amountFromThisBuy} @ ${costPerToken} WETH/token (net) = ${amountFromThisBuy * costPerToken} WETH cost`, {
            amountFromThisBuy,
            costPerToken,
            totalCost: amountFromThisBuy * costPerToken
          });

          if (oldestBuy.amount === 0) {
            buyQueue.shift();
          }
        }

        // Calculate realized P&L (sell value - gross cost basis)
        const thisSaleRealizedPnL = sellValue - costOfSold;
        realizedPnL += thisSaleRealizedPnL;
        totalFeesPaid += feesOnThisSale;

        console.debug(`Sale P&L: ${thisSaleRealizedPnL} WETH (${sellValue} received - ${costOfSold} net cost)`, {
          realizedPnL: thisSaleRealizedPnL,
          sellValue,
          costOfSold
        });
      }
    }

    // Calculate remaining cost basis for current holdings
    const remainingCostBasis = buyQueue.reduce((sum, buy) => {
      const costPerToken = buy.grossAmount / buy.initialAmount;
      return sum + buy.amount * costPerToken;
    }, 0);

    // FIFO Queue Validation: Ensure cost basis matches current holdings
    const queueTotalTokens = buyQueue.reduce((sum, buy) => sum + buy.amount, 0);
    const queueTotalCost = buyQueue.reduce((sum, buy) => {
      const costPerToken = buy.grossAmount / buy.initialAmount;
      return sum + buy.amount * costPerToken;
    }, 0);

    // Validate queue integrity
    const queueValid = Math.abs(queueTotalTokens - userTokens) < 0.001; // Allow small floating point errors
    if (!queueValid) {
      console.warn(`FIFO queue validation warning: Queue has ${queueTotalTokens} tokens but position has ${userTokens} tokens`, {
        queueTokens: queueTotalTokens,
        positionTokens: userTokens,
        difference: Math.abs(queueTotalTokens - userTokens),
        queueLength: buyQueue.length
      });
    } else {
      console.debug(`FIFO queue validated: ${queueTotalTokens} tokens = ${queueTotalCost} ${baseTokenSymbol} cost basis`);
    }

    // Check if there were any sell transactions (not based on mutated queue)
    const hadSell = transactions.some((t: any) => t.type === 'sell');

    // Use totalCostBasis if no sells, otherwise remainingCostBasis
    const actualCostBasis = hadSell ? remainingCostBasis : totalCostBasis;

    const unrealizedPnL = currentValue - actualCostBasis;
    const totalPnL = realizedPnL + unrealizedPnL;
    const netInvestment = grossInvestment - totalFeesPaid;

    const returns = actualCostBasis > 0 ? (totalPnL / actualCostBasis) * 100 : 0;

    console.debug(`CORRECTED FIFO Results:`, {
      hadSell,
      grossInvestment,
      totalFeesPaid,
      netInvestment: grossInvestment - totalFeesPaid,
      totalCostBasis,
      remainingCostBasis,
      actualCostBasis,
      currentValue,
      realizedPnL,
      unrealizedPnL,
      totalPnL,
      returns,
      buyQueueLength: buyQueue.length
    });
    console.debug(`User tokens: ${userTokens}`);

    // slice(-30) below keeps at most 30, so anything longer loses its oldest rows.
    const persistTruncated = sortedTxns.length > 30;
    const everTruncated = persistTruncated || priorTruncated;

    // 4. Save updated position and transactions to IndexedDB
    try {
      let maxBlockNumber = 0;
      for (const tx of sortedTxns) {
        const bn = Number(tx.blockNumber);
        if (bn > maxBlockNumber) maxBlockNumber = bn;
      }
      const position: PortfolioPosition = {
        id: `${userAddress}-${tokenAddress}-${chainId}`,
        userAddress,
        tokenAddress,
        poolAddress,
        chainId: chainId as SupportedChainId,
        tokenType: type,
        currentBalance: userTokens,
        currentValue,
        costBasis: actualCostBasis,
        pnL: totalPnL,
        returns: actualCostBasis > 0 ? (totalPnL / actualCostBasis) * 100 : 0,
        totalFeesPaid,
        netInvestment: grossInvestment - totalFeesPaid,
        grossInvestment,
        lastUpdated: Date.now(),
        blockNumber: maxBlockNumber > 0 ? maxBlockNumber : minBlock,
        baseTokenSymbol: baseTokenSymbol || 'UNKNOWN',
        // v4 aggregated metrics
        totalBought,
        totalSold,
        totalInvested,
        totalReceived,
        avgBuyPrice: totalBought > 0 ? totalInvested / totalBought : 0,
        realizedPnL,
        unrealizedPnL,
        historyTruncated: everTruncated
      };
      await storage.savePortfolioPosition(position);
      // Save only the 30 most recent transactions
      const recentTxns = sortedTxns.slice(-30);
      for (const tx of recentTxns) {
        const portfolioTx: Omit<PortfolioTransaction, 'id'> = {
          userAddress,
          poolAddress,
          chainId: chainId as SupportedChainId,
          tokenType: type,
          action: tx.type as 'buy' | 'sell',
          amount: tx.amountCoin,
          price: tx.price,
          value: tx.amountAsset,
          fees: tx.feePaid || 0,
          transactionHash: tx.transactionHash || `${poolAddress}-${type}-${tx.blockNumber}-${tx.amountCoin.toFixed(6)}`,
          blockNumber: Number(tx.blockNumber),
          timestamp: tx.timestamp || Date.now(),
          timestampSource: tx.timestampSource ?? 'local'
        };

        await storage.savePortfolioTransaction({
          ...portfolioTx,
          id: `${userAddress}-${poolAddress}-${portfolioTx.transactionHash}`
        } as PortfolioTransaction);
      }
      console.debug(`✅ Saved position and ${recentTxns.length} transactions to cache`);

      // Only advance once trades are stored, and never past a dropped one: only the newest
      // 30 are kept, and anything above the resume point is never scanned again.
      if (scannedThrough !== null) {
        const oldestKept = recentTxns.length > 0 ? BigInt(recentTxns[0].blockNumber) : null;
        const safeBlock = persistTruncated && oldestKept !== null && oldestKept > BigInt(0)
          ? oldestKept - BigInt(1)
          : scannedThrough;
        writeScanWatermark('trades', chainId, tokenAddress, safeBlock, userAddress);
      }
    } catch (e) {
      console.error('Failed to save to cache:', e);
    }

    return {
      price: currentPrice,
      currentValue,
      costBasis: actualCostBasis,
      pnL: totalPnL,
      returns,
      totalFeesPaid,
      netInvestment,
      grossInvestment,
      costBasisUnavailable: false,
      // Cached trades can carry the P&L even when the live scan failed, so these differ.
      historyIncomplete: scanFailed,
      historyTruncated: everTruncated
    };

  } catch (error) {
    console.error('Error calculating enhanced metrics with events:', error instanceof Error ? error : new Error(String(error)));
    return {
      price: currentPrice,
      currentValue,
      costBasis: 0,
      pnL: 0,
      returns: 0,
      totalFeesPaid: 0,
      netInvestment: 0,
      grossInvestment: 0,
      costBasisUnavailable: true,
      historyIncomplete: true,
      historyTruncated: false
    };
  }
};

const COIN_TRADE_EVENTS = [
  getAbiEvent(CoinABI, 'Mint'),
  getAbiEvent(CoinABI, 'Burn'),
];

const REORG_BUFFER = BigInt(100);

const FALLBACK_LOOKBACK: Record<number, bigint> = {
  11155111: BigInt(100_000),
  137: BigInt(100_000),
};

const resolveScanFloor = (chainId: number, head: bigint): bigint => {
  const deployment = FactoryDeploymentBlocks[chainId];
  if (deployment !== undefined) return deployment;
  const lookback = FALLBACK_LOOKBACK[chainId] ?? BigInt(50_000);
  return head > lookback ? head - lookback : BigInt(0);
};

const BLOCK_FETCH_CONCURRENCY = 5;

// A log carries its block number but not the block's time, so each block costs one getBlock.
const resolveBlockTimestamps = async (
  client: ReturnType<typeof createPublicClient>,
  blockNumbers: bigint[],
  into: Map<bigint, number>
): Promise<void> => {
  const pending = [...new Set(blockNumbers)].filter((bn) => !into.has(bn));
  if (pending.length === 0) return;
  try {
    const blocks = await mapWithConcurrency(pending, BLOCK_FETCH_CONCURRENCY, (blockNumber) =>
      client.getBlock({ blockNumber }).catch(() => null)
    );
    blocks.forEach((block, index) => {
      if (block) into.set(pending[index], Number(block.timestamp) * 1000);
    });
    logger.debug('resolveBlockTimestamps: done', {
      requested: pending.length,
      resolved: blocks.filter(Boolean).length
    });
  } catch (error) {
    logger.warn('resolveBlockTimestamps: batch failed', { error });
  }
};

// Fetch user transactions from blockchain events
const fetchUserTransactions = async (
  tokenAddress: string,
  userAddress: string,
  chainId: number,
  minBlock: number,
  baseTokenDecimals: number,
  head: bigint,
  backfillBlocks: bigint[] = []
) => {
  // Set when a read fails, so the caller can tell "no history" from "couldn't read history".
  let scanFailed = false;
  const blockTimestamps = new Map<bigint, number>();
  try {
    console.debug(`Fetching transactions for token: ${tokenAddress}, user: ${userAddress}, chain: ${chainId}`, {
      tokenAddress,
      userAddress,
      chainId
    });

    const chainConfig = getChainConfig(chainId);
    if (!chainConfig) {
      console.warn('No chain config found for chainId:', { chainId });
      return { transactions: [], scanFailed: true, scannedThrough: null, blockTimestamps };
    }

    const publicClient = createPublicClient({
      chain: chainConfig.chain,
      transport: getScanTransport(chainId)
    });

    const watermark = readScanWatermark('trades', chainId, tokenAddress, userAddress);
    const cachedThrough = minBlock > 0 ? BigInt(minBlock) : null;
    const resumeFrom = [watermark, cachedThrough]
      .filter((b): b is bigint => b !== null)
      .reduce<bigint | null>((max, b) => (max === null || b > max ? b : max), null);

    const floor = resolveScanFloor(chainId, head);
    const fromBlock = resumeFrom !== null
      ? (resumeFrom > REORG_BUFFER ? resumeFrom - REORG_BUFFER : BigInt(0))
      : floor;

    if (fromBlock > head) {
      // Nothing new to scan, but cached rows may still be waiting on a timestamp.
      await resolveBlockTimestamps(publicClient, backfillBlocks, blockTimestamps);
      return { transactions: [], scanFailed: false, scannedThrough: null, blockTimestamps };
    }

    // One pass with no address filter, then match in JS. Same call count, and filtering on the
    // node would need hand-built topics because the user field is named differently per event.
    const scan = await scanLogsChunked({
      client: publicClient,
      chainId,
      address: tokenAddress as Address,
      event: COIN_TRADE_EVENTS,
      fromBlock,
      toBlock: head,
      label: `trades:${tokenAddress.slice(0, 10)}`,
    });

    scanFailed = scan.scanFailed;
    const scannedThrough = scan.scannedSpan?.to ?? null;

    const user = userAddress as Address;
    const matchesUser = (log: typeof scan.logs[number], field: 'to' | 'from'): boolean => {
      const candidate = (log.args as Record<string, unknown> | undefined)?.[field];
      return typeof candidate === 'string'
        && isAddress(candidate)
        && isAddressEqual(candidate as Address, user);
    };

    // Matched on `to`, not `buyer`: you can buy for someone else, and the cost belongs to
    // whoever ends up holding the coins.
    const buyLogs = scan.logs.filter((log) => log.eventName === 'Mint' && matchesUser(log, 'to'));
    const sellLogs = scan.logs.filter((log) => log.eventName === 'Burn' && matchesUser(log, 'from'));

    logger.debug('fetchUserTransactions: scan complete', {
      token: tokenAddress,
      fromBlock: fromBlock.toString(),
      toBlock: head.toString(),
      requests: scan.requests,
      matchedBuys: buyLogs.length,
      matchedSells: sellLogs.length,
      scanFailed
    });

    // Batch fetch block timestamps for accuracy
    const allLogs = [...buyLogs, ...sellLogs];
    await resolveBlockTimestamps(
      publicClient,
      [...allLogs.map(log => log.blockNumber), ...backfillBlocks],
      blockTimestamps
    );

    const transactions: Array<{
      type: 'buy' | 'sell';
      blockNumber: bigint;
      amountAsset: number;
      amountCoin: number;
      price: number;
      transactionHash?: string;
      feePaid?: number;
      timestamp?: number;
      timestampSource?: 'block' | 'local';
    }> = [];

    // amountAsset and feePaid use the base token's decimals; only amountCoin is always 18.
    const toTransaction = (log: typeof buyLogs[number], type: 'buy' | 'sell') => {
      const args = log.args as { amountAsset?: bigint; amountCoin?: bigint; feePaid?: bigint };
      // The fallback to now keeps ordering sane but is not a trade time, so record which it is.
      const blockTimestamp = blockTimestamps.get(log.blockNumber);
      const amountAsset = Number(formatUnits(args.amountAsset ?? BigInt(0), baseTokenDecimals));
      const amountCoin = Number(formatUnits(args.amountCoin ?? BigInt(0), 18));

      return {
        type,
        blockNumber: log.blockNumber,
        amountAsset,
        amountCoin,
        price: amountCoin > 0 ? amountAsset / amountCoin : 0,
        transactionHash: log.transactionHash ?? undefined,
        feePaid: Number(formatUnits(args.feePaid ?? BigInt(0), baseTokenDecimals)),
        timestamp: blockTimestamp ?? Date.now(),
        timestampSource: (blockTimestamp !== undefined ? 'block' : 'local') as 'block' | 'local'
      };
    };

    transactions.push(
      ...buyLogs.map((log) => toTransaction(log, 'buy')),
      ...sellLogs.map((log) => toTransaction(log, 'sell'))
    );

    logger.debug('fetchUserTransactions: processed transactions', {
      transactionCount: transactions.length,
      baseTokenDecimals
    });
    return { transactions, scanFailed, scannedThrough, blockTimestamps };

  } catch (error) {
    console.error('Error fetching transactions:', error instanceof Error ? error : new Error(String(error)));
    return { transactions: [], scanFailed: true, scannedThrough: null, blockTimestamps };
  }
};

// Legacy calculation for backup
const calculateTokenMetrics = (
  reserve: number,
  supply: number,
  userTokens: number,
  avgPrice: number
) => {
  const price = safeNumber(supply > 0 ? reserve / supply : 0);
  const currentValue = userTokens * price;
  const costBasis = userTokens * avgPrice;
  const pnL = currentValue - costBasis;
  const returns =
    userTokens === 0 || avgPrice === 0 ? 0 : (pnL / costBasis) * 100;

  // This path never reads logs, so it has no history to be short of.
  return { price, currentValue, costBasis, pnL, returns, grossInvestment: costBasis, costBasisUnavailable: false, historyIncomplete: false, historyTruncated: false };
};

interface PoolData {
  id: string;
  name: string;
  bullBalance: number;
  bearBalance: number;
  bullCurrentValue: number;
  bearCurrentValue: number;
  totalValue: number;
  totalCostBasis: number;
  totalInvested: number;
  bullInvested: number;
  bearInvested: number;
  bullPnL: number;
  bearPnL: number;
  totalPnL: number;
  bullPrice: number;
  bearPrice: number;
  bullAvgPrice: number;
  bearAvgPrice: number;
  bullReturns: number;
  bearReturns: number;
  totalReturnPercentage: number;
  costBasisUnavailable?: boolean;
  // A log read failed, so the trade list for this pool may be missing rows.
  historyIncomplete?: boolean;
  // The store dropped older trades, as opposed to historyIncomplete's failed read.
  historyTruncated?: boolean;
  color: string;
  bullColor: string;
  bearColor: string;
  hasPositions: boolean;
  hasBullPosition: boolean;
  hasBearPosition: boolean;
  bullReserve: number;
  bearReserve: number;
  bullSupply: number;
  bearSupply: number;
  chainId: number;
  priceFeed: string;
  // Additional smart contract data
  baseToken: string;
  baseTokenSymbol: string;
  baseTokenName: string;
  bullTokenAddress: string;
  bearTokenAddress: string;
  bullTokenName: string;
  bearTokenName: string;
  bullTokenSymbol: string;
  bearTokenSymbol: string;
  oracleAddress: string;
  underlyingOracleAddress?: string;
  currentPrice: number;
  previousPrice: number;
  priceChange: number;
  priceChangePercent: number;
  vaultCreator: string;
  fees: {
    mintFee: number;
    burnFee: number;
    creatorFee: number;
    treasuryFee: number;
  };
  baseTokenBalance: number;
  isCreator: boolean;
}

// Historical Investments Table Component
const HistoricalInvestmentsTable: React.FC<{
  historicalPools: PoolData[];
  userAddress?: string;
  chainId?: number;
}> = ({ historicalPools }) => {
  const [displayedItems, setDisplayedItems] = useState(5); // Show 5 items initially
  const [isLoadingMore, setIsLoadingMore] = useState(false);

  const loadMore = async () => {
    setIsLoadingMore(true);
    // Simulate loading delay for better UX
    await new Promise(resolve => setTimeout(resolve, 500));
    setDisplayedItems(prev => prev + 5); // Load 5 more items
    setIsLoadingMore(false);
  };

  const hasMore = displayedItems < historicalPools.length;
  const displayedPools = historicalPools.slice(0, displayedItems);

  return (
    <Card className="border-neutral-200 dark:border-neutral-700 dark:bg-neutral-800">
      <CardHeader>
        <CardTitle className="text-xl text-neutral-900 dark:text-neutral-100 mb-2 flex items-center gap-2">
          <Activity className="h-5 w-5" />
          Historical Investments
        </CardTitle>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          Your past investment performance across all prediction pools
        </p>
      </CardHeader>
      <CardContent>
        {/* Simple Card Rows - Full Width */}
        <div className="space-y-3">
          {displayedPools.map((pool) => (
            <div
              key={pool.id}
              className="group relative overflow-hidden border border-neutral-200 dark:border-neutral-600 rounded-lg p-4 dark:bg-gradient-to-r dark:from-neutral-700/20 dark:to-neutral-800/20 backdrop-blur-sm cursor-pointer transition-all duration-300 hover:shadow-lg hover:border-yellow-300/50 dark:hover:border-yellow-500/30 hover:scale-[1.01]"
              onClick={() => window.open(poolHref(pool.id, pool.chainId), '_blank', 'noopener,noreferrer')}
            >
              {/* Animated background gradient */}
              <div className="absolute inset-0 bg-gradient-to-r from-transparent via-yellow-500/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-500" />

              <div className="relative flex items-center justify-between">
                {/* Pool Info */}
                <div className="flex items-center space-x-4">
                  <div className="w-3 h-3 rounded-full bg-orange-500 animate-pulse" />
                  <div>
                    <div className="font-semibold text-lg text-neutral-900 dark:text-neutral-100 group-hover:text-yellow-600 dark:group-hover:text-yellow-400 transition-colors">
                      {pool.name}
                    </div>
                    <div className="text-sm text-neutral-500 dark:text-neutral-400">
                      {pool.priceFeed} • Closed Position
                    </div>
                  </div>
                </div>

                {/* Investment & P&L */}
                <div className="flex items-center space-x-8">
                  {/* Amount Invested */}
                  <div className="text-right">
                    <div className="text-xs text-neutral-500 dark:text-neutral-400 mb-1">
                      Amount Invested
                    </div>
                    <div className="text-lg font-semibold text-neutral-900 dark:text-neutral-100">
                      {fixed4(pool.totalInvested)} {pool.baseTokenSymbol}
                    </div>
                    {/* Omit stale USD conversion; show only base asset */}
                  </div>

                  {/* Total P&L */}
                  <div className="text-right">
                    <div className="text-xs text-neutral-500 dark:text-neutral-400 mb-1">
                      Total P&L
                    </div>
                    <div className={`text-xl font-bold ${shown(pool.totalPnL) >= 0
                      ? 'text-green-600 dark:text-green-400'
                      : 'text-red-600 dark:text-red-400'
                      }`}>
                      {shown(pool.totalPnL) > 0 ? '+' : ''}{fixed4(pool.totalPnL)} {pool.baseTokenSymbol}
                    </div>
                    <div className="flex items-center justify-end space-x-2">
                      <div className={`text-sm ${shown(pool.totalPnL) >= 0
                        ? 'text-green-600 dark:text-green-400'
                        : 'text-red-600 dark:text-red-400'
                        }`}>
                        {shown(closedReturn(pool), 1) > 0 ? '+' : ''}{shown(closedReturn(pool), 1).toFixed(1)}%
                      </div>
                      {shown(closedReturn(pool), 1) >= 0 ? (
                        <TrendingUp className="h-4 w-4 text-green-500" />
                      ) : (
                        <TrendingDown className="h-4 w-4 text-red-500" />
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>

        {/* Load More Button */}
        {hasMore && (
          <div className="flex justify-center mt-6">
            <Button
              onClick={loadMore}
              disabled={isLoadingMore}
              variant="outline"
              className="border-neutral-300 dark:border-neutral-600 hover:bg-yellow-50 dark:hover:bg-yellow-950/30 transition-all duration-200"
            >
              {isLoadingMore ? (
                <>
                  <div className="w-4 h-4 border-2 border-neutral-300 border-t-transparent rounded-full animate-spin mr-2" />
                  Loading...
                </>
              ) : (
                <>
                  Load More ({historicalPools.length - displayedItems} remaining)
                </>
              )}
            </Button>
          </div>
        )}

        {/* Summary Footer */}
        <div className="mt-6 pt-4 border-t border-neutral-200 dark:border-neutral-600">
          <div className="grid grid-cols-3 gap-4 text-center">
            <div>
              <div className="text-xs text-neutral-500 dark:text-neutral-400">Total Pools</div>
              <div className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
                {historicalPools.length}
              </div>
            </div>
            <div>
              <div className="text-xs text-neutral-500 dark:text-neutral-400">Total Invested</div>
              <div className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
                {fixed4(historicalPools.reduce((sum, pool) => sum + pool.totalInvested, 0))} {historicalPools[0]?.baseTokenSymbol || 'UNKNOWN'}
              </div>
            </div>
            <div>
              <div className="text-xs text-neutral-500 dark:text-neutral-400">Net P&L</div>
              <div className={`text-sm font-bold ${shown(historicalPools.reduce((sum, pool) => sum + pool.totalPnL, 0)) >= 0
                ? 'text-green-600 dark:text-green-400'
                : 'text-red-600 dark:text-red-400'
                }`}>
                {shown(historicalPools.reduce((sum, pool) => sum + pool.totalPnL, 0)) > 0 ? '+' : ''}
                {fixed4(historicalPools.reduce((sum, pool) => sum + pool.totalPnL, 0))} {historicalPools[0]?.baseTokenSymbol || 'UNKNOWN'}
              </div>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
};


// Enhanced summary card component with animations
const SummaryCard = ({
  title,
  value,
  icon: Icon,
  trend,
}: {
  title: string;
  value: string;
  icon: React.ComponentType<any>;
  trend?: "up" | "down" | "neutral";
}) => (
  <Card className="group relative overflow-hidden border-black dark:border-neutral-700/60 dark:bg-gradient-to-br dark:from-neutral-800/50 dark:to-neutral-900/50 backdrop-blur-sm hover:shadow-lg transition-all duration-300 hover:scale-[1.02] hover:border-yellow-300/50 dark:hover:border-yellow-500/30">
    {/* Subtle gradient overlay */}
    <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-500" />

    <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
      <CardTitle className="text-sm font-medium text-neutral-600 dark:text-neutral-400 group-hover:text-neutral-700 dark:group-hover:text-neutral-300 transition-colors">
        {title}
      </CardTitle>
      <div className="relative">
        <div
          className={`absolute inset-0 rounded-full blur-sm opacity-20 ${trend === "up"
            ? "bg-green-400"
            : trend === "down"
              ? "bg-red-400"
              : "bg-neutral-400"
            }`}
        />
        <Icon
          className={`relative h-5 w-5 transition-all duration-300 group-hover:scale-110 ${trend === "up"
            ? "text-green-500 dark:text-green-400"
            : trend === "down"
              ? "text-red-500 dark:text-red-400"
              : "text-neutral-500 dark:text-neutral-400"
            }`}
        />
      </div>
    </CardHeader>
    <CardContent>
      <div
        className={`text-2xl font-bold transition-all duration-300 group-hover:scale-105 ${trend === "up"
          ? "text-green-600 dark:text-green-400"
          : trend === "down"
            ? "text-red-600 dark:text-red-400"
            : "text-neutral-900 dark:text-neutral-100"
          }`}
      >
        {value}
      </div>
      {trend && trend !== "neutral" && (
        <div className="mt-1 flex items-center text-xs opacity-70">
          {trend === "up" ? (
            <TrendingUp className="h-3 w-3 mr-1 text-green-500" />
          ) : (
            <TrendingDown className="h-3 w-3 mr-1 text-red-500" />
          )}
          <span className={trend === "up" ? "text-green-600" : "text-red-600"}>
            {trend === "up" ? "Profit" : "Loss"}
          </span>
        </div>
      )}
    </CardContent>
  </Card>
);

const PositionCard = ({ pool }: { pool: PoolData }) => {
  const router = useRouter();
  const chainConfig = getChainConfig(pool.chainId);

  return (
    <div
      className="group relative overflow-hidden border border-black dark:border-neutral-600/60 rounded-xl p-5 dark:bg-gradient-to-br dark:from-neutral-700/40 dark:to-neutral-800/40 backdrop-blur-sm cursor-pointer transition-all duration-300 hover:shadow-xl hover:border-yellow-300/50 dark:hover:border-yellow-500/30"
      onClick={() => {
        router.push(poolHref(pool.id, pool.chainId))
      }}
    >
      {/* Animated background gradient */}
      <div className="absolute inset-0 bg-gradient-to-r from-transparent via-yellow-500/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-500" />

      {/* Color accent bar */}
      <div
        className="absolute left-0 top-0 w-1 h-full transition-all duration-300 group-hover:w-2"
        style={{
          backgroundColor:
            pool.bullBalance > pool.bearBalance ? "#1f2937" : "#d1d5db",
        }}
      />

      <div className="relative flex items-center justify-between mb-4">
        <div className="flex items-center space-x-3">
          <div
            className="w-3 h-3 rounded-full shadow-lg"
            style={{
              backgroundColor:
                pool.bullBalance > pool.bearBalance ? "#1f2937" : "#d1d5db",
            }}
          />
          <div>
            <h3 className="font-semibold text-neutral-900 dark:text-neutral-100 group-hover:text-yellow-600 dark:group-hover:text-yellow-400 transition-colors">
              {pool.name}
            </h3>
            <div className="text-xs text-neutral-500 dark:text-neutral-400">
              {pool.priceFeed} • {chainConfig?.name || `Chain ${pool.chainId}`}
              {pool.isCreator && (
                <span className="ml-2 px-2 py-0.5 bg-yellow-100 dark:bg-yellow-900 text-yellow-800 dark:text-yellow-200 rounded-full text-xs font-medium">
                  Creator
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="text-right">
          <div className="text-sm font-semibold text-neutral-900 dark:text-neutral-100 mb-1">
            {pool.totalValue.toLocaleString(undefined, {
              minimumFractionDigits: 0,
              maximumFractionDigits: 4,
            })}{" "}
            {pool.baseTokenSymbol}
          </div>
          {pool.costBasisUnavailable ? (
            <div
              className="text-xs font-medium px-2 py-1 rounded-full bg-neutral-100 text-neutral-600 dark:bg-neutral-700/40 dark:text-neutral-300"
              title="Trade history could not be read from the RPC, so cost basis and P&L are unavailable."
            >
              Cost basis unavailable
            </div>
          ) : (
            <div
              className={`text-xs font-medium px-2 py-1 rounded-full ${shown(pool.totalPnL) >= 0
                ? "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"
                : "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400"
                }`}
            >
              {shown(pool.totalPnL) > 0 ? "+" : ""}
              {shown(pool.totalPnL).toLocaleString(undefined, {
                minimumFractionDigits: 0,
                maximumFractionDigits: 4,
              })}{" "}
              {pool.baseTokenSymbol} (
              {pool.totalCostBasis > 0
                ? shown((pool.totalPnL / pool.totalCostBasis) * 100, 2).toLocaleString(
                  undefined,
                  {
                    minimumFractionDigits: 0,
                    maximumFractionDigits: 2,
                  }
                )
                : "0"}
              % )
            </div>
          )}
        </div>
      </div>

      {/* Oracle Price Info */}
      <div className="relative flex justify-between items-center text-xs mb-3 p-2 bg-neutral-50 dark:bg-neutral-800/50 rounded-lg">
        <div>
          <span className="text-neutral-600 dark:text-neutral-400">Current Price: </span>
          <span className="font-semibold text-neutral-900 dark:text-neutral-100">
            {pool.currentPrice.toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
          </span>
        </div>
        <div className={`font-medium ${pool.priceChangePercent >= 0
          ? 'text-green-600 dark:text-green-400'
          : 'text-red-600 dark:text-red-400'
          }`}>
          {pool.priceChangePercent >= 0 ? '+' : ''}
          {pool.priceChangePercent.toLocaleString(undefined, {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })}%
        </div>
      </div>

      {/* Position details */}
      <div className="relative flex justify-between text-xs">
        {/* Bull side */}
        <div className="space-y-1 text-left">
          <div className="font-medium text-black dark:text-gray-500">
            Bull Position ({pool.bullTokenSymbol})
          </div>
          <div className="font-semibold text-black dark:text-gray-500">
            {pool.bullCurrentValue.toLocaleString(undefined, {
              minimumFractionDigits: 0,
              maximumFractionDigits: 4,
            })}{" "}
            {pool.baseTokenSymbol}
          </div>
          {pool.bullCurrentValue === 0 && pool.bullPnL !== 0 && (
            <div className="text-xs text-orange-600 dark:text-orange-400">
              Sold - P&L: {shown(pool.bullPnL) > 0 ? '+' : ''}{fixed4(pool.bullPnL)} {pool.baseTokenSymbol}
            </div>
          )}
          {pool.bullCurrentValue > 0 && (
            <div className="text-xs text-neutral-500 dark:text-neutral-400">
              @ {pool.bullPrice.toLocaleString(undefined, {
                minimumFractionDigits: 4,
                maximumFractionDigits: 6,
              })} each
            </div>
          )}
        </div>

        {/* Bear side */}
        <div className="space-y-1 text-right">
          <div className="font-medium text-gray-400 dark:text-white">
            Bear Position ({pool.bearTokenSymbol})
          </div>
          <div className="font-semibold text-gray-400 dark:text-gray-50">
            {pool.bearCurrentValue.toLocaleString(undefined, {
              minimumFractionDigits: 0,
              maximumFractionDigits: 4,
            })}{" "}
            {pool.baseTokenSymbol}
          </div>
          {pool.bearCurrentValue === 0 && pool.bearPnL !== 0 && (
            <div className="text-xs text-orange-600 dark:text-orange-400">
              Sold - P&L: {shown(pool.bearPnL) > 0 ? '+' : ''}{fixed4(pool.bearPnL)} {pool.baseTokenSymbol}
            </div>
          )}
          {pool.bearCurrentValue > 0 && (
            <div className="text-xs text-neutral-500 dark:text-neutral-400">
              @ {pool.bearPrice.toLocaleString(undefined, {
                minimumFractionDigits: 4,
                maximumFractionDigits: 6,
              })} each
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

// Chart component for bull/bear positions
const PositionChart = ({
  data,
  title,
  type,
  showDistribution,
  onToggleView,
}: {
  data: Array<{
    name: string;
    chartValue: number;
    bullCurrentValue: number;
    bearCurrentValue: number;
    id: string;
    chainId: number;
    baseTokenSymbol: string;
  }>;
  title: string;
  type: "bull" | "bear";
  showDistribution: boolean;
  onToggleView: () => void;
}) => {
  const colors = type === "bull" ? BULL_COLORS : BEAR_COLORS;
  const dataKey = "chartValue"; // Use the unified chartValue field
  const nameKey = "name";

  // Removed excessive debug logging to prevent re-render issues

  if (data.length === 0) {
    console.log(`📊 Chart ${type}: No data to display`);
    return (
      <Card className="border-black dark:border-neutral-700/60 dark:bg-gradient-to-br dark:from-neutral-800/50 dark:to-neutral-900/50 backdrop-blur-sm shadow-xl">
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-xl text-neutral-900 dark:text-neutral-100 mb-2 flex items-center gap-2">
                <div
                  className={`w-3 h-3 rounded-full ${type === "bull" ? "bg-gray-800" : "bg-gray-300"
                    }`}
                />
                {title}
              </CardTitle>
              <p className="text-sm text-neutral-600 dark:text-neutral-400">
                No {type} positions to display
              </p>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <div className="h-[300px] flex items-center justify-center text-neutral-500 dark:text-neutral-400">
            <div className="text-center">
              <div className="text-lg mb-2">No Data</div>
              <div className="text-sm">No {type} positions found</div>
            </div>
          </div>
        </CardContent>
      </Card>
    );
  }

  // Check if all chart values are 0 or very small
  const hasAnyData = data.some(d => d.chartValue > 0.0001); // Allow very small values
  const totalValue = data.reduce((sum, d) => sum + d.chartValue, 0);

  if (!hasAnyData || totalValue < 0.0001) {
    // Removed excessive debug logging to prevent re-render issues
    return (
      <Card className="border-black dark:border-neutral-700/60 dark:bg-gradient-to-br dark:from-neutral-800/50 dark:to-neutral-900/50 backdrop-blur-sm shadow-xl">
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-xl text-neutral-900 dark:text-neutral-100 mb-2 flex items-center gap-2">
                <div
                  className={`w-3 h-3 rounded-full ${type === "bull" ? "bg-gray-800" : "bg-gray-300"
                    }`}
                />
                {title}
              </CardTitle>
              <p className="text-sm text-neutral-600 dark:text-neutral-400">
                {data.length} pool{data.length !== 1 ? 's' : ''} with minimal value
              </p>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <div className="h-[300px] flex items-center justify-center text-neutral-500 dark:text-neutral-400">
            <div className="text-center">
              <div className="text-lg mb-2">Minimal Value</div>
              <div className="text-sm">Your {type} positions have very small values</div>
              <div className="text-xs mt-2 opacity-75">
                Total: {fixed4(totalValue)} {data[0]?.baseTokenSymbol || 'UNKNOWN'}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="border-black dark:border-neutral-700/60 dark:bg-gradient-to-br dark:from-neutral-800/50 dark:to-neutral-900/50 backdrop-blur-sm shadow-xl">
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="text-xl text-neutral-900 dark:text-neutral-100 mb-2 flex items-center gap-2">
              <div
                className={`w-3 h-3 rounded-full ${type === "bull" ? "bg-gray-800" : "bg-gray-300"
                  }`}
              />
              {title}
            </CardTitle>
            <p className="text-sm text-neutral-600 dark:text-neutral-400">
              Your {type} positions across {data.length} pool
              {data.length !== 1 ? "s" : ""}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={onToggleView}
            className="border-neutral-300/60 dark:border-neutral-600/60 hover:bg-yellow-50 dark:hover:bg-yellow-950/30 transition-all duration-200"
          >
            {showDistribution ? (
              <PieChartIcon className="h-4 w-4 mr-2" />
            ) : (
              <BarChart3 className="h-4 w-4 mr-2" />
            )}
            {showDistribution ? "Pie View" : "Bar View"}
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        <div style={{ width: '100%', height: '300px', minHeight: '300px', position: 'relative' }}>
          <ResponsiveContainer width="100%" height="100%" minHeight={300}>
            {showDistribution ? (
              <BarChart data={data}>
                <CartesianGrid
                  strokeDasharray="3 3"
                  stroke="#e5e5e5"
                  strokeOpacity={0.3}
                />
                <XAxis
                  dataKey={nameKey}
                  stroke="#737373"
                  fontSize={12}
                  tickFormatter={(name) =>
                    name.length > 10 ? `${name.substring(0, 10)}...` : name
                  }
                />
                <YAxis stroke="#737373" fontSize={12} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "rgba(255, 255, 255, 0.95)",
                    border: "1px solid #e5e5e5",
                    borderRadius: "8px",
                    boxShadow: "0 4px 6px -1px rgba(0, 0, 0, 0.1)",
                    color: "#000",
                  }}
                  formatter={(value: number) => [
                    `${value.toLocaleString(undefined, {
                      minimumFractionDigits: 0,
                      maximumFractionDigits: 4,
                    })} ${data[0]?.baseTokenSymbol || 'UNKNOWN'}`,
                    type === "bull" ? "Bull Value" : "Bear Value",
                  ]}
                />
                <Bar dataKey={dataKey} radius={[6, 6, 0, 0]}>
                  {data.map((entry, index) => (
                    <Cell
                      key={`cell-${index}`}
                      fill={colors[index % colors.length]}
                    />
                  ))}
                </Bar>
              </BarChart>
            ) : (
              <PieChart>
                <Pie
                  data={data}
                  cx="50%"
                  cy="50%"
                  innerRadius={60}
                  outerRadius={120}
                  paddingAngle={2}
                  dataKey={dataKey}
                  stroke="#000"
                  strokeWidth={2}
                  legendType="circle"
                >
                  {data.map((entry, index) => (
                    <Cell
                      key={`cell-${index}`}
                      fill={colors[index % colors.length]}
                    />
                  ))}
                </Pie>
                <Tooltip
                  formatter={(value: number) => [
                    `${value.toLocaleString(undefined, {
                      minimumFractionDigits: 0,
                      maximumFractionDigits: 4,
                    })} ${data[0]?.baseTokenSymbol || 'UNKNOWN'}`,
                    type === "bull" ? "Bull Value" : "Bear Value",
                  ]}
                  contentStyle={{
                    backgroundColor: "rgba(255, 255, 255, 0.95)",
                    border: "1px solid #e5e5e5",
                    borderRadius: "8px",
                    boxShadow: "0 4px 6px -1px rgba(0, 0, 0, 0.1)",
                    stroke: "#000",
                    color: "#000",
                    strokeWidth: 2,
                  }}
                />
              </PieChart>
            )}
          </ResponsiveContainer>
        </div>
        <div className="flex justify-center gap-6 mt-4 flex-wrap">
          {data.map((item, index) => (
            <div key={index} className="flex items-center gap-2">
              <div
                className="w-3 h-3 rounded shadow-sm"
                style={{ backgroundColor: colors[index % colors.length] }}
              />
              <span className="text-sm text-neutral-600 dark:text-neutral-400 font-medium">
                {item.name}
              </span>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
};

// Enhanced pool data loader with comprehensive smart contract integration
const EnhancedPoolDataLoader = ({
  poolAddress,
  index,
  userAddress,
  chainId,
  onDataLoad,
  onSettled,
}: {
  poolAddress: string;
  index: number;
  userAddress?: string;
  chainId: number;
  onDataLoad: (data: PoolData) => void;
  onSettled?: () => void;
}) => {
  // Initialize storage hook for caching
  const storage = useFatePoolsStorage();
  // onSettled must fire exactly once per loader instance (success OR permanent failure)
  const settledRef = useRef(false);
  // Wave 1: everything readable straight from the pool address (basics + fees).
  const { data: poolStaticData, status: poolStaticStatus, fetchStatus: poolStaticFetchStatus } = useReadContracts({
    contracts: poolAddress ? [
      { chainId, address: poolAddress as Address, abi: PredictionPoolABI, functionName: 'poolName' },
      { chainId, address: poolAddress as Address, abi: PredictionPoolABI, functionName: 'baseToken' },
      { chainId, address: poolAddress as Address, abi: PredictionPoolABI, functionName: 'bullCoin' },
      { chainId, address: poolAddress as Address, abi: PredictionPoolABI, functionName: 'bearCoin' },
      { chainId, address: poolAddress as Address, abi: PredictionPoolABI, functionName: 'oracle' },
      { chainId, address: poolAddress as Address, abi: PredictionPoolABI, functionName: 'getCurrentPrice' },
      { chainId, address: poolAddress as Address, abi: PredictionPoolABI, functionName: 'previousPrice' },
      { chainId, address: poolAddress as Address, abi: PredictionPoolABI, functionName: 'mintFee' },
      { chainId, address: poolAddress as Address, abi: PredictionPoolABI, functionName: 'burnFee' },
      { chainId, address: poolAddress as Address, abi: PredictionPoolABI, functionName: 'creatorFee' },
      { chainId, address: poolAddress as Address, abi: PredictionPoolABI, functionName: 'devFee' },
    ] : [],
    query: {
      enabled: !!poolAddress,
    }
  });

  const poolName = poolStaticData?.[0]?.result as string;
  const baseToken = poolStaticData?.[1]?.result as Address;
  const bullTokenAddress = poolStaticData?.[2]?.result as Address;
  const bearTokenAddress = poolStaticData?.[3]?.result as Address;
  const oracleAddress = poolStaticData?.[4]?.result as Address;
  const currentPrice = Number(formatUnits(poolStaticData?.[5]?.result as bigint || BigInt(0), 18));
  const previousPrice = Number(formatUnits(poolStaticData?.[6]?.result as bigint || BigInt(0), 18));

  // Wave 2: reads that depend on the token/oracle addresses resolved by wave 1.
  const hasWave2Inputs = !!(baseToken && bullTokenAddress && bearTokenAddress && userAddress);
  const { data: poolDynamicData, fetchStatus: poolDynamicFetchStatus, status: poolDynamicStatus } = useReadContracts({
    contracts: hasWave2Inputs ? [
      { chainId, address: bullTokenAddress, abi: CoinABI, functionName: 'name' },
      { chainId, address: bullTokenAddress, abi: CoinABI, functionName: 'symbol' },
      { chainId, address: bullTokenAddress, abi: CoinABI, functionName: 'totalSupply' },
      { chainId, address: bullTokenAddress, abi: CoinABI, functionName: 'vaultCreator' },
      { chainId, address: bearTokenAddress, abi: CoinABI, functionName: 'name' },
      { chainId, address: bearTokenAddress, abi: CoinABI, functionName: 'symbol' },
      { chainId, address: bearTokenAddress, abi: CoinABI, functionName: 'totalSupply' },
      { chainId, address: baseToken, abi: ERC20ABI, functionName: 'balanceOf', args: [bullTokenAddress] },
      { chainId, address: baseToken, abi: ERC20ABI, functionName: 'balanceOf', args: [bearTokenAddress] },
      { chainId, address: baseToken, abi: ERC20ABI, functionName: 'symbol' },
      { chainId, address: baseToken, abi: ERC20ABI, functionName: 'decimals' },
      { chainId, address: baseToken, abi: ERC20ABI, functionName: 'name' },
      { chainId, address: bullTokenAddress, abi: CoinABI, functionName: 'balanceOf', args: [userAddress as Address] },
      { chainId, address: bearTokenAddress, abi: CoinABI, functionName: 'balanceOf', args: [userAddress as Address] },
      { chainId, address: baseToken, abi: ERC20ABI, functionName: 'balanceOf', args: [userAddress as Address] },
    ] : [],
    query: {
      enabled: hasWave2Inputs,
    }
  });

  useEffect(() => {
    if (!poolStaticData || !poolDynamicData || !userAddress) return;

    const processPoolData = async () => {
      const bullName = poolDynamicData[0]?.result as string || 'Bull Token';
      const bullSymbol = poolDynamicData[1]?.result as string || 'BULL';
      const bullSupply = Number(formatUnits(poolDynamicData[2]?.result as bigint || BigInt(0), 18));
      const vaultCreator = poolDynamicData[3]?.result as Address || '';
      const bearName = poolDynamicData[4]?.result as string || 'Bear Token';
      const bearSymbol = poolDynamicData[5]?.result as string || 'BEAR';
      const bearSupply = Number(formatUnits(poolDynamicData[6]?.result as bigint || BigInt(0), 18));

      // Defaulting to 18 on a failed read misprices every amount by 10^(18-d).
      const rawDecimals = poolDynamicData[10]?.result;
      const decimalsCallFailed = (poolDynamicData[10] as { status?: string } | undefined)?.status === 'failure';
      if (rawDecimals === undefined && !decimalsCallFailed) return; // Still in flight
      const baseTokenDecimals = rawDecimals !== undefined ? Number(rawDecimals) : 18;

      const bullReserve = Number(formatUnits((poolDynamicData[7]?.result as bigint) ?? BigInt(0), baseTokenDecimals));
      const bearReserve = Number(formatUnits((poolDynamicData[8]?.result as bigint) ?? BigInt(0), baseTokenDecimals));
      const rawSymbol = poolDynamicData[9]?.result as string | undefined;
      const symbolCallFailed = (poolDynamicData[9] as { status?: string } | undefined)?.status === 'failure';
      if (!rawSymbol && !symbolCallFailed) return; // Still in flight — wait for next render
      const baseTokenName = poolDynamicData[11]?.result as string || 'Unknown Token';

      const userBullTokens = Number(formatUnits((poolDynamicData?.[12]?.result as bigint) ?? BigInt(0), 18));
      const userBearTokens = Number(formatUnits((poolDynamicData?.[13]?.result as bigint) ?? BigInt(0), 18));
      const userBaseTokenBalance = Number(formatUnits((poolDynamicData?.[14]?.result as bigint) ?? BigInt(0), baseTokenDecimals));

      console.log(`🔍 Pool ${poolAddress} user balances:`, {
        userBullTokens,
        userBearTokens,
        userBaseTokenBalance,
        rawBullBalance: poolDynamicData?.[12]?.result,
        rawBearBalance: poolDynamicData?.[13]?.result
      });


      // Process all pools - don't skip any pools
      // This ensures we load data for all pools, even if user has no positions
      console.log(`Processing pool ${poolAddress}:`, {
        poolName,
        userBullTokens,
        userBearTokens,
        currentPrice,
        bullReserve,
        bearReserve,
      });

      // The oracle's own priceFeed() is not proof, so only the Fate adapter of a listed feed gets a name.
      const sourceChain = getChainConfig(chainId)?.chain;
      const priceSource = sourceChain
        ? await getPriceSource(createPublicClient({ chain: sourceChain, transport: getTransport(chainId), batch: { multicall: true }, ccipRead: false }) as PublicClient, chainId, oracleAddress)
        : { name: UNKNOWN_PRICE_SOURCE, feed: null };
      const priceFeedName = priceSource.name;
      const underlyingOracleAddress = priceSource.feed ?? undefined;

      // symbol() only: the feed name is a display label, not the base token's identity.
      const baseTokenSymbol = rawSymbol || 'UNKNOWN';

      // Calculate price metrics
      const priceChange = currentPrice - previousPrice;
      const priceChangePercent = previousPrice > 0 ? (priceChange / previousPrice) * 100 : 0;

      // Calculate P&L using transaction events
      let bullMetrics, bearMetrics;

      try {
        const scanChainConfig = getChainConfig(chainId);
        if (!scanChainConfig) throw new Error(`No chain config for chainId ${chainId}`);
        const head = await createPublicClient({
          chain: scanChainConfig.chain,
          transport: getScanTransport(chainId)
        }).getBlockNumber();

        // Always calculate metrics if user has transaction history, even if current balance is 0
        bullMetrics = await calculateTokenMetricsWithEvents(
          bullReserve,
          bullSupply,
          userBullTokens,
          bullTokenAddress,
          userAddress,
          chainId,
          poolAddress,
          'bull',
          baseTokenSymbol,
          storage,
          baseTokenDecimals,
          head
        );

        bearMetrics = await calculateTokenMetricsWithEvents(
          bearReserve,
          bearSupply,
          userBearTokens,
          bearTokenAddress,
          userAddress,
          chainId,
          poolAddress,
          'bear',
          baseTokenSymbol,
          storage,
          baseTokenDecimals,
          head
        );
      } catch (error) {
        console.error('Error calculating metrics with events, using fallback:', error instanceof Error ? error : new Error(String(error)));
        // Fallback to legacy calculation
        const bullAvgPrice = bullSupply > 0 ? bullReserve / bullSupply : 0;
        const bearAvgPrice = bearSupply > 0 ? bearReserve / bearSupply : 0;

        bullMetrics = calculateTokenMetrics(bullReserve, bullSupply, userBullTokens, bullAvgPrice);
        bearMetrics = calculateTokenMetrics(bearReserve, bearSupply, userBearTokens, bearAvgPrice);
      }

      // Fees are out of 100000, so 1% is 1000 units; Explore reads the cached value as a percent.
      const feePercent = (units: unknown) => Number(units as bigint || BigInt(0)) / 1000;
      const fees = {
        mintFee: feePercent(poolStaticData?.[7]?.result),
        burnFee: feePercent(poolStaticData?.[8]?.result),
        creatorFee: feePercent(poolStaticData?.[9]?.result),
        treasuryFee: feePercent(poolStaticData?.[10]?.result),
      };

      const poolData: PoolData = {
        id: poolAddress,
        name: poolName || priceFeedName || `Pool ${poolAddress.slice(0, 6)}...`,
        bullBalance: userBullTokens,
        bearBalance: userBearTokens,
        bullCurrentValue: bullMetrics.currentValue,
        bearCurrentValue: bearMetrics.currentValue,
        totalValue: bullMetrics.currentValue + bearMetrics.currentValue,
        totalCostBasis: bullMetrics.costBasis + bearMetrics.costBasis,
        totalInvested: bullMetrics.grossInvestment + bearMetrics.grossInvestment,
        bullInvested: bullMetrics.grossInvestment,
        bearInvested: bearMetrics.grossInvestment,
        bullPnL: bullMetrics.pnL,
        bearPnL: bearMetrics.pnL,
        totalPnL: bullMetrics.pnL + bearMetrics.pnL,
        bullPrice: bullMetrics.price,
        bearPrice: bearMetrics.price,
        bullAvgPrice: bullMetrics.costBasis > 0 && userBullTokens > 0 ? bullMetrics.costBasis / userBullTokens : 0,
        bearAvgPrice: bearMetrics.costBasis > 0 && userBearTokens > 0 ? bearMetrics.costBasis / userBearTokens : 0,
        bullReturns: bullMetrics.returns,
        bearReturns: bearMetrics.returns,
        totalReturnPercentage: (bullMetrics.costBasis + bearMetrics.costBasis) > 0 ? ((bullMetrics.pnL + bearMetrics.pnL) / (bullMetrics.costBasis + bearMetrics.costBasis)) * 100 : 0,
        costBasisUnavailable: bullMetrics.costBasisUnavailable || bearMetrics.costBasisUnavailable || decimalsCallFailed,
        historyIncomplete: bullMetrics.historyIncomplete || bearMetrics.historyIncomplete,
        historyTruncated: bullMetrics.historyTruncated || bearMetrics.historyTruncated,
        color: CHART_COLORS[index % CHART_COLORS.length],
        bullColor: BULL_COLORS[index % BULL_COLORS.length],
        bearColor: BEAR_COLORS[index % BEAR_COLORS.length],
        hasPositions: userBullTokens > 0 || userBearTokens > 0 || bullMetrics.pnL !== 0 || bearMetrics.pnL !== 0,
        hasBullPosition: userBullTokens > 0 || bullMetrics.pnL !== 0,
        hasBearPosition: userBearTokens > 0 || bearMetrics.pnL !== 0,
        bullReserve,
        bearReserve,
        bullSupply,
        bearSupply,
        chainId,
        priceFeed: priceFeedName,
        // Enhanced data
        baseToken: baseToken || '',
        baseTokenSymbol: baseTokenSymbol || 'UNKNOWN',
        baseTokenName: baseTokenName || 'Unknown Token',
        bullTokenAddress: bullTokenAddress || '',
        bearTokenAddress: bearTokenAddress || '',
        bullTokenName: bullName,
        bearTokenName: bearName,
        bullTokenSymbol: bullSymbol,
        bearTokenSymbol: bearSymbol,
        oracleAddress: oracleAddress || '',
        underlyingOracleAddress,
        currentPrice,
        previousPrice,
        priceChange,
        priceChangePercent,
        vaultCreator: vaultCreator || '',
        fees,
        baseTokenBalance: userBaseTokenBalance,
        isCreator: userAddress?.toLowerCase() === vaultCreator?.toLowerCase(),
      };

      console.log(`📊 Final pool data for ${poolAddress}:`, {
        name: poolData.name,
        bullBalance: poolData.bullBalance,
        bearBalance: poolData.bearBalance,
        bullCurrentValue: poolData.bullCurrentValue,
        bearCurrentValue: poolData.bearCurrentValue,
        currentPrice: poolData.currentPrice
      });
      onDataLoad(poolData);
      if (!settledRef.current) {
        settledRef.current = true;
        onSettled?.();
      }
    };

    processPoolData();
  }, [poolStaticData, poolDynamicData, poolAddress, onDataLoad, onSettled, userAddress, chainId, index, baseToken, bearTokenAddress, bullTokenAddress, currentPrice, oracleAddress, poolName, previousPrice, storage]);

  // Safety-net: fire onSettled when all queries reach a terminal state (success or
  // permanent failure) on paths where processPoolData's early-returns never execute.
  // Requires poolStaticStatus !== 'pending' to avoid firing before the first fetch runs.
  useEffect(() => {
    if (settledRef.current) return;
    if (!userAddress) return;
    if (poolStaticStatus === 'pending') return; // primary query hasn't settled yet
    // An enabled wave-2 query also reads 'idle' on the render it is enabled, so counting
    // that as terminal paints the empty state before positions arrive.
    const wave2Terminal = !hasWave2Inputs || poolDynamicStatus !== 'pending';
    const allIdle =
      poolStaticFetchStatus === 'idle' &&
      poolDynamicFetchStatus === 'idle' &&
      wave2Terminal;
    if (allIdle) {
      settledRef.current = true;
      onSettled?.();
    }
  }, [poolStaticStatus, poolStaticFetchStatus, poolDynamicFetchStatus, poolDynamicStatus, hasWave2Inputs, userAddress, onSettled]);

  return null;
};

// Balance-filtered pool loader component
const BalanceFilteredPoolLoader: React.FC<{
  pools: string[];
  userAddress?: string;
  chainId: number;
  onDataLoad: (data: PoolData) => void;
  onFilterComplete?: (count: number) => void;
  onAllSettled?: () => void;
  tradedPools: string[];
}> = ({ pools, userAddress, chainId, onDataLoad, onFilterComplete, onAllSettled, tradedPools }) => {
  const [filteredPools, setFilteredPools] = useState<string[]>([]);
  const [isFiltering, setIsFiltering] = useState(true);
  const [settledCount, setSettledCount] = useState(0);
  const handleSettled = useCallback(() => setSettledCount((c) => c + 1), []);

  useEffect(() => {
    if (!isFiltering && filteredPools.length > 0 && settledCount === filteredPools.length) {
      onAllSettled?.();
    }
  }, [settledCount, filteredPools.length, isFiltering, onAllSettled]);
  useEffect(() => {
    let cancelled = false;
    const filterPools = async () => {
      setSettledCount(0);
      if (!userAddress || pools.length === 0) {
        setFilteredPools([]);
        setIsFiltering(false);
        return;
      }

      console.log(`🔍 Pre-checking balances for ${pools.length} pools...`);
      setIsFiltering(true);
      try {
        // Get pool details to extract token addresses
        const poolDetailsPromises = pools.map(async (poolAddress) => {
          try {
            const publicClient = createPublicClient({
              chain: getChainConfig(chainId)!.chain,
              transport: getTransport(chainId)
            });
            // Get bull and bear token addresses
            const [bullToken, bearToken] = await Promise.all([
              publicClient.readContract({
                address: poolAddress as Address,
                abi: PredictionPoolABI,
                functionName: 'bullCoin'
              }),
              publicClient.readContract({
                address: poolAddress as Address,
                abi: PredictionPoolABI,
                functionName: 'bearCoin'
              })
            ]);
            return {
              poolAddress,
              bullToken: bullToken as string,
              bearToken: bearToken as string
            };
          } catch (error) {
            console.warn(`Failed to get token addresses for pool ${poolAddress}:`, error);
            return null;
          }
        });
        const poolDetails = (await Promise.all(poolDetailsPromises)).filter(Boolean);
        // Quick balance checks
        const balanceChecks = await Promise.all(
          poolDetails.map(async (pool) => {
            if (!pool) return null;
            const balance = await checkUserHasBalance(
              pool.bullToken,
              pool.bearToken,
              userAddress,
              chainId
            );
            return {
              poolAddress: pool.poolAddress,
              hasBalance: balance.hasAny
            };
          })
        );
        // A pool sold to zero is still loaded, so its last sell is scanned and it shows as closed.
        if (cancelled) return;
        const traded = new Set(tradedPools);
        const poolsWithBalance = balanceChecks
          .filter(check => check && (check.hasBalance || traded.has(check.poolAddress.toLowerCase())))
          .map(check => check!.poolAddress);
        console.log(`✅ Found ${poolsWithBalance.length} pools with balances out of ${pools.length} total`);
        
        setFilteredPools(poolsWithBalance);
        onFilterComplete?.(poolsWithBalance.length);
      } catch (error) {
        if (cancelled) return;
        console.error('Balance filtering failed:', error);
        // Fallback: load all pools if filtering fails
        setFilteredPools(pools);
        onFilterComplete?.(pools.length);
      } finally {
        if (!cancelled) setIsFiltering(false);
      }
    };
    filterPools();
    return () => { cancelled = true; };
  }, [pools, userAddress, chainId, onFilterComplete, tradedPools]);
  if (isFiltering) return null;
  return (
    <>
      {filteredPools.map((pool, index) => (
        <EnhancedPoolDataLoader
          key={pool}
          poolAddress={pool}
          index={index}
          userAddress={userAddress}
          chainId={chainId}
          onDataLoad={onDataLoad}
          onSettled={handleSettled}
        />
      ))}
    </>
  );
};

// Main component
export default function PortfolioPage() {
  const { address, isConnected, chainId } = useAccount();
  const router = useRouter();
  const [showBullDistribution, setShowBullDistribution] = useState(false);
  const [showBearDistribution, setShowBearDistribution] = useState(false);
  const [poolsData, setPoolsData] = useState<PoolData[]>([]);
  const [isBalanceCheckDone, setIsBalanceCheckDone] = useState(false);
  const [filteredPoolCount, setFilteredPoolCount] = useState<number | null>(null);
  const [isLoadingFromBlockchain, setIsLoadingFromBlockchain] = useState(false);
  const [isAllLoadersSettled, setIsAllLoadersSettled] = useState(false);

  // IndexedDB storage hook (for portfolio cache only)
  const {
    isInitialized: isDBInitialized,
    savePortfolioCache,
    getPortfolioCache,
    getPortfolioTransactions
  } = useFatePoolsStorage();

  const [tradedPools, setTradedPools] = useState<string[]>([]);
  useEffect(() => {
    let cancelled = false;
    setTradedPools((prev) => (prev.length > 0 ? [] : prev));
    if (!address || !chainId || !isDBInitialized) return;
    getPortfolioTransactions(address, chainId as SupportedChainId)
      .then((rows) => {
        if (!cancelled) setTradedPools(Array.from(new Set(rows.map((row) => row.poolAddress.toLowerCase()))));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [address, chainId, isDBInitialized, getPortfolioTransactions]);
  const walletKeyRef = useRef("");
  walletKeyRef.current = `${address}-${chainId}`;

  // Direct IndexedDB manager for pool details (more reliable)
  const [indexedDB, setIndexedDB] = useState<FatePoolsIndexedDBManager | null>(null);

  // Initialize IndexedDB manager
  useEffect(() => {
    const initDB = async () => {
      if (typeof window !== 'undefined') {
        try {
          const db = new FatePoolsIndexedDBManager();
          await db.init();
          setIndexedDB(db);
        } catch (err) {
          console.warn('IndexedDB unavailable, falling back to hook:', err);
          toast.warning('Local cache unavailable. Data will load from blockchain.');
        }
      }
    };
    initDB();
  }, []);

  // Get factory address for current chain (or all chains if no cached data)
  const factoryAddress = useMemo(() => {
    if (!chainId) return null;

    // First try the current chain
    const currentChainAddress = FatePoolFactories[chainId as keyof typeof FatePoolFactories];
    if (currentChainAddress && currentChainAddress !== "0x0000000000000000000000000000000000000000") {
      return currentChainAddress;
    }

    // If no valid address for current chain, this might be an unsupported chain
    console.warn(`No valid factory address configured for chain ${chainId}`);
    return null;
  }, [chainId]);

  // Get all pools from factory
  const poolsQuery = useReadContracts({
    contracts: (factoryAddress && isAddress(factoryAddress as Address) && factoryAddress !== ZERO_ADDRESS) ? [
      { address: factoryAddress as Address, abi: PredictionPoolFactoryABI, functionName: 'getAllPools' },
      { address: factoryAddress as Address, abi: PredictionPoolFactoryABI, functionName: 'getPoolCount' },
    ] : [],
    query: {
      enabled: !!(factoryAddress && isAddress(factoryAddress as Address) && factoryAddress !== ZERO_ADDRESS),
      refetchInterval: 30000, // Refetch every 30 seconds for fresh data
      refetchIntervalInBackground: false,
    }
  });
  const { data: allPoolsData, isPending: isPoolsQueryPending } = poolsQuery;
  // allowFailure is on, so a failed getAllPools alone leaves isError false.
  const poolsReadFailed = poolsQuery.isError || allPoolsData?.[0]?.status === 'failure';

  const availablePools = useMemo(() => {
    const pools = allPoolsData?.[0]?.result as string[] || [];
    console.debug(`Found ${pools.length} pools from factory:`, {
      pools,
      factoryAddress,
      chainId,
      chainName: getChainConfig(chainId || 1)?.name || `Chain ${chainId || 1}`
    });
    return pools.filter(pool => pool && pool !== "0x0000000000000000000000000000000000000000");
  }, [allPoolsData, factoryAddress, chainId]);

  // Handle pool data loading with caching
  const handlePoolDataLoad = useCallback((data: PoolData) => {
    // Set flag to indicate this is fresh blockchain data that should be cached
    setIsLoadingFromBlockchain(true);

    setPoolsData((prev) => {
      const existingIndex = prev.findIndex((p) => p.id === data.id);
      if (existingIndex >= 0) {
        const updated = [...prev];
        updated[existingIndex] = data;
        return updated;
      } else {
        return [...prev, data];
      }
    });

    // Update cache status to fresh
  }, []);

  // Efficient cache loading - load pool details from IndexedDB and combine with positions
  const loadCachedData = useCallback(async () => {
    if (!address || !chainId || !isDBInitialized || !indexedDB) return;
    const walletKey = `${address}-${chainId}`;

    try {
      const cachedData = await getPortfolioCache(address, chainId as SupportedChainId);
      // Pools of an older factory are never refreshed, so their cached positions would stay forever.
      const currentPools = new Set(availablePools.map((pool) => pool.toLowerCase()));

      // If we have fresh cached data, use it immediately
      if (cachedData && cachedData.positions.length > 0) {
        console.log("✅ Loading fresh cached portfolio data:", cachedData.positions.length, "positions");
        // Get all pool details from IndexedDB for this chain
        const allPoolDetails = await indexedDB!.getAllPoolsForChain(chainId as SupportedChainId);
        console.log("📊 Loaded pool details from IndexedDB:", allPoolDetails.length, "pools");

        // Group positions by pool address and combine with pool details
        const grouped = new Map<string, PoolData>();
        const filteredPositions = cachedData.positions.filter(
          p => p.chainId === (chainId as SupportedChainId) && currentPools.has(p.poolAddress.toLowerCase())
        );
        console.log("Filtered positions:", filteredPositions.length);

        for (const pos of filteredPositions) {
          // Debug: Log position data
          console.log("🔍 Processing position:", {
            tokenType: pos.tokenType,
            currentBalance: pos.currentBalance,
            currentValue: pos.currentValue,
            pnL: pos.pnL,
            poolAddress: pos.poolAddress
          });

          // Find the corresponding pool details
          const poolDetails = allPoolDetails.find((p: any) => p.id === pos.poolAddress);

          const existing = grouped.get(pos.poolAddress);
          const base = existing ?? {
            id: pos.poolAddress,
            name: poolDetails?.name || `Pool ${pos.poolAddress.slice(0, 6)}...`,
            bullBalance: 0, bearBalance: 0,
            bullCurrentValue: 0, bearCurrentValue: 0,
            totalValue: 0, totalCostBasis: 0, totalInvested: 0, bullInvested: 0, bearInvested: 0,
            bullPnL: 0, bearPnL: 0, totalPnL: 0,
            bullPrice: 0, bearPrice: 0, bullAvgPrice: 0, bearAvgPrice: 0,
            bullReturns: 0, bearReturns: 0, totalReturnPercentage: 0,
            color: '#000000', bullColor: '#000000', bearColor: '#000000',
            hasPositions: false, hasBullPosition: false, hasBearPosition: false,
            bullReserve: poolDetails ? Number(poolDetails.bullReserve) : 0,
            bearReserve: poolDetails ? Number(poolDetails.bearReserve) : 0,
            bullSupply: poolDetails ? Number(poolDetails.bullToken.totalSupply) : 0,
            bearSupply: poolDetails ? Number(poolDetails.bearToken.totalSupply) : 0,
            chainId: pos.chainId, priceFeed: UNKNOWN_PRICE_SOURCE, // a cached name may predate the feed check
            baseToken: poolDetails?.assetAddress || '',
            baseTokenSymbol: pos.baseTokenSymbol || poolDetails?.baseTokenSymbol || 'UNKNOWN',
            baseTokenName: poolDetails?.baseTokenName || 'Unknown Token',
            bullTokenAddress: poolDetails?.bullToken.id || '',
            bearTokenAddress: poolDetails?.bearToken.id || '',
            bullTokenName: poolDetails?.bullToken.name || 'Bull Token',
            bearTokenName: poolDetails?.bearToken.name || 'Bear Token',
            bullTokenSymbol: poolDetails?.bullToken.symbol || 'BULL',
            bearTokenSymbol: poolDetails?.bearToken.symbol || 'BEAR',
            oracleAddress: poolDetails?.oracleAddress || '',
            underlyingOracleAddress: undefined,
            currentPrice: poolDetails?.currentPrice || 0,
            previousPrice: 0,
            priceChange: 0,
            priceChangePercent: 0,
            vaultCreator: poolDetails?.vaultCreator || '',
            fees: {
              mintFee: poolDetails?.mintFee || 0,
              burnFee: poolDetails?.burnFee || 0,
              creatorFee: poolDetails?.creatorFee || 0,
              treasuryFee: poolDetails?.treasuryFee || 0
            },
            baseTokenBalance: 0, isCreator: false
          } as PoolData;

          // Calculate prices from reserves and supply like in InteractionClient
          if (poolDetails) {
            const bullReserveNum = Number(poolDetails.bullReserve);
            const bearReserveNum = Number(poolDetails.bearReserve);
            const bullSupplyNum = Number(poolDetails.bullToken.totalSupply);
            const bearSupplyNum = Number(poolDetails.bearToken.totalSupply);

            // Calculate prices: reserve / supply (same as InteractionClient)
            base.bullPrice = bullSupplyNum > 0 ? bullReserveNum / bullSupplyNum : 1;
            base.bearPrice = bearSupplyNum > 0 ? bearReserveNum / bearSupplyNum : 1;
          }

          if (pos.tokenType === 'bull') {
            base.bullBalance += pos.currentBalance;
            base.bullCurrentValue += pos.currentValue;
            base.bullPnL += pos.pnL;
            base.bullInvested += pos.grossInvestment;
            base.bullReturns = pos.returns;
            base.hasBullPosition = pos.currentBalance > 0 || pos.currentValue > 0 || pos.pnL !== 0;
            base.bullTokenAddress = pos.tokenAddress;
            console.log("🐂 Bull position updated:", {
              currentBalance: pos.currentBalance,
              newBullBalance: base.bullBalance,
              currentValue: pos.currentValue,
              newBullCurrentValue: base.bullCurrentValue
            });
          } else {
            base.bearBalance += pos.currentBalance;
            base.bearCurrentValue += pos.currentValue;
            base.bearPnL += pos.pnL;
            base.bearInvested += pos.grossInvestment;
            base.bearReturns = pos.returns;
            base.hasBearPosition = pos.currentBalance > 0 || pos.currentValue > 0 || pos.pnL !== 0;
            base.bearTokenAddress = pos.tokenAddress;
            console.log("🐻 Bear position updated:", {
              currentBalance: pos.currentBalance,
              newBearBalance: base.bearBalance,
              currentValue: pos.currentValue,
              newBearCurrentValue: base.bearCurrentValue
            });
          }

          base.totalValue = base.bullCurrentValue + base.bearCurrentValue;
          base.totalPnL = base.bullPnL + base.bearPnL;
          base.totalCostBasis = base.totalValue - base.totalPnL;
          base.totalInvested = base.bullInvested + base.bearInvested;
          base.totalReturnPercentage = base.totalCostBasis > 0 ? (base.totalPnL / base.totalCostBasis) * 100 : 0;
          base.hasPositions = base.hasBullPosition || base.hasBearPosition;
          grouped.set(pos.poolAddress, base);
        }
        const mappedData = Array.from(grouped.values());
        console.log("✅ Mapped cached data:", mappedData.length, "positions");

        // Debug: Log final pool data
        if (mappedData.length > 0) {
          console.log("📊 Final pool data sample:", {
            id: mappedData[0].id,
            name: mappedData[0].name,
            bullBalance: mappedData[0].bullBalance,
            bearBalance: mappedData[0].bearBalance,
            bullCurrentValue: mappedData[0].bullCurrentValue,
            bearCurrentValue: mappedData[0].bearCurrentValue,
            bullPrice: mappedData[0].bullPrice,
            bearPrice: mappedData[0].bearPrice
          });
        }

        // The chain data may have arrived during the reads above, and it is newer than the cache.
        if (walletKeyRef.current !== walletKey) return;
        setPoolsData((prev) => (prev.length > 0 ? prev : mappedData));

      } else {
        // No cached data — first-time user, blockchain loaders will handle it
        console.log('No cached data found, blockchain loaders will populate data');
      }
    } catch (error) {
      console.error("❌ Failed to load cached data:", error);
    }
  }, [address, chainId, isDBInitialized, indexedDB, getPortfolioCache, availablePools]);

  // Save data to cache
  const saveDataToCache = useCallback(async (data: PoolData[]) => {
    if (!address || !chainId || !isDBInitialized || data.length === 0) return;

    try {
      const cacheData = {
        userAddress: address,
        chainId: chainId as SupportedChainId,
        positions: data.flatMap(pool => {
          const entries: PortfolioPosition[] = [];

          if (pool.bullBalance > 0 || pool.bullPnL !== 0) {
            entries.push({
              id: `${address}-${pool.bullTokenAddress}-${chainId}`,
              userAddress: address,
              tokenAddress: pool.bullTokenAddress,
              poolAddress: pool.id,
              chainId: chainId as SupportedChainId,
              tokenType: 'bull',
              currentBalance: pool.bullBalance,
              currentValue: pool.bullCurrentValue,
              costBasis: pool.bullCurrentValue - pool.bullPnL,
              pnL: pool.bullPnL,
              returns: pool.bullReturns,
              totalFeesPaid: 0,
              netInvestment: pool.bullCurrentValue - pool.bullPnL,
              grossInvestment: pool.bullInvested,
              lastUpdated: Date.now(),
              blockNumber: 0,
              baseTokenSymbol: pool.baseTokenSymbol || 'UNKNOWN',
              totalBought: 0,
              totalSold: 0,
              totalInvested: 0,
              totalReceived: 0,
              avgBuyPrice: 0,
              realizedPnL: 0,
              unrealizedPnL: pool.bullPnL
            });
          }

          if (pool.bearBalance > 0 || pool.bearPnL !== 0) {
            entries.push({
              id: `${address}-${pool.bearTokenAddress}-${chainId}`,
              userAddress: address,
              tokenAddress: pool.bearTokenAddress,
              poolAddress: pool.id,
              chainId: chainId as SupportedChainId,
              tokenType: 'bear',
              currentBalance: pool.bearBalance,
              currentValue: pool.bearCurrentValue,
              costBasis: pool.bearCurrentValue - pool.bearPnL,
              pnL: pool.bearPnL,
              returns: pool.bearReturns,
              totalFeesPaid: 0,
              netInvestment: pool.bearCurrentValue - pool.bearPnL,
              grossInvestment: pool.bearInvested,
              lastUpdated: Date.now(),
              blockNumber: 0,
              baseTokenSymbol: pool.baseTokenSymbol,
              totalBought: 0,
              totalSold: 0,
              totalInvested: 0,
              totalReceived: 0,
              avgBuyPrice: 0,
              realizedPnL: 0,
              unrealizedPnL: pool.bearPnL
            });
          }

          return entries;
        }),
        transactions: [],
        totalValue: data.reduce((sum, pool) => sum + pool.totalValue, 0),
        totalPortfolioValue: data.reduce((sum, pool) => sum + pool.totalValue, 0),
        totalPnL: data.reduce((sum, pool) => sum + pool.totalPnL, 0),
        totalReturns: 0,
        lastUpdated: Date.now(),
        blockNumber: 0,
        ttlMinutes: 2,
        expiresAt: Date.now() + (2 * 60 * 1000),
        id: `${address}_${chainId}`
      } as Omit<PortfolioCache, 'userAddress'> & { userAddress: string };

      await savePortfolioCache(cacheData);

      // Also save pool details to IndexedDB for future use
      if (indexedDB) {
        for (const pool of data) {
          try {
            await indexedDB!.savePoolDetails({
              id: pool.id,
              name: pool.name,
              description: `Prediction pool for ${pool.priceFeed}`,
              assetAddress: pool.baseToken,
              baseTokenSymbol: pool.baseTokenSymbol,
              baseTokenName: pool.baseTokenName,
              oracleAddress: pool.oracleAddress,
              currentPrice: pool.currentPrice,
              bullReserve: pool.bullReserve.toString(),
              bearReserve: pool.bearReserve.toString(),
              bullToken: {
                id: pool.bullTokenAddress,
                symbol: pool.bullTokenSymbol,
                name: pool.bullTokenName,
                totalSupply: pool.bullSupply.toString()
              },
              bearToken: {
                id: pool.bearTokenAddress,
                symbol: pool.bearTokenSymbol,
                name: pool.bearTokenName,
                totalSupply: pool.bearSupply.toString()
              },
              vaultCreator: pool.vaultCreator,
              creatorFee: pool.fees.creatorFee,
              mintFee: pool.fees.mintFee,
              burnFee: pool.fees.burnFee,
              treasuryFee: pool.fees.treasuryFee,
              bullPercentage: pool.bullReserve > 0 ? (pool.bullReserve / (pool.bullReserve + pool.bearReserve)) * 100 : 0,
              bearPercentage: pool.bearReserve > 0 ? (pool.bearReserve / (pool.bullReserve + pool.bearReserve)) * 100 : 0,
              chainId: pool.chainId as SupportedChainId,
              creator: pool.vaultCreator,
              chainName: getChainName(pool.chainId),
              priceFeedAddress: pool.priceFeed
            });
          } catch (error) {
            console.error(`Failed to save pool details for ${pool.id}:`, error);
          }
        }
        console.log("Portfolio data and pool details cached successfully");
      }
      setIsLoadingFromBlockchain(false);
    } catch (error) {
      console.error("Failed to save portfolio data to cache:", error);
      setIsLoadingFromBlockchain(false);
    }
  }, [address, chainId, isDBInitialized, indexedDB, savePortfolioCache]);

  /**
   * OPTIMIZED PORTFOLIO LOADING STRATEGY
   *
   * 1. Cache-First: Load from IndexedDB cache immediately (0 RPC calls)
   * 2. Real-time Updates: Buy/sell actions update cache instantly
   * 3. Fresh Data: Cache stays current through user actions
   * 4. RPC Minimal: Only used for first-time users or manual refresh
   * 5. Instant UI: Portfolio shows data immediately, updates in real-time
   */
  // Once per wallet and chain, after the factory pool list is known; the chain data takes over from there.
  const cacheLoadedForRef = useRef<string | null>(null);
  useEffect(() => {
    const key = `${address}-${chainId}`;
    if (!address || !chainId || !isDBInitialized || !indexedDB || isPoolsQueryPending) return;
    if (cacheLoadedForRef.current === key) return;
    cacheLoadedForRef.current = key;
    loadCachedData();
  }, [address, chainId, isDBInitialized, indexedDB, isPoolsQueryPending, loadCachedData]);

  // Only save data to cache when it comes from blockchain (not cache)
  // This prevents infinite loops between loadCachedData and saveDataToCache

  // Save data to cache only when loading from blockchain
  // Always reset the flag — even when IndexedDB is unavailable — to prevent it getting stuck
  useEffect(() => {
    if (!isLoadingFromBlockchain || poolsData.length === 0 || !address || !chainId) return;

    if (isDBInitialized && indexedDB) {
      saveDataToCache(poolsData);
    } else {
      // IndexedDB unavailable but blockchain data loaded — just clear the flag
      setIsLoadingFromBlockchain(false);
    }
  }, [isLoadingFromBlockchain, poolsData, address, chainId, isDBInitialized, indexedDB, saveDataToCache]);

  // Callback for when BalanceFilteredPoolLoader finishes checking user balances
  const handleFilterComplete = useCallback((count: number) => {
    setIsBalanceCheckDone(true);
    setFilteredPoolCount(count);
    if (count === 0) {
      console.log('No pools with user positions found');
    }
  }, []);

  // If factory query succeeded but returned 0 pools, mark balance check as done
  // (BalanceFilteredPoolLoader won’t render, so its callback won’t fire)
  useEffect(() => {
    if (!isPoolsQueryPending && factoryAddress && availablePools.length === 0) {
      setIsBalanceCheckDone(true);
      setFilteredPoolCount(0);
    }
  }, [isPoolsQueryPending, factoryAddress, availablePools.length]);

  // Calculate portfolio statistics
  const {
    activePoolsData,
    historicalPoolsData,
    bullPositionsData,
    bearPositionsData,
    totalPortfolioValue,
    totalPnL,
    totalReturnPercentage,
  } = useMemo((): {
    activePoolsData: PoolData[];
    historicalPoolsData: PoolData[];
    bullPositionsData: Array<{
      name: string;
      chartValue: number;
      bullCurrentValue: number;
      bearCurrentValue: number;
      id: string;
      chainId: number;
      baseTokenSymbol: string;
    }>;
    bearPositionsData: Array<{
      name: string;
      chartValue: number;
      bullCurrentValue: number;
      bearCurrentValue: number;
      id: string;
      chainId: number;
      baseTokenSymbol: string;
    }>;
    totalPortfolioValue: number;
    totalPnL: number;
    totalReturnPercentage: number;
    totalCostBasis: number;
  } => {
    // Active pools have current balances > 0
    const activePoolsData = poolsData.filter((pool) =>
      pool.bullBalance > 0 || pool.bearBalance > 0
    );

    // Historical pools have P&L but no current balance
    const historicalPoolsData = poolsData.filter((pool) =>
      (pool.bullBalance === 0 && pool.bearBalance === 0) &&
      (pool.bullPnL !== 0 || pool.bearPnL !== 0)
    );

    // Transform data for charts - show all pools, not just ones with positions
    const bullPositionsData: Array<{
      name: string;
      chartValue: number;
      bullCurrentValue: number;
      bearCurrentValue: number;
      id: string;
      chainId: number;
      baseTokenSymbol: string;
    }> = poolsData
      .filter((pool) => pool.bullBalance > 0 || pool.bullCurrentValue > 0 || pool.bullPnL !== 0)
      .map((pool) => ({
        name: pool.name,
        chartValue: Math.max(0, pool.bullCurrentValue || 0),
        bullCurrentValue: Math.max(0, pool.bullCurrentValue || 0),
        bearCurrentValue: 0,
        id: pool.id,
        chainId: pool.chainId,
        baseTokenSymbol: pool.baseTokenSymbol || 'UNKNOWN'
      }));

    const bearPositionsData: Array<{
      name: string;
      chartValue: number;
      bullCurrentValue: number;
      bearCurrentValue: number;
      id: string;
      chainId: number;
      baseTokenSymbol: string;
    }> = poolsData
      .filter((pool) => pool.bearBalance > 0 || pool.bearCurrentValue > 0 || pool.bearPnL !== 0)
      .map((pool) => ({
        name: pool.name,
        chartValue: Math.max(0, pool.bearCurrentValue || 0),
        bullCurrentValue: 0,
        bearCurrentValue: Math.max(0, pool.bearCurrentValue || 0),
        id: pool.id,
        chainId: pool.chainId,
        baseTokenSymbol: pool.baseTokenSymbol || 'UNKNOWN'
      }));

    // Calculate totals including both active and historical
    const allPoolsWithPositions = poolsData.filter((pool) => pool.hasPositions);

    const totalPortfolioValue = activePoolsData.reduce(
      (sum, pool) => sum + pool.totalValue,
      0
    );
    const totalCostBasis = allPoolsWithPositions.reduce(
      (sum, pool) => sum + pool.totalCostBasis,
      0
    );
    const totalPnL = allPoolsWithPositions.reduce(
      (sum, pool) => sum + pool.totalPnL,
      0
    );
    const totalReturnPercentage =
      totalCostBasis > 0 ? (totalPnL / totalCostBasis) * 100 : 0;

    // const hasAnyPositions = activePoolsData.length > 0 || historicalPoolsData.length > 0;

    return {
      activePoolsData,
      historicalPoolsData,
      bullPositionsData,
      bearPositionsData,
      totalPortfolioValue,
      totalCostBasis,
      totalPnL,
      totalReturnPercentage,
    };
  }, [poolsData]);

  // One failed pool is enough to make the whole trade list potentially short.
  const historyIncomplete = useMemo(
    () => poolsData.some((pool) => pool.historyIncomplete),
    [poolsData]
  );

  const historyTruncated = useMemo(
    () => poolsData.some((pool) => pool.historyTruncated),
    [poolsData]
  );

  // Reset data when user or chain changes
  useEffect(() => {
    setPoolsData([]);
    setIsBalanceCheckDone(false);
    setFilteredPoolCount(null);
    setIsAllLoadersSettled(false);
  }, [address, chainId]);

  if (!isConnected) {
    return (
      <div className="min-h-screen bg-white dark:bg-black flex items-center justify-center p-4 pt-28 min-[900px]:pt-32">
        <Card className="p-8 text-center max-w-md border-black dark:border-neutral-700/60 shadow-xl bg-white/80 dark:bg-neutral-800/80 backdrop-blur-sm">
          <div className="mb-6">
            <Wallet className="h-12 w-12 mx-auto text-yellow-500 dark:text-yellow-400 mb-4" />
            <CardTitle className="text-xl mb-2 text-neutral-900 dark:text-neutral-100">
              Connect Your Wallet
            </CardTitle>
            <p className="text-neutral-600 dark:text-neutral-400 mb-6">
              Connect your wallet to view your portfolio and manage your
              positions
            </p>
            <Button
              onClick={() => router.push('/')}
              className="bg-black hover:bg-gray-800 dark:bg-white dark:hover:bg-gray-200 text-white dark:text-black"
            >
              Go to Home
            </Button>
          </div>
        </Card>

      </div>
    );
  }

  return (
    <div className="min-h-screen bg-white dark:bg-black text-neutral-900 dark:text-white p-4 pt-28 min-[900px]:p-6 min-[900px]:pt-32">
      <div className="max-w-7xl mx-auto space-y-8">
        {/* Enhanced Pool Data Loaders - Only loads pools where user has positions */}
        {availablePools && availablePools.length > 0 && (
          <BalanceFilteredPoolLoader
            pools={availablePools}
            userAddress={address}
            chainId={chainId!}
            onDataLoad={handlePoolDataLoad}
            onFilterComplete={handleFilterComplete}
            onAllSettled={() => setIsAllLoadersSettled(true)}
            tradedPools={tradedPools}
          />
        )}

        {/* Summary Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          {poolsData.length > 0 ? (
            <>
              <SummaryCard
                title="Total Portfolio Value"
                value={`${totalPortfolioValue.toLocaleString(undefined, {
                  minimumFractionDigits: 0,
                  maximumFractionDigits: 4,
                })} ${poolsData[0]?.baseTokenSymbol || 'UNKNOWN'}`}
                icon={DollarSign}
                trend="neutral"
              />
              <SummaryCard
                title="Total P&L"
                value={`${shown(totalPnL) > 0 ? "+" : ""}${shown(totalPnL).toLocaleString(
                  undefined,
                  {
                    minimumFractionDigits: 0,
                    maximumFractionDigits: 4,
                  }
                )} ${poolsData[0]?.baseTokenSymbol || 'UNKNOWN'}`}
                icon={shown(totalPnL) >= 0 ? TrendingUp : TrendingDown}
                trend={shown(totalPnL) >= 0 ? "up" : "down"}
              />
              <SummaryCard
                title="Total Return %"
                value={`${shown(totalReturnPercentage, 2) > 0 ? "+" : ""
                  }${shown(totalReturnPercentage, 2).toLocaleString(undefined, {
                    minimumFractionDigits: 0,
                    maximumFractionDigits: 2,
                  })}%`}
                icon={Activity}
                trend={shown(totalReturnPercentage, 2) >= 0 ? "up" : "down"}
              />
            </>
          ) : isPoolsQueryPending || (availablePools.length > 0 && !isBalanceCheckDone) || (isBalanceCheckDone && filteredPoolCount !== null && filteredPoolCount > 0 && !isAllLoadersSettled) ? (
            // Skeleton while factory query, balance filtering, or data loading is in progress
            <>
              <div className="bg-white dark:bg-neutral-900 border border-gray-200 dark:border-neutral-700 rounded-xl p-6 shadow-sm">
                <div className="flex items-center space-x-4">
                  <div className="w-12 h-12 bg-gray-200 dark:bg-neutral-700 rounded-lg animate-pulse"></div>
                  <div className="flex-1">
                    <div className="h-4 bg-gray-200 dark:bg-neutral-700 rounded animate-pulse mb-2"></div>
                    <div className="h-6 bg-gray-200 dark:bg-neutral-700 rounded animate-pulse w-3/4"></div>
                  </div>
                </div>
              </div>
              <div className="bg-white dark:bg-neutral-900 border border-gray-200 dark:border-neutral-700 rounded-xl p-6 shadow-sm">
                <div className="flex items-center space-x-4">
                  <div className="w-12 h-12 bg-gray-200 dark:bg-neutral-700 rounded-lg animate-pulse"></div>
                  <div className="flex-1">
                    <div className="h-4 bg-gray-200 dark:bg-neutral-700 rounded animate-pulse mb-2"></div>
                    <div className="h-6 bg-gray-200 dark:bg-neutral-700 rounded animate-pulse w-3/4"></div>
                  </div>
                </div>
              </div>
              <div className="bg-white dark:bg-neutral-900 border border-gray-200 dark:border-neutral-700 rounded-xl p-6 shadow-sm">
                <div className="flex items-center space-x-4">
                  <div className="w-12 h-12 bg-gray-200 dark:bg-neutral-700 rounded-lg animate-pulse"></div>
                  <div className="flex-1">
                    <div className="h-4 bg-gray-200 dark:bg-neutral-700 rounded animate-pulse mb-2"></div>
                    <div className="h-6 bg-gray-200 dark:bg-neutral-700 rounded animate-pulse w-3/4"></div>
                  </div>
                </div>
              </div>
            </>
          ) : (
            // Zero-value cards while loading or no positions
            <>
              <SummaryCard
                title="Total Portfolio Value"
                value="0.00"
                icon={DollarSign}
                trend="neutral"
              />
              <SummaryCard
                title="Total P&L"
                value="+0.00"
                icon={TrendingUp}
                trend="neutral"
              />
              <SummaryCard
                title="Total Return %"
                value="+0.00%"
                icon={Activity}
                trend="neutral"
              />
            </>
          )}
        </div>

        {poolsData.length > 0 ? (
          <div className="space-y-6">
            {/* Bull and Bear Position Charts */}
            <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
              {/* Bull Positions Chart */}
              {bullPositionsData.length > 0 && (
                <PositionChart
                  data={bullPositionsData}
                  title="Bull Positions"
                  type="bull"
                  showDistribution={showBullDistribution}
                  onToggleView={() =>
                    setShowBullDistribution(!showBullDistribution)
                  }
                />
              )}

              {/* Positions List */}
              <Card className={`border-black ${bullPositionsData.length > 0 && bearPositionsData.length > 0 ? 'xl:col-span-1' : 'xl:col-span-2'} dark:border-neutral-700/60 dark:bg-gradient-to-br dark:from-neutral-800/50 dark:to-neutral-900/50 backdrop-blur-sm shadow-xl`}>
                <CardHeader>
                  <CardTitle className="text-xl text-neutral-900 dark:text-neutral-100 mb-2">
                    {activePoolsData.length > 0 ? 'Active Positions' : 'Available Pools'}
                  </CardTitle>
                  <p className="text-sm text-neutral-600 dark:text-neutral-400">
                    {activePoolsData.length > 0
                      ? `${activePoolsData.length} active position${activePoolsData.length !== 1 ? 's' : ''} across ${availablePools.length} pool${availablePools.length !== 1 ? 's' : ''}`
                      : `${poolsData.length} pool${poolsData.length !== 1 ? 's' : ''} available to trade`
                    }
                  </p>
                </CardHeader>
                <CardContent>
                  <div className="space-y-4 max-h-[400px] overflow-y-auto overflow-x-hidden">
                    {activePoolsData.length > 0 ? (
                      activePoolsData.map((pool, index) => (
                        <div
                          key={pool.id}
                          className="animate-in slide-in-from-bottom-4 duration-300"
                          style={{ animationDelay: `${index * 100}ms` }}
                        >
                          <PositionCard pool={pool} />
                        </div>
                      ))
                    ) : (
                      poolsData.map((pool, index) => (
                        <div
                          key={pool.id}
                          className="animate-in slide-in-from-bottom-4 duration-300"
                          style={{ animationDelay: `${index * 100}ms` }}
                        >
                          <PositionCard pool={pool} />
                        </div>
                      ))
                    )}
                  </div>
                </CardContent>
              </Card>

              {/* Bear Positions Chart */}
              {bearPositionsData.length > 0 && (
                <PositionChart
                  data={bearPositionsData}
                  title="Bear Positions"
                  type="bear"
                  showDistribution={showBearDistribution}
                  onToggleView={() =>
                    setShowBearDistribution(!showBearDistribution)
                  }
                />
              )}
            </div>

            {/* Historical Investments Section - Show below active positions */}
            {historicalPoolsData.length > 0 && (
              <HistoricalInvestmentsTable
                historicalPools={historicalPoolsData}
                userAddress={address}
                chainId={chainId}
              />
            )}
          </div>
        ) : !factoryAddress ? (
          /* Wrong chain / contracts not deployed */
          <div className="space-y-6">
            <Card className="border-yellow-200 dark:border-yellow-800 bg-yellow-50 dark:bg-yellow-900/20 p-8 text-center">
              <CardTitle className="text-yellow-800 dark:text-yellow-200 mb-2">
                Contracts Not Deployed
              </CardTitle>
              <p className="text-yellow-700 dark:text-yellow-300 mb-4">
                The Fate Protocol contracts are not yet deployed on {getChainName(chainId || 1)}.
              </p>
              <p className="text-yellow-600 dark:text-yellow-400 mb-6">
                You can test the protocol on Sepolia testnet (contracts are deployed there).
              </p>
              <div className="flex gap-4 justify-center flex-wrap">
                <Button
                  onClick={() => router.push('/explorePools')}
                  className="bg-yellow-600 hover:bg-yellow-700 text-white"
                >
                  Check Available Networks
                </Button>
                <Button
                  onClick={() => router.push('/createPool')}
                  variant="outline"
                  className="border-yellow-600 text-yellow-600 hover:bg-yellow-600 hover:text-white"
                >
                  Create Pool
                </Button>
              </div>
              <div className="mt-4 p-4 bg-yellow-100 dark:bg-yellow-800/30 rounded-lg">
                <p className="text-sm text-yellow-800 dark:text-yellow-200">
                  <strong>Available Networks:</strong> Polygon (Chain ID: 137), Sepolia Testnet (Chain ID: 11155111)
                </p>
                <p className="text-xs text-yellow-700 dark:text-yellow-300 mt-1">
                  Switch to a supported network ({SUPPORTED_CHAIN_IDS.map(getChainName).join(", ")}) to interact with deployed contracts
                </p>
              </div>
            </Card>
          </div>
        ) : isPoolsQueryPending || (availablePools.length > 0 && !isBalanceCheckDone) || (isBalanceCheckDone && filteredPoolCount !== null && filteredPoolCount > 0 && poolsData.length === 0) ? (
          /* Still loading — show skeleton */
          <div className="space-y-6">
            <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
              <div className="bg-white dark:bg-neutral-900 border border-gray-200 dark:border-neutral-700 rounded-xl p-6 shadow-sm">
                <div className="space-y-4">
                  <div className="h-6 bg-gray-200 dark:bg-neutral-700 rounded animate-pulse w-1/3"></div>
                  <div className="h-48 bg-gray-200 dark:bg-neutral-700 rounded animate-pulse"></div>
                </div>
              </div>
              <div className="xl:col-span-2 bg-white dark:bg-neutral-900 border border-gray-200 dark:border-neutral-700 rounded-xl p-6 shadow-sm">
                <div className="space-y-4">
                  <div className="h-6 bg-gray-200 dark:bg-neutral-700 rounded animate-pulse w-1/2"></div>
                  <div className="h-4 bg-gray-200 dark:bg-neutral-700 rounded animate-pulse w-3/4"></div>
                  <div className="space-y-3">
                    {[1, 2, 3].map((i) => (
                      <div key={i} className="flex items-center space-x-4 p-3 border border-gray-200 dark:border-neutral-700 rounded-lg">
                        <div className="w-10 h-10 bg-gray-200 dark:bg-neutral-700 rounded-full animate-pulse"></div>
                        <div className="flex-1 space-y-2">
                          <div className="h-4 bg-gray-200 dark:bg-neutral-700 rounded animate-pulse w-1/3"></div>
                          <div className="h-3 bg-gray-200 dark:bg-neutral-700 rounded animate-pulse w-1/2"></div>
                        </div>
                        <div className="text-right space-y-2">
                          <div className="h-4 bg-gray-200 dark:bg-neutral-700 rounded animate-pulse w-16"></div>
                          <div className="h-3 bg-gray-200 dark:bg-neutral-700 rounded animate-pulse w-12"></div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : poolsReadFailed ? (
          /* Pool list failed to load: show an error, not the empty state */
          <div className="space-y-6">
            <Card className="border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 p-8 text-center">
              <CardTitle className="text-red-800 dark:text-red-200 mb-2">
                Could Not Load Pools
              </CardTitle>
              <p className="text-red-700 dark:text-red-300">
                The pool list could not be loaded on {getChainName(chainId || 1)}. Try again later.
              </p>
            </Card>
          </div>
        ) : (
          /* Loading done, no positions found — show empty state */
          <div className="space-y-6">
            <Card className="border-neutral-200 dark:border-neutral-700 dark:bg-neutral-800 p-8 text-center">
              <CardTitle className="text-neutral-900 dark:text-neutral-100 mb-2">
                {availablePools.length === 0 ? 'No Pools Found' : 'No Positions Yet'}
              </CardTitle>
              <p className="text-neutral-600 dark:text-neutral-400 mb-6">
                {availablePools.length === 0
                  ? (chainId === 11155111 || chainId === 137
                    ? `No prediction pools have been created on ${getChainName(chainId)} yet. Be the first to create one!`
                    : 'No prediction pools found on this network. Try switching to a different network or check back later.')
                  : 'You don\'t have any positions in prediction pools yet. Explore pools to start trading.'
                }
              </p>
              <div className="flex flex-col sm:flex-row gap-3 justify-center">
                <Button
                  onClick={() => router.push('/explorePools')}
                  className="bg-black hover:bg-gray-800 dark:bg-white dark:hover:bg-gray-200 text-white dark:text-black"
                >
                  Explore Pools
                </Button>
              </div>
            </Card>
          </div>
        )}

        {/* Outside the positions branch: a wallet that sold everything still has trades. */}
        {factoryAddress && (
          <div className="mt-6">
            <TradeHistoryCard
              pools={poolsData}
              userAddress={address}
              chainId={chainId}
              historyIncomplete={historyIncomplete}
              historyTruncated={historyTruncated}
              reloadKey={`${poolsData.length}:${isAllLoadersSettled}`}
            />
          </div>
        )}
      </div>
    </div>
  );
}
