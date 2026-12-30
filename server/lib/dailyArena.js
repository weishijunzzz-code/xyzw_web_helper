import { getDailyFreeArenaRemaining, pickArenaTargetId } from '../../src/utils/dailyArena.js';
import { gameErrorCode } from './accountSessions.js';

export async function runCloudDailyArena({ readRole, prepare, command, revision, stopped = () => false, pause, validateDay }) {
  const arena = { planned: null, confirmed: 0 };
  let stage = '读取免费次数';
  const outcome = (status, reason) => ({ status, reason, arena: { ...arena }, stage });
  let failure;
  try {
    const first = await readRole();
    const day = Number(first?.dailyTask?.dailyTime);
    let remaining = getDailyFreeArenaRemaining(first);
    arena.planned = remaining;
    if (!remaining) return outcome('skip', '游戏已确认今日竞技场免费次数已用完');

    let enteredRevision;
    let restart = true;
    let retried = false;
    while (remaining > 0 && !stopped()) {
      validateDay();
      if (restart || (revision && revision() !== enteredRevision)) {
        stage = '准备战斗版本与阵容';
        await prepare();
        enteredRevision = revision?.();
        stage = '进入竞技场';
        await command('arena_startarea', {}, stage);
        restart = false;
      }
      stage = '获取竞技场对手';
      const targetId = pickArenaTargetId(await command('arena_getareatarget', {}, stage));
      if (!targetId) return outcome('incomplete', '未找到可用的竞技场对手');

      stage = '提交竞技场战斗';
      failure = undefined;
      try {
        await command('fight_startareaarena', { targetId }, stage, 10000, {
          requireBattleVersion: true,
          reconcileArena: true,
          validateBeforeSend() {
            if (revision && revision() !== enteredRevision) {
              throw Object.assign(new Error('竞技场连接已变更，未提交本场'), { requestSent: false, arenaConnectionChanged: true });
            }
          },
        });
      } catch (error) {
        if (error.dailyReset || error.runStopped) throw error;
        failure = error;
        if (error.requestSent === false) {
          if (!retried && (error.arenaConnectionChanged || (revision && revision() !== enteredRevision))) {
            retried = true;
            restart = true;
            continue;
          }
          throw error;
        }
        const code = gameErrorCode(error);
        if (Number.isFinite(code) && code !== 200750) throw error;
      }

      stage = '回读竞技场免费次数';
      let latest;
      let checkError;
      for (let check = 0; check < 2; check++) {
        if (check === 0 || !stopped()) await pause(1000);
        try {
          const role = await readRole();
          if (Number(role?.dailyTask?.dailyTime) !== day) return outcome('unverified', '游戏日已重置，无法确认本场战斗');
          latest = getDailyFreeArenaRemaining(role);
          checkError = undefined;
          if (latest < remaining || stopped()) break;
        } catch (error) {
          if (error.dailyReset) return outcome('unverified', error.message);
          checkError = error;
        }
      }
      if (latest < remaining) {
        arena.confirmed++;
        remaining = latest;
        continue;
      }
      if (!stopped() && gameErrorCode(failure ?? {}) === 200750 && latest === remaining && !checkError && !retried) {
        retried = true;
        restart = true;
        continue;
      }
      if (failure && gameErrorCode(failure) === 200750) {
        stage = '提交竞技场战斗';
        return outcome(arena.confirmed ? 'partial' : 'error', `${stage}失败：200750 - 竞技场战斗异常，请稍后重试`);
      }
      const reason = checkError?.message || '游戏未确认免费次数变化';
      return outcome('unverified', failure ? `${failure.message}；${reason}` : reason);
    }
    if (stopped() && remaining > 0) return outcome(arena.confirmed ? 'partial' : 'skip', '用户停止本轮，剩余竞技场场次未执行');
    return outcome('ok', `游戏已确认 ${arena.confirmed} 场竞技场战斗`);
  } catch (error) {
    if (error.dailyReset) throw error;
    if (error.runStopped) return outcome(arena.confirmed ? 'partial' : 'skip', error.message);
    return outcome(arena.confirmed ? 'partial' : 'error', `${stage}失败：${error.message}`);
  }
}
