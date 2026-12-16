import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { acquireAccount, createAccountSession, SCHEDULED_COMMAND_INTERVAL_MS } from '../server/lib/accountSessions.js';
import { DailyTaskRunner } from '../server/lib/dailyTaskRunner.js';
import { createRun, getRun, listRuns, prepareRetry } from '../server/lib/executionHistory.js';
import { GameManager } from '../server/lib/gameManager.js';
import { executeScheduledTask } from '../server/lib/taskExecutor.js';
import { XyzwWebSocketClient } from '../server/lib/xyzwWebSocket.js';
import { executeTaskAndPersist } from '../server/routes/scheduledTasks.js';

function manager() {
  const connected = new Set(); const calls = [];
  return { calls, gameData: new Map(), getWebSocketStatus: id => connected.has(id) ? 'connected' : 'disconnected',
    async connect(id) { calls.push(`connect:${id}`); connected.add(id); }, disconnect(id) { if (connected.delete(id)) calls.push(`close:${id}`); },
    async sendMessageWithPromise(id, cmd) { calls.push(`${cmd}:${id}`); return cmd === 'role_getroleinfo' ? { role: { roleId: id } } : {}; },
    sendMessage(id, cmd) { calls.push(`${cmd}:${id}`); }, async _refreshCredentials() { calls.push('refresh'); } };
}
function memoryDb(ids = ['a', 'b']) {
  const values = new Map(); const updates = [];
  return { updates, getAllTokens: () => ids.map(id => ({ id, name: id })), getKV: (key, user) => structuredClone(values.get(`${user}:${key}`)), setKV(key, value, user) { values.set(`${user}:${key}`, structuredClone(value)); }, updateScheduledTask(id, data) { updates.push({ id, ...data }); } };
}

test('server matches unnumbered camp and weekly replies and ignores late numbered replies', async () => {
  const client = new XyzwWebSocketClient({ url: 'ws://fixture.invalid' });
  client.connected = true;
  for (const [command, response] of [
    ['club_attack', 'club_attackresp'],
    ['fight_startpvp', 'fight_startpvpresp'],
    ['study_startgame', 'studyresp'],
    ['gacha_drawreward', 'gacha_drawrewardresp'],
  ]) {
    const pending = client.sendWithPromise(command);
    client._handlePromiseResponse({ resp: String(client.seq - 1), cmd: response, code: 0, body: { value: 'old' } });
    client._handlePromiseResponse({ cmd: response, code: 0, body: { value: command } });
    assert.equal((await pending).value, command);
  }
  client.disconnect();
});

test('the server never sends a request that expired while waiting in the WebSocket queue', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const client = new XyzwWebSocketClient({ url: 'ws://fixture.invalid' });
  const sent = [];
  client.connected = true;
  client.socket = { readyState: 1, send: packet => sent.push(packet), close() {} };
  client.setRegistry({ build: cmd => ({ cmd }), encodePacket: packet => packet });
  const timedOut = assert.rejects(client.sendWithPromise('club_attack', {}, 10), /请求超时/);
  client._processQueueLoop();
  mock.timers.tick(10);
  await timedOut;
  mock.timers.tick(50);
  assert.deepEqual(sent, []);
  assert.equal(client.sendQueue.length, 0);
  client.disconnect();
});

function pacedSockets(mock) {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const sent = [];
  const clients = new Map();
  const game = {
    getWebSocketStatus: id => clients.get(id)?.connected ? 'connected' : 'disconnected',
    disconnect: id => clients.get(id)?.disconnect(),
    async connect(id, _userId, { commandPacer }) {
      const client = new XyzwWebSocketClient({ url: `ws://${id}.invalid`, commandPacer });
      clients.set(id, client);
      client.connected = true;
      client.socket = { readyState: 1, send: packet => sent.push({ id, ...packet, at: Date.now() }), close() {} };
      client.setRegistry({ build: (cmd, _ack, seq, params) => ({ cmd, seq, params }), encodePacket: packet => packet });
      client._processQueueLoop();
    },
    setScheduledCommandPacer: (id, pacer) => clients.get(id).setScheduledCommandPacer(pacer),
    sendMessageWithPromise: (id, ...args) => clients.get(id).sendWithPromise(...args),
  };
  return { sent, clients, game, open(id) {
    return createAccountSession(game, 'owner', id, { now: Date.now, wait: async () => { throw new Error('连接已断开'); } }).ensure();
  } };
}

test('scheduled socket spaces role initialization, internal commands and claims while allowing heartbeats', async ({ mock }) => {
  const { sent, clients, open } = pacedSockets(mock);
  const ready = open('a');
  const client = clients.get('a');
  await setImmediate();
  const queue = cmd => client.sendWithPromise(cmd, {}, 500);
  const seed = client.sendQueued('system_custom', {});
  const battle = queue('fight_startlevel');
  const claim = queue('task_claimdailyreward');
  mock.timers.tick(50);
  assert.equal(sent[0].cmd, 'role_getroleinfo');
  client._handlePromiseResponse({ resp: sent[0].seq, code: 0, body: { role: { roleId: 1 } } });
  await setImmediate();
  client.sendHeartbeat();
  mock.timers.tick(50);
  assert.deepEqual(sent.map(({ cmd }) => cmd), ['role_getroleinfo', 'heart_beat']);
  mock.timers.tick(SCHEDULED_COMMAND_INTERVAL_MS - 100);
  assert.equal(Date.now(), 2000);
  assert.equal(sent.length, 2);
  mock.timers.tick(50);
  await seed;
  assert.equal(sent.at(-1).cmd, 'system_custom');

  for (const command of ['fight_startlevel', 'task_claimdailyreward', 'tower_getinfo', 'evotower_getinfo', 'presetteam_getinfo']) {
    mock.timers.tick(SCHEDULED_COMMAND_INTERVAL_MS);
    const packet = sent.at(-1);
    assert.equal(packet.cmd, command);
    client._handlePromiseResponse({ resp: packet.seq, code: 0, body: {} });
    await setImmediate();
  }
  await Promise.all([ready, battle, claim]);
  const commands = sent.filter(packet => packet.cmd !== 'heart_beat');
  assert(commands.slice(1).every((packet, index) => packet.at - commands[index].at >= SCHEDULED_COMMAND_INTERVAL_MS));
  client.disconnect();
});

test('raw rate limit applies across sockets for the same account and leaves other accounts independent', async ({ mock }) => {
  const { sent, clients, open } = pacedSockets(mock);
  const first = assert.rejects(open('a'), /断开/);
  await setImmediate();
  mock.timers.tick(50);
  clients.get('a')._handlePromiseResponse({ cmd: '_sys/error', code: 200400 });
  clients.get('a').disconnect();
  await first;
  const reopened = assert.rejects(open('a'), /断开/);
  const other = assert.rejects(open('b'), /断开/);
  await setImmediate();
  mock.timers.tick(50);
  assert.deepEqual(sent.map(({ id, at }) => [id, at]), [['a', 50], ['b', 100]]);
  mock.timers.tick(4900);
  assert.equal(sent.length, 2);
  mock.timers.tick(50);
  assert.deepEqual(sent.map(({ id, at }) => [id, at]), [['a', 50], ['b', 100], ['a', 5050]]);
  clients.get('a').disconnect();
  clients.get('b').disconnect();
  await Promise.all([reopened, other]);
});

test('daily account reuses ready role and confirmed formation and overlaps default delays on the wire', async ({ mock }) => {
  const { sent, clients, game } = pacedSockets(mock);
  const tokenId = 'daily';
  const task = {
    id: 'timed-daily', tokenIds: [tokenId], settings: { selectedTasks: ['startBatch'] },
    dailySettings: { [tokenId]: { bossTimes: 1, bossFormation: 1, commandDelay: 500, taskDelay: 1000 } },
    retrySteps: { [tokenId]: ['军团BOSS阵容检查', '每日BOSS阵容检查', '阵容还原', '福利签到', '俱乐部',
      '领取免费扫荡卷 1/3', '领取免费扫荡卷 2/3', '领取免费扫荡卷 3/3', '领取日常任务奖励'] },
  };
  const state = { dailyTime: 100, complete: { 2: -1 }, dailyPoint: 20, weekPoint: 20, dailyReward: {}, weekReward: {} };
  const config = { tasks: [{ id: 1, completeCondition: 2, completeValue: 1 }], dailyRewards: [{ id: 1, limit: 20 }], weeklyRewards: [{ id: 1, limit: 100 }] };
  let result;
  const run = executeScheduledTask(task, 'owner', memoryDb([tokenId]), game, {
    accountSessionOptions: { now: Date.now }, dailyRewardOptions: { loadConfig: async () => config },
  }).then(summary => { result = summary; });
  let replied = 0;
  for (let tick = 0; tick < 800; tick++) {
    if (result) break;
    await setImmediate();
    mock.timers.tick(50);
    while (sent[replied] && Date.now() - sent[replied].at >= 1000) {
      const packet = sent[replied++];
      let code = 0;
      let body = {};
      if (packet.cmd === 'role_getroleinfo') body = { role: { dailyTask: structuredClone(state) } };
      if (packet.cmd === 'presetteam_getinfo') body = { presetTeamInfo: { useTeamId: 1 } };
      if (packet.cmd === 'genie_buysweep') code = 3300050;
      if (packet.cmd === 'task_claimdailyreward') state.dailyReward[packet.params.rewardId] = true;
      clients.get(tokenId)._handlePromiseResponse({ resp: packet.seq, code, body });
    }
  }
  assert(result, 'daily run finished within its simulated time budget');
  await run;
  assert.deepEqual(sent.map(({ cmd }) => cmd), ['role_getroleinfo', 'presetteam_getinfo', 'system_signinreward', 'legion_signin',
    'genie_buysweep', 'role_getroleinfo', 'task_claimdailyreward', 'role_getroleinfo']);
  const started = Object.fromEntries(sent.map(({ cmd, at }) => [cmd, at]));
  assert.equal(started.legion_signin - started.system_signinreward, SCHEDULED_COMMAND_INTERVAL_MS);
  const { timing, steps } = result.results[0].accounts.details[0];
  assert.equal(timing.connectionMs, 1050);
  assert(timing.taskMs > 0 && timing.rewardMs > 0);
  assert.equal(timing.rateLimitCount, 0);
  assert.equal(timing.requestTimeoutCount, 0);
  assert.equal(steps.filter(step => step.name.startsWith('领取免费扫荡卷') && step.status === 'skip').length, 3);
  assert.equal(steps.find(step => step.name === '领取日常任务奖励 1').verified, true);
});

test('scheduled queue distinguishes never sent requests from sent commands with an unknown result', async ({ mock }) => {
  const { sent, clients, open } = pacedSockets(mock);
  const ready = open('a');
  const client = clients.get('a');
  await setImmediate();
  mock.timers.tick(50);
  for (const [index, command] of ['role_getroleinfo', 'tower_getinfo', 'evotower_getinfo', 'presetteam_getinfo'].entries()) {
    if (index) mock.timers.tick(SCHEDULED_COMMAND_INTERVAL_MS);
    assert.equal(sent.at(-1).cmd, command);
    client._handlePromiseResponse({ resp: sent.at(-1).seq, code: 0, body: { role: { roleId: 1 } } });
    await setImmediate();
  }
  await ready;
  sent.length = 0;
  const claim = assert.rejects(client.sendWithPromise('task_claimdailyreward', {}, 100), error => {
    assert.match(error.message, /请求超时/);
    assert.notEqual(error.requestSent, false);
    return true;
  });
  client._handlePromiseResponse({ resp: client.seq, code: 0, body: {} });
  mock.timers.tick(1990);
  assert.equal(sent.length, 0);
  mock.timers.tick(10);
  assert.equal(sent.at(-1).cmd, 'task_claimdailyreward');
  mock.timers.tick(100);
  await claim;

  const queued = assert.rejects(client.sendQueued('system_custom'), { requestSent: false, message: /排队超时/ });
  const expired = assert.rejects(client.sendWithPromise('task_claimweekreward', {}, 100), { requestSent: false, message: /排队超时/ });
  for (let i = 0; i < 7; i++) {
    client.commandPacer.limited(1);
    mock.timers.tick(9000);
  }
  await Promise.all([queued, expired]);
  mock.timers.tick(2000);
  assert.deepEqual(sent.map(({ cmd }) => cmd), ['task_claimdailyreward']);

  const inFlight = assert.rejects(client.sendWithPromise('club_attack'), /结果未确认/);
  mock.timers.tick(50);
  const cancelled = assert.rejects(client.sendWithPromise('task_claimdailypoint'), { requestSent: false, message: /未发送/ });
  client.disconnect();
  await Promise.all([inFlight, cancelled]);
  assert.equal(client.sendQueue.length, 0);
});

test('a queued claim guard is checked at dispatch and can prevent a cross-day write', async ({ mock }) => {
  const { sent, clients, open } = pacedSockets(mock);
  const ready = assert.rejects(open('a'), /断开/);
  const client = clients.get('a');
  await setImmediate();
  mock.timers.tick(50);
  const claim = assert.rejects(client.sendWithPromise('task_claimdailyreward', {}, 100, {
    validateBeforeSend: () => {
      if (Date.now() >= 1000) throw new Error('游戏日已重置');
    },
  }), { requestSent: false, message: /游戏日已重置/ });
  mock.timers.tick(2000);
  await claim;
  assert.deepEqual(sent.map(({ cmd }) => cmd), ['role_getroleinfo']);
  client.disconnect();
  await ready;
});

test('readiness retries only three times, requires valid role data and retains failed attempts', async () => {
  const game = manager(); let probes = 0; const waits = [];
  const raw = game.sendMessageWithPromise;
  game.sendMessageWithPromise = async (id, cmd, ...args) => cmd === 'role_getroleinfo' && ++probes < 3 ? {} : raw(id, cmd, ...args);
  const session = createAccountSession(game, 'u', 'a', { wait: async ms => waits.push(ms) });
  session.beginTask(); await session.ensure();
  assert.equal(probes, 3);
  assert.deepEqual(waits, [5000, 15000]);
  assert.deepEqual(session.metadata().attempts.map(a => a.status), ['error', 'error', 'ok']);
  assert.equal(session.metadata().submitted, false);
});

test('a failed handshake retries immediately after the existing backoff, without waiting for the connection timeout', async () => {
  const game = manager();
  let time = 0;
  let startedAt = 0;
  let attempts = 0;
  const waits = [];
  game.connect = async () => { attempts++; startedAt = time; };
  game.getWebSocketStatus = () => {
    if (attempts === 0) return 'disconnected';
    if (time - startedAt < 500) return 'connecting';
    return ['error', 'disconnected', 'connected'][attempts - 1];
  };
  const session = createAccountSession(game, 'u', 'a', {
    now: () => time,
    wait: async ms => { waits.push(ms); time += ms; },
  });
  session.beginTask({ dailyTask: true });
  await session.ensure();
  assert.deepEqual(waits, [500, 5000, 500, 15000, 500]);
  assert.deepEqual(session.metadata().attempts.map(({ reason }) => reason), ['账号连接失败', '账号连接在就绪前已断开', undefined]);
  assert.equal(session.dailyMetrics().connectionMs, 21_500);
});

test('persistent 200400 stops after two read retries and ambiguous writes are never replayed', async () => {
  const game = manager();
  const send = game.sendMessageWithPromise;
  let now = 0;
  const attempts = [];
  let checks = 0;
  game.sendMessageWithPromise = (id, cmd, ...args) => {
    if (cmd === 'club_getinfo') {
      attempts.push([cmd, now]);
      throw new Error('服务器错误: 200400 - 操作太快，请稍后再试');
    }
    if (cmd === 'task_claimdailyreward') {
      attempts.push([cmd, now]);
      throw new Error('请求超时');
    }
    return send(id, cmd, ...args);
  };
  const session = createAccountSession(game, 'u', 'a', { now: () => now, wait: async ms => { now += ms; } });
  session.beginTask();
  await session.ensure();
  await assert.rejects(session.send('club_getinfo', {}, 10), /200400/);
  await assert.rejects(session.send('task_claimdailyreward', {}, 10, { beforeRateLimitRetry: () => { checks++; } }), /超时/);
  assert.deepEqual(attempts, [['club_getinfo', 0], ['club_getinfo', 5000], ['club_getinfo', 15000], ['task_claimdailyreward', 25000]]);
  assert.equal(checks, 0);
  await assert.rejects(session.send('task_claimdailyreward', {}, 10), /禁止自动重发/);
});

test('a limited write does not replay and its cooldown survives reopening the same account', async () => {
  const game = manager();
  const send = game.sendMessageWithPromise;
  let now = 0;
  let writes = 0;
  const sends = [];
  const options = { now: () => now, wait: async ms => { now += ms; } };
  game.sendMessageWithPromise = async (id, cmd, ...args) => {
    sends.push([id, cmd, now]);
    if (cmd === 'activity_claimrolluppack') {
      writes++;
      throw new Error('服务器错误: 200400 - 操作太快，请稍后再试');
    }
    return send(id, cmd, ...args);
  };
  game.sendMessage = (id, cmd) => sends.push([id, cmd, now]);
  const first = createAccountSession(game, 'u', 'a', options);
  first.beginTask();
  await assert.rejects(first.send('activity_claimrolluppack', { id: 17 }, 10), /200400/);
  assert.equal(writes, 1);
  first.close();
  sends.length = 0;

  const other = createAccountSession(game, 'u', 'b', options);
  await other.ensure();
  assert.deepEqual(sends[0], ['b', 'role_getroleinfo', 0]);

  const reopened = createAccountSession(game, 'u', 'a', options);
  await reopened.ensure();
  const start = sends.find(([id]) => id === 'a');
  assert.deepEqual(start, ['a', 'role_getroleinfo', 5000]);
  const last = now;
  await reopened.sendWithoutReply('role_getroleinfo', {});
  assert.deepEqual(sends.at(-1), ['a', 'role_getroleinfo', last + 2000]);
});

test('Apex retains its own retry budget while a 200400 reply still delays the next request', async () => {
  const game = manager();
  const send = game.sendMessageWithPromise;
  let now = 0;
  let reads = 0;
  game.sendMessageWithPromise = async (id, cmd, ...args) => {
    if (cmd === 'apex_getroleinfo') {
      reads++;
      throw new Error('服务器错误: 200400 - 操作太快，请稍后再试');
    }
    return send(id, cmd, ...args);
  };
  const session = createAccountSession(game, 'u', 'a', { now: () => now, wait: async ms => { now += ms; } });
  await assert.rejects(session.send('apex_getroleinfo', {}, 10), /200400/);
  assert.equal(reads, 1);
  await session.send('role_getroleinfo', {}, 10);
  assert.equal(now, 5000);
});
test('permanent readiness error fails immediately and never submits a business command', async () => {
  const game = manager(); game.connect = async () => { throw new Error('Token not found'); };
  const session = createAccountSession(game, 'u', 'a', { wait: async () => {} });
  await assert.rejects(session.send('store_purchase', {}, 1), /not found/);
  assert.equal(session.metadata().attempts.length, 1);
  assert.equal(session.metadata().submitted, false);
  assert(!game.calls.some(c => c.startsWith('store_purchase')));
});
test('uncertain business requests cannot be automatically replayed inside a module', async () => {
  const game = manager(); const raw = game.sendMessageWithPromise; let purchases = 0;
  game.sendMessageWithPromise = async (id, cmd, ...args) => {
    if (cmd === 'store_purchase') { purchases++; throw new Error('请求超时，服务端可能已处理'); }
    return raw(id, cmd, ...args);
  };
  const session = createAccountSession(game, 'u', 'a'); session.beginTask();
  await assert.rejects(session.send('store_purchase', { count: 1 }, 1), /超时/);
  await assert.rejects(session.send('store_purchase', { count: 1 }, 1), /禁止自动重发/);
  assert.equal(purchases, 1);
  assert.equal(session.metadata().submitted, true);
});
test('transport does not reconnect and replay mutating commands through either entry point', async () => {
  let sends = 0; let reconnects = 0;
  const game = new GameManager({ getToken: () => ({}) }, {});
  game.connections.set('a', { userId: 'u', status: 'connected', client: { async sendWithPromise() { sends++; throw new Error('请求超时'); } } });
  game.connectWithRetry = () => { reconnects++; };
  await assert.rejects(game.sendMessageWithPromise('a', 'store_purchase', {}, 1, { userId: 'u' }), /请求超时/);
  await assert.rejects(game.sendWithReconnect('a', 'u', 'store_purchase', {}, 1, 5), /请求超时/);
  assert.equal(sends, 2); assert.equal(reconnects, 0);
});
test('same account leases serialize across jobs, unrelated accounts proceed, release is idempotent', async () => {
  const game = {}; const first = await acquireAccount(game, 'u', 'a'); let acquired = false;
  const second = acquireAccount(game, 'u', 'a').then(release => { acquired = true; return release; });
  const other = await acquireAccount(game, 'u', 'b');
  assert.equal(acquired, false); other(); first(); first();
  const releaseSecond = await second; assert.equal(acquired, true); releaseSecond();
});
test('new account mode reuses a connection, legacy mode retains batch barriers and closes per task', async () => {
  const task = { id: 's', name: 'test', tokenIds: ['a'], settings: { selectedTasks: ['batchclubsign', 'unknown2'], taskDelay: 1, executionMode: 'account' } };
  const game = manager(); const db = memoryDb(['a']);
  await executeScheduledTask(task, 'u', db, game);
  assert.equal(game.calls.filter(c => c === 'connect:a').length, 1);
  assert.equal(game.calls.filter(c => c === 'close:a').length, 1);
  const legacy = manager(); delete task.settings.executionMode;
  await executeScheduledTask(task, 'u', db, legacy);
  assert.equal(legacy.calls.filter(c => c === 'connect:a').length, 2);
  assert.equal(legacy.calls.filter(c => c === 'close:a').length, 2);
});
test('retry selection rejects successes, scopes accounts and preserves original record', async () => {
  const db = memoryDb(); const task = { id: 's', name: 'test', tokenIds: ['a', 'b'], settings: { selectedTasks: ['startBatch', 'climbTower'], executionMode: 'account' } };
  const run = createRun(db, 'u', task);
  run.state = 'finished'; run.result = { version: 2, status: 'partial', summary: { results: [{ task: 'startBatch', accounts: { details: [{ id: 'a', status: 'partial', steps: [{ name: 'success-step', status: 'ok' }, { name: 'failed-step', status: 'error' }] }, { id: 'b', status: 'ok' }] } }] } };
  db.setKV(`cloud-run:s:${run.id}`, run, 'u');
  assert.throws(() => prepareRetry(run, [{ tokenId: 'b', task: 'startBatch' }]), /成功项目/);
  const retryTask = prepareRetry(run, [{ tokenId: 'a', task: 'startBatch' }]);
  assert.deepEqual(retryTask.tokenIds, ['a']); assert.deepEqual(retryTask.retrySteps.a, ['failed-step']);
  const retryRun = createRun(db, 'u', retryTask, { parentRunId: run.id, selection: retryTask.retrySelection });
  await executeTaskAndPersist(retryTask, 'u', db, {}, async () => ({ status: 'ok', results: [] }), retryRun);
  assert.deepEqual(getRun(db, 'u', 's', run.id), run);
  assert.equal(getRun(db, 'other-user', 's', run.id), null);
  assert.equal(getRun(db, 'u', 's', retryRun.id).result.status, 'ok');
  assert.equal(listRuns(db, 'u', 's').length, 2);
  assert.equal(db.updates.length, 0);
});
test('daily retry executes only the selected failed step, never successful steps', async () => {
  const calls = [];
  const dailyTask = { dailyTime: 100, complete: {}, dailyPoint: 10, dailyReward: {}, weekPoint: 30, weekReward: {} };
  const store = {
    async sendGetRoleInfo() { return { role: { dailyTask: structuredClone(dailyTask) } }; },
    async sendMessageWithPromise(_id, cmd) {
      calls.push(cmd);
      if (cmd === 'task_claimweekreward') dailyTask.weekReward[1] = true;
      return {};
    },
    getWebSocketStatus: () => 'connected',
  };
  const runner = new DailyTaskRunner(store, { commandDelay: 0, taskDelay: 0 }, {
    wait: async () => {}, async loadConfig() {
      return { tasks: [{ id: 1, completeCondition: 2, completeValue: 1 }], dailyRewards: [{ id: 1, limit: 10 }], weeklyRewards: [{ id: 1, limit: 30 }] };
    },
  });
  const outcome = await runner.run('a', {}, { retryStepNames: ['领取周常任务奖励'] });
  assert.deepEqual(outcome.steps.map(s => s.name), ['领取周常任务奖励 1']);
  assert.equal(outcome.status, 'ok');
  assert(!calls.includes('task_claimdailyreward'));
  assert(calls.includes('task_claimweekreward'));
});


test('cloud plans run up to three accounts and refill a slot when an account fails', async () => {
  const ids = ['a', 'b', 'c', 'd'];
  const gates = new Map(ids.map(id => {
    let open;
    const ready = new Promise(resolve => { open = resolve; });
    return [id, { ready, open }];
  }));
  const game = manager();
  const rawConnect = game.connect;
  const rawClose = game.disconnect;
  const rawSend = game.sendMessageWithPromise;
  const live = new Set();
  const checkpoints = [];
  let peak = 0;
  game.connect = async id => {
    assert(!live.has(id), `account ${id} already connected`);
    live.add(id);
    peak = Math.max(peak, live.size);
    await rawConnect(id);
  };
  game.disconnect = id => {
    live.delete(id);
    rawClose(id);
  };
  game.sendMessageWithPromise = async (id, command, ...args) => {
    if (command === 'role_getroleinfo') {
      await gates.get(id).ready;
      if (id === 'b') throw new Error('invalid credentials');
    }
    return rawSend(id, command, ...args);
  };
  const selectedTasks = ['unknown1', 'unknown2'];
  const run = executeScheduledTask({
    id: 'parallel', tokenIds: [...ids, 'a'], settings: { executionMode: 'account', selectedTasks },
  }, 'u', memoryDb(ids), game, { onCheckpoint: progress => checkpoints.push(structuredClone(progress)) });
  try {
    await setImmediate();
    assert.deepEqual([...live], ['a', 'b', 'c']);
    gates.get('b').open();
    await setImmediate();
    assert.deepEqual([...live], ['a', 'c', 'd']);
    assert.equal(peak, 3);
  } finally {
    for (const { open } of gates.values()) open();
    await run;
  }
  const outcome = await run;
  assert.equal(live.size, 0);
  assert.deepEqual(game.calls.filter(call => call.startsWith('connect:')), ids.map(id => `connect:${id}`));
  assert.equal(checkpoints.at(-1).active.length, 0);
  assert.deepEqual(checkpoints.at(-1).entries.map(({ task, account }) => `${task}:${account.id}`).sort(),
    selectedTasks.flatMap(task => ids.map(id => `${task}:${id}`)));
  for (const result of outcome.results) {
    assert.deepEqual(result.accounts.details.map(({ id, status }) => [id, status]),
      [['a', 'skip'], ['b', 'error'], ['c', 'skip'], ['d', 'skip']]);
  }
});

test('legacy task mode honors concurrency limits and waits for every account before the next task', async () => {
  const ids = ['b', 'a', 'c'];
  const game = manager();
  const rawSend = game.sendMessageWithPromise;
  game.sendMessageWithPromise = async (...args) => {
    await setImmediate();
    return rawSend(...args);
  };
  const outcome = await executeScheduledTask({
    id: 'legacy', tokenIds: ids, settings: { selectedTasks: ['unknown1', 'unknown2'], maxActive: 2 },
  }, 'u', memoryDb(ids), game);
  const connections = game.calls.filter(call => /^(?:connect|close):/.test(call));
  for (let offset = 0; offset < connections.length; offset += 2 * ids.length) {
    const batch = connections.slice(offset, offset + 2 * ids.length);
    let live = 0;
    let peak = 0;
    for (const call of batch) {
      live += call.startsWith('connect:') ? 1 : -1;
      peak = Math.max(peak, live);
    }
    assert.equal(live, 0);
    assert.equal(peak, 2);
    assert.deepEqual(batch.filter(call => call.startsWith('connect:')), ids.map(id => `connect:${id}`));
  }
  assert.equal(connections.length, 4 * ids.length);
  assert.equal(outcome.executionMode, 'task');
});


test('exhausted transient readiness failure never starts business work', async () => {
  const game = manager(); const raw = game.sendMessageWithPromise;
  game.sendMessageWithPromise = async (id, cmd, ...args) => cmd === 'role_getroleinfo' ? {} : raw(id, cmd, ...args);
  const session = createAccountSession(game, 'u', 'a', { wait: async () => {} });
  await assert.rejects(session.send('store_purchase', {}, 1), /尚未就绪/);
  assert.equal(session.metadata().attempts.length, 3);
  assert.equal(session.metadata().submitted, false);
  assert(!game.calls.some(call => call.startsWith('store_purchase')));
  await assert.rejects(session.ensure(), /已用尽/);
  assert.equal(session.metadata().attempts.length, 3);
});
test('fire-and-forget reads do not invalidate acknowledged business results', async () => {
  const session = createAccountSession(manager(), 'u', 'a'); session.beginTask();
  await session.ensure(); await session.sendWithoutReply('role_getroleinfo', {});
  assert.equal(session.metadata().unacknowledged, false);
});

test('concurrent daily accounts share config loads only within a run and can retry a failed load', async () => {
  const ids = ['a', 'b', 'c'];
  const game = manager();
  const role = { dailyTask: { dailyTime: 100, complete: { 2: -1 }, dailyPoint: 20,
    weekPoint: 100, dailyReward: { 1: true }, weekReward: { 1: true } } };
  game.sendMessageWithPromise = async (id, command) => {
    game.calls.push(`${command}:${id}`);
    assert.equal(command, 'role_getroleinfo');
    return { role: structuredClone(role) };
  };
  const config = {
    tasks: [{ id: 1, completeCondition: 2, completeValue: 1 }],
    dailyRewards: [{ id: 1, limit: 20 }], weeklyRewards: [{ id: 1, limit: 100 }],
  };
  const task = {
    tokenIds: ids, settings: { selectedTasks: ['startBatch'] },
    dailySettings: Object.fromEntries(ids.map(id => [id, { commandDelay: 0, taskDelay: 0 }])),
    retrySteps: Object.fromEntries(ids.map(id => [id, ['复查每日任务和领奖']])),
  };
  let loads = 0;
  const run = (failAt = null) => executeScheduledTask(task, 'owner', memoryDb(ids), game, {
    dailyRewardOptions: { async loadConfig() {
      const attempt = ++loads;
      await setImmediate();
      if (attempt === failAt) throw new Error('读取配置超时');
      return config;
    }, wait: async () => {} },
  });

  const first = await run();
  assert.equal(loads, 1);
  assert.equal(first.status, 'ok');
  assert.deepEqual([...new Set(game.calls.filter(call => call.startsWith('role_getroleinfo')))], [
    'role_getroleinfo:a', 'role_getroleinfo:b', 'role_getroleinfo:c',
  ]);
  assert.equal((await run(2)).status, 'ok');
  assert.equal(loads, 3);
});
