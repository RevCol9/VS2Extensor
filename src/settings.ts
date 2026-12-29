import { isAbsolute } from 'node:path';
import { resolveDataDirectory, usageWatchTargets } from './provider';
import { displayLanguage } from './shared/language';
import { isUsageScopeMode } from './workspace/scope';

interface SettingsReader {
  get<T>(key: string, fallback: T): T;
}

export function dashboardSettings(config: SettingsReader, hostLanguage?: string) {
  const language = displayLanguage(config.get('language', 'zh-CN'), hostLanguage);
  const usage = config.get<boolean>('usageEnabled', true) === true;
  const sources = {
    dataDirectory: config.get<string>('antigravityDataDir', ''),
    codexDataDirectory: config.get<string>('codexDataDir', ''),
    claudeDataDirectory: config.get<string>('claudeDataDir', ''),
    includeAntigravity: usage && config.get<boolean>('includeAntigravity', true) === true,
    includeCli: usage && config.get<boolean>('includeCli', true) === true,
    includeCodex: usage && config.get<boolean>('includeCodex', true) === true,
    includeClaude: usage && config.get<boolean>('includeClaude', true) === true
  };
  const targets = usage ? usageWatchTargets(sources) : [];
  const scope = config.get<unknown>('usageScope', 'current');
  const minutes = Number(config.get<number>('refreshIntervalMinutes', 5)) || 5;
  return {
    language,
    collaborationEnabled: config.get<boolean>('collaborationEnabled', true) === true,
    usageEnabled: targets.length > 0,
    sources, targets,
    scope: isUsageScopeMode(scope) ? scope : 'current' as const,
    intervalMs: Math.max(1, Math.min(60, minutes)) * 60_000
  };
}

// On Windows isAbsolute also accepts paths rooted on the current drive.
function isLocalAbsolutePath(path: string): boolean {
  return process.platform === 'win32' ? /^[a-z]:[\\/]/i.test(path) : isAbsolute(path) && !path.startsWith('//');
}

// Undefined selects the legacy implicit root. A bad explicit path must fail closed
// in the storage worker, never resolve against cwd or silently select another DB.
export function configuredCollaborationRoot(config: SettingsReader): string | undefined {
  const value = config.get<unknown>('collaborationDataDir', '');
  if (typeof value !== 'string') return '';
  const selected = value.trim();
  if (selected) return isLocalAbsolutePath(selected) ? selected : '';
  const desktop = config.get<unknown>('antigravityDataDir', '');
  if (typeof desktop !== 'string') return '';
  const configured = desktop.trim();
  const requested = configured || process.env.ANTIGRAVITY_APP_DATA_DIR;
  if (!requested) return undefined;
  return isLocalAbsolutePath(requested) ? resolveDataDirectory(configured) : '';
}
