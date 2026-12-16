import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import test from 'node:test';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const Database = require('better-sqlite3');
const dbModule = new URL('../server/lib/db.js', import.meta.url).href;

test('production database startup backs up and migrates existing owner data once', () => {
  const directory = mkdtempSync(join(tmpdir(), 'xyzw-owner-db-startup-'));
  const file = join(directory, 'owner-test.db');
  const legacy = new Database(file);
  try {
    legacy.pragma('journal_mode = WAL');
    legacy.pragma('wal_autocheckpoint = 0');
    legacy.exec(`
      CREATE TABLE kv (key TEXT PRIMARY KEY, user_id TEXT NOT NULL, value TEXT);
      CREATE TABLE bin_data (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, data BLOB);
      INSERT INTO kv VALUES ('batchSettings', 'owner-a', '{"columns":2}');
      INSERT INTO bin_data VALUES ('fixture', 'owner-a', X'0102');
    `);
    const runStartup = source => {
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', source, dbModule], {
        env: { ...process.env, XYZW_DB_PATH: file }, encoding: 'utf8', timeout: 15000,
      });
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
    };

    runStartup(`
      import assert from 'node:assert/strict';
      const { db } = await import(process.argv[1]);
      assert.deepEqual(db.getKV('batchSettings', 'owner-a'), { columns: 2 });
      assert.deepEqual([...db.getBinData('fixture', 'owner-a')], [1, 2]);
      assert.equal(db.setKV('batchSettings', { columns: 3 }, 'owner-b', { ifAbsent: true }), true);
      assert.equal(db.setKV('batchSettings', { columns: 4 }, 'owner-b', { ifAbsent: true }), false);
      db.storeBinData('fixture', Buffer.from([3]), 'owner-b');
    `);

    const backups = () => readdirSync(directory).filter(name => name.startsWith('owner-test.db.pre-owner-storage-'));
    assert.equal(backups().length, 1);
    const backup = new Database(join(directory, backups()[0]), { readonly: true });
    try {
      assert.deepEqual(backup.prepare('SELECT value FROM kv WHERE user_id = ?').get('owner-a'), { value: '{"columns":2}' });
      assert.deepEqual([...backup.prepare('SELECT data FROM bin_data WHERE user_id = ?').get('owner-a').data], [1, 2]);
      assert.equal(backup.pragma('table_info(kv)').filter(column => column.pk).length, 1);
      assert.equal(backup.pragma('integrity_check', { simple: true }), 'ok');
    } finally {
      backup.close();
    }

    runStartup(`
      import assert from 'node:assert/strict';
      const { db } = await import(process.argv[1]);
      assert.deepEqual(db.getKV('batchSettings', 'owner-a'), { columns: 2 });
      assert.deepEqual(db.getKV('batchSettings', 'owner-b'), { columns: 3 });
      assert.deepEqual([...db.getBinData('fixture', 'owner-a')], [1, 2]);
      assert.deepEqual([...db.getBinData('fixture', 'owner-b')], [3]);
    `);
    assert.equal(backups().length, 1);
  } finally {
    legacy.close();
    for (const name of readdirSync(directory)) unlinkSync(join(directory, name));
    rmdirSync(directory);
  }
});
