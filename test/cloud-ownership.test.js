import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { existsSync, mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { getRun } from '../server/lib/executionHistory.js';
import { ForceOnlineService } from '../server/lib/forceOnlineService.js';
import { GameManager } from '../server/lib/gameManager.js';
import { SaltFieldService } from '../server/lib/legionWar/saltFieldService.js';
import { initializeOwnerStorage } from '../server/lib/ownerStorage.js';
import { createScheduledRunQueue } from '../server/lib/scheduledRunQueue.js';
import { executeScheduledTask } from '../server/lib/taskExecutor.js';
import { XyzwWebSocketClient } from '../server/lib/xyzwWebSocket.js';
import { forceOnlineRoutes } from '../server/routes/forceOnline.js';
import { saltFieldRoutes } from '../server/routes/saltField.js';
import { settingsRoutes } from '../server/routes/settings.js';
import { statusRoutes } from '../server/routes/status.js';
import { taskRoutes } from '../server/routes/task.js';
import { tokenRoutes } from '../server/routes/token.js';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const Database = require('better-sqlite3');
process.env.XYZW_DB_PATH = ':memory:';
const { db } = await import('../server/lib/db.js');

function request(router, userId, method, url, { body, binary, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = Object.assign(Readable.from(binary ? [binary] : []), { userId, method, url, headers, body });
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      set() { return this; },
      json(payload) { resolve({ status: this.statusCode, payload }); },
      send(payload) { this.json(payload); },
    };
    router.handle(req, res, error => {
      if (error?.status) resolve({ status: error.status });
      else if (error) reject(error);
      else resolve({ status: 404 });
    });
  });
}

test('owner storage backs up the legacy rows before migrating and preserves their values', () => {
  const directory = mkdtempSync(join(tmpdir(), 'xyzw-owner-storage-'));
  const file = join(directory, 'backup.db');
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec(`
      CREATE TABLE kv (key TEXT PRIMARY KEY, user_id TEXT NOT NULL, value TEXT);
      INSERT INTO kv VALUES ('batchSettings', 'owner-a', '{"columns":2}');
      CREATE TABLE bin_data (id TEXT PRIMARY KEY, data BLOB);
      INSERT INTO bin_data VALUES ('fixture', X'0102');
    `);
    let backups = 0;
    const backup = () => {
      backups++;
      assert.deepEqual(sqlite.pragma('table_info(kv)').filter(column => column.pk).map(column => column.name), ['key']);
      sqlite.prepare('VACUUM INTO ?').run(file);
    };
    initializeOwnerStorage(sqlite, backup);
    initializeOwnerStorage(sqlite, backup);
    assert.equal(backups, 1);
    const copy = new Database(file, { readonly: true });
    try {
      assert.deepEqual(copy.prepare('SELECT * FROM kv').get(), sqlite.prepare('SELECT * FROM kv').get());
      assert.deepEqual(copy.prepare('SELECT data FROM bin_data').get(), sqlite.prepare('SELECT data FROM bin_data').get());
      assert.equal(sqlite.prepare('SELECT user_id FROM bin_data').get().user_id, '');
    } finally {
      copy.close();
    }
    sqlite.prepare('INSERT INTO kv VALUES (?, ?, ?)').run('batchSettings', 'owner-b', '{"columns":4}');
    sqlite.prepare('INSERT INTO bin_data VALUES (?, ?, ?)').run('fixture', 'owner-b', Buffer.from([3]));
    assert.equal(sqlite.prepare('SELECT count(*) AS count FROM kv').get().count, 2);
    assert.equal(sqlite.prepare('SELECT count(*) AS count FROM bin_data').get().count, 2);
  } finally {
    sqlite.close();
    if (existsSync(file)) unlinkSync(file);
    rmdirSync(directory);
  }
});

test('backup failure leaves the original store untouched', () => {
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT); INSERT INTO kv VALUES ('settings', 'original')");
    assert.throws(() => initializeOwnerStorage(sqlite, () => { throw new Error('backup unavailable'); }), /backup unavailable/);
    assert.deepEqual(sqlite.prepare('SELECT * FROM kv').get(), { key: 'settings', value: 'original' });
    assert.deepEqual(sqlite.pragma('table_info(kv)').map(column => column.name), ['key', 'value']);
  } finally {
    sqlite.close();
  }
});

test('repeat import refreshes the same owner, leaves foreign data untouched and reports BIN separately', async () => {
  const router = tokenRoutes(db, {});
  const account = { id: 'sync-account', name: 'Fixture', token: 'placeholder-one', importMethod: 'bin', remark: 'retained' };
  const first = await request(router, 'owner-a', 'POST', '/import', { body: { tokens: [account] } });
  assert.deepEqual(first.payload, { imported: 1, created: 1, updated: 0, failed: 0, results: [{ id: account.id, status: 'created' }] });
  const second = await request(router, 'owner-a', 'POST', '/import', { body: { tokens: [{ id: account.id, name: account.name, token: 'placeholder-two' }] } });
  assert.equal(second.payload.updated, 1);
  assert.equal(second.payload.imported, 1);
  assert.equal(db.getToken(account.id, 'owner-a').token, 'placeholder-two');
  assert.equal(db.getToken(account.id, 'owner-a').remark, 'retained');
  const conflict = await request(router, 'owner-b', 'POST', '/import', { body: { tokens: [account] } });
  assert.equal(conflict.payload.failed, 1);
  assert.equal(db.getToken(account.id, 'owner-b'), null);
  assert.equal(db.getToken(account.id, 'owner-a').token, 'placeholder-two');
  const binary = Buffer.from([1, 2]);
  const upload = { binary, headers: { 'content-type': 'application/octet-stream', 'content-length': String(binary.length) } };
  assert.equal((await request(router, 'owner-a', 'POST', `/${account.id}/bin`, upload)).status, 200);
  assert.equal((await request(router, 'owner-b', 'POST', `/${account.id}/bin`, upload)).status, 404);
  assert.equal((await request(router, 'owner-b', 'GET', `/${account.id}/bin`)).status, 404);
  assert.equal((await request(router, 'owner-a', 'POST', `/${account.id}/bin`, { ...upload, headers: { ...upload.headers, 'content-length': String(11 * 1024 * 1024) } })).status, 413);
  assert.deepEqual(db.getBinData(account.id, 'owner-a'), binary);
});

test('cloud shop settings merge only validated lists and stay isolated by owner', async () => {
  const router = settingsRoutes(db);
  const write = (value) => request(router, 'shop-owner', 'PUT', '/cloud-batch', { body: { value } });
  db.setKV('batchSettings', { commandDelay: 700, dreamPurchaseList: ['1-5'] }, 'shop-owner');
  const saved = await write({
    activityShopPurchaseList: [0, 4, 4],
    warguessStorePurchaseList: [],
    blackMarketPurchaseList: [{ itemId: 1012, discount: 7 }],
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.payload.value, {
    dreamPurchaseList: ['1-5'],
    activityShopPurchaseList: [0, 4],
    warguessStorePurchaseList: [],
    blackMarketPurchaseList: [{ itemId: 1012, discount: 7, note: '黄金鱼竿' }],
  });
  assert.equal(db.getKV('batchSettings', 'shop-owner').commandDelay, 700);
  assert.equal((await write({ dreamPurchaseList: ['9-1'], activityShopPurchaseList: [] })).status, 400);
  assert.equal((await write({ commandDelay: 900 })).status, 400);
  assert.deepEqual((await request(router, 'shop-owner', 'GET', '/cloud-batch')).payload, saved.payload);
  assert.deepEqual((await request(router, 'other-shop-owner', 'GET', '/cloud-batch')).payload.value, {});
});

test('settings stay isolated by owner, and seed only when absent', async () => {
  const router = settingsRoutes(db);
  const save = (userId, key, value, ifAbsent = false) => request(router, userId, 'PUT', `/${key}`, { body: { value, ifAbsent } });
  const read = (userId, key) => request(router, userId, 'GET', `/${key}`);
  await save('owner-a', 'batchSettings', { columns: 2 });
  assert.equal((await save('owner-b', 'batchSettings', { columns: 3 }, true)).payload.created, true);
  assert.equal((await save('owner-a', 'batchSettings', { columns: 4 }, true)).payload.created, false);
  assert.deepEqual((await read('owner-a', 'batchSettings')).payload.value, { columns: 2 });
  assert.deepEqual((await read('owner-b', 'batchSettings')).payload.value, { columns: 3 });
  db.setKV('cloud-run:fixture:run', { state: 'finished' }, 'owner-a');
  assert.equal((await save('owner-a', 'cloud-run:fixture:run', { state: 'changed' })).status, 404);
  assert.equal((await request(router, 'owner-a', 'PUT', '/batch/save', { body: { items: { batchSettings: { columns: 9 }, 'cloud-runs:fixture': [] } } })).status, 404);
  assert.deepEqual(db.getKV('cloud-run:fixture:run', 'owner-a'), { state: 'finished' });
  assert.deepEqual((await read('owner-a', 'batchSettings')).payload.value, { columns: 2 });
});

test('account handlers reject foreign IDs before any side effect, including mixed batches', async () => {
  db.addToken({ id: 'only-a', name: 'A', token: 'fixture-a' }, 'owner-a');
  db.addToken({ id: 'only-b', name: 'B', token: 'fixture-b' }, 'owner-b');
  const effects = [];
  const gameManager = {
    db,
    getGameData: (id, owner) => id === 'only-a' && owner === 'owner-a' ? { roleInfo: { name: 'owner-a fixture' } } : null,
    connect(id) { effects.push(['connect', id]); },
    disconnect(id) { effects.push(['disconnect', id]); },
    sendMessageWithPromise(id) { effects.push(['send', id]); return {}; },
    getConnectionStatus() { return 'connected'; },
  };
  const token = tokenRoutes(db, gameManager);
  const status = statusRoutes(gameManager);
  const task = taskRoutes(gameManager);
  for (const [method, url] of [['DELETE', '/only-a'], ['POST', '/only-a/disconnect'], ['POST', '/only-a/connect'], ['POST', '/only-a/send']]) {
    assert.equal((await request(token, 'owner-b', method, url, { body: { cmd: 'fixture' } })).status, 404);
  }
  assert.equal((await request(status, 'owner-b', 'GET', '/only-a/roleinfo')).status, 404);
  assert.equal((await request(task, 'owner-b', 'POST', '/daily/only-a', { body: {} })).status, 404);
  assert.equal((await request(task, 'owner-b', 'POST', '/batch-send', { body: { tokenIds: ['only-b', 'only-a'], cmd: 'fixture' } })).status, 404);
  assert.deepEqual(effects, []);
  assert.equal((await request(status, 'owner-a', 'GET', '/only-a/roleinfo')).status, 200);
  assert.equal((await request(task, 'owner-b', 'POST', '/batch-send', { body: { tokenIds: ['only-b'], cmd: 'fixture' } })).status, 200);
  assert.deepEqual(effects, [['send', 'only-b']]);
});

test('salt-field and force-online ignore stale foreign settings and expose only owner statuses', async () => {
  db.addToken({ id: 'service-a', name: 'Service A', token: 'fixture-a' }, 'owner-a');
  db.addToken({ id: 'service-b', name: 'Service B', token: 'fixture-b' }, 'owner-b');
  const gameManager = { getConnectionStatus: () => 'connected' };
  const force = new ForceOnlineService(gameManager, {}, db);
  const salt = new SaltFieldService(gameManager, {}, db);
  db.setKV('force-online-tokens', ['service-a', 'service-b'], 'owner-a');
  db.setKV('saltfield-enabled-tokens', ['service-a', 'service-b'], 'owner-a');
  salt.runners.set('service-a', { _userId: 'owner-a', getStatus: () => ({ running: true }) });
  salt.runners.set('service-b', { _userId: 'owner-b', getStatus: () => ({ running: true }) });
  const forceRouter = forceOnlineRoutes(force);
  const saltRouter = saltFieldRoutes(salt);
  for (const router of [forceRouter, saltRouter]) {
    assert.deepEqual((await request(router, 'owner-a', 'GET', '/enabled')).payload.tokenIds, ['service-a']);
    assert.deepEqual(Object.keys((await request(router, 'owner-a', 'GET', '/status')).payload), ['service-a']);
    assert.equal((await request(router, 'owner-a', 'POST', '/enabled', { body: { tokenIds: ['service-b'] } })).status, 404);
  }
  assert.equal((await request(forceRouter, 'owner-b', 'POST', '/set', { body: { tokenId: 'service-a', enabled: true } })).status, 404);
  assert.equal((await request(saltRouter, 'owner-b', 'POST', '/stop', { body: { tokenId: 'service-a' } })).status, 404);
});

test('retry leaves an existing connection intact when ownership cannot be confirmed', async () => {
  const manager = new GameManager(db, {});
  const connection = { userId: 'owner-a', status: 'connected' };
  manager.connections.set('only-a', connection);
  assert.equal(await manager.connectWithRetry('only-a', 'owner-b', 1), false);
  assert.equal(manager.connections.get('only-a'), connection);
});

test('an old scheduled snapshot does not disconnect a reassigned account', async () => {
  const id = 'reassigned-account';
  db.addToken({ id, name: 'Fixture', token: 'fixture' }, 'current-owner');
  const manager = new GameManager(db, {});
  const connection = { userId: 'current-owner', status: 'connected', client: { disconnect: () => assert.fail('foreign socket closed') } };
  manager.connections.set(id, connection);
  const result = await executeScheduledTask({ tokenIds: [id], settings: { selectedTasks: ['startBatch'] } }, 'former-owner', db, manager);
  const [account] = result.results[0].accounts.details;
  assert.equal(account.stage, 'preflight');
  assert.equal(account.reason, '账号不存在');
  assert.equal(manager.connections.get(id), connection);
});

test('queued game commands are rejected when account ownership changes before dispatch', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const id = 'queued-reassigned-account';
  const owner = 'queued-owner';
  const manager = new GameManager(db, { connectionStatus() {} });
  db.addToken({ id, name: 'Fixture', token: 'fixture' }, owner);
  const client = new XyzwWebSocketClient({ url: 'ws://fixture.invalid' });
  client.connected = true;
  client.socket = { readyState: 1, close() {}, send: () => assert.fail('command sent after ownership changed') };
  client._processQueueLoop();
  manager.connections.set(id, { userId: owner, status: 'connected', client });
  manager.gameDataOwners.set(id, owner);
  manager.gameData.set(id, { roleInfo: { name: 'previous role' } });
  try {
    const pending = manager.sendMessageWithPromise(id, 'task_claimdailyreward', {}, 5000, { userId: owner });
    const rejected = assert.rejects(pending, { requestSent: false, message: /归属已变更/ });
    db.removeToken(id, owner);
    db.addToken({ id, name: 'Next owner', token: 'fixture' }, 'next-owner');
    mock.timers.tick(50);
    await rejected;
    assert.equal(manager.getConnectionStatus(id, 'next-owner'), 'disconnected');
    assert.equal((await request(statusRoutes(manager), 'next-owner', 'GET', `/${id}/roleinfo`)).status, 404);
  } finally { client.disconnect(); }
});

test('two cloud users can each process three accounts and verify rewards independently', async () => {
  const owners = ['parallel-a', 'parallel-b'];
  const plans = owners.map(owner => {
    const tokenIds = [1, 2, 3].map(index => `${owner}-${index}`);
    const task = { id: owner, name: owner, cron: '5 8 * * *', tokenIds,
      settings: { selectedTasks: ['startBatch'], maxActive: 3, executionMode: 'account' },
      retrySteps: Object.fromEntries(tokenIds.map(id => [id, ['领取任务奖励1', '领取日常任务奖励', '领取周常任务奖励']])),
    };
    db.addScheduledTask(task, owner);
    return { owner, task };
  });
  const states = new Map();
  for (const { owner, task } of plans) {
    for (const id of task.tokenIds) {
      db.addToken({ id, name: id, token: 'fixture' }, owner);
      db.setKV(`daily-settings:${id}`, { commandDelay: 0, taskDelay: 0 }, owner);
      states.set(id, { dailyTime: 100, complete: { 2: 1 }, dailyPoint: 15, weekPoint: 45,
        dailyReward: {}, weekReward: {}, reads: 0, claims: 0 });
    }
  }
  const peak = new Map();
  const finished = new Set();
  const manager = new GameManager(db, { connectionStatus() {}, taskComplete(_id, _task, { runId }) { finished.add(runId); } });
  manager.connect = async (id, owner, { commandPacer }) => {
    assert(db.getToken(id, owner));
    const state = states.get(id);
    const client = { commandPacer, disconnect() {}, async sendWithPromise(cmd, params, _timeout, options) {
      await setImmediate();
      options.validateBeforeSend();
      if (cmd === 'role_getroleinfo') {
        state.reads++;
        return { role: { dailyTask: structuredClone(state) } };
      }
      state.claims++;
      if (cmd === 'task_claimdailypoint' && params.taskId === 1) {
        state.complete[2] = -1;
        state.dailyPoint += 5;
        state.weekPoint += 5;
      } else if (cmd === 'task_claimdailyreward' && params.rewardId === 5) state.dailyReward[5] = true;
      else if (cmd === 'task_claimweekreward' && params.rewardId === 8) state.weekReward[8] = true;
      else assert.fail(`unexpected command ${cmd}`);
      return {};
    } };
    manager.connections.set(id, { userId: owner, status: 'connected', client });
    const active = [...manager.connections.values()].filter(connection => connection.userId === owner).length;
    peak.set(owner, Math.max(peak.get(owner) ?? 0, active));
    await setImmediate();
  };
  const config = { tasks: [{ id: 1, completeCondition: 2, completeValue: 1 }],
    dailyRewards: [{ id: 5, limit: 20 }], weeklyRewards: [{ id: 8, limit: 50 }] };
  const queue = createScheduledRunQueue(db, manager, (task, owner, storage, game, checkpoint) =>
    executeScheduledTask(task, owner, storage, game, { ...checkpoint, dailyRewardOptions: { loadConfig: async () => config } }));
  const runs = plans.map(({ owner, task }) => ({ owner, task, runId: queue.submit(owner, task, { source: 'manual' }).runId }));
  for (let tick = 0; tick < 500 && finished.size < runs.length; tick++) await setImmediate();
  assert.equal(finished.size, runs.length);
  for (const { owner, task, runId } of runs) {
    const record = getRun(db, owner, task.id, runId);
    assert.equal(record.result.status, 'ok');
    assert.equal(record.result.summary.accountConcurrency, 3);
    assert.deepEqual(record.result.summary.results[0].accounts.details.map(account => account.id), task.tokenIds);
    assert.equal(getRun(db, owners.find(other => other !== owner), task.id, runId), null);
    assert.equal(peak.get(owner), 3);
    for (const id of task.tokenIds) {
      const state = states.get(id);
      assert.deepEqual([state.complete[2], state.dailyReward[5], state.weekReward[8], state.claims], [-1, true, true, 3]);
      assert(state.reads >= 4);
    }
  }
});
