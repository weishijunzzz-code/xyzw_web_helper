import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { acquireAccount } from '../server/lib/accountSessions.js';
import { campCalendar } from '../server/lib/batch/campChallengeRunner.js';
import { createRun, getRun, saveRun } from '../server/lib/executionHistory.js';
import { PushService } from '../server/lib/pushService.js';
import { createScheduledRunQueue } from '../server/lib/scheduledRunQueue.js';
import { executeScheduledTask } from '../server/lib/taskExecutor.js';
import { scheduledTaskRoutes } from '../server/routes/scheduledTasks.js';
import { settingsRoutes } from '../server/routes/settings.js';

process.env.XYZW_DB_PATH = ':memory:';
const { db } = await import('../server/lib/db.js');

let nextFixture = 0;

function makePlans() {
  const tag = ++nextFixture;
  const { id: alice } = db.createUser(`alice-${tag}`, 'test-password');
  const { id: bob } = db.createUser(`bob-${tag}`, 'test-password');
  db.addToken({ id: `account-a-${tag}`, name: 'A', token: 'fixture-a' }, alice);
  db.addToken({ id: `account-b-${tag}`, name: 'B', token: 'fixture-b' }, bob);
  const makePlan = (name, minute, owner, account) => {
    const task = { id: `${tag}-${name}`, name, enabled: true, cron: `${minute} 9 * * *`, tokenIds: [`account-${account}-${tag}`], settings: { selectedTasks: ['startBatch', 'climbTower'] } };
    db.addScheduledTask(task, owner);
    return task;
  };
  return {
    alice, bob,
    first: makePlan('first', '0', alice, 'a'),
    second: makePlan('second', '1', alice, 'a'),
    third: makePlan('third', '2', alice, 'a'),
    other: makePlan('other', '3', bob, 'b'),
  };
}

function fixture(plans, storage = db) {
  const calls = [];
  const ticks = new Map();
  const stopped = [];
  const events = [];
  const ownerStorage = Object.create(storage);
  ownerStorage.getAllUsers = () => [{ id: plans.alice }, { id: plans.bob }];
  const router = scheduledTaskRoutes(ownerStorage, {
    push: {
      taskComplete(_token, _name, result, owner) {
        events.push({ owner, state: getRun(storage, owner, result.taskId, result.runId).state });
      },
    },
  }, {
    execute: (task, owner, _db, _game, options) => new Promise((resolve, reject) => calls.push({ task, owner, resolve, reject, options })),
    createCron(expression, handler) {
      ticks.set(expression, handler);
      return { nextRun: () => new Date('2026-11-24T10:00:00Z'), stop: () => stopped.push(expression) };
    },
  });

  function request(method, path, { userId = plans.alice, task = plans.first, runId, body = {} } = {}) {
    const handler = router.stack.find(layer => layer.route?.path === path && layer.route.methods[method]).route.stack[0].handle;
    const result = { code: 200, data: null };
    const res = {
      status(code) { result.code = code; return this; },
      json(value) { result.data = value; },
    };
    handler({ userId, params: { id: task.id, runId }, query: {}, body }, res);
    return result;
  }

  return { calls, request, stopped, events, tick: task => ticks.get(task.cron)() };
}

function seedRun(owner, task, source) {
  return db.scheduledRunTransaction(() => {
    const run = createRun(db, owner, task, { source });
    db.enqueueScheduledRun(owner, task.id, run.id, source);
    return run;
  });
}

test('plan mutations verify ownership and cron validity before touching storage or stopping the timer', () => {
  const plans = makePlans();
  const { request, stopped } = fixture(plans);
  assert.equal(request('put', '/:id', { userId: plans.bob, body: { enabled: false } }).code, 404);
  assert.equal(request('delete', '/:id', { userId: plans.bob }).code, 404);
  assert.equal(request('put', '/:id', { body: { tokenIds: [...plans.first.tokenIds, ...plans.other.tokenIds] } }).code, 404);
  assert.equal(request('put', '/:id', { body: { cron: 'bad cron' } }).code, 400);
  assert.deepEqual(stopped, []);
  assert.equal(request('get', '/').data.find(t => t.id === plans.first.id).nextRunAt, '2026-11-24T10:00:00.000Z');
});

test('same-user triggers queue in order and deduplicate manual requests while other users can run', async () => {
  const plans = makePlans();
  const { request, tick, calls, events } = fixture(plans);
  const first = request('post', '/:id/run').data;
  const duplicate = request('post', '/:id/run').data;
  assert.equal(first.status, 'started');
  assert.equal(duplicate.status, 'already_running');
  assert.equal(duplicate.runId, first.runId);

  tick(plans.second);
  tick(plans.first);
  tick(plans.first);
  const second = request('post', '/:id/run', { task: plans.second }).data;
  assert.equal(second.status, 'already_running');
  assert.equal(second.state, 'queued');
  assert.equal(request('get', '/:id/runs').data.length, 3);

  const other = request('post', '/:id/run', { userId: plans.bob, task: plans.other }).data;
  assert.equal(other.status, 'started');
  assert.deepEqual(calls.map(call => call.owner), [plans.alice, plans.bob]);
  assert.equal(request('get', '/').data.find(t => t.id === plans.first.id).activeRunId, first.runId);

  calls[0].reject(new Error('执行失败'));
  calls[1].resolve({ status: 'ok' });
  await setImmediate();
  const failed = getRun(db, plans.alice, plans.first.id, first.runId).result;
  assert.equal(failed.status, 'error');
  assert(failed.summary.results.every(result => result.accounts.details[0].stage === 'not_started'));
  assert.equal(calls[2].task.id, plans.second.id);
  for (let index = 2; index < 5; index++) {
    assert.equal(calls[index].task.id, index === 2 ? plans.second.id : plans.first.id);
    calls[index].resolve({ status: 'ok' });
    await setImmediate();
  }
  assert.equal(request('get', '/').data.find(t => t.id === plans.first.id).activeRunId, null);
  assert.equal(events.length, 5);
  assert(events.every(event => event.state === 'finished'));
  assert.equal(events.filter(event => event.owner === plans.bob).length, 1);
});

test('stopping is scoped to the chosen run and preserves future cron triggers', async () => {
  const plans = makePlans();
  const { request, tick, calls } = fixture(plans);
  const running = request('post', '/:id/run').data;
  const waiting = request('post', '/:id/run', { task: plans.second }).data;
  const stop = (runId, extras) => request('post', '/:id/runs/:runId/stop', { runId, ...extras });

  assert.equal(stop(running.runId, { userId: plans.bob, task: plans.other }).code, 404);
  assert.equal(stop(running.runId, { task: plans.second }).code, 404);
  assert.deepEqual(stop(waiting.runId, { task: plans.second }).data, {
    runId: waiting.runId, state: 'finished', status: 'stopped',
  });
  assert.equal(getRun(db, plans.alice, plans.second.id, waiting.runId).result.summary.results[0].accounts.details[0].stage, 'not_started');
  assert.equal(stop(running.runId).data.state, 'stopping');
  assert.equal(stop(running.runId).data.state, 'stopping');
  assert.equal(calls[0].options.isStopped(), true);
  assert.equal(request('get', '/:id/runs/:runId', { runId: running.runId }).data.state, 'stopping');
  assert.equal(request('get', '/').data.find(task => task.id === plans.first.id).activeRunState, 'stopping');

  const results = [{ task: 'startBatch', status: 'ok', accounts: { details: [{ id: plans.first.tokenIds[0], status: 'ok' }] } }];
  calls[0].resolve({ status: 'ok', results });
  await setImmediate();
  const saved = getRun(db, plans.alice, plans.first.id, running.runId);
  assert.equal(saved.result.status, 'stopped');
  assert.deepEqual(saved.result.summary.results, results);
  assert.equal(stop(running.runId).data.state, 'finished');
  assert.equal(db.getAllScheduledTasks(plans.alice).find(task => task.id === plans.first.id).enabled, true);
  assert.equal(calls.length, 1);
  tick(plans.first);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.isStopped(), false);
  calls[1].resolve({ status: 'ok' });
  await setImmediate();
});

test('stopping three workers fences queued writes and lets an in-flight reply finish', async () => {
  const plans = makePlans();
  const ids = [plans.first.tokenIds[0], 'extra-b-' + plans.first.id, 'extra-c-' + plans.first.id, 'extra-d-' + plans.first.id];
  for (const id of ids.slice(1)) db.addToken({ id, name: id, token: 'fixture-extra' }, plans.alice);
  const task = { ...plans.first, tokenIds: ids, settings: { selectedTasks: ['mondayFreeGift', 'weeklyFreeGift'],
    executionMode: 'account', maxActive: 3, taskDelay: 0 } };
  const waiting = [];
  const sent = [];
  const disconnected = [];
  const game = {
    getWebSocketStatus: () => 'connected',
    setScheduledCommandPacer() {},
    disconnect: id => disconnected.push(id),
    async sendMessageWithPromise(id, command, _params, _timeout, options) {
      if (command === 'role_getroleinfo') return { role: { roleId: 1 } };
      if (command !== 'activity_claimrolluppack') return {};
      if (id === ids[0]) {
        options.validateBeforeSend();
        sent.push(id);
      }
      await new Promise(resolve => waiting.push(resolve));
      if (id !== ids[0]) {
        options.validateBeforeSend();
        sent.push(id);
      }
      return {};
    },
  };
  const queue = createScheduledRunQueue(db, game, executeScheduledTask);
  const { runId } = queue.submit(plans.alice, task, { source: 'manual' });
  for (let turn = 0; turn < 30 && waiting.length < 3; turn++) await setImmediate();
  assert.equal(waiting.length, 3);
  queue.stop(plans.alice, task.id, runId);
  waiting.forEach(resolve => resolve());
  await setImmediate();
  const result = getRun(db, plans.alice, task.id, runId).result;
  assert.equal(result.status, 'stopped');
  assert.deepEqual(sent, ids.slice(0, 1));
  assert.deepEqual(new Set(disconnected), new Set(ids.slice(0, 3)));
  assert.deepEqual(result.summary.results[0].accounts.details.map(account => account.status), ['ok', 'skip', 'skip', 'skip']);
  assert(result.summary.results[1].accounts.details.every(account => account.stage === 'not_started'));
});

test('stopping a worker waiting for an account does not release another run’s lease', async () => {
  const plans = makePlans();
  const game = { getWebSocketStatus: () => assert.fail('stopped worker should not connect') };
  const accountId = plans.first.tokenIds[0];
  const release = await acquireAccount(game, plans.alice, accountId);
  const queue = createScheduledRunQueue(db, game, executeScheduledTask);
  const { runId } = queue.submit(plans.alice, plans.first, { source: 'manual' });
  await setImmediate();
  queue.stop(plans.alice, plans.first.id, runId);
  await setImmediate();
  assert.equal(getRun(db, plans.alice, plans.first.id, runId).result.status, 'stopped');
  let acquired = false;
  const waiting = acquireAccount(game, plans.alice, accountId).then(unlock => { acquired = true; unlock(); });
  await setImmediate();
  assert.equal(acquired, false);
  release();
  await waiting;
  assert.equal(acquired, true);
});

test('startup finalizes a persisted stop request and keeps an interrupted write unverified', async () => {
  const plans = makePlans();
  const run = seedRun(plans.alice, plans.first, 'manual');
  saveRun(db, plans.alice, { ...run, state: 'running', startedAt: new Date().toISOString(),
    stopRequestedAt: new Date().toISOString(), progress: {
      entries: [], active: [{ id: plans.first.tokenIds[0], name: 'A', stage: 'execution', task: 'startBatch' }],
    } });
  db.startScheduledRun(plans.alice, run.id);
  const { calls } = fixture(plans);
  await setImmediate();
  assert.equal(calls.length, 0);
  const stopped = getRun(db, plans.alice, plans.first.id, run.id);
  assert.equal(stopped.result.status, 'stopped');
  assert.deepEqual(stopped.result.summary.results.map(item => item.status), ['unverified', 'skip']);
});

test('retry shares the queue, deduplicates matching selections and preserves the parent result', async () => {
  const plans = makePlans();
  const { request, calls } = fixture(plans);
  const parent = createRun(db, plans.alice, plans.second);
  const tokenId = plans.second.tokenIds[0];
  const selection = ['startBatch', 'climbTower'].map(task => ({ tokenId, task }));
  parent.state = 'finished';
  parent.result = { version: 2, status: 'error', summary: {
    results: selection.map(({ task }) => ({ task, accounts: { details: [{ id: tokenId, status: 'error' }] } })),
  } };
  saveRun(db, plans.alice, parent);

  request('post', '/:id/run');
  const retry = request('post', '/:id/retry', { task: plans.second, body: { runId: parent.id, selection } }).data;
  const duplicate = request('post', '/:id/retry', { task: plans.second, body: { runId: parent.id, selection: [...selection].reverse() } }).data;
  assert.equal(retry.status, 'queued');
  assert.equal(duplicate.status, 'already_running');
  assert.equal(duplicate.runId, retry.runId);
  assert.equal(request('get', '/:id/runs/:runId', { task: plans.second, runId: retry.runId }).data.state, 'queued');

  calls[0].resolve({ status: 'ok' });
  await setImmediate();
  assert.deepEqual(calls[1].task.retrySelection, selection);
  calls[1].resolve({ status: 'ok' });
  await setImmediate();
  assert.deepEqual(getRun(db, plans.alice, plans.second.id, parent.id), parent);
  assert.equal(getRun(db, plans.alice, plans.second.id, retry.runId).result.status, 'ok');
  assert.equal(request('get', '/').data.find(t => t.id === plans.second.id).lastResult, null);
});

test('editing preserves queued snapshots, disabling cancels only cron runs, and deletion cancels all waiting runs', async () => {
  const plans = makePlans();
  const { request, tick, calls } = fixture(plans);
  const running = request('post', '/:id/run').data;
  const manual = request('post', '/:id/run', { task: plans.second }).data;
  tick(plans.second);
  const deletedManual = request('post', '/:id/run', { task: plans.third }).data;
  tick(plans.third);
  const scheduled = db.listScheduledRunQueue(plans.alice, plans.second.id).find(entry => entry.source === 'cron');
  const removed = db.listScheduledRunQueue(plans.alice, plans.third.id).find(entry => entry.source === 'cron');

  request('put', '/:id', { task: plans.second, body: { name: 'updated', enabled: false } });
  request('delete', '/:id', { task: plans.third });
  request('delete', '/:id');
  assert.equal(getRun(db, plans.alice, plans.second.id, scheduled.runId).result.status, 'skip');
  assert.equal(getRun(db, plans.alice, plans.third.id, removed.runId).result.status, 'skip');
  assert.equal(getRun(db, plans.alice, plans.third.id, deletedManual.runId).result.status, 'skip');
  assert.equal(getRun(db, plans.alice, plans.second.id, manual.runId).state, 'queued');
  assert.equal(getRun(db, plans.alice, plans.first.id, running.runId).state, 'running');
  assert.equal(db.listScheduledRunQueue(plans.alice, plans.third.id).length, 0);
  calls[0].resolve({ status: 'ok' });
  await setImmediate();
  assert.equal(getRun(db, plans.alice, plans.first.id, running.runId).result.status, 'ok');
  assert.equal(calls[1].task.name, plans.second.name);
  calls[1].resolve({ status: 'ok' });
  await setImmediate();
  assert.equal(calls.length, 2);
});

test('startup restores queued runs in FIFO order and marks an interrupted run unverified without replay', async () => {
  const plans = makePlans();
  const interrupted = seedRun(plans.alice, plans.first, 'manual');
  const next = seedRun(plans.alice, plans.second, 'cron');
  const last = seedRun(plans.alice, plans.first, 'cron');
  db.scheduledRunTransaction(() => {
    saveRun(db, plans.alice, { ...interrupted, state: 'running', startedAt: new Date().toISOString() });
    db.startScheduledRun(plans.alice, interrupted.id);
  });

  const { request, calls } = fixture(plans);
  assert.equal(getRun(db, plans.alice, plans.first.id, interrupted.id).result.status, 'unverified');
  assert.equal(calls[0].task.id, plans.second.id);
  assert.equal(request('get', '/').data.find(t => t.id === plans.second.id).activeRunId, next.id);
  assert.equal(getRun(db, plans.alice, plans.first.id, last.id).state, 'queued');
  calls[0].resolve({ status: 'ok' });
  await setImmediate();
  assert.equal(calls[1].task.id, plans.first.id);
  calls[1].resolve({ status: 'ok' });
  await setImmediate();
  assert.equal(calls.length, 2);
  assert.equal(db.nextScheduledRun(plans.alice), undefined);
});

test('a seven-account camp run retains completed accounts and resumes only untouched accounts after restart', async () => {
  const plans = makePlans();
  const task = { ...plans.first, tokenIds: [], settings: { selectedTasks: ['batchCampChallenge'], maxActive: 1 } };
  for (let index = 0; index < 7; index++) {
    const id = `${task.id}-camp-${index}`;
    task.tokenIds.push(id);
    db.addToken({ id, name: id, token: 'fixture-camp' }, plans.alice);
  }
  const run = seedRun(plans.alice, task, 'cron');
  const [finished, interrupted, failed] = task.tokenIds;
  saveRun(db, plans.alice, {
    ...run, state: 'running', startedAt: new Date().toISOString(),
    progress: {
      entries: [{ task: 'batchCampChallenge', account: { id: finished, name: finished, status: 'ok' } }],
      active: { task: 'batchCampChallenge', id: interrupted, name: interrupted, stage: 'execution' },
    },
  });
  db.startScheduledRun(plans.alice, run.id);

  const attempted = [];
  const connected = new Set();
  const checkpoints = [];
  let resolveComplete;
  const complete = new Promise(resolve => { resolveComplete = resolve; });
  const game = {
    push: { taskComplete: resolveComplete },
    getWebSocketStatus: id => connected.has(id) ? 'connected' : 'disconnected',
    connect(id) {
      attempted.push(id);
      const { progress } = getRun(db, plans.alice, task.id, run.id);
      const [active] = progress.active;
      checkpoints.push([active.id, active.stage, progress.entries.length]);
      if (id === failed) throw new Error('invalid credentials');
      connected.add(id);
    },
    disconnect: id => connected.delete(id),
    async sendMessageWithPromise(id, cmd) {
      if (cmd === 'role_getroleinfo') return { role: { roleId: id } };
      if (cmd === 'club_getinfo') return { club: { oppoMap: {} } };
      return {};
    },
  };
  createScheduledRunQueue(db, game, executeScheduledTask).wake(plans.alice);
  await complete;
  assert.deepEqual(attempted, task.tokenIds.slice(2));
  assert.deepEqual(checkpoints, attempted.map((id, index) => [id, 'preflight', index + 2]));
  const persisted = getRun(db, plans.alice, task.id, run.id);
  const details = persisted.result.summary.results[0].accounts.details;
  assert.equal(persisted.progress, undefined);
  assert.equal(details.length, 7);
  assert.deepEqual(details.map(({ id }) => id), task.tokenIds);
  assert.deepEqual(details.map(({ status }) => status), ['ok', 'unverified', 'error', 'skip', 'skip', 'skip', 'skip']);
});

test('seven concurrent camp accounts recover, reject or preserve chances and retain their details on reload', async () => {
  const plans = makePlans();
  const owner = plans.alice;
  const selectedTasks = ['batchCampChallenge'];
  const tokenIds = Array.from({ length: 7 }, (_, index) => `${plans.first.id}-camp-recovery-${index}`);
  const task = { ...plans.first, tokenIds, settings: { selectedTasks, maxActive: 3 } };
  const [reconnect, refresh, repeated, unknownCode, lostBattle, weak, healthy] = tokenIds;
  const state = new Map(tokenIds.map(id => [id, {
    slot: 1, used: id === reconnect ? 8 : 9, attacks: [], simulations: [], formations: [], connections: 0,
    defenders: { 11: { name: '甲', roleId: 111, challengeCnt: 0, failCnt: 0 }, 12: { name: '乙', roleId: 112, challengeCnt: 0, failCnt: 0 } },
  }]));
  for (const id of tokenIds) {
    db.addToken({ id, name: id, token: 'fixture-camp' }, owner);
    db.setKV(`daily-settings:${id}`, JSON.stringify({ arenaFormation: 2 }), owner);
  }
  const day = campCalendar(new Date());
  const connected = new Set();
  let maxConnections = 0, now = 0;
  let finished;
  const complete = new Promise(resolve => { finished = resolve; });
  const game = {
    push: { taskComplete: finished },
    getWebSocketStatus: id => connected.has(id) ? 'connected' : 'disconnected',
    connect(id) {
      state.get(id).connections++;
      connected.add(id);
      maxConnections = Math.max(maxConnections, connected.size);
    },
    disconnect: id => connected.delete(id),
    async sendMessageWithPromise(id, cmd, params, _timeout, options) {
      options.validateBeforeSend?.();
      const account = state.get(id);
      if (cmd === 'role_getroleinfo') return { role: { roleId: id, lordWeaponId: 8 } };
      if (cmd === 'presetteam_getinfo') return { presetTeamInfo: { useTeamId: account.slot,
        presetTeamInfo: { [account.slot]: { teamInfo: { 0: { heroId: 201 } }, lordWeaponId: 8 } } } };
      if (cmd === 'presetteam_saveteam') {
        account.formations.push(params.teamId);
        account.slot = params.teamId;
      }
      if (cmd === 'club_getinfo') return structuredClone({
        club: { oppoMap: { [day.weekday]: { defenders: account.defenders } } },
        siege: { attackMap: { [day.key]: { attackCnt: account.used } } },
      });
      if (cmd === 'club_gettargetteam') return { teamInfo: { heroId: params.targetId } };
      if (cmd === 'fight_startpvp') {
        account.simulations.push(params.targetId);
        if (id === reconnect && account.simulations.length === 4) {
          connected.delete(id);
          throw new Error('请求超时（模拟连接中断）');
        }
        return { battleData: { result: { isWin: id !== weak } } };
      }
      if (cmd === 'club_attack') {
        account.attacks.push(params.nodeId);
        if (id === repeated || (id === refresh && account.attacks.length === 1)) return { code: 13000070 };
        if (id === unknownCode) return { code: 13000090 };
        account.used++;
        account.defenders[params.nodeId].defeated = true;
        if (id === lostBattle) throw new Error('请求超时（实战回包丢失）');
        return { battleData: { result: { isWin: true } } };
      }
      return {};
    },
  };
  const run = seedRun(owner, task, 'cron');
  createScheduledRunQueue(db, game, (snapshot, userId, storage, manager, options) =>
    executeScheduledTask(snapshot, userId, storage, manager, {
      ...options, accountSessionOptions: { now: () => now, wait: async ms => { now += ms; } },
    })).wake(owner);
  await complete;
  const { request } = fixture(plans);
  const restored = request('get', '/:id/runs/:runId', { task, runId: run.id });
  assert.equal(restored.code, 200);
  const details = restored.data.result.summary.results[0].accounts.details;
  assert.equal(maxConnections, 3);
  assert.deepEqual(details.map(report => report.id), tokenIds);
  assert.deepEqual(details.map(report => report.status), ['ok', 'ok', 'error', 'error', 'unverified', 'incomplete', 'ok']);
  assert.deepEqual(tokenIds.map(id => state.get(id).attacks), [[11, 12], [11, 11], [11, 11], [11], [11], [], [11]]);
  assert.deepEqual(state.get(reconnect).simulations, [111, 111, 111, 112, 112, 112, 112]);
  assert.equal(state.get(reconnect).connections, 2);
  assert.match(details[0].camp.firstConnectionIssue.reason, /模拟连接中断/);
  assert.equal(details[0].camp.usedThisRun, 2);
  assert.deepEqual(details[2].camp.battles.map(battle => battle.code), [13000070, 13000070]);
  assert.equal(details[3].camp.battles[0].code, 13000090);
  assert.equal(details[3].camp.remaining, 1);
  assert.equal(details[4].camp.battles[0].requestState, 'unverified');
  assert.equal(details[4].camp.usedThisRun, 1);
  assert(details.every(report => report.camp.restore.status === 'ok'));
  assert(tokenIds.every(id => state.get(id).slot === 1 && state.get(id).formations.join() === '2,1'));
});

test('a restart during account readiness can safely resume the same item', async () => {
  const plans = makePlans();
  const task = { ...plans.first, settings: { selectedTasks: ['batchCampChallenge'] } };
  const run = seedRun(plans.alice, task, 'cron');
  const id = task.tokenIds[0];
  saveRun(db, plans.alice, { ...run, state: 'running', progress: {
    entries: [], active: { id, name: 'A', task: 'batchCampChallenge', stage: 'preflight' },
  } });
  db.startScheduledRun(plans.alice, run.id);
  let resumed;
  let resolveComplete;
  const complete = new Promise(resolve => { resolveComplete = resolve; });
  createScheduledRunQueue(db, { push: { taskComplete: resolveComplete } }, (_task, _owner, _db, _manager, checkpoint) => {
    resumed = checkpoint.progress;
    return { status: 'ok' };
  }).wake(plans.alice);
  await complete;
  assert.deepEqual(resumed, { entries: [], active: [] });
});

test('three in-flight checkpoints preserve interrupted executions and resume preflight and untouched accounts', async () => {
  const plans = makePlans();
  const taskName = 'batchCampChallenge';
  const ids = Array.from({ length: 6 }, (_, index) => `${plans.first.id}-restart-${index}`);
  for (const id of ids) db.addToken({ id, name: id, token: 'fixture-camp' }, plans.alice);
  const task = { ...plans.first, tokenIds: ids, settings: { selectedTasks: [taskName] } };
  const run = seedRun(plans.alice, task, 'cron');
  const [finished, interruptedA, interruptedB, preflight, waitingA, waitingB] = ids;
  saveRun(db, plans.alice, { ...run, state: 'running', progress: {
    entries: [{ task: taskName, account: { id: finished, name: finished, status: 'ok' } }],
    active: [interruptedA, interruptedB, preflight].map(id => ({
      id, name: id, task: taskName, stage: id === preflight ? 'preflight' : 'execution',
    })),
  } });
  db.startScheduledRun(plans.alice, run.id);

  const attempted = [];
  const connected = new Set();
  let resolveComplete;
  const complete = new Promise(resolve => { resolveComplete = resolve; });
  const game = {
    push: { taskComplete: resolveComplete },
    getWebSocketStatus: id => connected.has(id) ? 'connected' : 'disconnected',
    connect(id) { attempted.push(id); connected.add(id); },
    disconnect: id => connected.delete(id),
    async sendMessageWithPromise(id, command) {
      if (command === 'role_getroleinfo') return { role: { roleId: id } };
      if (command === 'club_getinfo') return { club: { oppoMap: {} } };
      return {};
    },
  };
  createScheduledRunQueue(db, game, executeScheduledTask).wake(plans.alice);
  await complete;

  const details = getRun(db, plans.alice, task.id, run.id).result.summary.results[0].accounts.details;
  assert.deepEqual(attempted.sort(), [preflight, waitingA, waitingB].sort());
  assert.deepEqual(details.map(({ id, status }) => [id, status]), [
    [finished, 'ok'], [interruptedA, 'unverified'], [interruptedB, 'unverified'],
    [preflight, 'skip'], [waitingA, 'skip'], [waitingB, 'skip'],
  ]);
  assert(details.slice(1, 3).every(account => account.stage === 'interrupted'));
});

test('concurrent checkpoint saves stay ordered when an earlier write must be retried', { timeout: 12000 }, async () => {
  const plans = makePlans();
  const task = plans.first;
  const run = seedRun(plans.alice, task, 'manual');
  const first = { id: task.tokenIds[0], task: 'startBatch', stage: 'preflight' };
  const second = { ...first, stage: 'execution' };
  const writes = [];
  const storage = Object.create(db);
  storage.setKV = (key, value, owner) => {
    const stage = value.progress?.active?.[0]?.stage;
    if (stage) {
      writes.push(stage);
      if (writes.length === 1) throw new Error('fixture checkpoint write failure');
    }
    return db.setKV(key, value, owner);
  };
  let resolveComplete;
  const complete = new Promise(resolve => { resolveComplete = resolve; });
  createScheduledRunQueue(storage, { push: { taskComplete: resolveComplete } }, async (_task, _owner, _db, _manager, checkpoint) => {
    await Promise.all([first, second].map(active => checkpoint.onCheckpoint({ entries: [], active: [active] })));
    return { status: 'ok' };
  }).wake(plans.alice);

  await setImmediate();
  assert.deepEqual(writes, ['preflight']);
  await complete;
  assert.deepEqual(writes, ['preflight', 'preflight', 'execution']);
  assert.equal(getRun(db, plans.alice, task.id, run.id).state, 'finished');
});

test('a camp account with two stale replies cannot hold up the six following accounts', { timeout: 15000 }, async () => {
  const plans = makePlans();
  const ids = Array.from({ length: 7 }, (_, index) => `${plans.first.id}-camp-stale-${index}`);
  for (const id of ids) db.addToken({ id, name: id, token: 'fixture-camp' }, plans.alice);
  const task = { ...plans.first, tokenIds: ids, settings: { selectedTasks: ['batchCampChallenge'] } };
  const run = seedRun(plans.alice, task, 'cron');
  const day = campCalendar(new Date());
  const attempted = [];
  const connected = new Set();
  let attacks = 0;
  let resolveComplete;
  const complete = new Promise(resolve => { resolveComplete = resolve; });
  const game = {
    push: { taskComplete: resolveComplete },
    getWebSocketStatus: id => connected.has(id) ? 'connected' : 'disconnected',
    connect(id) { attempted.push(id); connected.add(id); },
    disconnect: id => connected.delete(id),
    async sendMessageWithPromise(id, command) {
      if (command === 'role_getroleinfo') return { role: { roleId: id, lordWeaponId: 8 } };
      if (command === 'presetteam_getinfo') return { presetTeamInfo: { useTeamId: 1, 1: { teamInfo: { 0: { heroId: 101 } }, lordWeaponId: 8 } } };
      if (command === 'club_getinfo') {
        return {
          club: { oppoMap: { [day.weekday]: { defenders: {
            11: { roleId: 111, failCnt: 0 },
            21: { roleId: 121, defeated: true, failCnt: attacks },
          } } } },
          siege: { attackMap: { [day.key]: { attackCnt: id === ids[0] ? 0 : 10 } } },
        };
      }
      if (command === 'club_gettargetteam') return { teamInfo: { heroId: 500 } };
      if (command === 'fight_startpvp') return { battleData: { result: { isWin: true } } };
      if (command === 'club_attack') {
        if (++attacks > 2) throw new Error('服务器错误: 测试检测到第三次重复进攻');
        throw new Error('服务器错误: 200760 - 界面发生变化');
      }
      return {};
    },
  };
  createScheduledRunQueue(db, game, executeScheduledTask).wake(plans.alice);
  await complete;
  const recorded = getRun(db, plans.alice, task.id, run.id).result.summary.results[0].accounts.details;
  assert.equal(attacks, 2);
  assert.deepEqual(attempted, ids);
  assert.deepEqual(recorded.map(account => account.id), ids);
  assert.equal(recorded[0].status, 'incomplete');
  assert.match(recorded[0].reason, /连续两轮目标变化且无有效进展/);
  assert.equal(recorded[0].camp.remaining, 10);
  assert(recorded.slice(1).every(account => account.status === 'skip' && account.camp.remaining === 0));
});

test('an enqueue error rolls back the history index as well as the queue entry', () => {
  const plans = makePlans();
  const faultyDb = Object.create(db);
  faultyDb.enqueueScheduledRun = (...args) => {
    db.enqueueScheduledRun(...args);
    throw new Error('fixture write failure');
  };
  const { request, calls } = fixture(plans, faultyDb);
  assert.equal(request('post', '/:id/run').code, 500);
  assert.equal(request('get', '/:id/runs').data.length, 0);
  assert.equal(db.nextScheduledRun(plans.alice), undefined);
  assert.equal(calls.length, 0);
});

test('public settings writes cannot replace queued snapshots or erase history', () => {
  const plans = makePlans();
  const queued = seedRun(plans.alice, plans.first, 'cron');
  const router = settingsRoutes(db);
  const key = `cloud-run:${queued.taskId}:${queued.id}`;
  const index = `cloud-runs:${queued.taskId}`;
  for (const [method, path, params, body] of [
    ['put', '/:key', { key }, { value: {} }],
    ['delete', '/:key', { key }, {}],
    ['put', '/batch/save', {}, { items: { [index]: [] } }],
  ]) {
    const handler = router.stack.find(layer => layer.route.path === path && layer.route.methods[method]).route.stack[0].handle;
    const res = {
      code: 200,
      status(code) { this.code = code; return this; },
      json() {},
    };
    handler({ userId: plans.bob, params, body }, res);
    assert.equal(res.code, 404);
  }
  assert.deepEqual(getRun(db, plans.alice, queued.taskId, queued.id), queued);
  assert.equal(db.getKV(index, plans.alice)[0].id, queued.id);
});

test('scheduled state and completion messages are sent only to the owning user', () => {
  const push = new PushService({ on() {} }, { ownsAccount: () => false });
  const alice = [];
  const bob = [];
  const expires = Date.now() + 10000;
  push.clients.set({ readyState: 1, send: message => alice.push(JSON.parse(message)) }, { userId: 'alice', exp: expires });
  push.clients.set({ readyState: 1, send: message => bob.push(JSON.parse(message)) }, { userId: 'bob', exp: expires });
  push.scheduledRunState('alice', 'plan', 'run', 'queued');
  push.taskComplete(null, '计划', { runId: 'run', status: 'ok' }, 'alice');
  assert.deepEqual(alice.map(message => message.type), ['scheduledRunState', 'taskComplete']);
  assert.deepEqual(bob, []);
});
