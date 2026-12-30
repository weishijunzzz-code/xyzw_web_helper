import { gameErrorCode } from '../accountSessions.js';

export const waitForTask = ms => ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve();

export async function readTaskRole(tokenStore, tokenId) {
  const response = await tokenStore.sendGetRoleInfo(tokenId);
  const role = response?.role ?? response?.body?.role ?? response?.data?.role;
  if (!role) throw new Error('无法确认角色信息');
  return role;
}

export function readItemStock(role, itemId) {
  if (!role.items) throw new Error('无法确认道具库存');
  const count = Number(role.items[itemId]?.quantity ?? 0);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('道具库存无效');
  return count;
}

export function taskCommandError(name, error) {
  const code = gameErrorCode(error);
  const rejected = error.serverRejected || Number.isFinite(code) || /服务器错误|server error/i.test(error.message);
  const status = error.runStopped ? 'skip' : rejected || error.requestSent === false ? 'error' : 'unverified';
  const reason = code === 200750 ? '服务器错误 200750：竞技场战斗异常，请稍后重试' : error.message;
  return { name, status, reason };
}

export async function claimFishingPoints({ readRole, send, stopped }) {
  let points = 0;
  let readError;
  await waitForTask(1000);
  for (let check = 0; check < 3 && !stopped(); check++) {
    try {
      const role = await readRole();
      const value = Number(role.statistics?.['artifact:point'] ?? 0);
      if (!Number.isSafeInteger(value) || value < 0) throw new Error('钓鱼积分无效');
      points = value;
      readError = undefined;
      if (points >= 20) break;
    } catch (error) { readError = error; }
    if (check < 2 && !stopped()) await waitForTask(1500);
  }
  if (readError) return [taskCommandError('读取钓鱼积分', readError)];

  const steps = [];
  for (let left = Math.floor(points / 20); left > 0 && !stopped(); left--) {
    try {
      await send('artifact_exchange', {}, 3000);
      steps.push({ name: '领取金鱼竿奖励', status: 'ok', reason: '游戏已响应' });
      if (left > 1 && !stopped()) await waitForTask(500);
    } catch (error) {
      steps.push(taskCommandError('领取金鱼竿奖励', error));
      break;
    }
  }
  return steps;
}
