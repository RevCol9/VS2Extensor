import { open } from 'node:fs/promises';
import { dirname } from 'node:path';

// Some Windows Node 22 builds report dev=0 from lstat but the actual volume
// serial from fstat. Verify that serial against the canonical parent directory.
export async function sameFileDevice(file: string, pathDev: bigint | number, handleDev: bigint | number) {
  if (pathDev === handleDev) return true;
  if (process.platform !== 'win32' || (pathDev !== 0 && pathDev !== 0n)) return false;
  const parent = await open(dirname(file), 'r');
  try {
    const info = await parent.stat({ bigint: true });
    return info.isDirectory() && info.dev === BigInt(handleDev);
  } finally {
    await parent.close();
  }
}
