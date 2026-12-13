import type { DatabaseSync } from 'node:sqlite';
import type { StorageErrorCode } from './types';

export interface Migration {
  version: number;
  up(database: DatabaseSync, projectId: string): void;
}

export type MigrationResult =
  | {
    ok: true;
    version: number;
    stateRevision: number;
    upgraded: boolean;
  }
  | { ok: false; code: StorageErrorCode; message: string };

export interface MigrationOptions {
  migrations?: readonly Migration[];
  backup?: (currentVersion: number) => void;
}

export const MIGRATIONS: readonly Migration[] = Object.freeze([{
  version: 1,
  up(database, projectId) {
    database.exec(`
      CREATE TABLE meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        project_id TEXT NOT NULL,
        state_rev INTEGER NOT NULL DEFAULT 0 CHECK (state_rev >= 0)
      ) STRICT;

      CREATE TABLE groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0)
      ) STRICT;

      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        rules TEXT NOT NULL DEFAULT '',
        file_label TEXT,
        work_note TEXT NOT NULL DEFAULT '',
        mode TEXT NOT NULL DEFAULT 'confirm'
          CHECK (mode IN ('confirm', 'auto', 'paused'))
      ) STRICT;

      CREATE TABLE memberships (
        group_id TEXT NOT NULL REFERENCES groups(id),
        id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        joined_ms INTEGER NOT NULL,
        left_ms INTEGER CHECK (left_ms >= joined_ms),
        PRIMARY KEY (group_id, id)
      ) STRICT;

      CREATE UNIQUE INDEX one_live_membership
        ON memberships(session_id) WHERE left_ms IS NULL;

      CREATE TABLE subscriptions (
        group_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        topic TEXT NOT NULL,
        PRIMARY KEY (group_id, member_id, topic),
        FOREIGN KEY (group_id, member_id) REFERENCES memberships(group_id, id)
      ) STRICT;

      CREATE TABLE revisions (
        group_id TEXT NOT NULL REFERENCES groups(id),
        seq INTEGER NOT NULL CHECK (seq > 0),
        subject TEXT NOT NULL,
        base_seq INTEGER CHECK (base_seq > 0 AND base_seq < seq),
        author_member TEXT,
        topic TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        critical INTEGER NOT NULL CHECK (critical IN (0, 1)),
        status TEXT NOT NULL CHECK (status IN ('active', 'review', 'replaced', 'withdrawn')),
        published_ms INTEGER NOT NULL,
        PRIMARY KEY (group_id, seq),
        FOREIGN KEY (group_id, base_seq) REFERENCES revisions(group_id, seq),
        FOREIGN KEY (group_id, author_member) REFERENCES memberships(group_id, id)
      ) STRICT;

      CREATE UNIQUE INDEX one_current_subject
        ON revisions(group_id, subject) WHERE status IN ('active', 'review');

      CREATE INDEX revisions_summary
        ON revisions(group_id, status, seq DESC);

      CREATE TABLE receipts (
        group_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        received_ms INTEGER NOT NULL,
        PRIMARY KEY (group_id, member_id, seq),
        FOREIGN KEY (group_id, member_id) REFERENCES memberships(group_id, id),
        FOREIGN KEY (group_id, seq) REFERENCES revisions(group_id, seq)
      ) STRICT;

      CREATE TABLE commands (
        request_id TEXT PRIMARY KEY,
        operation TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        result_ref TEXT NOT NULL
      ) STRICT;
    `);
    database.prepare(
      'INSERT INTO meta (singleton, project_id, state_rev) VALUES (1, ?, 0)'
    ).run(projectId);
  }
}]);

export function runMigrations(
  database: DatabaseSync,
  projectId: string,
  options: MigrationOptions = {}
): MigrationResult {
  const migrations = options.migrations ?? MIGRATIONS;
  const version = readUserVersion(database);
  const targetVersion = migrations.reduce(
    (maximum, migration) => Math.max(maximum, migration.version),
    0
  );
  if (version > targetVersion) {
    return failure('SCHEMA_UNSUPPORTED', `Database version ${version} is newer than supported.`);
  }
  if (version === 0 && hasUserTables(database)) {
    return failure('SCHEMA_UNKNOWN', 'Database has tables but no supported schema version.');
  }

  let currentVersion = version;
  try {
    for (const migration of [...migrations].sort((left, right) =>
      left.version - right.version
    )) {
      if (migration.version <= currentVersion) continue;
      if (migration.version !== currentVersion + 1) {
        return failure('SCHEMA_UNSUPPORTED', 'Database migration sequence has a gap.');
      }
      if (currentVersion > 0) options.backup?.(currentVersion);

      database.exec('BEGIN IMMEDIATE');
      try {
        migration.up(database, projectId);
        database.exec(`PRAGMA user_version = ${migration.version}`);
        database.exec('COMMIT');
        currentVersion = migration.version;
      } catch (error) {
        rollback(database);
        throw error;
      }
    }

    const project = database.prepare(
      'SELECT project_id, state_rev FROM meta WHERE singleton = 1'
    ).get() as { project_id?: unknown; state_rev?: unknown } | undefined;
    if (
      !project ||
      project.project_id !== projectId ||
      !Number.isSafeInteger(project.state_rev)
    ) {
      return failure('PROJECT_MISMATCH', 'Database belongs to another project.');
    }

    const foreignKeyIssues = database.prepare('PRAGMA foreign_key_check').all();
    if (foreignKeyIssues.length > 0) {
      return failure('SCHEMA_UNKNOWN', 'Database contains foreign key violations.');
    }
    const quickCheck = database.prepare('PRAGMA quick_check').get() as
      { quick_check?: unknown } | undefined;
    if (quickCheck?.quick_check !== 'ok') {
      return failure('SCHEMA_UNKNOWN', 'Database integrity check failed.');
    }

    return {
      ok: true,
      version: currentVersion,
      stateRevision: project.state_rev as number,
      upgraded: currentVersion > version
    };
  } catch (error) {
    return failure(
      isBusy(error) ? 'STORAGE_BUSY' : 'STORAGE_IO',
      error instanceof Error ? error.message : String(error)
    );
  }
}

export function readUserVersion(database: DatabaseSync): number {
  const row = database.prepare('PRAGMA user_version').get() as
    { user_version?: unknown } | undefined;
  return Number.isSafeInteger(row?.user_version) ? row?.user_version as number : 0;
}

function hasUserTables(database: DatabaseSync): boolean {
  return database.prepare(`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    LIMIT 1
  `).all().length > 0;
}

function rollback(database: DatabaseSync): void {
  try {
    database.exec('ROLLBACK');
  } catch {
    // Preserve the original migration error.
  }
}

function failure(code: StorageErrorCode, message: string): MigrationResult {
  return { ok: false, code, message };
}

function isBusy(error: unknown): boolean {
  return error instanceof Error && /busy|locked/i.test(error.message);
}
