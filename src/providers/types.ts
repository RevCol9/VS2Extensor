import type { TimeRange, UsageRecord } from '../model/usage';

export interface ProviderDescriptor {
  id: string;
  label: string;
  description: string;
}

export interface ProviderContext {
  workspaceFolders: readonly string[];
  timeRange: TimeRange;
  force: boolean;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

interface ProviderResultBase {
  providerId: string;
  label: string;
  startedAtMs: number;
  durationMs: number;
}

export interface ProviderSuccess extends ProviderResultBase {
  ok: true;
  records: UsageRecord[];
  warning?: string;
}

export interface ProviderFailure extends ProviderResultBase {
  ok: false;
  error: string;
}

export type ProviderResult = ProviderSuccess | ProviderFailure;

export interface UsageProvider {
  readonly descriptor: ProviderDescriptor;
  scan(context: ProviderContext): Promise<ProviderResult>;
}
