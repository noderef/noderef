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

import { PrismaClient } from '@prisma/client';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { applyPendingPrismaMigrations } from '../../src/lib/migrations';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function splitSqlStatements(sql: string): string[] {
  return sql
    .split(/;\s*\n/g)
    .map(statement => statement.trim())
    .filter(Boolean);
}

describe('applyPendingPrismaMigrations', () => {
  const cleanupPaths: string[] = [];

  afterEach(async () => {
    await Promise.all(
      cleanupPaths.splice(0).map(target => fs.rm(target, { recursive: true, force: true }))
    );
  });

  it('upgrades a legacy database that has schema tables but no _prisma_migrations rows', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'noderef-migrations-'));
    cleanupPaths.push(tempDir);

    const dbPath = path.join(tempDir, 'legacy.db');
    const prisma = new PrismaClient({
      datasources: {
        db: {
          url: `file:${dbPath}`,
        },
      },
      log: ['error'],
    });

    try {
      await prisma.$connect();

      const initMigrationPath = path.join(
        __dirname,
        '../../prisma/migrations/20251105220620_init/migration.sql'
      );
      const initSql = await fs.readFile(initMigrationPath, 'utf8');
      for (const statement of splitSqlStatements(initSql)) {
        await prisma.$executeRawUnsafe(statement);
      }

      const result = await applyPendingPrismaMigrations(prisma);

      expect(result.applied).toEqual([
        '20251105220620_init',
        '20260216213900_agent',
        '20260311161342_insight',
        '20260402093000_insight_date_range',
        '20261015120000_server_capabilities',
        '20261127134741_server_is_admin_default',
      ]);

      const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('agent_chat', 'agent_message', 'agent_operation_audit', 'agent_run', 'agent_run_event', 'agent_run_step', 'insight_graph', 'insight_snapshot') ORDER BY name`
      );
      expect(tables.map(row => row.name)).toEqual([
        'agent_chat',
        'agent_message',
        'agent_operation_audit',
        'agent_run',
        'agent_run_event',
        'agent_run_step',
        'insight_graph',
        'insight_snapshot',
      ]);

      const appliedMigrations = await prisma.$queryRawUnsafe<Array<{ migration_name: string }>>(
        `SELECT "migration_name" FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL ORDER BY "migration_name"`
      );
      expect(appliedMigrations.map(row => row.migration_name)).toEqual([
        '20251105220620_init',
        '20260216213900_agent',
        '20260311161342_insight',
        '20260402093000_insight_date_range',
        '20261015120000_server_capabilities',
        '20261127134741_server_is_admin_default',
      ]);
    } finally {
      await prisma.$disconnect();
    }
  });

  it('preserves child rows with ON DELETE CASCADE/SET NULL during table-redefinition migrations when PRAGMA foreign_keys = ON', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'noderef-migrations-fk-'));
    cleanupPaths.push(tempDir);

    const dbPath = path.join(tempDir, 'existing-user.db');
    const prisma = new PrismaClient({
      datasources: {
        db: {
          url: `file:${dbPath}`,
        },
      },
      log: ['error'],
    });

    try {
      await prisma.$connect();
      await prisma.$executeRawUnsafe('PRAGMA foreign_keys = ON');

      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
          "id" TEXT PRIMARY KEY NOT NULL,
          "checksum" TEXT NOT NULL,
          "finished_at" DATETIME,
          "migration_name" TEXT NOT NULL,
          "logs" TEXT,
          "rolled_back_at" DATETIME,
          "started_at" DATETIME NOT NULL DEFAULT current_timestamp,
          "applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0
        );
      `);

      // Simulate a v0.17.0 database that already applied all migrations before v0.18.0
      const preV18Migrations = [
        '20251105220620_init',
        '20260216213900_agent',
        '20260311161342_insight',
        '20260402093000_insight_date_range',
      ];
      for (const name of preV18Migrations) {
        const sqlPath = path.join(__dirname, '../../prisma/migrations', name, 'migration.sql');
        const sql = (await fs.readFile(sqlPath, 'utf8')).replace(/^\uFEFF/, '');
        const checksum = crypto.createHash('sha256').update(sql).digest('hex');
        for (const statement of splitSqlStatements(sql)) {
          await prisma.$executeRawUnsafe(statement);
        }
        await prisma.$executeRawUnsafe(
          `INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "applied_steps_count") VALUES (?, ?, CURRENT_TIMESTAMP, ?, 1)`,
          crypto.randomUUID(),
          checksum,
          name
        );
      }

      // Seed existing user, server, and child records referencing server(id)
      await prisma.$executeRawUnsafe(`INSERT INTO "user" ("id", "username") VALUES (1, 'admin')`);
      await prisma.$executeRawUnsafe(
        `INSERT INTO "server" ("id", "userId", "name", "baseUrl", "isAdmin") VALUES (10, 1, 'Prod', 'https://alfresco.example.com', 1)`
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "saved_search" ("id", "userId", "serverId", "name", "query") VALUES (1, 1, 10, 'My Search', 'TYPE:"cm:content"')`
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "node_history" ("id", "userId", "serverId", "nodeRef") VALUES (1, 1, 10, 'workspace://SpacesStore/abc')`
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "jsconsole_history" ("id", "userId", "serverId", "script") VALUES (1, 1, 10, 'print("hi")')`
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "agent_chat" ("id", "userId", "serverId", "title", "updatedAt") VALUES (1, 1, 10, 'Old Chat', CURRENT_TIMESTAMP)`
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "agent_message" ("id", "chatId", "userId", "role", "content") VALUES (1, 1, 1, 'user', 'Hello agent')`
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "insight_graph" ("id", "userId", "serverId", "title", "filterQuery", "dateField", "updatedAt") VALUES (1, 1, 10, 'Uploads', 'TYPE:"cm:content"', 'cm:created', CURRENT_TIMESTAMP)`
      );

      // Run pending v0.18.0 migrations (includes RedefineTables on "server")
      const result = await applyPendingPrismaMigrations(prisma);
      expect(result.applied).toEqual([
        '20261015120000_server_capabilities',
        '20261127134741_server_is_admin_default',
      ]);

      // All child records must survive intact without ON DELETE CASCADE / SET NULL firing
      expect(await prisma.server.findUnique({ where: { id: 10 } })).toMatchObject({
        id: 10,
        name: 'Prod',
        isAdmin: true,
      });
      expect(await prisma.agentChat.count()).toBe(1);
      expect(await prisma.agentMessage.count()).toBe(1);
      expect(await prisma.savedSearch.count()).toBe(1);
      expect(await prisma.nodeHistory.count()).toBe(1);
      expect(await prisma.insightGraph.count()).toBe(1);
      expect(await prisma.jsConsoleHistory.findUnique({ where: { id: 1 } })).toMatchObject({
        id: 1,
        serverId: 10,
      });

      // PRAGMA foreign_keys must be restored to ON and pass integrity check
      const fkRows =
        await prisma.$queryRawUnsafe<Array<{ foreign_keys: number | bigint }>>(
          'PRAGMA foreign_keys'
        );
      expect(Number(fkRows[0]?.foreign_keys)).toBe(1);
      const fkCheck = await prisma.$queryRawUnsafe<Array<unknown>>('PRAGMA foreign_key_check');
      expect(fkCheck).toEqual([]);
    } finally {
      await prisma.$disconnect();
    }
  });
});
