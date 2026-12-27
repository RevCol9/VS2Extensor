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

export interface ProviderSource {
  agent: string;
  label: string;
  status: 'complete' | 'cached' | 'missing' | 'failed' | 'duplicate';
}

export interface ProviderSuccessPayload {
  ok: true;
  records: readonly UsageRecord[];
  sources?: readonly ProviderSource[];
  path?: string;
  warning?: string;
}

export interface ProviderFailurePayload {
  ok: false;
  error: string;
  code?: string;
  sources?: readonly ProviderSource[];
}

export type ProviderPayload = ProviderSuccessPayload | ProviderFailurePayload;

interface ProviderResultBase {
  providerId: string;
  label: string;
  startedAtMs: number;
  durationMs: number;
}

export interface ProviderSuccess extends ProviderResultBase, ProviderSuccessPayload {}

export interface ProviderFailure extends ProviderResultBase, ProviderFailurePayload {}

export type ProviderResult = ProviderSuccess | ProviderFailure;

export interface UsageProvider {
  readonly descriptor: ProviderDescriptor;
  scan(context: ProviderContext): Promise<ProviderPayload>;
}

export interface ProviderScanResult {
  ok: boolean;
  startedAtMs: number;
  durationMs: number;
  successCount: number;
  failureCount: number;
  results: ProviderResult[];
  records: UsageRecord[];
}
