/**
 * Copyright 2025-2026 NodeRef
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import type { PrismaClient } from '@prisma/client';
import crypto from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
    "id"                    TEXT PRIMARY KEY NOT NULL,
    "checksum"              TEXT NOT NULL,
    "finished_at"           DATETIME,
    "migration_name"        TEXT NOT NULL,
    "logs"                  TEXT,
    "rolled_back_at"        DATETIME,
    "started_at"            DATETIME NOT NULL DEFAULT current_timestamp,
    "applied_steps_count"   INTEGER UNSIGNED NOT NULL DEFAULT 0
);
`;

type MigrationFile = {
  checksum: string;
  filePath: string;
  name: string;
  sql: string;
};

type AppliedMigrationRow = {
  checksum: string;
};

type SqliteCreatedObject = {
  name: string;
  type: 'index' | 'table';
};

export type MigrationRunResult = {
  applied: string[];
  skipped: string[];
};

function resolveMigrationsDir(): string {
  const directCandidates = [
    path.resolve(__dirname, '../../prisma/migrations'),
    path.resolve(process.cwd(), 'apps/backend/prisma/migrations'),
    path.resolve(process.cwd(), 'resources/node-src/prisma/migrations'),
    path.resolve(process.cwd(), 'prisma/migrations'),
  ];

  for (const candidate of directCandidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  let cur = __dirname;
  for (let i = 0; i < 10; i++) {
    const candidate = path.join(cur, 'prisma', 'migrations');
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  throw new Error(`Could not locate prisma/migrations from ${__dirname}`);
}

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = i + 1 < sql.length ? sql[i + 1] : '';

    if (inLineComment) {
      current += ch;
      if (ch === '\n') {
        inLineComment = false;
      }
      continue;
    }

    if (inBlockComment) {
      current += ch;
      if (ch === '*' && next === '/') {
        current += next;
        i++;
        inBlockComment = false;
      }
      continue;
    }

    if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '-' && next === '-') {
        current += ch + next;
        i++;
        inLineComment = true;
        continue;
      }

      if (ch === '/' && next === '*') {
        current += ch + next;
        i++;
        inBlockComment = true;
        continue;
      }
    }

    if (ch === "'" && !inDouble && !inBacktick) {
      if (inSingle && next === "'") {
        current += ch + next;
        i++;
        continue;
      }
      inSingle = !inSingle;
      current += ch;
      continue;
    }

    if (ch === '"' && !inSingle && !inBacktick) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }

    if (ch === '`' && !inSingle && !inDouble) {
      inBacktick = !inBacktick;
      current += ch;
      continue;
    }

    if (ch === ';' && !inSingle && !inDouble && !inBacktick) {
      const statement = current.trim();
      if (statement) {
        statements.push(statement);
      }
      current = '';
      continue;
    }

    current += ch;
  }

  const tail = current.trim();
  if (tail) {
    statements.push(tail);
  }

  return statements;
}

function loadMigrationFiles(migrationsDir: string): MigrationFile[] {
  const migrationDirs = readdirSync(migrationsDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const migrations: MigrationFile[] = [];

  for (const migrationName of migrationDirs) {
    const migrationSqlPath = path.join(migrationsDir, migrationName, 'migration.sql');
    if (!existsSync(migrationSqlPath)) {
      continue;
    }

    const sql = readFileSync(migrationSqlPath, 'utf8').replace(/^\uFEFF/, '');
    const checksum = crypto.createHash('sha256').update(sql).digest('hex');

    migrations.push({
      checksum,
      filePath: migrationSqlPath,
      name: migrationName,
      sql,
    });
  }

  return migrations;
}

function stripLeadingSqlComments(statement: string): string {
  let remaining = statement.trimStart();

  while (remaining) {
    if (remaining.startsWith('--')) {
      const newlineIdx = remaining.indexOf('\n');
      remaining = newlineIdx === -1 ? '' : remaining.slice(newlineIdx + 1).trimStart();
      continue;
    }

    if (remaining.startsWith('/*')) {
      const endIdx = remaining.indexOf('*/');
      remaining = endIdx === -1 ? '' : remaining.slice(endIdx + 2).trimStart();
      continue;
    }

    break;
  }

  return remaining;
}

function parseCreatedSqliteObject(statement: string): SqliteCreatedObject | null {
  const normalizedStatement = stripLeadingSqlComments(statement);

  const tableMatch = normalizedStatement.match(
    /^CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+["`]?([^"`\s(]+)["`]?/i
  );
  if (tableMatch) {
    return { name: tableMatch[1], type: 'table' };
  }

  const indexMatch = normalizedStatement.match(
    /^CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF\s+NOT\s+EXISTS)?\s+["`]?([^"`\s(]+)["`]?\s+ON\b/i
  );
  if (indexMatch) {
    return { name: indexMatch[1], type: 'index' };
  }

  return null;
}

function isIgnorableSqliteExistsError(statement: string, error: unknown): boolean {
  const normalizedStatement = stripLeadingSqlComments(statement).toUpperCase();
  const isCreateTable = normalizedStatement.startsWith('CREATE TABLE');
  const isCreateIndex = normalizedStatement.startsWith('CREATE INDEX');
  const isCreateUniqueIndex = normalizedStatement.startsWith('CREATE UNIQUE INDEX');
  if (!isCreateTable && !isCreateIndex && !isCreateUniqueIndex) {
    return false;
  }

  const message = error instanceof Error ? error.message : String(error);
  return /\balready exists\b/i.test(message);
}

async function sqliteObjectExists(
  prisma: PrismaClient,
  object: SqliteCreatedObject
): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT "name" FROM "sqlite_master" WHERE "type" = ? AND "name" = ? LIMIT 1`,
    object.type,
    object.name
  );

  return rows.length > 0;
}

async function ensureMigrationsTable(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(MIGRATIONS_TABLE_SQL);
}

async function getAppliedMigration(
  prisma: PrismaClient,
  migrationName: string
): Promise<AppliedMigrationRow | null> {
  const rows = await prisma.$queryRawUnsafe<AppliedMigrationRow[]>(
    `SELECT "checksum" FROM "_prisma_migrations" WHERE "migration_name" = ? AND "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL LIMIT 1`,
    migrationName
  );

  return rows[0] ?? null;
}

function isPragmaForeignKeysOff(statement: string): boolean {
  const normalized = stripLeadingSqlComments(statement);
  return /^PRAGMA\s+foreign_keys\s*=\s*(?:OFF|0|FALSE|NO)\b/i.test(normalized);
}

function isPragmaForeignKeysOn(statement: string): boolean {
  const normalized = stripLeadingSqlComments(statement);
  return /^PRAGMA\s+foreign_keys\s*=\s*(?:ON|1|TRUE|YES)\b/i.test(normalized);
}

async function getForeignKeysEnabled(prisma: PrismaClient): Promise<boolean> {
  const rows =
    await prisma.$queryRawUnsafe<Array<{ foreign_keys: number | bigint }>>('PRAGMA foreign_keys');
  return Number(rows[0]?.foreign_keys ?? 0) !== 0;
}

async function executeMigrationSql(prisma: PrismaClient, sql: string): Promise<number> {
  const statements = splitSqlStatements(sql);
  if (!statements.length) return 0;

  // SQLite ignores `PRAGMA foreign_keys = OFF` inside a transaction (BEGIN...COMMIT).
  // Prisma's `-- RedefineTables` migrations emit `PRAGMA foreign_keys=OFF; ... DROP TABLE ...`
  // so child rows with ON DELETE CASCADE / SET NULL are not wiped when recreating a table.
  // Toggle foreign_keys OUTSIDE the transaction and verify it took effect before running DDL.
  const disablesForeignKeys = statements.some(isPragmaForeignKeysOff);
  const previousForeignKeysState = disablesForeignKeys ? await getForeignKeysEnabled(prisma) : null;

  let processedStatements = 0;

  if (disablesForeignKeys) {
    await prisma.$executeRawUnsafe('PRAGMA foreign_keys = OFF');
  }

  try {
    await prisma.$executeRawUnsafe('BEGIN');
    try {
      if (disablesForeignKeys && (await getForeignKeysEnabled(prisma))) {
        throw new Error(
          'Refusing to execute table-redefinition migration while SQLite PRAGMA foreign_keys is still ON'
        );
      }

      for (const statement of statements) {
        if (
          disablesForeignKeys &&
          (isPragmaForeignKeysOff(statement) || isPragmaForeignKeysOn(statement))
        ) {
          processedStatements++;
          continue;
        }

        const createdObject = parseCreatedSqliteObject(statement);
        if (createdObject && (await sqliteObjectExists(prisma, createdObject))) {
          processedStatements++;
          continue;
        }

        try {
          await prisma.$executeRawUnsafe(statement);
        } catch (error) {
          if (!isIgnorableSqliteExistsError(statement, error)) {
            throw error;
          }
        }
        processedStatements++;
      }
      await prisma.$executeRawUnsafe('COMMIT');
    } catch (error) {
      try {
        await prisma.$executeRawUnsafe('ROLLBACK');
      } catch {
        // Ignore rollback errors so the original migration error is preserved
      }
      throw error;
    }
  } finally {
    if (disablesForeignKeys) {
      await prisma.$executeRawUnsafe(
        `PRAGMA foreign_keys = ${previousForeignKeysState ? 'ON' : 'OFF'}`
      );
    }
  }

  return processedStatements;
}

export async function applyPendingPrismaMigrations(
  prisma: PrismaClient
): Promise<MigrationRunResult> {
  const migrationsDir = resolveMigrationsDir();
  const migrationFiles = loadMigrationFiles(migrationsDir);

  await ensureMigrationsTable(prisma);

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const migration of migrationFiles) {
    const alreadyApplied = await getAppliedMigration(prisma, migration.name);
    if (alreadyApplied) {
      if (alreadyApplied.checksum !== migration.checksum) {
        throw new Error(
          `Migration checksum mismatch for ${migration.name}. ` +
            `Applied checksum=${alreadyApplied.checksum}, file checksum=${migration.checksum}`
        );
      }
      skipped.push(migration.name);
      continue;
    }

    const id = crypto.randomUUID();
    await prisma.$executeRawUnsafe(
      `INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name", "started_at", "applied_steps_count") VALUES (?, ?, ?, ?, 0)`,
      id,
      migration.checksum,
      migration.name,
      new Date().toISOString()
    );

    try {
      const appliedSteps = await executeMigrationSql(prisma, migration.sql);
      await prisma.$executeRawUnsafe(
        `UPDATE "_prisma_migrations" SET "finished_at" = CURRENT_TIMESTAMP, "applied_steps_count" = ? WHERE "id" = ?`,
        appliedSteps,
        id
      );
      applied.push(migration.name);
    } catch (error) {
      const logs = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      await prisma.$executeRawUnsafe(
        `UPDATE "_prisma_migrations" SET "logs" = ?, "rolled_back_at" = CURRENT_TIMESTAMP WHERE "id" = ?`,
        logs.slice(0, 1000000),
        id
      );
      throw new Error(
        `Failed to apply migration "${migration.name}" (${migration.filePath}): ${logs}`
      );
    }
  }

  return { applied, skipped };
}
