import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { usageDashboard } from '../vendor/agy-core/analytics.mjs';
import { summarizeDashboard } from './summary.mjs';

export function resolveDataDirectory(configuredPath = '') {
  const configured = typeof configuredPath === 'string' ? configuredPath.trim() : '';
  if (configured) return resolve(configured);
  if (process.env.ANTIGRAVITY_APP_DATA_DIR) return resolve(process.env.ANTIGRAVITY_APP_DATA_DIR);
  return join(homedir(), '.gemini', 'antigravity');
}

export function readUsageSnapshot({ dataDirectory, includeCli = true, force = false } = {}) {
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
      force: force === true,
      maxAgeMs: force === true ? 0 : 30000,
      includeCli: includeCli !== false,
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
