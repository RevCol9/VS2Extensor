import { lstat, opendir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  candidateLimit, canonical, readRollout, rolloutPath, rolloutScope, threadId, type DiscoveryChallenge, type Rollout
} from './codex-file';

const segments = [/^\d{4}$/, /^(0[1-9]|1[0-2])$/, /^(0[1-9]|[12]\d|3[01])$/];

// Called only by the one-shot pairing worker. Leave time for metadata checks and the pipe reply.
export async function findRollouts(request: DiscoveryChallenge) {
  const start = performance.now();
  const scope = await rolloutScope(request);
  if (!scope) return;
  const { directory } = scope;
  const seen = new Set<string>();
  const files = new Map<string, { file: string; modifiedMs: number }>();
  let incomplete = false;
  let directories = 128;
  let entries = 4096;
  const exhausted = () => !entries || performance.now() - start >= 2000;

  async function visit(dir: string, depth: number) {
    directories--;
    if (!(await lstat(dir)).isDirectory() || canonical(await realpath(dir)) !== dir) throw Error();
    const children: string[] = [];
    for await (const entry of await opendir(dir)) {
      if (exhausted()) {
        incomplete = true;
        return;
      }
      entries--;
      if (depth < segments.length) {
        if (entry.isDirectory() && segments[depth].test(entry.name)) children.push(entry.name);
        continue;
      }
      if (!entry.isFile()) continue;
      const file = join(dir, entry.name);
      const id = threadId(entry.name);
      if (!id || rolloutPath(directory, entry.name) !== file) continue;
      // A second filename is ambiguous even if its header belongs to a different project.
      if (seen.has(id)) {
        files.delete(id);
        continue;
      }
      seen.add(id);
      try {
        const info = await lstat(file);
        if (info.isFile() && info.nlink === 1) files.set(id, { file, modifiedMs: info.mtimeMs });
      } catch {
        incomplete = true;
      }
    }
    for (const name of children.sort().reverse()) {
      if (!directories || exhausted()) {
        incomplete = true;
        return;
      }
      try {
        await visit(join(dir, name), depth + 1);
      } catch {
        incomplete = true;
      }
    }
  }

  await visit(join(directory, 'sessions'), 0);
  const recent = [...files.values()].sort((a, b) => b.modifiedMs - a.modifiedMs || b.file.localeCompare(a.file));
  const candidates: Rollout[] = [];
  for (const [index, { file }] of recent.entries()) {
    if (index >= 256 || performance.now() - start >= 4000) {
      incomplete = true;
      break;
    }
    try {
      const rollout = await readRollout(scope, file);
      if (!rollout) continue;
      if (candidates.length === candidateLimit) {
        incomplete = true;
        break;
      }
      candidates.push(rollout);
    } catch (error) {
      if (!(error instanceof SyntaxError)) incomplete = true;
    }
  }
  candidates.sort((a, b) => b.modifiedMs - a.modifiedMs);
  return { candidates, incomplete };
}
