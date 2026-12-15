import type { OpenBlockerItem } from './types';

export * from './types';
export { classifyContextCandidates, orderContextWithDependencies } from './select';
export { buildContextPlan, computeContextPlanDigest } from './budget';

export const MAX_OPEN_BLOCKERS = 12;
export const DEFAULT_BLOCKER_MAX_AGE_EPOCHS = 3;

/**
 * M05-06.1: Maintains the bounded keep-until-closed open blocker list across compactions.
 * Drops explicitly closed items and ages out items untouched for >= maxAgeEpochs compactions.
 */
export function ageOpenBlockers(
  items: readonly OpenBlockerItem[],
  currentEpoch: number,
  maxAgeEpochs = DEFAULT_BLOCKER_MAX_AGE_EPOCHS
): OpenBlockerItem[] {
  return items
    .filter(item =>
      item.status === 'open' &&
      item.text.trim().length > 0 &&
      (currentEpoch - item.lastTouchedEpoch) < maxAgeEpochs
    )
    .slice(0, MAX_OPEN_BLOCKERS);
}
