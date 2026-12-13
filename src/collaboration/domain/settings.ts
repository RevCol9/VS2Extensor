import type { ReceiveMode, SettingSource } from './types';
export type { SettingSource } from './types';

export interface ReceiveModePreferences {
  global?: ReceiveMode;
  project?: ReceiveMode;
  group?: ReceiveMode;
  session?: ReceiveMode;
}

export interface EffectiveReceiveMode {
  mode: ReceiveMode;
  source: SettingSource | 'default';
}

export function resolveReceiveMode(
  preferences: ReceiveModePreferences
): EffectiveReceiveMode {
  for (const source of ['session', 'group', 'project', 'global'] as const) {
    const mode = preferences[source];
    if (mode) return { mode, source };
  }
  return { mode: 'confirm', source: 'default' };
}
