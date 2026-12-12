import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { usageDashboard } from '../vendor/agy-core/analytics.mjs';
import type { UsageSnapshot } from './shared/types';
import { summarizeDashboard } from './summary';

export interface ReadUsageSnapshotOptions {
  dataDirectory?: string;
  includeCli?: boolean;
  force?: boolean;
}

export function resolveDataDirectory(configuredPath = ''): string {
  const configured = typeof configuredPath === 'string' ? configuredPath.trim() : '';
  if (configured) return resolve(configured);

  const environmentPath = process.env.ANTIGRAVITY_APP_DATA_DIR;
  if (environmentPath) return resolve(environmentPath);

  return join(homedir(), '.gemini', 'antigravity');
}

export function readUsageSnapshot(
  options: ReadUsageSnapshotOptions = {}
): UsageSnapshot {
  const {
    dataDirectory,
    includeCli = true,
    force = false
  } = options;
  const dataDir = resolveDataDirectory(dataDirectory);
  const startedAt = Date.now();

  if (!existsSync(dataDir)) {
    return {
      ok: false,
      code: 'DATA_DIRECTORY_NOT_FOUND',
      message: 'Antigravity data directory was not found.',
      dataDir,
      durationMs: Date.now() - startedAt
    };
  }

  try {
    const raw = usageDashboard(dataDir, {
      force,
      maxAgeMs: force ? 0 : 30_000,
      includeCli,
      includeT3Acp: false,
      includeOrcaAcp: false,
      includeExternalAcp: false,
      readExternalAcpEmail: false,
      env: process.env
    });

    return {
      ok: true,
      dataDir,
      data: summarizeDashboard(raw),
      durationMs: Date.now() - startedAt
    };
  } catch (error) {
    return {
      ok: false,
      code: 'SCAN_FAILED',
      message: error instanceof Error ? error.message : String(error),
      dataDir,
      durationMs: Date.now() - startedAt
    };
  }
}
