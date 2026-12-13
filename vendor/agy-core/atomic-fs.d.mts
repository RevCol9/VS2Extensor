export function safeCacheDirectory(dataDir: string): boolean;
export function atomicWriteFile(
  filePath: string,
  content: string,
  options: { mode: number; dirMode: number }
): void;
