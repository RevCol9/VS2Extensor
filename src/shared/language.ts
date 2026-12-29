export type DisplayLanguage = 'zh-CN' | 'en';

export function displayLanguage(preference: unknown, hostLanguage?: string): DisplayLanguage {
  if (preference === 'en' || (preference === 'auto' && /^en(?:-|$)/i.test(hostLanguage ?? ''))) return 'en';
  return 'zh-CN';
}
