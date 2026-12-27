import type { ContextBudgetPart } from './types';

export function estimateUtf8Tokens(bytes: number): number {
  return Math.ceil(bytes / 3.2);
}

/** Charge headings, delimiters and the enclosing frame to the residual, including on overflow. */
export function requiredBreakdown(
  totalBytes: number,
  blocks: readonly { kind: ContextBudgetPart['kind']; bytes: number; tokens?: number }[],
  countedTokens?: number
): ContextBudgetPart[] {
  const parts = new Map<ContextBudgetPart['kind'], ContextBudgetPart>();
  let bytes = totalBytes;
  let tokens = countedTokens ?? estimateUtf8Tokens(totalBytes);
  for (const block of blocks) {
    if (!block.bytes) continue;
    const part = parts.get(block.kind) ?? { kind: block.kind, byteLength: 0, estimatedTokens: 0 };
    bytes -= block.bytes;
    // Round the whole remaining package, not every revision. A custom tokenizer can
    // merge tokens at boundaries, so never allocate more than the measured total.
    const cost = countedTokens === undefined
      ? tokens - estimateUtf8Tokens(bytes)
      : Math.min(tokens, block.tokens ?? estimateUtf8Tokens(block.bytes));
    part.byteLength += block.bytes;
    part.estimatedTokens += cost;
    tokens -= cost;
    parts.set(part.kind, part);
  }
  return [{ kind: 'frame', byteLength: bytes, estimatedTokens: tokens }, ...parts.values()];
}
