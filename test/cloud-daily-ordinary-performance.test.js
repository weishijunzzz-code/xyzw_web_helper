import assert from 'node:assert/strict';
import test from 'node:test';
import { DailyTaskRunner } from '../server/lib/dailyTaskRunner.js';

const claimSteps = ['福利签到', '俱乐部', '领取免费礼包', '领取永久卡礼包'];
const sweepSteps = [1, 2, 3].map(number => `领取免费扫荡卷 ${number}/3`);
const day = 1710000000;

function fixture(roleFields) {
  const calls = [];
  const role = { dailyTask: { dailyTime: day, complete: { 1: -1 }, dailyPoint: 0, weekPoint: 0, dailyReward: {}, weekReward: {} }, ...roleFields };
  const store = {
    getWebSocketStatus: () => 'connected',
    async sendGetRoleInfo() { return { role }; },
    async sendMessageWithPromise(_account, command, params) {
      calls.push([command, params]);
      return {};
    },
  };
  const config = { tasks: [{ id: 1, completeCondition: 1, completeValue: 1 }], dailyRewards: [], weeklyRewards: [] };
  const runner = new DailyTaskRunner(store, { commandDelay: 0, taskDelay: 0 }, { loadConfig: async () => config, wait: async () => {} });
  return { calls, run: retryStepNames => runner.run('account-a', {}, { retryStepNames }) };
}

test('cloud daily skips rewards and sweep tickets already received in the current game day', async () => {
  const stamp = day + 60;
  const game = fixture({ signInReward: { 1: stamp }, cardTime: { 1: { lastClaimTime: stamp }, 4003: { lastClaimTime: stamp } },
    statisticsTime: { 'legion:sign:in': stamp, 'genie:sweep:buy': stamp }, statistics: { 'genie:sweep:buy': 3 } });
  const result = await game.run([...claimSteps, ...sweepSteps]);
  assert.deepEqual(game.calls, []);
  assert.equal(result.steps.length, claimSteps.length + sweepSteps.length);
  assert(result.steps.every(step => step.status === 'skip'));
});

test('cloud daily keeps requests eligible when the snapshot is stale or lacks sweep count', async () => {
  const stale = day - 1;
  const stamp = day + 60;
  const game = fixture({ signInReward: { 1: stale }, cardTime: { 1: { lastClaimTime: stale }, 4003: { lastClaimTime: stale } },
    statisticsTime: { 'legion:sign:in': stale, 'genie:sweep:buy': stamp } });
  const result = await game.run([...claimSteps, ...sweepSteps]);
  assert.deepEqual(game.calls, [
    ['system_signinreward', {}], ['legion_signin', {}], ['card_claimreward', {}], ['card_claimreward', { cardId: 4003 }],
    ...sweepSteps.map(() => ['genie_buysweep', {}]),
  ]);
  assert(result.steps.every(step => step.status === 'ok'));
});

test('cloud daily sends only the remaining sweep ticket even when retry uses an older ordinal', async () => {
  const fields = { statistics: { 'genie:sweep:buy': 2 }, statisticsTime: { 'genie:sweep:buy': day + 60 } };
  const full = fixture(fields);
  const retried = fixture(fields);
  const fullResult = await full.run();
  const retryResult = await retried.run([sweepSteps[0], sweepSteps[1]]);
  assert.deepEqual(full.calls.filter(([command]) => command === 'genie_buysweep'), [['genie_buysweep', {}]]);
  assert.deepEqual(fullResult.steps.filter(step => sweepSteps.includes(step.name)).map(step => step.status), ['skip', 'skip', 'ok']);
  assert.deepEqual(retried.calls, [['genie_buysweep', {}]]);
  assert.deepEqual(retryResult.steps.map(({ name, status }) => [name, status]), [[sweepSteps[0], 'ok'], [sweepSteps[1], 'skip']]);
});
