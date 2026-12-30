/**
 * 竞技场、补齐类任务
 * 包含: batcharenafight, batchTopUpFish, batchTopUpArena
 */

import { FISH_TARGET, ARENA_TARGET } from "./constants.js";
import { getDailyFreeArenaRemaining } from "../../../src/utils/dailyArena.js";
import { pickArenaTargetId as pickBatchArenaTarget } from "../../../src/utils/batch/connectionManager.js";
import { runAccountBatch } from "../../../src/utils/batch/runAccountBatch.js";
import { claimFishingPoints, readItemStock as readInventory, readTaskRole as readTopUpRole, taskCommandError as topUpError, waitForTask as wait } from "./taskState.js";

async function readMonthlyCount(send, type) {
  const result = await send('activity_get', {}, 10000);
  const activity = result?.activity ?? result?.body?.activity ?? result?.data?.activity ?? result;
  if (!activity?.myMonthInfo && !activity?.myArenaInfo) throw new Error('游戏未返回可确认的月度进度');
  const count = Number((type === 'fish' ? activity.myMonthInfo?.[2]?.num : activity.myArenaInfo?.num) ?? 0);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('月度进度无效');
  return count;
}

function topUpOutcome(label, initial, current, target, steps, detail) {
  const issues = steps.filter(step => step.status === 'error' || step.status === 'unverified');
  const confirmed = current >= target;
  const uncertain = issues.some(step => step.status === 'unverified');
  let status = confirmed ? 'ok' : 'incomplete';
  if (issues.length) {
    if (confirmed || (current > initial && !uncertain)) status = 'partial';
    else status = uncertain ? 'unverified' : 'error';
  }
  const reason = [`月度${label}进度 ${current}/${target}`, detail, ...issues.map(step => `${step.name}：${step.reason}`)]
    .filter(Boolean).join('；');
  return { status, reason, steps };
}

async function readArenaAttempts(tokenStore, tokenId) {
  const response = await tokenStore.sendGetRoleInfo(tokenId);
  const role = response?.role ?? response?.body?.role ?? response?.data?.role;
  if (!role) throw new Error('无法读取竞技场角色状态');
  const quantity = Number(role.items?.[1007]?.quantity ?? 0);
  const tickets = role.items && Number.isInteger(quantity) && quantity >= 0 ? quantity : null;
  let free = null;
  try { free = getDailyFreeArenaRemaining(role); }
  catch { /* 角色数据未提供可确认的免费次数。 */ }
  const dailyTime = Number(role.dailyTask?.dailyTime);
  return { free, tickets, dailyTime: dailyTime > 0 ? dailyTime : null };
}

async function verifyArenaFight(before, readAttempts, delay) {
  let reason;
  for (let check = 0; check < 2; check++) {
    await new Promise(resolve => setTimeout(resolve, delay));
    try {
      const latest = await readAttempts();
      if (before.dailyTime && latest.dailyTime && before.dailyTime !== latest.dailyTime) {
        return { reason: '游戏已重置每日任务，无法确认本场次数' };
      }
      const sameDay = before.dailyTime && before.dailyTime === latest.dailyTime;
      const usedFree = sameDay && before.free !== null && latest.free !== null && latest.free < before.free;
      const usedTicket = before.tickets !== null && latest.tickets !== null && latest.tickets < before.tickets;
      if (usedFree || usedTicket) return { latest };
      reason = '游戏未确认免费次数或门票变化';
    } catch (error) {
      reason = `复查竞技场次数失败：${error.message}`;
    }
  }
  return { reason };
}

/**
 * 创建竞技场、补齐类任务执行器
 * @param {Object} deps - 依赖项
 * @returns {Object} 任务函数集合
 */
export function createTasksArena(deps) {
  const {
    selectedTokens,
    tokens,
    tokenStatus,
    isRunning,
    shouldStop,
    ensureConnection,
    releaseConnectionSlot,
    connectionQueue,
    batchSettings,
    tokenStore,
    addLog,
    currentRunningTokenId,
    currentSettings,
    isTodayAvailable,
    calculateMonthProgress,
    delayConfig,
    loadSettings,
  } = deps;

  /**
   * 一键竞技场战斗3次
   */
  const batcharenafight = async () => {
    if (!selectedTokens.value.length) return;
    isRunning.value = true;
    shouldStop.value = false;
    deps.accountOutcomes ||= {};

    try {
      await Promise.all(selectedTokens.value.map(async tokenId => {
        tokenStatus.value[tokenId] = 'running';
        const arena = { planned: null, confirmed: 0 };
        const outcome = { status: 'unverified', reason: '竞技场未确认', arena };
        const readAttempts = () => readArenaAttempts(tokenStore, tokenId);
        const send = (command, params = {}, timeout, options) => tokenStore.sendMessageWithPromise(tokenId, command, params, timeout, options);
        let originalFormation;
        let switched = false;
        try {
          await ensureConnection(tokenId);
          let attempts = await readAttempts();
          arena.planned = Math.min(3, (attempts.free ?? 0) + (attempts.tickets ?? 0));
          if (!arena.planned) {
            const known = attempts.free !== null && attempts.tickets !== null;
            outcome.status = known ? 'skip' : 'unverified';
            outcome.reason = known ? '没有可用免费次数或门票' : '无法确认可用免费次数或门票';
            return;
          }

          const settings = (await loadSettings?.(tokenId)) || currentSettings.value;
          const targetFormation = Number(settings?.arenaFormation ?? currentSettings.value?.arenaFormation ?? 1);
          const teamInfo = await send('presetteam_getinfo', {}, 5000);
          originalFormation = Number(teamInfo?.presetTeamInfo?.useTeamId);
          if (!Number.isInteger(originalFormation) || originalFormation <= 0) throw new Error('无法确认原竞技场阵容');
          if (originalFormation !== targetFormation) {
            await send('presetteam_saveteam', { teamId: targetFormation }, 5000);
            switched = true;
          }
          await tokenStore.prepareBattleVersion?.(tokenId);
          let revision = tokenStore.connectionRevision?.();
          await send('arena_startarea');

          while (arena.confirmed < arena.planned) {
            if (shouldStop.value || !(attempts.free > 0 || attempts.tickets > 0)) {
              outcome.status = 'incomplete';
              outcome.reason = shouldStop.value ? '竞技场已停止' : '剩余免费次数或门票不足';
              return;
            }
            if (tokenStore.connectionRevision && tokenStore.connectionRevision() !== revision) {
              await tokenStore.prepareBattleVersion?.(tokenId);
              revision = tokenStore.connectionRevision();
              await send('arena_startarea');
            }
            const targetId = pickBatchArenaTarget(await send('arena_getareatarget'));
            if (!targetId) {
              outcome.status = 'incomplete';
              outcome.reason = '未找到可用的竞技场对手';
              return;
            }
            let fightError;
            try {
              await send('fight_startareaarena', { targetId }, 10000, {
                requireBattleVersion: true,
                validateBeforeSend() {
                  if (tokenStore.connectionRevision && tokenStore.connectionRevision() !== revision) {
                    throw Object.assign(new Error('取到对手后连接已变更，未提交战斗'), { requestSent: false });
                  }
                },
              });
            } catch (error) { fightError = error; }
            if (fightError && topUpError('提交竞技场战斗', fightError).status !== 'unverified') throw fightError;

            const { latest, reason } = await verifyArenaFight(attempts, readAttempts, delayConfig.battle);
            if (!latest) {
              outcome.reason = fightError ? `${fightError.message}；${reason}` : reason;
              return;
            }
            attempts = latest;
            arena.confirmed++;
          }
          outcome.status = 'ok';
          outcome.reason = `游戏已确认 ${arena.confirmed} 场竞技场战斗`;
        } catch (error) {
          outcome.status = arena.confirmed ? 'partial' : error.runStopped ? 'skip' : 'error';
          outcome.reason = error.message;
        } finally {
          if (switched) {
            try {
              if (shouldStop.value && tokenStore.restoreFormation) await tokenStore.restoreFormation(tokenId, originalFormation);
              else await send('presetteam_saveteam', { teamId: originalFormation }, 5000);
            }
            catch (error) {
              if (outcome.status === 'ok') outcome.status = 'partial';
              outcome.reason += `；还原阵容失败：${error.message}`;
            }
          }
          deps.accountOutcomes[tokenId] = outcome;
          tokenStatus.value[tokenId] = outcome.status === 'ok' ? 'completed' : outcome.status === 'skip' ? 'skipped' : 'failed';
          const tokenName = tokens.value.find(token => token.id === tokenId)?.name || tokenId;
          addLog({ time: new Date().toLocaleTimeString(), message: `${tokenName} 竞技场：${outcome.reason}`, type: outcome.status === 'ok' ? 'success' : 'info' });
          tokenStore.closeWebSocketConnection(tokenId);
          releaseConnectionSlot();
        }
      }));
    } finally {
      isRunning.value = false;
      currentRunningTokenId.value = null;
    }
  };


  const runTopUp = (name, operation) => {
    deps.accountOutcomes ||= {};
    return runAccountBatch(deps, name, async context => {
      try { return await operation(context); }
      finally {
        tokenStore.closeWebSocketConnection(context.tokenId);
        releaseConnectionSlot();
      }
    });
  };

  const batchTopUpFish = () => runTopUp('钓鱼补齐', async ({ tokenId, send, stopped }) => {
    const target = Math.ceil(calculateMonthProgress() * FISH_TARGET);
    const initial = await readMonthlyCount(send, 'fish');
    if (initial >= target) return { status: 'ok', reason: `月度钓鱼进度 ${initial}/${target}，已达标` };

    let current = initial;
    const steps = [];
    const role = await readTopUpRole(tokenStore, tokenId);
    const lastFree = Number(role.statisticsTime?.['artifact:normal:lottery:time'] || 0);
    const lottery = (count, timeout) => send('artifact_lottery', { lotteryNumber: count, newFree: true, type: 1 }, timeout);
    let wrote = false;
    let uncertain = false;
    let shortage = '';

    if (isTodayAvailable(lastFree)) {
      for (let left = Math.min(3, target - initial); left > 0 && !stopped(); left--) {
        try {
          wrote = true;
          await lottery(1, 8000);
          await wait(delayConfig.action);
        } catch (error) {
          const step = topUpError('免费钓鱼', error);
          steps.push(step);
          uncertain = step.status === 'unverified';
          break;
        }
      }
      if (wrote) current = await readMonthlyCount(send, 'fish');
    }
    if (!stopped() && !uncertain && current < target) {
      const rods = readInventory(wrote ? await readTopUpRole(tokenStore, tokenId) : role, 1011);
      let remaining = Math.min(target - current, rods);
      if (remaining < target - current) shortage = '普通鱼竿不足';
      let rodsUsed = 0;
      while (remaining > 0 && !stopped()) {
        const count = Math.min(10, remaining);
        try {
          wrote = true;
          await lottery(count, 12000);
          remaining -= count;
          rodsUsed += count;
          if (remaining && !stopped()) await wait(delayConfig.battle);
        } catch (error) {
          steps.push(topUpError('使用普通鱼竿钓鱼', error));
          break;
        }
        if (remaining && rodsUsed % 50 === 0 && !stopped()) {
          const stock = readInventory(await readTopUpRole(tokenStore, tokenId), 1011);
          if (stock < remaining) shortage = '普通鱼竿不足';
          remaining = Math.min(remaining, stock);
        }
      }
      if (wrote) current = await readMonthlyCount(send, 'fish');
    }

    if (wrote && !stopped()) {
      steps.push(...await claimFishingPoints({ readRole: () => readTopUpRole(tokenStore, tokenId), send, stopped }));
    }
    return topUpOutcome('钓鱼', initial, current, target, steps, stopped() ? '用户停止本轮' : shortage);
  });

  const batchTopUpArena = () => runTopUp('竞技场补齐', async ({ tokenId, send, stopped }) => {
    const hour = new Date(Date.now() + 8 * 3600000).getUTCHours();
    if (hour < 6 || hour >= 22) return { status: 'skip', reason: '竞技场未开放（北京时间 06:00–22:00）' };
    const target = Math.ceil(calculateMonthProgress() * ARENA_TARGET);
    const initial = await readMonthlyCount(send, 'arena');
    if (initial >= target) return { status: 'ok', reason: `月度竞技场进度 ${initial}/${target}，已达标` };

    let current = initial;
    let tickets = readInventory(await readTopUpRole(tokenStore, tokenId), 1007);
    if (!tickets) return topUpOutcome('竞技场', initial, current, target, [], '没有咸神门票');

    const settings = (await loadSettings?.(tokenId)) || currentSettings.value;
    const desiredFormation = Number(settings?.arenaFormation ?? 1);
    const steps = [];
    let originalFormation;
    let switched = false;
    let remainingAttempts = 100;
    let stoppedReason = '';

    try {
      const info = await send('presetteam_getinfo', {}, 5000);
      originalFormation = Number(info?.presetTeamInfo?.useTeamId);
      if (!Number.isInteger(originalFormation) || originalFormation < 1) throw new Error('无法确认原竞技场阵容');
      if (originalFormation !== desiredFormation) {
        await send('presetteam_saveteam', { teamId: desiredFormation }, 5000);
        switched = true;
      }
      await tokenStore.prepareBattleVersion?.(tokenId);
      let revision = tokenStore.connectionRevision?.();
      await send('arena_startarea', {}, 6000);

      while (current < target && tickets && remainingAttempts && !stopped()) {
        const plan = Math.min(Math.ceil(Math.min(target - current, tickets) / 2), remainingAttempts);
        const before = current;
        let submitted = false;
        let halted = false;
        for (let fight = 0; fight < plan && !stopped(); fight++) {
          try {
            if (tokenStore.connectionRevision && tokenStore.connectionRevision() !== revision) {
              await tokenStore.prepareBattleVersion?.(tokenId);
              revision = tokenStore.connectionRevision();
              await send('arena_startarea', {}, 6000);
            }
            const targetId = pickBatchArenaTarget(await send('arena_getareatarget', {}, 8000));
            if (!targetId) {
              stoppedReason = '未找到可用的竞技场对手';
              halted = true;
              break;
            }
            remainingAttempts--;
            try {
              await tokenStore.sendMessageWithPromise(tokenId, 'fight_startareaarena', { targetId }, 15000, {
                requireBattleVersion: true,
                validateBeforeSend() {
                  if (tokenStore.connectionRevision && tokenStore.connectionRevision() !== revision) {
                    throw Object.assign(new Error('取到对手后连接已变更，未提交战斗'), { requestSent: false });
                  }
                },
              });
              submitted = true;
            } catch (error) {
              submitted ||= error.requestSent !== false;
              steps.push(topUpError('提交竞技场战斗', error));
              halted = true;
              break;
            }
            if (!stopped()) await wait(delayConfig.refresh);
          } catch (error) {
            steps.push(topUpError('准备或获取竞技场对手', error));
            halted = true;
            break;
          }
        }
        if (submitted) {
          current = await readMonthlyCount(send, 'arena');
          if (current <= before && !stopped()) current = await readMonthlyCount(send, 'arena');
        }
        if (halted || stopped() || current >= target) break;
        if (current <= before) {
          stoppedReason = '回读未确认月度竞技场进度增长';
          break;
        }
        tickets = readInventory(await readTopUpRole(tokenStore, tokenId), 1007);
      }
      if (!stoppedReason && !tickets) stoppedReason = '咸神门票不足';
      if (!stoppedReason && !remainingAttempts) stoppedReason = '达到单轮战斗上限';
    } catch (error) {
      steps.push(topUpError('竞技场补齐', error));
    } finally {
      if (switched) {
        try {
          if (stopped() && tokenStore.restoreFormation) await tokenStore.restoreFormation(tokenId, originalFormation);
          else await send('presetteam_saveteam', { teamId: originalFormation }, 5000);
        } catch (error) { steps.push(topUpError('还原竞技场阵容', error)); }
      }
    }
    return topUpOutcome('竞技场', initial, current, target, steps, stopped() ? '用户停止本轮' : stoppedReason);
  });

  return {
    batcharenafight,
    batchTopUpFish,
    batchTopUpArena,
  };
}