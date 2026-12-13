import { createHash } from 'node:crypto';
import {
  normalizeWorkspacePath,
  type WorkspacePlatform
} from '../../workspace/scope';

export interface ProjectIdentityInput {
  environmentId: string;
  rootPath: string;
  platform: WorkspacePlatform;
}

export type ProjectIdentityResult =
  | { ok: true; projectId: string }
  | { ok: false; code: 'MISSING_ENVIRONMENT' | 'INVALID_PROJECT_ROOT' };

export function resolveProjectIdentity(
  input: ProjectIdentityInput
): ProjectIdentityResult {
  const environmentId = input.environmentId.trim();
  if (!environmentId) return { ok: false, code: 'MISSING_ENVIRONMENT' };

  const rootPath = normalizeWorkspacePath(input.rootPath, input.platform);
  if (!rootPath) return { ok: false, code: 'INVALID_PROJECT_ROOT' };

  const projectId = createHash('sha256')
    .update(JSON.stringify(['extensor-project-v1', environmentId, rootPath]))
    .digest('hex');
  return { ok: true, projectId };
}
