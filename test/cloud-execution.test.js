import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { campCalendar } from '../server/lib/batch/campChallengeRunner.js';
import { DAILY_REWARD_CHECK, DAILY_REWARD_VERSION, reconcileDailyRewards } from '../server/lib/dailyRewards.js';
import { DailyTaskRunner } from '../server/lib/dailyTaskRunner.js';
import { createRun, getRun, prepareRetry } from '../server/lib/executionHistory.js';
import { aggregateStatus, persistedResult } from '../server/lib/executionResults.js';
import { createServerDeps } from '../server/lib/serverDeps.js';
import { executeScheduledTask, executeSelectedTasks } from '../server/lib/taskExecutor.js';
import { executeTaskAndPersist, scheduledTaskRoutes, scheduleInfo } from '../server/routes/scheduledTasks.js';

function fixture(ids = ['a', 'b']) {
  return { tokens: { value: ids.map(id => ({ id, name: `账号${id}` })) }, tokenStatus: { value: {} }, shouldStop: { value: false }, logs: [], addLog() {}, tokenStore: { async sendMessageWithPromise() {} } };
}

test('queued cloud shops buy only saved items and confirm the ordinary black market list', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-16T16:05:00Z') });
  const kv = new Map([['batchSettings', {
    dreamPurchaseList: ['1-5'],
    activityShopPurchaseList: [0],
    warguessStorePurchaseList: [8],
    blackMarketPurchaseList: [{ itemId: 1012, discount: 7 }],
  }]]);
  const db = { getAllTokens: () => [{ id: 'a', name: 'A' }],
    getKV: key => kv.get(key), setKV: (key, value) => kv.set(key, structuredClone(value)) };
  const task = { id: 'shopping', name: '购物测试', tokenIds: ['a'], settings: { executionMode: 'account',
    selectedTasks: ['batchBuyDreamItems', 'activityShopBuy', 'executeWarguessStoreBuy', 'store_purchase'],
    blackMarketGoodsIndices: [3], warguessGoodsIds: [9] } };
  const run = createRun(db, 'owner', task);
  kv.set('batchSettings', { dreamPurchaseList: [], activityShopPurchaseList: [8] });
  const shopCalls = [];
  let purchaseItemList = [];
  const game = {
    getWebSocketStatus: () => 'connected',
    disconnect() {},
    async sendMessageWithPromise(_id, cmd, params) {
      if (cmd === 'role_getroleinfo') return { role: { levelId: 4800, dungeon: { merchant: { 1: [3, 5, 6] } } } };
      if (cmd === 'activity_get') return { activity: { myStoreInfo: {} } };
      if (cmd.includes('tower_getinfo') || cmd === 'presetteam_getinfo') return {};
      shopCalls.push([cmd, params]);
      if (cmd === 'store_getpurchase') return { purchaseCnt: 2, purchaseItemList };
      if (cmd === 'store_setpurchase') purchaseItemList = params.purchaseItemList;
      return { reward: {} };
    },
  };
  let now = 0;
  const session = { now: () => now, wait: async ms => { now += ms; } };
  const result = await executeScheduledTask(run.snapshot, 'owner', db, game, { accountSessionOptions: session });
  assert.deepEqual(result.results.map(item => item.status), ['ok', 'ok', 'ok', 'ok']);
  assert.deepEqual(shopCalls, [
    ['dungeon_buymerchant', { id: 1, index: 5, pos: 1 }],
    ['activity_buystoregoods', { activityId: 9, goodsIndex: 0, buyNum: 1 }],
    ['legion_storebuygoods', { id: 8 }],
    ['store_getpurchase', {}],
    ['store_setpurchase', { purchaseCnt: 2, purchaseItemList: [{ itemId: 1012, discount: 7 }] }],
    ['store_getpurchase', {}],
    ['store_purchase', {}],
  ]);

  shopCalls.length = 0;
  const empty = { ...run.snapshot, batchSettings: Object.fromEntries(
    Object.keys(run.snapshot.batchSettings).map(key => [key, []]),
  ) };
  const skipped = await executeScheduledTask(empty, 'owner', db, game, { accountSessionOptions: session });
  assert.equal(skipped.status, 'skip');
  assert(skipped.results.every(item => item.accounts.details[0].reason.includes('云端')));
  assert.deepEqual(shopCalls, []);

  shopCalls.length = 0;
  purchaseItemList = [];
  const send = game.sendMessageWithPromise;
  game.sendMessageWithPromise = async (id, cmd, params) => {
    const result = await send(id, cmd, params);
    if (cmd === 'store_setpurchase') purchaseItemList = [];
    if (cmd === 'dungeon_buymerchant') return { error: '游戏拒绝购买' };
    return result;
  };
  const failed = await executeScheduledTask(run.snapshot, 'owner', db, game, { accountSessionOptions: session });
  assert.deepEqual(failed.results.map(item => item.status), ['error', 'ok', 'ok', 'error']);
  assert.match(failed.results[0].accounts.details[0].reason, /游戏拒绝购买/);
  assert.match(failed.results[3].accounts.details[0].reason, /写回后校验失败/);
  assert.equal(shopCalls.some(([cmd]) => cmd === 'store_purchase'), false);

  shopCalls.length = 0;
  mock.timers.setTime(new Date('2026-12-17T16:05:00Z').getTime());
  const closed = await executeScheduledTask({
    ...run.snapshot, settings: { selectedTasks: ['batchBuyDreamItems'] },
  }, 'owner', db, game, { accountSessionOptions: session });
  assert.match(closed.results[0].accounts.details[0].reason, /北京时间/);
  assert.deepEqual(shopCalls, []);
});
const rewardConfig = {
  tasks: [{ id: 1, completeCondition: 2, completeValue: 1 }, { id: 2, completeCondition: 3, completeValue: 1 }],
  dailyRewards: [{ id: 5, limit: 5 }, { id: 6, limit: 40 }],
  weeklyRewards: [{ id: 8, limit: 50 }],
};
const rewardOptions = { loadConfig: async () => rewardConfig, wait: async () => {} };
test('strict result aggregation never defaults missing or skipped execution to success', () => {
  assert.equal(persistedResult(undefined).status, 'unverified');
  assert.equal(persistedResult({}).success, false);
  for (const [states, status] of [[[], 'skip'], [['skip'], 'skip'], [['ok'], 'ok'], [['ok', 'error'], 'partial'], [['error'], 'error'], [['ok', 'unverified'], 'unverified'], [['ok', 'skip'], 'unverified']]) {
    assert.equal(aggregateStatus(states.map(status => ({ status }))), status);
    assert.equal(persistedResult({ results: states.map(status => ({ status })) }).success, status === 'ok');
  }
});
test('normal tasks wait for the entire previous batch, reset statuses, and retain missing accounts', async () => {
  const deps = fixture(); const order = [];
  const summary = await executeSelectedTasks({ tokenIds: ['a', 'b', 'deleted'], settings: { selectedTasks: ['claimHangUpRewards', 'climbTower'] } }, deps, {
    hangUp: { async claimHangUpRewards() { await Promise.all(['a', 'b'].map(async id => { order.push(`start-${id}`); await new Promise(r => setTimeout(r, id === 'a' ? 5 : 1)); deps.tokenStatus.value[id] = 'completed'; order.push(`end-${id}`); })); } },
    tower: { async climbTower() { order.push('tower'); deps.tokenStatus.value.a = 'failed'; } },
  });
  assert(order.indexOf('tower') > order.indexOf('end-a'));
  assert(order.indexOf('tower') > order.indexOf('end-b'));
  assert.equal(summary.results[0].accounts.details[2].reason, '账号不存在');
  assert.equal(summary.results[1].accounts.details[1].status, 'unverified');
  assert.equal(summary.results[1].accounts.details[0].status, 'error');
  assert.notEqual(summary.status, 'ok');
});
test('caught command rejection cannot become completed success; unknown and empty tasks are not success', async () => {
  const deps = fixture(['a']);
  deps.tokenStore.sendMessageWithPromise = async () => { throw new Error('服务器拒绝领奖'); };
  const result = await executeSelectedTasks({ tokenIds: ['a'], settings: { selectedTasks: ['claimHangUpRewards', 'unknown'] } }, deps, { hangUp: { async claimHangUpRewards() { try { await deps.tokenStore.sendMessageWithPromise('a', 'claim'); } catch {} deps.tokenStatus.value.a = 'completed'; } } });
  assert.equal(result.results[0].accounts.details[0].status, 'error');
  assert.match(result.results[0].accounts.details[0].reason, /拒绝/);
  assert.equal(result.results[1].status, 'skip');
  assert.equal((await executeScheduledTask({ tokenIds: [], settings: {} })).status, 'skip');
});
function dailyStore(disconnected = false) {
  return { async sendGetRoleInfo() { return { role: { dailyTask: { dailyTime: 100, complete: {}, dailyPoint: 0, weekPoint: 0, dailyReward: {}, weekReward: {} } } }; }, async sendMessageWithPromise() { throw new Error('模拟步骤失败'); }, getWebSocketStatus() { return disconnected ? 'disconnected' : 'connected'; }, async createWebSocketConnection() { throw new Error('重连失败'); } };
}
test('daily runner returns failed steps and never reports unconditional completion', async () => {
  const logs = [];
  const runner = new DailyTaskRunner(dailyStore(), { commandDelay: 0, taskDelay: 0 }, rewardOptions);
  const result = await runner.run('a', { onLog: log => logs.push(log) }, {});
  assert.notEqual(result.status, 'ok');
  assert(result.steps.some(s => s.status === 'error' && s.reason.includes('模拟步骤失败')));
  assert(!logs.some(log => log.message === '所有任务执行完成'));
});
test('daily reconnect failure records all remaining steps as unexecuted errors', async () => {
  const progress = [];
  const result = await new DailyTaskRunner(dailyStore(true), { commandDelay: 0, taskDelay: 0 }, rewardOptions).run('a', { onProgress: p => progress.push(p) }, {});
  assert.equal(result.status, 'error');
  assert(result.steps.every(s => s.reason.includes('未执行')));
  assert(!progress.includes(100));
});

test('final review collects newly eligible points and rewards once and confirms an applied claim with a lost response', async () => {
  const claims = [];
  const dailyTask = { dailyTime: 100, complete: { 2: -1, 3: 0 }, dailyPoint: 5, weekPoint: 45, dailyReward: { 5: true }, weekReward: {} };
  const store = {
    getWebSocketStatus: () => 'connected',
    async sendGetRoleInfo() { return { role: { dailyTask: structuredClone(dailyTask) } }; },
    async sendMessageWithPromise(_id, command, params) {
      if (!command.startsWith('task_claim')) return {};
      claims.push([command, params]);
      if (command === 'task_claimdailypoint') Object.assign(dailyTask, { complete: { 2: -1, 3: -1 }, dailyPoint: 40, weekPoint: 55 });
      if (command === 'task_claimdailyreward') {
        dailyTask.dailyReward[params.rewardId] = true;
        throw new Error('请求超时');
      }
      if (command === 'task_claimweekreward') dailyTask.weekReward[params.rewardId] = true;
      return {};
    },
  };
  const result = await new DailyTaskRunner(store, { commandDelay: 0, taskDelay: 0 }, {
    ...rewardOptions, wait: async () => { dailyTask.complete[3] = 1; },
  }).run('a', {}, { retryStepNames: [DAILY_REWARD_CHECK] });
  assert.equal(result.status, 'ok');
  assert.deepEqual(claims, [
    ['task_claimdailypoint', { taskId: 2 }],
    ['task_claimdailyreward', { rewardId: 6 }],
    ['task_claimweekreward', { rewardId: 8 }],
  ]);
  assert.equal(result.steps.find(step => step.name === '领取日常任务奖励 6').reason, '游戏已确认领取');
});

test('daily and weekly tiers share a confirmation read only after acknowledged daily claims', async () => {
  for (const dailyReplyLost of [false, true]) {
    const events = [];
    const dailyTask = { dailyTime: 100, complete: { 2: 1, 3: -1 }, dailyPoint: 20, weekPoint: 45,
      dailyReward: { 5: true }, weekReward: {} };
    const steps = await reconcileDailyRewards({
      ...rewardOptions,
      wait: async () => events.push('wait'),
      readRole: async () => {
        events.push('read');
        return { dailyTask: structuredClone(dailyTask) };
      },
      claim: async ({ command, params }) => {
        events.push(command);
        if (command === 'task_claimdailypoint') {
          dailyTask.complete[2] = -1;
          dailyTask.dailyPoint = 40;
          dailyTask.weekPoint = 50;
        } else if (command === 'task_claimdailyreward') {
          dailyTask.dailyReward[params.rewardId] = true;
          if (dailyReplyLost) throw new Error('请求超时');
        } else if (command === 'task_claimweekreward') {
          dailyTask.weekReward[params.rewardId] = true;
        }
      },
    });
    assert.deepEqual(events, ['read', 'task_claimdailypoint', 'read', 'task_claimdailyreward',
      ...(dailyReplyLost ? ['read'] : []), 'task_claimweekreward', 'read']);
    assert(steps.filter(step => step.requestSent).every(step => step.status === 'ok' && step.verified));
    assert.equal(steps.find(step => step.name === DAILY_REWARD_CHECK).status, 'ok');
  }
});

test('a configuration timeout for the first account cannot suppress reward claims for the next account', async () => {
  const ids = ['first', 'second'];
  const claims = [];
  let fetches = 0;
  const day = { dailyTime: 100, complete: { 2: 1, 3: -1 }, dailyPoint: 0, weekPoint: 0, dailyReward: {}, weekReward: {} };
  const game = {
    getWebSocketStatus: () => 'connected', disconnect() {},
    async sendMessageWithPromise(id, cmd, params) {
      if (cmd === 'role_getroleinfo') return { role: { dailyTask: structuredClone(day) } };
      if (cmd.startsWith('task_claim')) claims.push([id, cmd, params]);
      if (cmd === 'task_claimdailypoint') Object.assign(day, { complete: { 2: -1, 3: -1 }, dailyPoint: 5, weekPoint: 50 });
      if (cmd === 'task_claimdailyreward') day.dailyReward[params.rewardId] = true;
      if (cmd === 'task_claimweekreward') day.weekReward[params.rewardId] = true;
      return {};
    },
  };
  const task = {
    tokenIds: ids, settings: { selectedTasks: ['startBatch'], maxActive: 1 },
    dailySettings: Object.fromEntries(ids.map(id => [id, { commandDelay: 0, taskDelay: 0 }])),
    retrySteps: Object.fromEntries(ids.map(id => [id, [DAILY_REWARD_CHECK]])),
  };
  const result = await executeScheduledTask(task, 'owner', { getAllTokens: () => ids.map(id => ({ id, name: id })) }, game, {
    dailyRewardOptions: { ...rewardOptions, async loadConfig() {
      if (++fetches < 3) throw new Error('读取配置超时');
      return rewardConfig;
    } },
  });
  assert.equal(fetches, 3);
  const [first, second] = result.results[0].accounts.details;
  assert.equal(first.steps[0].stage, 'configuration');
  assert.match(first.steps[0].reason, /读取配置超时/);
  assert.equal(second.status, 'ok');
  assert.deepEqual(claims, [
    ['second', 'task_claimdailypoint', { taskId: 1 }],
    ['second', 'task_claimdailyreward', { rewardId: 5 }],
    ['second', 'task_claimweekreward', { rewardId: 8 }],
  ]);
});

test('retrying a claim without a confirmed response rechecks the selected tier and leaves other tiers alone', async () => {
  const dailyTask = { dailyTime: 100, complete: { 2: 1 }, dailyPoint: 40, weekPoint: 50, dailyReward: {}, weekReward: {} };
  const claims = [];
  const store = {
    getWebSocketStatus: () => 'connected',
    async sendGetRoleInfo() { return { role: { dailyTask: structuredClone(dailyTask) } }; },
    async sendMessageWithPromise(_id, cmd) { if (cmd.startsWith('task_claim')) claims.push(cmd); },
  };
  const runner = new DailyTaskRunner(store, { commandDelay: 0, taskDelay: 0 }, rewardOptions);
  const name = '领取日常任务奖励 6';
  const outcome = await runner.run('a', {}, { retryStepNames: [name], retryRewardChecks: [name] });
  assert.equal(outcome.status, 'unverified');
  dailyTask.dailyReward[6] = true;
  const confirmed = await runner.run('a', {}, { retryStepNames: [name], retryRewardChecks: [name] });
  assert.equal(confirmed.status, 'ok');
  assert.deepEqual(confirmed.steps.map(step => step.name), [name]);
  assert.deepEqual(claims, []);
});

test('five finished tasks at 15 points unlock reward tiers after a rate-limited batch read', async () => {
  const ids = ['recovers', 'stays-limited', 'next'];
  const points = [5, 5, 15, 15, 15];
  const config = {
    tasks: points.map((_, index) => ({ id: index + 1, completeCondition: [1, 2, 3, 4, 6][index], completeValue: [1, 1, 3, 2, 3][index] })),
    dailyRewards: [20, 40, 60, 80, 100].map((limit, index) => ({ id: index + 1, limit })),
    weeklyRewards: [{ id: 1, limit: 100 }],
  };
  const states = new Map(ids.map(id => [id, {
    dailyTime: 100,
    complete: { ...Object.fromEntries(config.tasks.map(task => [task.completeCondition, task.completeValue])), 15: -1 },
    dailyPoint: 15, weekPoint: 15, dailyReward: {}, weekReward: {},
  }]));
  const claims = [];
  const waits = [];
  const reads = new Map(ids.map(id => [id, []]));
  const repeats = [];
  let now = 0;
  const game = {
    getWebSocketStatus: () => 'connected', disconnect() {},
    async sendMessageWithPromise(id, command, params) {
      const state = states.get(id);
      if (['system_mysharecallback', 'friend_batch', 'hero_recruit', 'system_buygold'].includes(command)) repeats.push([id, command]);
      if (command === 'role_getroleinfo') {
        if (id !== 'next' && state.dailyPoint === 70 && !Object.keys(state.dailyReward).length) {
          const count = reads.get(id).push(now);
          if (id === 'stays-limited' || count <= 3) throw Object.assign(new Error('服务器错误: 200400 - 操作太快'), { serverErrorCode: 200400 });
        }
        return { role: { dailyTask: structuredClone(state) } };
      }
      if (command === 'task_claimdailypoint') {
        claims.push([id, command, params.taskId]);
        state.complete[config.tasks[params.taskId - 1].completeCondition] = -1;
        state.dailyPoint += points[params.taskId - 1];
        state.weekPoint += points[params.taskId - 1];
      } else if (command === 'task_claimdailyreward') {
        claims.push([id, command, params.rewardId]);
        assert(state.dailyPoint >= config.dailyRewards[params.rewardId - 1].limit);
        state.dailyReward[params.rewardId] = true;
      } else if (command === 'task_claimweekreward') claims.push([id, command, params.rewardId]);
      return {};
    },
  };
  const kv = new Map();
  const db = { getAllTokens: () => ids.map(id => ({ id, name: id })), getKV: key => structuredClone(kv.get(key)),
    setKV: (key, value) => kv.set(key, structuredClone(value)), updateScheduledTask() {} };
  const task = {
    id: 'daily-at-15', tokenIds: ids, settings: { selectedTasks: ['startBatch'], maxActive: 1 },
    dailySettings: Object.fromEntries(ids.map(id => [id, { payRecruit: true, commandDelay: 0, taskDelay: 0 }])),
    retrySteps: Object.fromEntries(ids.map(id => [id, [DAILY_REWARD_CHECK, '分享一次游戏', '赠送好友金币', '免费招募', '付费招募',
      '免费点金 1/3', '免费点金 2/3', '免费点金 3/3']])),
  };
  const result = await executeTaskAndPersist(task, 'owner', db, game, (queued, owner, database, manager) => executeScheduledTask(queued, owner, database, manager, {
    dailyRewardOptions: { loadConfig: async () => config, wait: async ms => { waits.push(ms); now += ms; } },
    accountSessionOptions: { now: () => now, wait: async ms => { now += ms; } },
  }));
  assert.equal(result.dailyRewardVersion, DAILY_REWARD_VERSION);
  const persisted = getRun(db, 'owner', task.id, result.runId);
  assert.equal(persisted.dailyRewardVersion, DAILY_REWARD_VERSION);
  const [recovered, limited, last] = persisted.result.summary.results[0].accounts.details;
  assert.equal(recovered.status, 'ok');
  assert.equal(last.status, 'ok');
  assert.match(limited.steps.find(step => step.name === DAILY_REWARD_CHECK).reason, /仍被限频，待补领/);
  for (const account of [recovered, limited]) {
    const timestamps = reads.get(account.id);
    assert.deepEqual(timestamps.map(time => time - timestamps[0]), [0, 5000, 15000, 25000]);
    assert.equal(account.timing.cooldownMs, 25000);
  }
  assert.equal(recovered.timing.rateLimitCount, 3);
  assert.equal(limited.timing.rateLimitCount, 4);
  assert.equal(last.timing.rateLimitCount, 0);
  assert(!waits.includes(30000));
  assert.deepEqual(repeats, []);
  for (const id of ids) {
    assert.equal(states.get(id).dailyPoint, 70);
    const expected = [1, 2, 3, 4, 5].map(task => [id, 'task_claimdailypoint', task]);
    if (id !== 'stays-limited') expected.push(...[1, 2, 3].map(tier => [id, 'task_claimdailyreward', tier]));
    assert.deepEqual(claims.filter(entry => entry[0] === id), expected);
  }
  assert(recovered.steps.filter(step => step.requestSent).every(step => step.verified && !step.serverRejected));
  assert(limited.steps.filter(step => step.requestSent).every(step => !step.verified));
  assert.equal(limited.timing.slowSteps[0].name, '回读任务积分');
  assert.equal(limited.timing.slowSteps[0].rateLimitCount, 4);
});

test('daily gold and recruiting do only the remaining work and respect the paid-recruit setting', async () => {
  const config = { ...rewardConfig, tasks: [
    { id: 9, completeCondition: 4, completeValue: 3 }, { id: 10, completeCondition: 6, completeValue: 3 },
  ] };
  const dailyTask = { dailyTime: 100, complete: { 4: 1, 6: 2 } };
  const calls = [];
  const store = {
    getWebSocketStatus: () => 'connected',
    async sendGetRoleInfo() { return { role: { dailyTask, statisticsTime: { 'recruit:one:free': 0, 'buy:gold': 101 }, statistics: { 'recruit:one:free': 101 } } }; },
    async sendMessageWithPromise(_id, cmd, params) { if (cmd !== 'presetteam_getinfo') calls.push([cmd, params]); },
  };
  const runner = new DailyTaskRunner(store, { commandDelay: 0, taskDelay: 0 }, { loadConfig: async () => config });
  const retryStepNames = ['免费招募', '付费招募', '免费点金 3/3'];
  await runner.run('a', {}, { payRecruit: true, retryStepNames });
  assert.deepEqual(calls, [['hero_recruit', { recruitType: 1, recruitNumber: 2 }], ['system_buygold', { buyNum: 1 }]]);
  calls.length = 0;
  await runner.run('a', {}, { payRecruit: false, retryStepNames });
  assert.deepEqual(calls, [['system_buygold', { buyNum: 1 }]]);
});

test('daily configuration starts before the connection and ordinary work stops waiting after two seconds', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const events = [];
  const day = { dailyTime: 100, complete: { 3: 1 }, dailyPoint: 0, weekPoint: 0, dailyReward: {}, weekReward: {} };
  let resolveConfig;
  const game = {
    getWebSocketStatus: () => 'connected', disconnect() {},
    async sendMessageWithPromise(_id, cmd, params) {
      events.push([cmd, Date.now()]);
      if (cmd === 'role_getroleinfo') return { role: { dailyTask: structuredClone(day) } };
      if (cmd === 'friend_batch') resolveConfig(rewardConfig);
      if (cmd === 'task_claimdailypoint') day.complete[params.taskId + 1] = -1;
      return {};
    },
  };
  const task = { tokenIds: ['a'], settings: { selectedTasks: ['startBatch'] },
    dailySettings: { a: { commandDelay: 0, taskDelay: 0 } }, retrySteps: { a: ['赠送好友金币', '领取任务奖励2'] } };
  const pending = executeScheduledTask(task, 'owner', { getAllTokens: () => [{ id: 'a' }] }, game, {
    accountSessionOptions: { now: Date.now },
    dailyRewardOptions: { ...rewardOptions, loadConfig: () => {
      events.push(['config', Date.now()]);
      return new Promise(resolve => { resolveConfig = resolve; });
    } },
  });
  await setImmediate();
  assert.deepEqual(events, [['config', 0], ['role_getroleinfo', 0]]);
  mock.timers.tick(1999);
  await setImmediate();
  assert(!events.some(([cmd]) => cmd === 'friend_batch'));
  mock.timers.tick(1);
  const result = await pending;
  assert.deepEqual(events.find(([cmd]) => cmd === 'friend_batch'), ['friend_batch', 2000]);
  assert.equal(events.filter(([cmd]) => cmd === 'config').length, 1);
  assert.equal(day.complete[3], -1);
  assert.equal(result.results[0].accounts.details[0].timing.configMs, 2000);
});

test('recognized optional-task outcomes are skipped only for their own game commands', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-14T03:00:00Z') });
  const codes = { collection_claimfreereward: 12000116, genie_buysweep: 3300050, dungeon_selecthero: 2600040,
    activity_recyclewarorderrewardclaim: 3500020, gacha_drawreward: 400000, system_signinreward: 3500020 };
  const store = {
    getWebSocketStatus: () => 'connected',
    async sendGetRoleInfo() { return { role: { dailyTask: { dailyTime: 100 } } }; },
    async sendMessageWithPromise(_id, cmd) {
      if (codes[cmd]) throw Object.assign(new Error(`服务器错误: ${codes[cmd]}`), { serverErrorCode: codes[cmd] });
      return {};
    },
  };
  const skip = ['领取珍宝阁免费礼包', '领取免费扫荡卷 1/3', '咸王梦境', '领取通行证奖励'];
  const error = ['免费扭蛋', '福利签到'];
  const result = await new DailyTaskRunner(store, { commandDelay: 0, taskDelay: 0 }, rewardOptions)
    .run('a', {}, { retryStepNames: [...skip, ...error] });
  for (const name of skip) assert.equal(result.steps.find(step => step.name === name).status, 'skip');
  for (const name of error) assert.equal(result.steps.find(step => step.name === name).status, 'error');
  assert.match(result.steps.find(step => step.name === '免费扭蛋').reason, /400000/);
});

test('daily retry skips duplicate status reads and collection claims that the server has already confirmed', async () => {
  const calls = [];
  const role = {
    dailyTask: { dailyTime: 100, complete: { 2: -1, 3: -1 }, dailyPoint: 40, weekPoint: 50,
      dailyReward: { 5: true, 6: true }, weekReward: { 8: true } },
    statisticsTime: { 'area:arena:last': 101 },
    statistics: { 'area:arena:last': 3 },
  };
  const store = {
    getWebSocketStatus: () => 'connected',
    async sendGetRoleInfo() { calls.push('role_getroleinfo'); return { role }; },
    async sendMessageWithPromise(_id, cmd) { calls.push(cmd); },
  };
  const result = await new DailyTaskRunner(store, { commandDelay: 0, taskDelay: 0 }, rewardOptions).run('a', {}, {
    arenaEnable: true, ignoreTimeCheck: true,
    retryStepNames: ['竞技场免费战斗', '领取每日免费奖励', '开始领取珍宝阁礼包', '领取珍宝阁免费礼包', DAILY_REWARD_CHECK],
  });

  assert.deepEqual(calls, ['role_getroleinfo', 'collection_claimfreereward', 'role_getroleinfo']);
  assert.equal(result.steps.find(step => step.name === DAILY_REWARD_CHECK).status, 'ok');
  for (const name of ['竞技场免费战斗', '开始领取珍宝阁礼包', '领取珍宝阁免费礼包']) {
    assert.equal(result.steps.find(step => step.name === name).status, 'skip');
  }
});

test('daily rewards recover from 200400 on a role read and a rejected claim with the same reward ID', async () => {
  let now = 0;
  const waits = [];
  const sends = [];
  const dailyTask = { dailyTime: 100, complete: { 2: 1 }, dailyPoint: 5, weekPoint: 50, dailyReward: {}, weekReward: {} };
  let roleReads = 0;
  let dailyClaims = 0;
  const limited = () => Object.assign(new Error('服务器错误: 200400 - 操作太快，请稍后再试'), { serverErrorCode: 200400 });
  const game = {
    getWebSocketStatus: () => 'connected',
    disconnect() {},
    async sendMessageWithPromise(_id, command, params) {
      sends.push({ command, params, at: now });
      if (command === 'role_getroleinfo') {
        if (++roleReads === 2) throw limited();
        return { role: { dailyTask: structuredClone(dailyTask) } };
      }
      if (command === 'task_claimdailypoint') dailyTask.complete[2] = -1;
      if (command === 'task_claimdailyreward') {
        if (++dailyClaims === 1) throw limited();
        dailyTask.dailyReward[params.rewardId] = true;
      }
      if (command === 'task_claimweekreward') dailyTask.weekReward[params.rewardId] = true;
      return {};
    },
  };
  const task = {
    tokenIds: ['a'],
    settings: { selectedTasks: ['startBatch'] },
    dailySettings: { a: { commandDelay: 0, taskDelay: 0 } },
    retrySteps: { a: ['领取任务奖励1', '领取日常任务奖励', '领取周常任务奖励'] },
  };
  const result = await executeScheduledTask(task, 'owner', { getAllTokens: () => [{ id: 'a', name: 'A' }] }, game, {
    accountSessionOptions: { now: () => now, wait: async ms => { waits.push(ms); now += ms; } },
    dailyRewardOptions: rewardOptions,
  });
  assert.equal(result.status, 'ok');
  assert(roleReads >= 4);
  assert.equal(waits.filter(ms => ms === 5000).length, 2);
  assert.deepEqual(sends.filter(entry => entry.command.startsWith('task_claim')).map(({ command, params }) => [command, params]), [
    ['task_claimdailypoint', { taskId: 1 }], ['task_claimdailyreward', { rewardId: 5 }], ['task_claimdailyreward', { rewardId: 5 }], ['task_claimweekreward', { rewardId: 8 }],
  ]);
  assert.deepEqual([dailyTask.complete[2], dailyTask.dailyReward[5], dailyTask.weekReward[8]], [-1, true, true]);
  const claims = sends.filter(entry => entry.command === 'task_claimdailyreward');
  assert(claims[1].at >= claims[0].at + 5000);
});

test('when the game day changes during a limited reward, there is no repeat or later claim', async () => {
  let now = 0;
  let day = 100;
  const claims = [];
  const game = {
    getWebSocketStatus: () => 'connected',
    disconnect() {},
    async sendMessageWithPromise(_id, command) {
      if (command === 'role_getroleinfo') return { role: { dailyTask: { dailyTime: day, complete: {}, dailyPoint: 5, weekPoint: 50, dailyReward: {}, weekReward: {} } } };
      if (command.startsWith('task_claim')) claims.push(command);
      if (command === 'task_claimdailyreward') {
        day++;
        throw new Error('服务器错误: 200400 - 操作太快，请稍后再试');
      }
      return {};
    },
  };
  const task = {
    tokenIds: ['a'], settings: { selectedTasks: ['startBatch'] },
    dailySettings: { a: { commandDelay: 0, taskDelay: 0 } },
    retrySteps: { a: ['领取日常任务奖励', '领取周常任务奖励'] },
  };
  const result = await executeScheduledTask(task, 'owner', { getAllTokens: () => [{ id: 'a', name: 'A' }] }, game, {
    accountSessionOptions: { now: () => now, wait: async ms => { now += ms; } },
    dailyRewardOptions: rewardOptions,
  });
  assert.deepEqual(claims, ['task_claimdailyreward']);
  const steps = result.results[0].accounts.details[0].steps;
  assert.match(steps[0].reason, /游戏日已重置/);
  assert.equal(steps.find(step => step.name === '领取周常任务奖励 8').attempted, false);
});

test('standalone weekly and camp tasks share cooldown and recover camp state reads', async () => {
  let now = 0;
  let boardReads = 0;
  const calls = [];
  const day = campCalendar(new Date());
  const game = {
    getWebSocketStatus: () => 'connected',
    disconnect() {},
    async sendMessageWithPromise(_id, command) {
      calls.push({ command, at: now });
      if (command === 'role_getroleinfo') return { role: { roleId: 1 } };
      if (command === 'activity_claimrolluppack' || (command === 'club_getinfo' && ++boardReads === 1)) {
        throw new Error('服务器错误: 200400 - 操作太快，请稍后再试');
      }
      if (command === 'club_getinfo') {
        return {
          club: { oppoMap: { [day.weekday]: { defenders: {} } } },
          siege: { attackMap: { [day.key]: { attackCnt: 10 } } },
        };
      }
      return {};
    },
  };
  const task = { tokenIds: ['a'], settings: { selectedTasks: ['mondayFreeGift', 'batchCampChallenge'], executionMode: 'task' } };
  const result = await executeScheduledTask(task, 'owner', { getAllTokens: () => [{ id: 'a', name: 'A' }] }, game, {
    accountSessionOptions: { now: () => now, wait: async ms => { now += ms; } },
  });
  const writes = calls.filter(entry => entry.command === 'activity_claimrolluppack');
  const boards = calls.filter(entry => entry.command === 'club_getinfo');
  assert.equal(writes.length, 1);
  assert(boards[0].at >= writes[0].at + 5000);
  assert.equal(boards[1].at - boards[0].at, 5000);
  assert.equal(result.results[0].status, 'error');
  assert.match(result.results[0].accounts.details[0].reason, /200400/);
  assert.equal(result.results[1].status, 'skip');
  assert.equal(result.results[1].accounts.details[0].camp.remaining, 0);
});

test('tower checks fresh energy before its one repeat and stops on a second 200400', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  const calls = [];
  const game = {
    getWebSocketStatus: () => 'connected',
    disconnect() {},
    async sendMessageWithPromise(_id, command) {
      calls.push(command);
      if (command === 'role_getroleinfo') return { role: { tower: { energy: 3 } } };
      if (command === 'presetteam_getinfo') return { presetTeamInfo: { useTeamId: 1 } };
      if (command === 'fight_starttower') throw new Error('服务器错误: 200400 - 操作太快，请稍后再试');
      return {};
    },
  };
  const task = { tokenIds: ['a'], settings: { selectedTasks: ['climbTower'] }, dailySettings: { a: { towerFormation: 1 } } };
  const execution = executeScheduledTask(task, 'owner', { getAllTokens: () => [{ id: 'a', name: 'A' }] }, game, {
    accountSessionOptions: { now: () => now, wait: async ms => { now += ms; } },
  });
  await setImmediate();
  assert.equal(calls.filter(cmd => cmd === 'fight_starttower').length, 1);
  mock.timers.tick(5000);
  const result = await execution;
  assert.deepEqual(calls.slice(calls.indexOf('fight_starttower')), ['fight_starttower', 'role_getroleinfo', 'fight_starttower']);
  assert.equal(result.status, 'error');
});

test('historical per-tier rewards are not widened into group claims on retry', () => {
  const account = { id: 'a', status: 'unverified', steps: [{ name: '领取日常任务奖励 6', status: 'unverified' }] };
  const parent = {
    state: 'finished',
    snapshot: { tokenIds: ['a'], settings: { selectedTasks: ['startBatch'] } },
    result: { version: 2, summary: { results: [{ task: 'startBatch', accounts: { details: [account] } }] } },
  };
  const selection = [{ tokenId: 'a', task: 'startBatch' }];
  const retry = prepareRetry(parent, selection);
  assert.deepEqual(retry.retrySteps.a, ['领取日常任务奖励 6']);
  assert.deepEqual(retry.retryRewardChecks.a, ['领取日常任务奖励 6']);
  account.steps = [];
  account.stage = 'interrupted';
  assert.throws(() => prepareRetry(parent, selection), /缺少领奖明细/);
});

test('scheduled workers keep daily rewards and challenge outcomes independently across accounts', async () => {
  const ids = ['unchanged', 'no-target', 'verified', 'already-claimed', 'stale-arena'];
  const day = campCalendar(new Date());
  const states = new Map(ids.map(id => [id, { freeUsed: id === 'already-claimed' ? 3 : 2, tickets: id === 'verified' ? 2 : 0, calls: [], daily: {
    dailyTime: 100, complete: { 2: -1, 3: id === 'already-claimed' ? -1 : id === 'verified' ? 0 : 1, 4: -1, 5: -1, 6: -1, 7: -1, 12: -1, 13: -1, 14: -1 },
    dailyPoint: id === 'already-claimed' ? 40 : 35,
    weekPoint: 50, dailyReward: { 5: true, 6: id === 'already-claimed' }, weekReward: { 8: id === 'already-claimed' },
  } }]));
  const game = {
    gameData: new Map(), getWebSocketStatus: () => 'connected', disconnect() {},
    async sendMessageWithPromise(id, command, params) {
      const state = states.get(id);
      state.calls.push([command, params]);
      switch (command) {
        case 'role_getroleinfo': return { body: { role: { dailyTask: structuredClone(state.daily), items: { 1007: { quantity: state.tickets } }, statisticsTime: { 'area:arena:last': 101 }, statistics: { 'area:arena:last': state.freeUsed } } } };
        case 'presetteam_getinfo': return { presetTeamInfo: { useTeamId: 1 } };
        case 'friend_batch': state.daily.complete[3] = 1; return {};
        case 'task_claimdailypoint':
          state.daily.complete[params.taskId + 1] = -1;
          state.daily.dailyPoint = 40;
          return {};
        case 'task_claimdailyreward':
          if (id === 'unchanged') throw new Error('服务器错误: 日常奖励领取失败');
          state.daily.dailyReward[params.rewardId] = true;
          return {};
        case 'task_claimweekreward':
          state.daily.weekReward[params.rewardId] = true;
          return {};
        case 'arena_getareatarget': return id === 'no-target' ? [] : [{ roleId: 42 }];
        case 'fight_startareaarena':
          if (id === 'unchanged') throw new Error('请求超时');
          if (id === 'stale-arena') return {};
          if (state.freeUsed < 3) state.freeUsed++;
          else state.tickets--;
          return {};
        case 'club_getinfo': return { club: { oppoMap: { [day.weekday]: { defenders: {} } } }, siege: { attackMap: { [day.key]: { attackCnt: 10 } } } };
        default: return {};
      }
    },
  };
  const task = {
    tokenIds: ids, settings: { selectedTasks: ['startBatch', 'batcharenafight', 'batchCampChallenge'], executionMode: 'account' },
    batchSettings: { maxActive: 2, battleDelay: 0 },
    dailySettings: Object.fromEntries(ids.map(id => [id, { arenaFormation: 1, commandDelay: 0, taskDelay: 0 }])),
    retrySteps: Object.fromEntries(ids.filter(id => id !== 'verified').map(id => [id, ['领取任务奖励1', '领取任务奖励2', '领取日常任务奖励', '领取周常任务奖励']])),
  };
  const db = { getAllTokens: () => ids.map(id => ({ id, name: id })) };
  const result = await executeScheduledTask(task, 'owner', db, game, { dailyRewardOptions: rewardOptions });
  const [daily, arena, camp] = result.results.map(({ accounts }) => new Map(accounts.details.map(detail => [detail.id, detail])));
  for (const reports of [daily, arena, camp]) assert.deepEqual(new Set(reports.keys()), new Set(ids));
  assert.equal(daily.get('unchanged').status, 'partial');
  assert.equal(daily.get('unchanged').steps.find(step => step.name === '领取日常任务奖励 6').status, 'error');
  assert.equal(daily.get('verified').status, 'ok');
  assert.equal(daily.get('already-claimed').status, 'skip');
  const claims = id => states.get(id).calls.filter(([command]) => command.startsWith('task_claim'));
  assert.deepEqual(claims('verified'), [
    ['task_claimdailypoint', { taskId: 2 }],
    ['task_claimdailyreward', { rewardId: 6 }], ['task_claimweekreward', { rewardId: 8 }],
  ]);
  assert.deepEqual(claims('already-claimed'), []);
  assert.equal(arena.get('unchanged').status, 'unverified');
  assert.equal(states.get('unchanged').calls.filter(([command]) => command === 'fight_startareaarena').length, 1);
  assert.equal(arena.get('stale-arena').status, 'unverified');
  assert.equal(states.get('stale-arena').calls.filter(([command]) => command === 'fight_startareaarena').length, 1);
  assert.equal(arena.get('no-target').status, 'incomplete');
  assert.equal(arena.get('already-claimed').status, 'skip');
  assert.deepEqual(arena.get('verified').arena, { planned: 3, confirmed: 3 });
  assert.equal(states.get('verified').tickets, 0);
  assert([...camp.values()].every(detail => detail.status === 'skip' && detail.camp.confirmedBattles === 0));
});
test('both triggers share persistence and notify only after saving the strict outcome', async () => {
  for (const summary of [{ results: [{ status: 'partial' }] }, { status: 'skip', results: [] }, { results: [{ status: 'ok' }] }]) {
    const events = [];
    const result = await executeTaskAndPersist({ id: 'x', name: '测试' }, 'u', { updateScheduledTask(id, updates) { events.push('saved'); assert.equal(updates.lastResult.version, 2); } }, { push: { taskComplete(a, b, result) { events.push('pushed'); assert.equal(result.persisted, true); } } }, async () => summary);
    assert.deepEqual(events, ['saved', 'pushed']);
    assert.equal(result.success, result.status === 'ok');
  }
});
test('next run is read from live Cron jobs, changes on edit, and clears on disable', () => {
  const tasks = [{ id: 'cron-daily', enabled: true, cron: '0 6 * * *' }, { id: 'cron-weekly', enabled: true, cron: '0 9 * * 1' }, { id: 'cron-monthly', enabled: true, cron: '0 9 L * *' }];
  const db = {
    getAllUsers: () => [{ id: 'u' }],
    getAllScheduledTasks: () => tasks,
    updateScheduledTask(id, data) { Object.assign(tasks.find(t => t.id === id), data); },
    removeScheduledTask() {},
    scheduledRunTransaction: callback => callback(),
    nextScheduledRun: () => null,
    listScheduledRunQueue: () => [],
  };
  const router = scheduledTaskRoutes(db, {});
  const handler = (method, path) => router.stack.find(layer => layer.route?.path === path && layer.route.methods[method]).route.stack[0].handle;
  try {
    for (const task of tasks) assert(scheduleInfo(task).nextRunAt);
    const dailyParts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: 'numeric', hour12: false }).format(new Date(scheduleInfo(tasks[0]).nextRunAt));
    assert.equal(dailyParts, '06');
    assert.equal(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', weekday: 'long' }).format(new Date(scheduleInfo(tasks[1]).nextRunAt)), 'Monday');
    const monthly = new Date(scheduleInfo(tasks[2]).nextRunAt);
    assert([28, 29, 30, 31].includes(Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', day: 'numeric' }).format(monthly))));
    const before = scheduleInfo(tasks[0]).nextRunAt;
    handler('put', '/:id')({ params: { id: tasks[0].id }, body: { cron: '0 18 * * *' }, userId: 'u' }, { json() {} });
    assert.notEqual(scheduleInfo(tasks[0]).nextRunAt, before);
    handler('put', '/:id')({ params: { id: tasks[0].id }, body: { enabled: false }, userId: 'u' }, { json() {} });
    assert.deepEqual(scheduleInfo(tasks[0]), { nextRunAt: null, nextRunReason: '已停用' });
  } finally { for (const task of tasks) handler('delete', '/:id')({ params: { id: task.id }, userId: 'u' }, { json() {} }); }
});


test('connection slots bound parallel accounts without real network traffic', async () => {
  let active = 0; let peak = 0;
  const manager = { gameData: new Map(), getWebSocketStatus: () => 'disconnected', async connectWithRetry() { active++; peak = Math.max(peak, active); return true; }, async sendMessageWithPromise() { return {}; }, disconnect() { active--; } };
  const tokens = ['a', 'b', 'c', 'd'].map(id => ({ id, name: id }));
  const deps = createServerDeps(manager, { getAllTokens: () => tokens, getKV() {} }, 'u', { tokenIds: tokens.map(t => t.id), maxActive: 2 });
  await Promise.all(tokens.map(async token => { await deps.ensureConnection(token.id); deps.tokenStore.closeWebSocketConnection(token.id); deps.releaseConnectionSlot(); }));
  assert.equal(peak, 2); assert.equal(active, 0);
});


test('daily batch finishes and closes each account before starting the next', async () => {
  const deps = fixture(['a', 'b']); const order = [];
  deps.selectedTokens = { value: ['a', 'b'] };
  deps.ensureConnection = async id => order.push(`connect-${id}`);
  deps.releaseConnectionSlot = () => {};
  deps.loadSettings = async () => ({});
  deps.tokenStore.closeWebSocketConnection = id => order.push(`close-${id}`);
  const original = DailyTaskRunner.prototype.run;
  DailyTaskRunner.prototype.run = async function(id) { order.push(`run-${id}`); return { status: id === 'a' ? 'ok' : 'error', steps: [{ name: '模拟步骤', status: id === 'a' ? 'ok' : 'error' }] }; };
  try {
    const result = await executeSelectedTasks({ tokenIds: ['a', 'b'], settings: { selectedTasks: ['startBatch'] } }, deps, {});
    assert.deepEqual(order, ['connect-a', 'run-a', 'close-a', 'connect-b', 'run-b', 'close-b']);
    assert.equal(result.status, 'partial');
    assert.equal(result.results[0].accounts.details.length, 2);
  } finally { DailyTaskRunner.prototype.run = original; }
});
