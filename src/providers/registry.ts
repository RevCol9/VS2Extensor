import type { UsageRecord } from '../model/usage';
import type {
  ProviderContext,
  ProviderResult,
  ProviderScanResult,
  UsageProvider
} from './types';

export class ProviderRegistry {
  private readonly providers = new Map<string, UsageProvider>();

  register(provider: UsageProvider): void {
    const id = provider.descriptor.id.trim();
    if (!id) throw new Error('Provider id is required.');
    if (this.providers.has(id)) {
      throw new Error(`Provider "${id}" is already registered.`);
    }
    this.providers.set(id, provider);
  }

  unregister(providerId: string): boolean {
    return this.providers.delete(providerId.trim());
  }

  list(): readonly UsageProvider[] {
    return [...this.providers.values()];
  }

  async scan(context: ProviderContext): Promise<ProviderScanResult> {
    const scanStartedAt = Date.now();
    const results: ProviderResult[] = [];
    const records: UsageRecord[] = [];

    for (const provider of this.providers.values()) {
      const startedAtMs = Date.now();
      try {
        const payload = await provider.scan(context);
        const durationMs = Date.now() - startedAtMs;

        if (payload.ok) {
          for (const record of payload.records) records.push(record);
          results.push({
            ok: true,
            providerId: provider.descriptor.id,
            label: provider.descriptor.label,
            startedAtMs,
            durationMs,
            records: payload.records,
            ...(payload.path ? { path: payload.path } : {}),
            ...(payload.warning ? { warning: payload.warning } : {})
          });
        } else {
          results.push({
            ok: false,
            providerId: provider.descriptor.id,
            label: provider.descriptor.label,
            startedAtMs,
            durationMs,
            error: payload.error || 'Provider scan failed.',
            ...(payload.code ? { code: payload.code } : {})
          });
        }
      } catch (error) {
        results.push({
          ok: false,
          providerId: provider.descriptor.id,
          label: provider.descriptor.label,
          startedAtMs,
          durationMs: Date.now() - startedAtMs,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }

    const failureCount = results.filter(result => !result.ok).length;
    return {
      ok: failureCount === 0,
      startedAtMs: scanStartedAt,
      durationMs: Date.now() - scanStartedAt,
      successCount: results.length - failureCount,
      failureCount,
      results,
      records
    };
  }
}
