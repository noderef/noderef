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

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildBackendTarball } from './generate-updater-assets.mjs';

function makeFixture(schemaSource, generatedSchema = schemaSource) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noderef-updater-test-'));
  const nodeSrcDist = path.join(tmpDir, 'src', 'dist');
  const nodeSrcSkills = path.join(tmpDir, 'src', 'skills');
  const nodeSrcCli = path.join(tmpDir, 'src', 'cli');
  const prismaDir = path.join(tmpDir, 'prisma');
  const migrationsDir = path.join(prismaDir, 'migrations', '20261015120000_server_capabilities');
  const generatedClientDir = path.join(tmpDir, 'generated', '.prisma', 'client');
  const outDir = path.join(tmpDir, 'out');

  fs.mkdirSync(nodeSrcDist, { recursive: true });
  fs.mkdirSync(nodeSrcSkills, { recursive: true });
  fs.mkdirSync(nodeSrcCli, { recursive: true });
  fs.mkdirSync(migrationsDir, { recursive: true });
  fs.mkdirSync(generatedClientDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  fs.writeFileSync(path.join(nodeSrcDist, 'server.bundle.js'), '// v0.18.1 bundle\n');
  fs.writeFileSync(path.join(nodeSrcSkills, 'example.md'), '# skill\n');
  fs.writeFileSync(path.join(nodeSrcCli, 'noderef'), '#!/bin/sh\n');

  fs.writeFileSync(path.join(prismaDir, 'schema.prisma'), schemaSource);
  fs.writeFileSync(path.join(prismaDir, 'test.db'), 'local-test-db');
  fs.writeFileSync(path.join(prismaDir, 'dev.db-wal'), 'local-wal');
  fs.writeFileSync(
    path.join(migrationsDir, 'migration.sql'),
    'ALTER TABLE "server" ADD COLUMN "capabilities" TEXT;\n'
  );

  fs.writeFileSync(path.join(generatedClientDir, 'index.js'), '// updated runtimeDataModel\n');
  fs.writeFileSync(
    path.join(generatedClientDir, 'default.js'),
    "module.exports = require('./index');\n"
  );
  fs.writeFileSync(path.join(generatedClientDir, 'package.json'), '{"name":"prisma-client"}\n');
  fs.writeFileSync(path.join(generatedClientDir, 'schema.prisma'), generatedSchema);
  fs.writeFileSync(
    path.join(generatedClientDir, 'libquery_engine-darwin-arm64.dylib.node'),
    'native-mac-arm64'
  );
  fs.writeFileSync(
    path.join(generatedClientDir, 'query_engine-windows.dll.node'),
    'native-win-x64'
  );
  fs.writeFileSync(path.join(generatedClientDir, 'index.d.ts'), 'export type Server = {};\n');
  fs.writeFileSync(path.join(generatedClientDir, 'query_engine_bg.wasm'), 'wasm-bytes');

  return {
    tmpDir,
    outDir,
    paths: {
      nodeSrcDist,
      nodeSrcSkills,
      nodeSrcCli,
      prismaDir,
      generatedClientDir,
    },
  };
}

test('buildBackendTarball packages generated Prisma client files without native engines and preserves installed binaries on overlay', t => {
  const schema = `
model Server {
  id           Int     @id @default(autoincrement())
  isAdmin      Boolean @default(false)
  capabilities String?
}
`;
  const formattedGeneratedSchema = `
model Server {
  id Int @id @default(autoincrement())
  isAdmin Boolean @default(false)
  capabilities String? // formatted by prisma generate
}
`;
  const fixture = makeFixture(schema, formattedGeneratedSchema);
  t.after(() => fs.rmSync(fixture.tmpDir, { recursive: true, force: true }));

  const tarballPath = buildBackendTarball(fixture.outDir, '0.18.1', fixture.paths);
  const entries = execFileSync('tar', ['-tzf', tarballPath], { encoding: 'utf8' })
    .split('\n')
    .map(entry => entry.replace(/^\.\//, '').trim())
    .filter(Boolean);

  assert.ok(entries.includes('node-src/dist/server.bundle.js'));
  assert.ok(entries.includes('node-src/prisma/schema.prisma'));
  assert.ok(entries.includes('node-src/node_modules/.prisma/client/index.js'));
  assert.ok(entries.includes('node-src/node_modules/.prisma/client/default.js'));
  assert.ok(entries.includes('node-src/node_modules/.prisma/client/schema.prisma'));
  assert.ok(entries.includes('node-src/node_modules/@prisma/client/.prisma/client/index.js'));
  assert.ok(entries.includes('node-src/node_modules/@prisma/client/.prisma/client/default.js'));
  assert.ok(entries.includes('node-src/node_modules/@prisma/client/.prisma/client/schema.prisma'));
  assert.ok(entries.includes('resources/build-meta.json'));

  assert.equal(
    entries.some(entry => entry.endsWith('.node')),
    false,
    'Native Prisma query engines must not be packaged in the platform-independent tarball'
  );
  assert.equal(
    entries.some(entry => entry.endsWith('.d.ts') || entry.endsWith('.wasm')),
    false,
    'Type declarations and WASM engines should be excluded from updater tarball'
  );
  assert.equal(
    entries.some(entry => entry.endsWith('.db') || entry.endsWith('.db-wal')),
    false,
    'Local SQLite database files must not be packaged in updater tarball'
  );

  // Simulate an installed app directory from an older installer version and verify overlay behavior
  const installedResourcesDir = path.join(fixture.tmpDir, 'installed-app-resources');
  const installedStdClient = path.join(
    installedResourcesDir,
    'node-src',
    'node_modules',
    '.prisma',
    'client'
  );
  const installedPkgClient = path.join(
    installedResourcesDir,
    'node-src',
    'node_modules',
    '@prisma',
    'client',
    '.prisma',
    'client'
  );
  const installedRuntimeDir = path.join(
    installedResourcesDir,
    'node-src',
    'node_modules',
    '@prisma',
    'client',
    'runtime'
  );
  fs.mkdirSync(installedStdClient, { recursive: true });
  fs.mkdirSync(installedPkgClient, { recursive: true });
  fs.mkdirSync(installedRuntimeDir, { recursive: true });

  fs.writeFileSync(path.join(installedResourcesDir, 'node'), 'installed-node-binary');
  fs.writeFileSync(path.join(installedRuntimeDir, 'library.js'), 'installed-prisma-runtime');
  fs.writeFileSync(
    path.join(installedStdClient, 'libquery_engine-darwin-arm64.dylib.node'),
    'installed-native-engine'
  );
  fs.writeFileSync(path.join(installedStdClient, 'index.js'), '// stale v0.17.0 client\n');
  fs.writeFileSync(
    path.join(installedPkgClient, 'libquery_engine-darwin-arm64.dylib.node'),
    'installed-native-engine'
  );
  fs.writeFileSync(path.join(installedPkgClient, 'index.js'), '// stale v0.17.0 client\n');

  execFileSync('tar', ['-xzf', tarballPath, '-C', installedResourcesDir]);

  assert.equal(
    fs.readFileSync(path.join(installedStdClient, 'index.js'), 'utf8'),
    '// updated runtimeDataModel\n'
  );
  assert.equal(
    fs.readFileSync(path.join(installedPkgClient, 'index.js'), 'utf8'),
    '// updated runtimeDataModel\n'
  );
  assert.equal(
    fs.readFileSync(
      path.join(installedStdClient, 'libquery_engine-darwin-arm64.dylib.node'),
      'utf8'
    ),
    'installed-native-engine'
  );
  assert.equal(
    fs.readFileSync(
      path.join(installedPkgClient, 'libquery_engine-darwin-arm64.dylib.node'),
      'utf8'
    ),
    'installed-native-engine'
  );
  assert.equal(
    fs.readFileSync(path.join(installedResourcesDir, 'node'), 'utf8'),
    'installed-node-binary'
  );
  assert.equal(
    fs.readFileSync(path.join(installedRuntimeDir, 'library.js'), 'utf8'),
    'installed-prisma-runtime'
  );
});

test('buildBackendTarball fails when generated Prisma client schema is stale', t => {
  const sourceSchema = `
model Server {
  id           Int     @id @default(autoincrement())
  isAdmin      Boolean @default(false)
  capabilities String?
}
`;
  const staleGeneratedSchema = `
model Server {
  id      Int     @id @default(autoincrement())
  isAdmin Boolean @default(true)
}
`;
  const fixture = makeFixture(sourceSchema, staleGeneratedSchema);
  t.after(() => fs.rmSync(fixture.tmpDir, { recursive: true, force: true }));

  assert.throws(
    () => buildBackendTarball(fixture.outDir, '0.18.1', fixture.paths),
    /does not match/
  );
});

test('buildBackendTarball fails when generated Prisma client directory is missing', t => {
  const schema = 'model Server { id Int @id }';
  const fixture = makeFixture(schema);
  t.after(() => fs.rmSync(fixture.tmpDir, { recursive: true, force: true }));

  assert.throws(
    () =>
      buildBackendTarball(fixture.outDir, '0.18.1', {
        ...fixture.paths,
        generatedClientDir: path.join(fixture.tmpDir, 'does-not-exist'),
      }),
    /Generated Prisma client/
  );
});
