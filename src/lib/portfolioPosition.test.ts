import { describe, expect, it } from 'vitest';
import { createPortfolioPositionId, hasTruncatedPortfolioHistory } from '@/lib/portfolioPosition';

const userAddress = '0xAbC';
const tokenAddress = '0xDeF';

describe('portfolio position identity', () => {
  it('includes the token address and chain in the position ID', () => {
    expect(createPortfolioPositionId(userAddress, tokenAddress, 11155111)).toBe(
      '0xAbC-0xDeF-11155111'
    );
  });

  it('keeps a prior truncation marker when the legacy stored ID differs', () => {
    const cachedPositions = [{
      userAddress,
      tokenAddress,
      chainId: 11155111 as const,
      historyTruncated: true,
    }];

    expect(hasTruncatedPortfolioHistory(cachedPositions, userAddress, tokenAddress, 11155111)).toBe(true);
  });

  it('does not carry a truncation marker across tokens or chains', () => {
    const cachedPositions = [{
      userAddress,
      tokenAddress,
      chainId: 11155111 as const,
      historyTruncated: true,
    }];

    expect(hasTruncatedPortfolioHistory(cachedPositions, userAddress, '0xOther', 11155111)).toBe(false);
    expect(hasTruncatedPortfolioHistory(cachedPositions, userAddress, tokenAddress, 137)).toBe(false);
  });
});
