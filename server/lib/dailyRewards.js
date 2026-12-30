import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { getClaimablePointRewards, getDailyTaskStates, loadDailyTaskConfig } from '../../src/utils/dailyTaskState.js';
import { gameErrorCode, isRateLimited } from './accountSessions.js';

// Capture the executing sources once so a file copied over a live process cannot change its version.
export const DAILY_REWARD_VERSION = createHash('sha256')
  .update(readFileSync(new URL(import.meta.url)))
  .update(readFileSync(new URL('./dailyTaskRunner.js', import.meta.url)))
  .update(readFileSync(new URL('./taskExecutor.js', import.meta.url)))
  .update(readFileSync(new URL('./scheduledRunQueue.js', import.meta.url)))
  .update(readFileSync(new URL('./accountSessions.js', import.meta.url)))
  .update(readFileSync(new URL('./gameManager.js', import.meta.url)))
  .update(readFileSync(new URL('./db.js', import.meta.url)))
  .update(readFileSync(new URL('./ownerStorage.js', import.meta.url)))
  .update(readFileSync(new URL('./xyzwWebSocket.js', import.meta.url)))
  .update(readFileSync(new URL('../../src/utils/cloudTaskConcurrency.js', import.meta.url)))
  .update(readFileSync(new URL('../../src/utils/dailyTaskState.js', import.meta.url)))
  .digest('hex');

export const DAILY_REWARD_CHECK = '复查每日任务和领奖';
export const DAILY_REWARD_CONFIG = '读取日常领奖配置';
export const isDailyRewardStep = name => /^(领取任务奖励\d+|领取(?:日常|周常)任务奖励(?: \d+)?)$/.test(name);
export const isDailyRewardSelectionStep = name => isDailyRewardStep(name) || name === DAILY_REWARD_CHECK || name === DAILY_REWARD_CONFIG;

const groups = [
  { name: '领取日常任务奖励', command: 'task_claimdailyreward', definitions: 'dailyRewards', claimed: 'dailyReward' },
  { name: '领取周常任务奖励', command: 'task_claimweekreward', definitions: 'weeklyRewards', claimed: 'weekReward', weekly: true },
];
const rewardReadSteps = ['回读任务积分', '回读日常档位', '回读周常档位'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function prefetchDailyConfig({ loadConfig = loadDailyTaskConfig, clock = () => performance.now() } = {}) {
  let elapsed = 0;
  let startedAt;
  async function load() {
    startedAt = clock();
    try { return await loadConfig(); }
    finally {
      elapsed += clock() - startedAt;
      startedAt = undefined;
    }
  }
  const first = load().then(config => ({ config }), error => ({ error }));
  let usedFirst = false;
  return {
    async forProgress() {
      let timeout;
      try {
        const result = await Promise.race([first, new Promise(resolve => { timeout = setTimeout(resolve, 2000); })]);
        return result?.config;
      } finally { clearTimeout(timeout); }
    },
    async forRewards() {
      if (usedFirst) return load();
      usedFirst = true;
      const result = await first;
      if ('error' in result) throw result.error;
      return result.config;
    },
    elapsedMs: () => Math.round(elapsed + (startedAt == null ? 0 : clock() - startedAt)),
  };
}

export async function reconcileDailyRewards({ readRole, claim, selection, checkOnly, loadConfig = loadDailyTaskConfig, wait = sleep,
  measure = (_name, execute) => execute(), stopped = () => false }) {
  const steps = new Map();
  const attempts = new Map();
  const selected = selection && new Set(selection);
  const readOnly = new Set(checkOnly);
  let usedRecovery = false;
  const all = !selected || selected.has(DAILY_REWARD_CHECK) || selected.has(DAILY_REWARD_CONFIG);
  let config;
  try {
    try { config = await loadConfig(); }
    catch (error) {
      if (error.status && error.status < 500 && error.status !== 429) throw error;
      await wait(1000);
      config = await loadConfig();
    }
  } catch (error) {
    const reason = `本账号领奖未执行，读取配置失败：${error.message}`;
    return (all ? [DAILY_REWARD_CONFIG] : selection).map(name => ({ name, stage: 'configuration', status: 'error', attempted: false, reason }));
  }

  const snapshot = role => {
    const daily = role.dailyTask;
    const tasks = getDailyTaskStates(role, config);
    return {
      tasks,
      phases: [tasks.map(task => ({
        name: `领取任务奖励${task.id}`,
        command: 'task_claimdailypoint', params: { taskId: task.id }, status: task.status,
      })), ...groups.map(group => {
        const eligible = new Set(getClaimablePointRewards(daily, config[group.definitions], group.weekly));
        return config[group.definitions].map(({ id }) => ({
          name: `${group.name} ${id}`, group: group.name, command: group.command, params: { rewardId: id },
          status: daily[group.claimed][id] === true ? 'claimed' : eligible.has(id) ? 'claimable' : 'pending',
        }));
      })],
    };
  };
  const includes = item => all || selected.has(item.name) || selected.has(item.group);
  const checkItem = item => readOnly.has(item.name) || readOnly.has(item.group);
  const canClaim = item => !stopped() && includes(item) && item.status === 'claimable' &&
    !attempts.has(item.name) && !steps.has(item.name) && !checkItem(item);
  const record = (name, status, reason, { requestSent = false, serverRejected = false, verified = false, attempted = requestSent } = {}) =>
    steps.set(name, { name, stage: 'reward', status, reason, attempted, requestSent, serverRejected, verified });
  let current;
  async function readState() {
    try {
      try { return await readRole(); }
      catch (error) {
        if (!isRateLimited(error) || usedRecovery) throw error;
        usedRecovery = true;
        // The account send queue already owns the remaining cooldown.
        return await readRole({ retryRateLimitedRead: false });
      }
    } catch (error) {
      error.rewardStateRead = true;
      throw error;
    }
  }
  const read = async (name = '读取日常领奖状态') => {
    const fresh = snapshot(await measure(name, readState));
    for (const item of fresh.phases.flat().filter(includes)) {
      if (item.status === 'claimed' && (attempts.has(item.name) || checkItem(item))) {
        record(item.name, 'ok', '游戏已确认领取', { ...attempts.get(item.name), verified: true });
      }
    }
    return fresh;
  };
  try {
    current = await read();
    for (let round = 0; round < 2 && !stopped(); round++) {
      let verifyBothTiers = false;
      for (let phase = 0; phase < current.phases.length; phase++) {
        let sent = false;
        let allAcknowledged = true;
        for (const item of current.phases[phase]) {
          if (stopped()) break;
          if (!canClaim(item)) continue;
          const validateRetry = async () => {
            const fresh = (await read()).phases[phase].find(entry => entry.name === item.name);
            if (fresh.status !== 'claimable') {
              throw Object.assign(new Error('复核时奖励状态已变化'), { requestSent: false });
            }
          };
          const result = { requestSent: true, serverRejected: false };
          attempts.set(item.name, result);
          try { await measure(item.name, () => claim(item, validateRetry)); }
          catch (error) {
            allAcknowledged = false;
            result.error = error;
            result.requestSent = error.requestSent !== false || error.priorRequestRejected === true;
            const rejected = !error.rewardStateRead && (Number.isFinite(gameErrorCode(error)) || /^(服务器错误|server error)/i.test(error.message));
            result.serverRejected = error.priorRequestRejected === true || (result.requestSent && rejected);
            if (error.dailyReset || error.rewardStateRead) throw error;
          }
          sent ||= result.requestSent;
        }
        if (!sent) continue;
        // Weekly eligibility can come from the same snapshot when daily tier requests all succeeded.
        if (phase === 1 && allAcknowledged && current.phases[2].some(canClaim)) {
          verifyBothTiers = true;
          continue;
        }
        current = await read(verifyBothTiers ? '回读日常和周常档位' : rewardReadSteps[phase]);
      }
      if (round === 0 && !stopped()) {
        const relevantItems = current.phases.flat().filter(includes);
        const alreadySettled = relevantItems.length > 0 && relevantItems.every(item => item.status === 'claimed');
        if (alreadySettled) break;
        await wait(1000);
        current = await read('复查日常领奖状态');
      }
    }
    for (const item of current.phases.flat().filter(includes)) {
      const result = attempts.get(item.name);
      if (item.status === 'claimed') {
        const confirmed = result?.requestSent || checkItem(item);
        record(item.name, confirmed ? 'ok' : 'skip', confirmed ? '游戏已确认领取' : '游戏已确认此前领取', { ...result, verified: true });
      } else if (checkItem(item)) {
        record(item.name, 'unverified', '上一轮领奖结果未确认，本轮已核对游戏状态', { attempted: true });
      } else if (result) {
        const unsentAfterStop = result.error?.runStopped && !result.requestSent;
        record(item.name, unsentAfterStop ? 'skip' : result.serverRejected ? 'error' : 'unverified', result.error?.message || '游戏尚未确认奖励到账', result);
      } else {
        record(item.name, 'skip', stopped() ? '用户停止本轮，尚未领取' : '当前积分或任务进度未达到领取条件');
      }
    }
    if (all) {
      const remaining = current.tasks.filter(task => task.status === 'pending').length;
      const pending = current.phases.map(phase => phase.filter(item => item.status === 'claimable').length);
      const review = remaining || pending.some(Boolean);
      record(DAILY_REWARD_CHECK, stopped() ? 'skip' : review ? 'incomplete' : 'ok', stopped() ? '用户停止本轮，已核对发出的领奖请求' : review
        ? `未完成任务 ${remaining} 项，待领任务积分 ${pending[0]} 项、日常奖励 ${pending[1]} 档、周常奖励 ${pending[2]} 档`
        : '游戏已确认本轮任务和领奖状态');
    }
  } catch (error) {
    const readReason = isRateLimited(error) ? `读取游戏状态仍被限频，待补领：${error.message}` : `领奖复查中止：${error.message}`;
    for (const [name, result] of attempts) {
      if (steps.has(name)) continue;
      record(name, result.serverRejected ? 'error' : 'unverified', result.error?.message || readReason, result);
    }
    const remaining = current?.phases.flat().filter(includes);
    if (remaining) {
      for (const item of remaining) {
        if (steps.has(item.name)) continue;
        if (item.status === 'claimed') record(item.name, 'skip', '游戏已确认此前领取', { verified: true });
        else if (checkItem(item)) record(item.name, 'unverified', readReason, { attempted: true });
        else if (item.status === 'claimable' || !all) record(item.name, 'incomplete', `待核对或补领，尚未发送：${readReason}`);
      }
    }
    if (all) record(DAILY_REWARD_CHECK, 'unverified', readReason);
    else if (!steps.size) for (const name of selection) record(name, 'unverified', readReason, { attempted: readOnly.has(name) });
  }
  return [...steps.values()];
}
