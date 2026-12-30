import { Cron } from 'croner';
import { Router } from 'express';
import { getRun, listRuns, prepareRetry, visibleRunState } from '../lib/executionHistory.js';
import { gameLogger } from '../lib/logger.js';
import { createScheduledRunQueue, executeAndPersistRun } from '../lib/scheduledRunQueue.js';
import { executeScheduledTask } from '../lib/taskExecutor.js';
import { validateOwnedTokenIds } from './accountOwnership.js';

const cronJobs = new Map();
const scheduleErrors = new Map();

export function scheduleInfo(task) {
  if (!task.enabled) return { nextRunAt: null, nextRunReason: '已停用' };
  const job = cronJobs.get(task.id);
  try {
    const next = job?.nextRun();
    return { nextRunAt: next?.toISOString() || null, nextRunReason: next ? null : scheduleErrors.get(task.id) || (job ? '没有下一次运行时间' : '调度尚未建立') };
  } catch { return { nextRunAt: null, nextRunReason: '调度时间计算失败' }; }
}

export function executeTaskAndPersist(task, userId, db, gameManager, execute = executeScheduledTask, suppliedRun = null) {
  return executeAndPersistRun(task, userId, db, gameManager, execute, suppliedRun);
}

function isValidCron(expr) {
  if (typeof expr !== 'string' || !expr.trim()) return false;
  try {
    // croner 支持 L, ?, W 等扩展语法
    new Cron(expr, { maxRuns: 0 });
    return true;
  } catch {
    return false;
  }
}
export function scheduledTaskRoutes(db, gameManager, {
  execute = executeScheduledTask,
  createCron = (expression, handler) => new Cron(expression, { timezone: 'Asia/Shanghai' }, handler),
} = {}) {
  const r = Router();
  const queue = createScheduledRunQueue(db, gameManager, execute);

  const findTask = (userId, id) => db.getAllScheduledTasks(userId).find(task => task.id === id);

  function register({ id, cron, enabled }, userId) {
    cancelJob(id);
    if (!enabled) return;
    if (!isValidCron(cron)) {
      scheduleErrors.set(id, 'Cron 表达式无效');
      return;
    }
    try {
      const job = createCron(cron, () => {
        try {
          // Cron enqueues each tick independently of the work already running.
          const current = findTask(userId, id);
          if (current?.enabled) queue.submit(userId, current, { source: 'cron' });
        } catch (error) {
          gameLogger.error(`定时执行入队失败: ${id}, ${error.message}`);
        }
      });
      cronJobs.set(id, job);
    } catch (error) {
      scheduleErrors.set(id, '调度建立失败');
      gameLogger.error(`创建定时调度失败: ${id}, ${error.message}`);
    }
  }

  r.get('/', (req, res) => {
    const activeByTask = new Map();
    for (const entry of db.listScheduledRunQueue(req.userId)) {
      if (!activeByTask.has(entry.taskId)) activeByTask.set(entry.taskId, entry);
    }
    res.json(db.getAllScheduledTasks(req.userId).map(task => {
      const active = activeByTask.get(task.id);
      const activeState = active?.state === 'running' ? visibleRunState(getRun(db, req.userId, task.id, active.runId)) : active?.state;
      return { ...task, ...scheduleInfo(task), activeRunId: active?.runId ?? null, activeRunState: activeState ?? active?.state ?? null };
    }));
  });

  r.post('/', (req, res) => {
    const { name, cron: cronExpr, taskType, tokenIds, settings, enabled } = req.body;
    if (!cronExpr) return res.status(400).json({ error: 'cron expression required' });
    if (!isValidCron(cronExpr)) return res.status(400).json({ error: `invalid cron expression: "${cronExpr}"` });
    const id = 'sched_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
    if (settings?.executionMode && !['account', 'task'].includes(settings.executionMode)) return res.status(400).json({ error: 'invalid execution mode' });
    const invalidAccounts = validateOwnedTokenIds(db, req.userId, tokenIds === undefined ? [] : tokenIds);
    if (invalidAccounts) return res.status(invalidAccounts.status).json({ error: invalidAccounts.error });
    const task = { id, name: name || '', cron: cronExpr, taskType: taskType || 'batch_daily', tokenIds: tokenIds || [], settings: { ...settings, executionMode: settings?.executionMode || 'account' }, enabled: enabled !== false };
    db.addScheduledTask(task, req.userId);
    register(task, req.userId);
    res.json({ ...task, createdAt: new Date().toISOString() });
  });

  r.put('/:id', (req, res) => {
    const { id } = req.params;
    if (!findTask(req.userId, id)) return res.status(404).json({ error: 'not found' });
    if (req.body.settings?.executionMode && !['account', 'task'].includes(req.body.settings.executionMode)) return res.status(400).json({ error: 'invalid execution mode' });
    if (req.body.cron !== undefined && !isValidCron(req.body.cron)) return res.status(400).json({ error: 'invalid cron expression' });
    if (req.body.tokenIds !== undefined) {
      const invalidAccounts = validateOwnedTokenIds(db, req.userId, req.body.tokenIds);
      if (invalidAccounts) return res.status(invalidAccounts.status).json({ error: invalidAccounts.error });
    }
    db.scheduledRunTransaction(() => {
      db.updateScheduledTask(id, req.body, req.userId);
      if (req.body.enabled !== undefined && !req.body.enabled) queue.cancelQueued(req.userId, id, true);
    });
    register(findTask(req.userId, id), req.userId);
    res.json({ ok: true });
  });

  r.delete('/:id', (req, res) => {
    const { id } = req.params;
    if (!findTask(req.userId, id)) return res.status(404).json({ error: 'not found' });
    db.scheduledRunTransaction(() => {
      queue.cancelQueued(req.userId, id);
      db.removeScheduledTask(id, req.userId);
    });
    cancelJob(id);
    res.json({ ok: true });
  });

  r.get('/:id/runs', (req, res) => {
    if (!findTask(req.userId, req.params.id)) return res.status(404).json({ error: 'not found' });
    res.json(listRuns(db, req.userId, req.params.id, Math.max(0, Number(req.query.offset) || 0)));
  });
  r.get('/:id/runs/:runId', (req, res) => {
    if (!findTask(req.userId, req.params.id)) return res.status(404).json({ error: 'not found' });
    const run = getRun(db, req.userId, req.params.id, req.params.runId);
    if (!run) return res.status(404).json({ error: 'not found' });
    res.json({ ...run, state: visibleRunState(run) });
  });
  r.post('/:id/runs/:runId/stop', (req, res) => {
    if (!findTask(req.userId, req.params.id)) return res.status(404).json({ error: 'not found' });
    const result = queue.stop(req.userId, req.params.id, req.params.runId);
    return result ? res.json(result) : res.status(404).json({ error: 'not found' });
  });
  r.post('/:id/retry', (req, res) => {
    if (!findTask(req.userId, req.params.id)) return res.status(404).json({ error: 'not found' });
    const parent = getRun(db, req.userId, req.params.id, req.body.runId);
    let retryTask;
    try {
      retryTask = prepareRetry(parent, req.body.selection);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    return submit(res, req.userId, retryTask, { source: 'retry', parentRunId: parent.id, selection: retryTask.retrySelection });
  });

  r.post('/:id/run', (req, res) => {
    const task = findTask(req.userId, req.params.id);
    if (!task) return res.status(404).json({ error: 'not found' });
    return submit(res, req.userId, task, { source: 'manual' });
  });

  function submit(res, userId, task, options) {
    try {
      return res.json({ ok: true, taskId: task.id, name: task.name, ...queue.submit(userId, task, options) });
    } catch (error) {
      gameLogger.error(`执行入队失败: ${error.message}`);
      return res.status(500).json({ error: '无法建立执行记录，请稍后重试' });
    }
  }

  for (const user of db.getAllUsers?.() ?? []) {
    for (const task of db.getAllScheduledTasks(user.id)) register(task, user.id);
    queue.wake(user.id);
  }

  return r;
}

function cancelJob(taskId) {
  scheduleErrors.delete(taskId);
  const job = cronJobs.get(taskId);
  if (job) {
    job.stop();
    cronJobs.delete(taskId);
  }
}
