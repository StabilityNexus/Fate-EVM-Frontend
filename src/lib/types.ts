import { type Address } from 'viem';

export interface ChainConfig {
  id: number;
  name: string;
  factoryAddress: Address;
  chainlinkAdapterFactory?: Address;
  nativeTokenSymbol: string;
  explorerUrl?: string;
}

export interface ChainLoadingState {
  chainId: number;
  loading: boolean;
  error: string | null;
  poolCount: number;
}

export interface BaseToken {
  id: Address;
  name: string;
  symbol: string;
  asset: Address;
}

export interface Token extends BaseToken {
  vault_creator: Address;
  vault_fee?: bigint;
  vault_creator_fee?: bigint;
  treasury_fee: bigint;
  // Additional fee properties for compatibility
  mint_fee?: bigint;
  burn_fee?: bigint;
  creator_fee?: bigint;
  asset_balance: bigint;
  supply: bigint;
  prediction_pool: Address;
  other_token: Address;
  price?: number;
  balance?: bigint;
  priceBuy?: number;
  priceSell?: number;
}

export interface TokenDisplay {
  symbol: string;
  name: string;
  price: number;
  balance: string;
  value: number;
}

export interface PredictionPool {
  id: Address;
  name: string;
  baseToken: Address;
  priceFeedAddress: Address;
  // The oracle contract of the pool. priceFeedAddress is the listed Chainlink feed behind it, or the oracle when the source is custom or unknown.
  oracleAddress?: Address;
  creator: Address;
  chainId: number;
  chainName: string;
  vaultFee: number;
  vaultCreatorFee: number;
  treasuryFee: number;
  isInitialized?: boolean;
  oracleType?: 'chainlink';
}

export interface Pool extends PredictionPool {
  bullToken: Token;
  bearToken: Token;
  bullPercentage: number;
  bearPercentage: number;
  previous_price: bigint;
  priceFeedName: string;
  // Base-token decimals/symbol + total reserves (bull + bear), for the TVL column
  baseDecimals: number;
  baseSymbol: string;
  tvl: bigint;
  // Undefined means not scanned yet, which is different from a real zero.
  volumeRecent?: number;
  // Additional fee properties for compatibility
  mintFee?: number;
  burnFee?: number;
}

// tvl is in each pool's own base token, so cross-token order is approximate.
// volume is a recent window, not lifetime.
export type PoolSortField = 'name' | 'tvl' | 'fees' | 'bullBias' | 'volume';
export type SortOrder = 'asc' | 'desc';

export interface PoolSortState {
  field: PoolSortField;
  order: SortOrder;
}

export interface PoolStats {
  totalValueLocked: number;
  participantCount?: number;
  volume24h?: number;
  createdAt?: number;
}

export interface PriceFeedInfo {
  feedAddress: Address;
  decimals: number;
  description: string;
  latestPrice?: number;
  updatedAt?: number;
}

export interface OracleAdapter {
  address: Address;
  type: 'chainlink';
  priceFeed?: Address;
}

export interface AdapterFactoryConfig {
  chainlinkFactory: Address;
}

export interface PriceData {
  currentPrice: number;
  previousPrice: number;
  priceChange?: number;
  timestamp?: number;
}

export interface UserPortfolio {
  bullHoldings: TokenDisplay;
  bearHoldings: TokenDisplay;
  totalValue: number;
  dominantPosition: 'bull' | 'bear' | 'balanced';
  positionRatio: number;
}

export interface TransactionState {
  isPending: boolean;
  isConfirming: boolean;
  hash?: string;
  type?: 'buy' | 'sell' | 'approve' | 'rebalance' | 'updatePriceFeed';
}

export interface PendingApproval {
  token: Token;
  amount: string;
  type: 'buy';
}

export interface ContractReadResult<T = unknown> {
  result?: T;
  error?: Error;
  isLoading?: boolean;
}

export interface BatchContractReads {
  data?: ContractReadResult[];
  isLoading: boolean;
  refetch: () => void;
}

export interface TokenActionForm {
  amount: string;
  token: Token;
  action: 'buy' | 'sell';
}

export interface PoolCreationForm {
  name: string;
  baseToken: Address;
  priceFeed: Address;
  oracleType: 'chainlink';
  bullSymbol: string;
  bearSymbol: string;
  initialFunding: string;
}

export interface AppError extends Error {
  code?: string;
  context?: Record<string, unknown>;
}

export interface ProcessingError extends Error {
  message: string;
}

export interface AppConfig {
  supportedChains: Record<number, ChainConfig>;
  defaults: {
    batchSize: number;
    maxRetries: number;
    retryDelay: number;
  };
  feeDenominator: number;
}

export interface LoadingState<T = unknown> {
  loading: boolean;
  data?: T;
  error?: string | null;
}

export interface PaginationParams {
  page: number;
  limit: number;
  total?: number;
}

export interface SearchParams {
  query: string;
  chainId?: number;
  creator?: Address;
  sortBy?: 'name' | 'created' | 'tvl' | 'volume';
  sortOrder?: 'asc' | 'desc';
}

export interface BaseComponentProps {
  className?: string;
  children?: React.ReactNode;
}

export interface PoolCardProps extends BaseComponentProps {
  pool: Pool;
  onUse: (poolId: string) => void;
  loading?: boolean;
}

export interface TokenActionPanelProps extends BaseComponentProps {
  token: Token;
  amount: string;
  setAmount: (value: string) => void;
  onBuy: () => void;
  onSell: () => void;
  color: 'red' | 'green';
  label: string;
  isPending: boolean;
  isConfirming: boolean;
  baseTokenSymbol: string;
}

export type { Address };

export function isToken(obj: unknown): obj is Token {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'id' in obj &&
    'name' in obj &&
    'symbol' in obj &&
    'asset' in obj
  );
}

export function isPool(obj: unknown): obj is Pool {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'id' in obj &&
    'bullToken' in obj &&
    'bearToken' in obj &&
    'chainId' in obj
  );
}

export function isSupportedChainId(chainId: unknown): chainId is number {
  return typeof chainId === 'number' && chainId > 0;
}