import type { PortfolioPosition, SupportedChainId } from '@/lib/indexeddb/config';

type TruncationMarker = Pick<
  PortfolioPosition,
  'userAddress' | 'tokenAddress' | 'chainId' | 'historyTruncated'
>;

export const createPortfolioPositionId = (
  userAddress: string,
  tokenAddress: string,
  chainId: SupportedChainId
): string => `${userAddress}-${tokenAddress}-${chainId}`;

// Match on position identity rather than its stored ID so records written by the
// legacy wrapper still retain their truncation marker after this key fix.
export const hasTruncatedPortfolioHistory = (
  positions: readonly TruncationMarker[],
  userAddress: string,
  tokenAddress: string,
  chainId: SupportedChainId
): boolean => positions.some(
  (position) =>
    position.userAddress.toLowerCase() === userAddress.toLowerCase() &&
    position.tokenAddress.toLowerCase() === tokenAddress.toLowerCase() &&
    position.chainId === chainId &&
    position.historyTruncated === true
);
