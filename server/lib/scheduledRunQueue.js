import { setTimeout as delay } from 'node:timers/promises';
import { createRun, getRun, saveRun } from './executionHistory.js';
import { aggregateStatus, persistedResult, scheduledItemKey, summarizeScheduledAccounts } from './executionResults.js';
import { gameLogger } from './logger.js';
import { DAILY_REWARD_VERSION } from './dailyRewards.js';

function retainInterruptedItems(progress) {
  const active = Array.isArray(progress.active) ? progress.active : [progress.active].filter(Boolean);
  const entries = [...progress.entries];
  const recorded = new Set(entries.map(({ task, account }) => scheduledItemKey(task, account.id)));
  for (const { task, id, name, stage } of active) {
    const key = scheduledItemKey(task, id);
    if (stage === 'preflight' || recorded.has(key)) continue;
    entries.push({ task, account: {
      id, name, status: 'unverified', stage: 'interrupted', reason: '执行途中中断，可能已有请求提交，需核对结果',
    } });
    recorded.add(key);
  }
  return { entries, active: [] };
}

async function executeRun(run, userId, db, gameManager, execute, onCheckpoint, stopSignal) {
  let pendingSave = Promise.resolve();
  const checkpoint = onCheckpoint ? {
    progress: run.progress,
    isStopped: () => Boolean(run.stopRequestedAt),
    stopSignal,
    onCheckpoint(progress) {
      pendingSave = pendingSave.then(() => onCheckpoint(progress));
      return pendingSave;
    },
  } : undefined;
  try {
    try {
      return persistedResult(await execute(structuredClone(run.snapshot), userId, db, gameManager, checkpoint));
    } finally {
      await pendingSave;
    }
  } catch (error) {
    if (run.progress) {
      const results = summarizeScheduledAccounts(run.snapshot, retainInterruptedItems(run.progress).entries, '本轮异常中断，尚未执行');
      return { ...persistedResult({ status: results.length ? aggregateStatus(results) : 'error', results }), error: error.message };
    }
    return { version: 2, status: 'error', success: false, error: error.message };
  }
}

function stoppedResult(run, completed) {
  const reason = run.startedAt ? '用户停止本轮，剩余步骤未执行' : '用户取消排队，未执行';
  const summary = completed?.summary;
  const entries = retainInterruptedItems(run.progress || { entries: [], active: [] }).entries;
  const results = summary?.results ?? summarizeScheduledAccounts(run.snapshot, entries, reason, true);
  return persistedResult({ ...summary, status: 'stopped', reason, results });
}

function finishRun(db, userId, run, result, updatePlan) {
  const lastResult = { ...result, runId: run.id, ...(run.dailyRewardVersion && { dailyRewardVersion: run.dailyRewardVersion }) };
  const finishedAt = new Date().toISOString();
  const record = { ...run, state: 'finished', finishedAt, result: lastResult };
  delete record.progress;
  saveRun(db, userId, record);
  if (updatePlan && !run.parentRunId) db.updateScheduledTask(run.taskId, { lastRun: finishedAt, lastResult }, userId);
  return lastResult;
}

function notifyComplete(gameManager, userId, run, result) {
  gameLogger.info(`[云端任务] 结束: ${run.name}, 状态: ${result.status}, 记录: ${run.id}`);
  try {
    gameManager.push?.taskComplete?.(null, run.name, { taskId: run.taskId, status: result.status, runId: run.id, persisted: true }, userId);
  } catch (error) {
    gameLogger.warn(`结果已保存，完成通知发送失败: ${error.message}`);
  }
}

export async function executeAndPersistRun(task, userId, db, gameManager, execute, suppliedRun = null) {
  const run = suppliedRun || createRun(db, userId, task);
  run.dailyRewardVersion = DAILY_REWARD_VERSION;
  saveRun(db, userId, run);
  const result = await executeRun(run, userId, db, gameManager, execute);
  const lastResult = finishRun(db, userId, run, result, true);
  notifyComplete(gameManager, userId, run, lastResult);
  return lastResult;
}

const selectionKey = selection => JSON.stringify(selection.map(({ tokenId, task }) => JSON.stringify([tokenId, task])).sort());

export function createScheduledRunQueue(db, gameManager, execute) {
  const working = new Set();
  const running = new Map();

  async function saveProgress(userId, run, progress) {
    for (;;) {
      try {
        saveRun(db, userId, { ...run, progress });
        run.progress = progress;
        return;
      } catch (error) {
        gameLogger.error(`[云端任务] 账号进度保存失败，将重试: ${error.message}`);
        await delay(5000, undefined, { ref: false });
      }
    }
  }

  function notifyState(userId, run) {
    try {
      gameManager.push?.scheduledRunState?.(userId, run.taskId, run.id, run.state);
    } catch (error) {
      gameLogger.warn(`队列状态通知发送失败: ${error.message}`);
    }
  }

  async function drain(userId) {
    let completed = null;
    try {
      for (;;) {
        try {
          if (completed) {
            const { run, result } = completed;
            const lastResult = db.scheduledRunTransaction(() => {
              const saved = finishRun(db, userId, run, run.stopRequestedAt ? stoppedResult(run, result) : result, true);
              db.removeScheduledRunFromQueue(userId, run.id);
              return saved;
            });
            completed = null;
            running.delete(run.id);
            notifyComplete(gameManager, userId, run, lastResult);
            continue;
          }

          const next = db.nextScheduledRun(userId);
          if (!next) return;
          const run = getRun(db, userId, next.taskId, next.runId);
          if (!run) {
            gameLogger.error(`[云端任务] 队列中的执行记录不存在: ${next.runId}`);
            db.removeScheduledRunFromQueue(userId, next.runId);
            continue;
          }
          if (run.stopRequestedAt) {
            completed = { run, result: stoppedResult(run) };
            continue;
          }
          if (next.state === 'running' && !run.progress) {
            completed = { run, result: persistedResult({ status: 'unverified', reason: '服务重启时本轮执行已开始，执行结果未确认' }) };
            continue;
          }

          run.state = 'running';
          run.startedAt ||= new Date().toISOString();
          run.dailyRewardVersion = DAILY_REWARD_VERSION;
          run.progress = retainInterruptedItems(run.progress || { active: [], entries: [] });
          db.scheduledRunTransaction(() => {
            saveRun(db, userId, run);
            db.startScheduledRun(userId, run.id);
          });
          const stopController = new AbortController();
          running.set(run.id, { run, stopController });
          notifyState(userId, run);
          const result = await executeRun(run, userId, db, gameManager, execute,
            progress => saveProgress(userId, run, progress), stopController.signal);
          completed = { run, result };
        } catch (error) {
          // Keep a completed outcome in memory until the commit succeeds, without running it again.
          gameLogger.error(`[云端任务] 队列写入或读取失败，将重试: ${error.message}`);
          await delay(5000, undefined, { ref: false });
        }
      }
    } finally {
      working.delete(userId);
    }
  }

  function wake(userId) {
    if (working.has(userId)) return;
    working.add(userId);
    void drain(userId);
  }

  function submit(userId, task, { source, parentRunId = null, selection = null }) {
    const submission = db.scheduledRunTransaction(() => {
      if (source !== 'cron') {
        const key = selection ? selectionKey(selection) : null;
        for (const entry of db.listScheduledRunQueue(userId, task.id)) {
          if (source === 'manual' && entry.source !== 'retry') {
            return { status: 'already_running', runId: entry.runId, state: entry.state };
          }
          if (source !== 'retry' || entry.source !== 'retry') continue;
          const existing = getRun(db, userId, task.id, entry.runId);
          if (existing?.parentRunId === parentRunId && selectionKey(existing.selection) === key) {
            return { status: 'already_running', runId: entry.runId, state: entry.state };
          }
        }
      }
      const waiting = working.has(userId) || Boolean(db.nextScheduledRun(userId));
      const run = createRun(db, userId, task, { source, parentRunId, selection });
      db.enqueueScheduledRun(userId, task.id, run.id, source);
      return { status: waiting ? 'queued' : 'started', runId: run.id, run };
    });

    if (submission.run) notifyState(userId, submission.run);
    wake(userId);
    const { run, ...response } = submission;
    return response;
  }

  // The caller wraps plan changes and cancellation in the same transaction.
  function cancelQueued(userId, taskId, cronOnly = false) {
    const reason = cronOnly ? '计划已停用，取消等待中的定时执行' : '计划已删除，取消等待中的执行';
    for (const entry of db.listScheduledRunQueue(userId, taskId)) {
      if (entry.state !== 'queued' || (cronOnly && entry.source !== 'cron')) continue;
      const run = getRun(db, userId, taskId, entry.runId);
      if (run) finishRun(db, userId, run, persistedResult({ status: 'skip', reason }), false);
      db.removeScheduledRunFromQueue(userId, entry.runId);
    }
  }

  function stop(userId, taskId, runId) {
    const response = db.scheduledRunTransaction(() => {
      const run = getRun(db, userId, taskId, runId);
      if (!run) return null;
      if (run.state === 'finished') return { runId, state: 'finished', status: run.result?.status };
      const entry = db.listScheduledRunQueue(userId, taskId).find(row => row.runId === runId);
      if (!entry) return null;
      if (run.stopRequestedAt) return { runId, state: 'stopping' };
      run.stopRequestedAt = new Date().toISOString();
      if (entry.state === 'queued') {
        const result = finishRun(db, userId, run, stoppedResult(run), false);
        db.removeScheduledRunFromQueue(userId, runId);
        return { runId, state: 'finished', status: 'stopped', canceled: { run, result } };
      }
      saveRun(db, userId, run);
      return { runId, state: 'stopping', requestedAt: run.stopRequestedAt };
    });
    if (!response) return null;
    const { canceled, requestedAt, ...result } = response;
    if (requestedAt) {
      const live = running.get(runId);
      if (live) {
        live.run.stopRequestedAt = requestedAt;
        live.stopController.abort();
      }
      notifyState(userId, { id: runId, taskId, state: 'stopping' });
    }
    if (canceled) notifyComplete(gameManager, userId, canceled.run, canceled.result);
    wake(userId);
    return result;
  }

  return { submit, cancelQueued, stop, wake };
}
