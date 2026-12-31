import type { DatabaseSync } from 'node:sqlite';
import type { StorageErrorCode } from './types';

interface Schema {
  tables: Record<string, string>;
  indexes: Record<string, string>;
}

export interface Migration {
  version: number;
  // Declare new objects and the full column order of changed tables. {} is data-only.
  schema: Partial<Schema>;
  up(database: DatabaseSync, projectId: string): void;
}

export type MigrationResult =
  | {
    ok: true;
    version: number;
    stateRevision: number;
    upgraded: boolean;
  }
  | { ok: false; code: StorageErrorCode; message: string; migrationPhase: MigrationPhase };

type MigrationPhase = 'declaration' | 'preflight' | 'backup' | 'apply' | 'verify' | 'commit';

export interface MigrationOptions {
  migrations?: readonly Migration[];
  backup?: (currentVersion: number) => void;
}

const v1Indexes = {
  one_live_membership: 'CREATE UNIQUE INDEX one_live_membership ON memberships(session_id) WHERE left_ms IS NULL',
  one_current_subject: "CREATE UNIQUE INDEX one_current_subject ON revisions(group_id, subject) WHERE status IN ('active', 'review')",
  revisions_summary: 'CREATE INDEX revisions_summary ON revisions(group_id, status, seq DESC)'
};

const v2Indexes = {
  restore_records_session: 'CREATE INDEX restore_records_session ON restore_records(session_id, epoch DESC, created_ms DESC)'
};

const approvalIndexes = {
  approvals_binding: 'CREATE INDEX approvals_binding ON approvals(binding_id, expires_ms)'
};

const timelineIndexes = {
  revisions_by_subject: 'CREATE INDEX revisions_by_subject ON revisions(group_id, subject, seq DESC)',
  receipts_by_revision: 'CREATE INDEX receipts_by_revision ON receipts(group_id, seq, received_ms DESC, member_id DESC)'
};

const revisionReferenceIndexes = {
  revisions_by_base: 'CREATE INDEX revisions_by_base ON revisions(group_id, base_seq)',
  claims_by_revision: 'CREATE INDEX claims_by_revision ON context_claims(group_id, seq)'
};

const claimsIndex = 'CREATE INDEX claims_plan ON context_claims(plan_id)';
const dependenciesIndex = 'CREATE INDEX dependencies_by_required ON revision_dependencies(group_id, required_seq)';
const pagedDependenciesIndex = 'CREATE INDEX dependencies_by_required ON revision_dependencies(group_id, required_seq, seq)';
const historySourceIndex = 'CREATE UNIQUE INDEX history_source ON history_links(source_key)';
const bindingColumns = 'session_id, id, environment_id, adapter_id, installation_id, native_session_id, native_agent_id';
const claimColumns = 'group_id, member_id, seq, binding_id, plan_id, owner, digest, lease_until_ms';

export const MIGRATIONS = Object.freeze<Migration[]>([
  {
    version: 1,
    schema: {
      tables: {
        meta: 'singleton, project_id, state_rev',
        groups: 'id, name',
        sessions: 'id, agent, name, role, rules, file_label, work_note, mode',
        memberships: 'group_id, id, session_id, joined_ms, left_ms',
        subscriptions: 'group_id, member_id, topic',
        revisions: 'group_id, seq, subject, base_seq, author_member, topic, title, body, critical, status, published_ms',
        receipts: 'group_id, member_id, seq, received_ms',
        commands: 'request_id, operation, input_hash, result_ref'
      },
      indexes: v1Indexes
    },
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
      for (const sql of Object.values(v1Indexes)) database.exec(sql);
      database.prepare(
        'INSERT INTO meta (singleton, project_id, state_rev) VALUES (1, ?, 0)'
      ).run(projectId);
    }
  },
  {
    version: 2,
    schema: {
      tables: {
        session_epochs: 'session_id, epoch, needs_restore, open_blockers_json, last_saved_ms',
        compaction_events: 'session_id, event_key, source, outcome, resulting_epoch, occurred_ms',
        restore_records: 'id, session_id, epoch, plan_digest, status, byte_length, omitted_count, created_ms, confirmed_ms'
      },
      indexes: v2Indexes
    },
    up(database) {
      database.exec(`
        CREATE TABLE session_epochs (
          session_id TEXT PRIMARY KEY REFERENCES sessions(id),
          epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
          needs_restore INTEGER NOT NULL DEFAULT 0 CHECK (needs_restore IN (0, 1)),
          open_blockers_json TEXT NOT NULL DEFAULT '[]',
          last_saved_ms INTEGER
        ) STRICT;

        CREATE TABLE compaction_events (
          session_id TEXT NOT NULL REFERENCES sessions(id),
          event_key TEXT NOT NULL,
          source TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'cancelled', 'unknown')),
          resulting_epoch INTEGER NOT NULL CHECK (resulting_epoch >= 0),
          occurred_ms INTEGER NOT NULL,
          PRIMARY KEY (session_id, event_key)
        ) STRICT;

        CREATE TABLE restore_records (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id),
          epoch INTEGER NOT NULL CHECK (epoch >= 0),
          plan_digest TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('generated', 'handed_off', 'confirmed')),
          byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
          omitted_count INTEGER NOT NULL DEFAULT 0 CHECK (omitted_count >= 0),
          created_ms INTEGER NOT NULL,
          confirmed_ms INTEGER
        ) STRICT;
      `);
      for (const sql of Object.values(v2Indexes)) database.exec(sql);
    }
  },
  {
    version: 3,
    schema: { tables: {
      commands: 'actor_id, request_id, operation, input_hash, result_ref',
      bindings: bindingColumns
    } },
    up(database) {
      database.exec(`
        ALTER TABLE commands RENAME TO commands_v2;
        CREATE TABLE commands (
          actor_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          operation TEXT NOT NULL,
          input_hash TEXT NOT NULL,
          result_ref TEXT NOT NULL,
          PRIMARY KEY (actor_id, request_id)
        ) STRICT;
        INSERT INTO commands SELECT 'manager', request_id, operation, input_hash, result_ref FROM commands_v2;
        DROP TABLE commands_v2;

        CREATE TABLE bindings (
          session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
          id TEXT NOT NULL UNIQUE,
          environment_id TEXT NOT NULL,
          adapter_id TEXT NOT NULL,
          installation_id TEXT NOT NULL,
          native_session_id TEXT NOT NULL,
          native_agent_id TEXT NOT NULL,
          UNIQUE (environment_id, adapter_id, installation_id, native_session_id, native_agent_id)
        ) STRICT;
      `);
    }
  },
  {
    version: 4,
    schema: {
      tables: { approvals: 'group_id, member_id, seq, binding_id, digest, expires_ms' },
      indexes: approvalIndexes
    },
    up(database) {
      database.exec(`
        CREATE TABLE approvals (
          group_id TEXT NOT NULL,
          member_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          binding_id TEXT NOT NULL REFERENCES bindings(id) ON DELETE CASCADE,
          digest TEXT NOT NULL CHECK (length(digest) = 64),
          expires_ms INTEGER NOT NULL CHECK (expires_ms > 0),
          PRIMARY KEY (group_id, seq, member_id),
          FOREIGN KEY (group_id, member_id) REFERENCES memberships(group_id, id) ON DELETE CASCADE,
          FOREIGN KEY (group_id, seq) REFERENCES revisions(group_id, seq) ON DELETE CASCADE
        ) STRICT;
      `);
      database.exec(approvalIndexes.approvals_binding);
    }
  },
  {
    version: 5,
    schema: {
      tables: { bindings: bindingColumns + ', pull_owner', context_claims: claimColumns },
      indexes: { claims_plan: claimsIndex }
    },
    up(database) {
      database.exec(`
        ALTER TABLE bindings ADD COLUMN pull_owner TEXT;
        CREATE TABLE context_claims (
          group_id TEXT NOT NULL,
          member_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          binding_id TEXT NOT NULL,
          plan_id TEXT NOT NULL,
          owner TEXT NOT NULL,
          digest TEXT NOT NULL CHECK (length(digest) = 64),
          lease_until_ms INTEGER CHECK (lease_until_ms > 0),
          PRIMARY KEY (group_id, member_id, seq),
          FOREIGN KEY (group_id, member_id) REFERENCES memberships(group_id, id) ON DELETE CASCADE,
          FOREIGN KEY (group_id, seq) REFERENCES revisions(group_id, seq) ON DELETE CASCADE
        ) STRICT;
      `);
      database.exec(claimsIndex);
    }
  },
  {
    version: 6,
    schema: { tables: {
      receipts: 'group_id, member_id, seq, received_ms, source',
      context_claims: claimColumns + ', outcome'
    } },
    up(database) {
      database.exec(`
        ALTER TABLE receipts ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'
          CHECK (source IN ('manual', 'agent'));
        ALTER TABLE context_claims ADD COLUMN outcome TEXT
          CHECK (outcome IS NULL OR (lease_until_ms IS NULL AND outcome IN ('handedOff', 'failed', 'unknown')));
      `);
    }
  },
  {
    version: 7,
    schema: { tables: { native_restores: 'binding_id, epoch, correlation_key, restore_id, owner' } },
    up(database) {
      database.exec(`
        CREATE TABLE native_restores (
          binding_id TEXT NOT NULL REFERENCES bindings(id) ON DELETE CASCADE,
          epoch INTEGER NOT NULL CHECK (epoch > 0),
          correlation_key TEXT NOT NULL,
          restore_id TEXT UNIQUE REFERENCES restore_records(id) ON DELETE CASCADE,
          owner TEXT,
          CHECK ((restore_id IS NULL) = (owner IS NULL)),
          PRIMARY KEY (binding_id, epoch)
        ) STRICT;
      `);
    }
  },
  {
    version: 8,
    schema: {
      tables: { revision_dependencies: 'group_id, seq, required_seq' },
      indexes: { dependencies_by_required: dependenciesIndex }
    },
    up(database) {
      database.exec(`
        CREATE TABLE revision_dependencies (
          group_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          required_seq INTEGER NOT NULL CHECK (required_seq > 0 AND required_seq < seq),
          PRIMARY KEY (group_id, seq, required_seq),
          FOREIGN KEY (group_id, seq) REFERENCES revisions(group_id, seq) ON DELETE CASCADE,
          FOREIGN KEY (group_id, required_seq) REFERENCES revisions(group_id, seq) ON DELETE CASCADE
        ) STRICT;
      `);
      database.exec(dependenciesIndex);
    }
  },
  {
    version: 9,
    schema: {
      tables: {
        revisions: 'group_id, seq, subject, base_seq, author_member, topic, title, body, critical, status, published_ms, withdrawn_ms'
      },
      indexes: timelineIndexes
    },
    up(database) {
      // Historical withdrawals have no recorded time.
      database.exec('ALTER TABLE revisions ADD COLUMN withdrawn_ms INTEGER');
      for (const sql of Object.values(timelineIndexes)) database.exec(sql);
    }
  },
  {
    version: 10,
    schema: { indexes: revisionReferenceIndexes },
    up(database) {
      // SQLite probes both child keys for every deleted revision.
      for (const sql of Object.values(revisionReferenceIndexes)) database.exec(sql);
    }
  },
  {
    version: 11,
    schema: {
      tables: {
        revisions: 'group_id, seq, subject, base_seq, author_member, topic, title, body, critical, status, published_ms, withdrawn_ms, cleared',
        revision_labels: 'group_id, seq, category, favorite',
        revision_tags: 'group_id, seq, position, tag'
      },
      indexes: { dependencies_by_required: pagedDependenciesIndex }
    },
    up(database) {
      // SQLite reads the byte length from the record header. No stored flag can drift from the content.
      database.exec('ALTER TABLE revisions ADD COLUMN cleared INTEGER AS (octet_length(body) = 0) VIRTUAL');
      // Keep the reverse lookup prefix and seek directly to the next dependent.
      database.exec('DROP INDEX dependencies_by_required');
      database.exec(pagedDependenciesIndex);
      database.exec(`
        CREATE TABLE revision_labels (
          group_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          category TEXT NOT NULL COLLATE NOCASE CHECK (length(category) <= 32),
          favorite INTEGER NOT NULL CHECK (favorite IN (0, 1)),
          PRIMARY KEY (group_id, seq),
          FOREIGN KEY (group_id, seq) REFERENCES revisions(group_id, seq) ON DELETE CASCADE
        ) STRICT;

        CREATE TABLE revision_tags (
          group_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 7),
          tag TEXT NOT NULL COLLATE NOCASE CHECK (length(tag) BETWEEN 1 AND 24),
          PRIMARY KEY (group_id, seq, position),
          UNIQUE (group_id, seq, tag),
          FOREIGN KEY (group_id, seq) REFERENCES revision_labels(group_id, seq) ON DELETE CASCADE
        ) STRICT;
      `);
    }
  },
  {
    version: 12,
    schema: {
      tables: { history_links: 'session_id, source_key' },
      indexes: { history_source: historySourceIndex }
    },
    up(database) {
      // A binding authorizes a different workflow. It never implies a history link.
      database.exec(`
        CREATE TABLE history_links (
          session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
          source_key TEXT NOT NULL CHECK (length(source_key) = 64)
        ) STRICT;
      `);
      database.exec(historySourceIndex);
    }
  },
  {
    version: 13,
    schema: {
      tables: {
        proposal_grants: 'binding_id, store_id, group_id, member_id, expires_ms',
        private_proposals: 'id, binding_id, group_id, member_id, base_seq, digest, payload, created_ms',
        proposal_events: 'binding_id, event_key, proposal_id'
      },
      indexes: {
        proposals_by_base: 'CREATE INDEX proposals_by_base ON private_proposals(group_id, base_seq)',
        proposal_events_by_proposal: 'CREATE INDEX proposal_events_by_proposal ON proposal_events(proposal_id)'
      }
    },
    up(database) {
      // A proposal never occupies a subject head. NULL payloads remember a dismissal
      // without keeping the text, until the binding or its membership is removed.
      database.exec(`
        CREATE TABLE proposal_grants (
          binding_id TEXT PRIMARY KEY REFERENCES bindings(id) ON DELETE CASCADE,
          store_id TEXT NOT NULL,
          group_id TEXT NOT NULL,
          member_id TEXT NOT NULL,
          expires_ms INTEGER NOT NULL CHECK (expires_ms > 0),
          FOREIGN KEY (group_id, member_id) REFERENCES memberships(group_id, id) ON DELETE CASCADE
        ) STRICT;
        CREATE TABLE private_proposals (
          id TEXT PRIMARY KEY,
          binding_id TEXT NOT NULL REFERENCES bindings(id) ON DELETE CASCADE,
          group_id TEXT NOT NULL,
          member_id TEXT NOT NULL,
          base_seq INTEGER NOT NULL,
          digest TEXT NOT NULL CHECK (length(digest) = 64),
          payload TEXT CHECK (payload IS NULL OR json_valid(payload)),
          created_ms INTEGER NOT NULL,
          UNIQUE (binding_id, base_seq, digest),
          FOREIGN KEY (group_id, member_id) REFERENCES memberships(group_id, id) ON DELETE CASCADE,
          FOREIGN KEY (group_id, base_seq) REFERENCES revisions(group_id, seq) ON DELETE CASCADE
        ) STRICT;
        CREATE INDEX proposals_by_base ON private_proposals(group_id, base_seq);
        CREATE TABLE proposal_events (
          binding_id TEXT NOT NULL REFERENCES bindings(id) ON DELETE CASCADE,
          event_key TEXT NOT NULL CHECK (length(event_key) = 64),
          proposal_id TEXT NOT NULL REFERENCES private_proposals(id) ON DELETE CASCADE,
          PRIMARY KEY (binding_id, event_key)
        ) STRICT;
        CREATE INDEX proposal_events_by_proposal ON proposal_events(proposal_id);
      `);
    }
  },
  {
    version: 14,
    schema: {
      tables: {
        private_proposals: 'id, binding_id, group_id, member_id, base_seq, digest, payload, created_ms, topic, plan_matched',
        proposal_events: 'binding_id, event_key, proposal_id, turn_key'
      },
      indexes: {
        new_proposals_by_digest: 'CREATE UNIQUE INDEX new_proposals_by_digest ON private_proposals(binding_id, digest) WHERE base_seq IS NULL'
      }
    },
    up(database) {
      // A new rule has no revision. Rebuild the parent and child together so
      // dropping the old foreign key cannot discard replay or dismissal records.
      database.exec(`
        CREATE TABLE proposals_v14 (
          id TEXT PRIMARY KEY,
          binding_id TEXT NOT NULL REFERENCES bindings(id) ON DELETE CASCADE,
          group_id TEXT NOT NULL,
          member_id TEXT NOT NULL,
          base_seq INTEGER,
          digest TEXT NOT NULL CHECK (length(digest) = 64),
          payload TEXT CHECK (payload IS NULL OR json_valid(payload)),
          created_ms INTEGER NOT NULL,
          topic TEXT NOT NULL,
          plan_matched INTEGER NOT NULL DEFAULT 0 CHECK (plan_matched IN (0, 1)),
          UNIQUE (binding_id, base_seq, digest),
          FOREIGN KEY (group_id, member_id) REFERENCES memberships(group_id, id) ON DELETE CASCADE,
          FOREIGN KEY (group_id, base_seq) REFERENCES revisions(group_id, seq) ON DELETE CASCADE
        ) STRICT;
        INSERT INTO proposals_v14
          SELECT p.*, r.topic, 0 FROM private_proposals p
          JOIN revisions r ON r.group_id = p.group_id AND r.seq = p.base_seq ORDER BY p.rowid;
        CREATE TABLE events_v14 (
          binding_id TEXT NOT NULL REFERENCES bindings(id) ON DELETE CASCADE,
          event_key TEXT NOT NULL CHECK (length(event_key) = 64),
          proposal_id TEXT NOT NULL REFERENCES proposals_v14(id) ON DELETE CASCADE,
          turn_key TEXT CHECK (turn_key IS NULL OR length(turn_key) = 64),
          PRIMARY KEY (binding_id, event_key)
        ) STRICT;
        INSERT INTO events_v14 SELECT binding_id, event_key, proposal_id, NULL FROM proposal_events;
        DROP TABLE proposal_events;
        DROP TABLE private_proposals;
        ALTER TABLE proposals_v14 RENAME TO private_proposals;
        ALTER TABLE events_v14 RENAME TO proposal_events;
        CREATE INDEX proposals_by_base ON private_proposals(group_id, base_seq);
        CREATE INDEX proposal_events_by_proposal ON proposal_events(proposal_id);
        CREATE UNIQUE INDEX new_proposals_by_digest ON private_proposals(binding_id, digest) WHERE base_seq IS NULL;
      `);
    }
  }
]);

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

function buildMigrationSchemas(migrations: readonly Migration[]): Schema[] {
  const schemas: Schema[] = [{ tables: {}, indexes: {} }];
  for (const { schema, version } of migrations) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema) ||
        Object.keys(schema).some(key => key !== 'tables' && key !== 'indexes')) {
      throw new SchemaError('SCHEMA_UNSUPPORTED', 'Invalid schema declaration at version ' + version);
    }
    for (const changes of Object.values(schema)) {
      if (!changes || typeof changes !== 'object' || Array.isArray(changes) ||
          Object.entries(changes).some(([name, value]) =>
            !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) || typeof value !== 'string' || !value.trim())) {
        throw new SchemaError('SCHEMA_UNSUPPORTED', 'Invalid schema entry at version ' + version);
      }
    }
    const prior = schemas[version - 1];
    schemas.push({
      tables: { ...prior.tables, ...schema.tables },
      indexes: { ...prior.indexes, ...schema.indexes }
    });
  }
  return schemas;
}

// Normal reopen reads the catalog and metadata only. SQLite owns implicit autoindexes.
function checkSchema(database: DatabaseSync, projectId: string, schema: Schema): number {
  const entries = database.prepare(
    "SELECT name, type, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'"
  ).all();
  // Triggers can share a name with a table or index. Never let a Map hide them.
  const catalog = new Map(entries.map(row => [row.name, row]));
  if (entries.length !== catalog.size) throw new SchemaError('SCHEMA_UNKNOWN', 'Duplicate object name.');
  const columns = database.prepare('SELECT name FROM pragma_table_xinfo(?) ORDER BY cid');
  for (const [table, names] of Object.entries(schema.tables)) {
    if (catalog.get(table)?.type !== 'table') throw new SchemaError('SCHEMA_UNKNOWN', 'Missing table: ' + table);
    const actual = columns.all(table).map(row => row.name);
    const expected = names.split(',').map(name => name.trim());
    if (actual.length !== expected.length || actual.some((name, i) => name !== expected[i])) {
      throw new SchemaError('SCHEMA_UNKNOWN', 'Invalid columns: ' + table);
    }
    catalog.delete(table);
  }
  for (const [index, expected] of Object.entries(schema.indexes)) {
    // Earlier v1 builds formatted the same CREATE INDEX statements across multiple lines.
    const sql = catalog.get(index)?.sql;
    if (catalog.get(index)?.type !== 'index' || typeof sql !== 'string' ||
        sql.replace(/\s+/g, ' ') !== expected.replace(/\s+/g, ' ')) {
      throw new SchemaError('SCHEMA_UNKNOWN', 'Missing or invalid index: ' + index);
    }
    catalog.delete(index);
  }
  if (catalog.size) throw new SchemaError('SCHEMA_UNKNOWN', 'Undeclared database object.');
  const meta = database.prepare('SELECT singleton, project_id, state_rev FROM meta LIMIT 2').all();
  const row = meta[0];
  if (meta.length !== 1 || row.singleton !== 1 || typeof row.state_rev !== 'number' ||
    !Number.isSafeInteger(row.state_rev) || row.state_rev < 0) {
    throw new SchemaError('SCHEMA_UNKNOWN', 'Invalid project metadata.');
  }
  if (row.project_id !== projectId) {
    throw new SchemaError('PROJECT_MISMATCH', 'Database belongs to another project.');
  }
  return row.state_rev;
}

class SchemaError extends Error {
  constructor(readonly code: StorageErrorCode, message: string) {
    super(message);
  }
}

function rowCounts(database: DatabaseSync, schema: Schema): number[] {
  return Object.keys(schema.tables).map(table =>
    Number(database.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get()?.count)
  );
}

export function runMigrations(
  database: DatabaseSync,
  projectId: string,
  options: MigrationOptions = {}
): MigrationResult {
  const migrations = options.migrations ?? MIGRATIONS;
  const target = migrations.length;
  if (!target || migrations.some((migration, i) => migration.version !== i + 1)) {
    return failure('SCHEMA_UNSUPPORTED', 'Database migration sequence has a gap.', 'declaration');
  }

  let started = false;
  let phase: MigrationPhase = 'declaration';
  try {
    const schemas = buildMigrationSchemas(migrations);
    phase = 'preflight';
    // The preflight version only selects the lock. Another opener may finish before we acquire it.
    database.exec(readUserVersion(database) < target ? 'BEGIN IMMEDIATE' : 'BEGIN');
    started = true;
    const version = readUserVersion(database);
    if (version < 0 || version > target) {
      throw new SchemaError('SCHEMA_UNSUPPORTED', 'Unsupported database version: ' + version);
    }
    if (version === 0 && hasUserTables(database)) {
      throw new SchemaError('SCHEMA_UNKNOWN', 'Existing database has no supported schema version.');
    }
    const stateRevision = version ? checkSchema(database, projectId, schemas[version]) : 0;
    if (version > 0 && version < target) {
      phase = 'backup';
      if (!options.backup && database.prepare('PRAGMA database_list').get()?.file) {
        throw new SchemaError('STORAGE_IO', 'Upgrading a file database requires a backup.');
      }
      options.backup?.(version);
    }
    for (const migration of migrations.slice(version)) {
      phase = 'apply';
      const prior = schemas[migration.version - 1];
      const before = rowCounts(database, prior);
      migration.up(database, projectId);
      phase = 'verify';
      const nextRevision = checkSchema(database, projectId, schemas[migration.version]);
      const after = rowCounts(database, prior);
      if (nextRevision !== stateRevision || before.some((count, i) => count !== after[i])) {
        throw new SchemaError('SCHEMA_UNKNOWN', 'Migration did not preserve project data.');
      }
      if (database.prepare('PRAGMA foreign_key_check').get() ||
        database.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') {
        throw new SchemaError('SCHEMA_UNKNOWN', 'Database integrity check failed.');
      }
      database.exec(`PRAGMA user_version = ${migration.version}`);
      if (readUserVersion(database) !== migration.version) {
        throw new SchemaError('SCHEMA_UNKNOWN', 'Schema version verification failed.');
      }
    }
    phase = 'commit';
    database.exec('COMMIT');
    return { ok: true, version: target, stateRevision, upgraded: version < target };
  } catch (error) {
    if (started) rollback(database);
    return failure(
      error instanceof SchemaError ? error.code : isBusy(error) ? 'STORAGE_BUSY' : 'STORAGE_IO',
      error instanceof Error ? error.message : String(error), phase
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
    WHERE name NOT GLOB 'sqlite_*'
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

function failure(code: StorageErrorCode, message: string, migrationPhase: MigrationPhase): MigrationResult {
  return { ok: false, code, message, migrationPhase };
}

function isBusy(error: unknown): boolean {
  return error instanceof Error && /busy|locked/i.test(error.message);
}
