// Conservative allowlist: unknown commands may mutate game state.
export const READ_ONLY_COMMANDS = new Set([
  'role_getroleinfo', 'tower_getinfo', 'evotower_getinfo', 'presetteam_getinfo',
  'club_getinfo', 'club_gettargetteam', 'mergebox_getinfo', 'apex_getroleinfo',
  'apex_getvotelist', 'arena_getareatarget', 'arena_getarearank', 'activity_get',
]);
export const isReadOnlyCommand = cmd => READ_ONLY_COMMANDS.has(String(cmd).toLowerCase());
export const gameErrorCode = error => Number(error.serverErrorCode ?? error.message?.match(/^(?:服务器错误|server error)\s*[:：]\s*(\d+)\b/i)?.[1]);
export const isRateLimited = error => gameErrorCode(error) === 200400;
export const SCHEDULED_COMMAND_INTERVAL_MS = 2000;

const queues = new WeakMap();
const accountRates = new WeakMap();
export async function acquireAccount(manager, userId, tokenId, signal) {
  if (signal?.aborted) return null;
  let accounts = queues.get(manager);
  if (!accounts) { accounts = new Map(); queues.set(manager, accounts); }
  const key = JSON.stringify([userId, tokenId]);
  const previous = accounts.get(key) || Promise.resolve();
  let unlock;
  const gate = new Promise(resolve => { unlock = resolve; });
  const current = previous.then(() => gate);
  accounts.set(key, current);
  if (signal) {
    let abort;
    const aborted = new Promise(resolve => {
      abort = resolve;
      signal.addEventListener('abort', abort, { once: true });
    });
    try { await Promise.race([previous, aborted]); }
    finally { signal.removeEventListener('abort', abort); }
    if (signal.aborted) {
      unlock();
      void current.then(() => { if (accounts.get(key) === current) accounts.delete(key); });
      return null;
    }
  } else await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (accounts.get(key) === current) accounts.delete(key);
    unlock();
  };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const permanent = error => error.permanent === true || /not found|账号不存在|账号已删除|invalid credentials|权限不足/i.test(error.message);
const readRole = response => response?.role || response?.body?.role || response?.data?.role;
const stopError = () => Object.assign(new Error('本轮已停止，未发送命令'), { runStopped: true, requestSent: false });
export function createAccountSession(manager, userId, tokenId, { wait = sleep, now = () => performance.now(), isStopped = () => false } = {}) {
  let ready = false;
  let submitted = false;
  let unacknowledged = false;
  let attempts = [];
  let daily = false;
  let initialRole;
  let connectionRevision = 0;
  let connectionMs = 0;
  let rateLimitCount = 0;
  let requestTimeoutCount = 0;
  let cooldownStartedAt = null;
  let completedCooldownMs = 0;
  const rateKey = JSON.stringify([userId, tokenId]);
  let accounts = accountRates.get(manager);
  if (!accounts) { accounts = new Map(); accountRates.set(manager, accounts); }
  for (const [key, other] of accounts) {
    if (other.nextCommandAt <= now()) accounts.delete(key);
  }
  const rate = accounts.get(rateKey) || { nextCommandAt: 0, cooldownUntil: 0 };
  const transportPaces = typeof manager.setScheduledCommandPacer === 'function';
  function extendSendWindow(until) {
    rate.nextCommandAt = Math.max(rate.nextCommandAt, until);
    accounts.set(rateKey, rate);
  }
  // Count elapsed cooldown windows once, including time spent in an inherited cooldown.
  const currentCooldownMs = time => cooldownStartedAt === null ? 0 : Math.max(0, Math.min(rate.cooldownUntil, time) - cooldownStartedAt);
  const pacer = {
    now,
    canSend: () => now() >= rate.nextCommandAt,
    sent() { extendSendWindow(now() + SCHEDULED_COMMAND_INTERVAL_MS); },
    limited(attempt) {
      const time = now();
      if (attempt === undefined || !transportPaces) rateLimitCount++;
      if (cooldownStartedAt === null || time >= rate.cooldownUntil) {
        completedCooldownMs += currentCooldownMs(time);
        cooldownStartedAt = time;
      }
      rate.cooldownUntil = Math.max(rate.cooldownUntil, time + (attempt ? 10000 : 5000));
      extendSendWindow(rate.cooldownUntil);
    },
    responseTimedOut() { requestTimeoutCount++; },
  };
  const uncertainCommands = new Set();

  async function waitForCommandSlot() {
    let remaining = rate.nextCommandAt - now();
    while (remaining > 0) {
      await wait(remaining);
      remaining = rate.nextCommandAt - now();
    }
    if (rate.nextCommandAt > 0) pacer.sent();
  }

  async function sendCommand(cmd, params, timeout, { beforeRateLimitRetry, validateBeforeSend, retryRateLimitedRead = true, requireBattleVersion, allowRestore = false } = {}) {
    const readOnly = isReadOnlyCommand(cmd);
    const checkDispatch = () => {
      if (isStopped() && !readOnly && !allowRestore) throw stopError();
      try { validateBeforeSend?.(); }
      catch (error) {
        error.requestSent = false;
        error.preDispatchValidation = true;
        throw error;
      }
    };
    // Apex already owns its read retry budget. The shared cooldown still applies.
    const retries = readOnly ? (retryRateLimitedRead && !/^apex_/i.test(cmd) ? 2 : 0) : beforeRateLimitRetry ? 1 : 0;
    for (let attempt = 0; ; attempt++) {
      try {
        if (attempt > 0 && !readOnly) await beforeRateLimitRetry();
        if (!transportPaces) {
          await waitForCommandSlot();
          checkDispatch();
        }
      } catch (error) {
        error.requestSent = false;
        error.priorRequestRejected = attempt > 0 && !readOnly;
        throw error;
      }
      try {
        return await manager.sendMessageWithPromise(tokenId, cmd, params, timeout, { userId, retry: false, validateBeforeSend: checkDispatch, requireBattleVersion });
      } catch (error) {
        if (error.requestSent === false && attempt > 0 && !readOnly) error.priorRequestRejected = true;
        if (!transportPaces && /^请求超时/.test(error.message)) requestTimeoutCount++;
        if (!isRateLimited(error)) throw error;
        pacer.limited(attempt);
        if (attempt >= retries) throw error;
      }
    }
  }

  const session = {
    isStopped,
    beginTask({ dailyTask = false } = {}) {
      ready = false; submitted = false; unacknowledged = false; attempts = [];
      daily = dailyTask; initialRole = undefined;
      connectionMs = 0; rateLimitCount = 0; requestTimeoutCount = 0; completedCooldownMs = 0;
      const time = now();
      cooldownStartedAt = rate.cooldownUntil > time ? time : null;
    },
    metadata() { return { attempts: structuredClone(attempts), submitted, unacknowledged }; },
    dailyClock: now,
    dailyMetrics() {
      return { connectionMs: Math.round(connectionMs), rateLimitCount, requestTimeoutCount,
        cooldownMs: Math.round(completedCooldownMs + currentCooldownMs(now())) };
    },
    deferDailyCommand(ms) {
      if (Number.isFinite(ms) && ms > 0) extendSendWindow(now() + ms);
    },
    connectionRevision() { return ready && manager.getWebSocketStatus(tokenId, userId) === 'connected' ? connectionRevision : null; },
    async readInitialDailyRole() {
      await session.ensure();
      const snapshot = initialRole;
      initialRole = undefined;
      return snapshot ?? session.send('role_getroleinfo', {}, 10000);
    },
    async ensure() {
      if (ready && manager.getWebSocketStatus(tokenId, userId) === 'connected') return;
      if (isStopped()) throw stopError();
      const started = now();
      try { await initialize(); }
      finally { connectionMs += now() - started; }
    },
    async send(cmd, params, timeout, options) {
      const readOnly = isReadOnlyCommand(cmd) || (cmd === 'fight_startpvp' && options?.campSimulation === true);
      if (isStopped() && !readOnly) throw stopError();
      const fingerprint = JSON.stringify([cmd, params || {}]);
      if (uncertainCommands.has(fingerprint)) throw Object.assign(new Error('上一请求结果未确认，禁止自动重发'), { requestSent: false });
      const connected = manager.getWebSocketStatus(tokenId, userId) === 'connected';
      if (!connected || (!ready && !(isStopped() && readOnly))) {
        try { await session.ensure(); }
        catch (error) { error.requestSent = false; throw error; }
        if (daily && cmd === 'role_getroleinfo' && initialRole) {
          const snapshot = initialRole;
          initialRole = undefined;
          return snapshot;
        }
      }
      initialRole = undefined;
      // No nested transport retries; the account session owns retry decisions.
      try {
        const result = await sendCommand(cmd, params, timeout, options);
        if (!readOnly) submitted = true;
        return result;
      }
      catch (error) {
        if (!readOnly && (error.requestSent !== false || error.priorRequestRejected)) submitted = true;
        if (!error.preDispatchValidation && !error.runStopped && !isRateLimited(error) &&
            !error.serverRejected && !Number.isFinite(gameErrorCode(error)) && !/服务器错误|server error/i.test(error.message)) {
          ready = false;
          if (!readOnly && error.requestSent !== false) uncertainCommands.add(fingerprint);
        }
        throw error;
      }
    },
    async sendWithoutReply(cmd, params) {
      if (isStopped()) throw stopError();
      if (!transportPaces) await waitForCommandSlot();
      if (isStopped()) throw stopError();
      if (!ready || manager.getWebSocketStatus(tokenId, userId) !== 'connected') throw new Error('账号未就绪，未发送业务命令');
      const readOnly = isReadOnlyCommand(cmd);
      const fingerprint = JSON.stringify([cmd, params || {}]);
      if (!readOnly) {
        if (uncertainCommands.has(fingerprint)) throw new Error('上一请求结果未确认，禁止自动重发');
        uncertainCommands.add(fingerprint);
      }
      try {
        const result = await manager.sendMessage(tokenId, cmd, params, {
          userId, waitForSend: true, validateBeforeSend: () => { if (isStopped()) throw stopError(); },
        });
        if (!readOnly) { submitted = true; unacknowledged = true; }
        return result;
      } catch (error) {
        if (!readOnly && error.requestSent === false) uncertainCommands.delete(fingerprint);
        else if (!readOnly) { submitted = true; unacknowledged = true; }
        throw error;
      }
    },
    async restoreFormation(teamId) {
      if (manager.getWebSocketStatus(tokenId, userId) !== 'connected') {
        if (isStopped()) throw stopError();
        await session.ensure();
      }
      return sendCommand('presetteam_saveteam', { teamId }, 5000, { allowRestore: true });
    },
    async restoreCampFormation(teamId, expectedTeamId) {
      let reconnected = false;
      async function reconnectForRestore() {
        if (reconnected) throw new Error('阵容恢复的连接机会已用尽');
        reconnected = true;
        await connectSocket(true);
        manager.setScheduledCommandPacer?.(tokenId, pacer, userId);
      }
      const connected = () => manager.getWebSocketStatus(tokenId, userId) === 'connected';
      const readSlot = async () => {
        if (!connected()) await reconnectForRestore();
        let response;
        try { response = await sendCommand('presetteam_getinfo', {}, 5000); }
        catch (error) {
          if (reconnected || error.serverRejected || Number.isFinite(gameErrorCode(error))) throw error;
          await reconnectForRestore();
          response = await sendCommand('presetteam_getinfo', {}, 5000);
        }
        const slot = Number(response?.presetTeamInfo?.useTeamId);
        if (!Number.isInteger(slot) || slot < 1) throw new Error('无法确认恢复前后的阵容槽位');
        return slot;
      };
      const slot = await readSlot();
      if (slot === teamId) return { status: 'ok', reason: '已回读确认原阵容' };
      if (slot !== expectedTeamId) return { status: 'skip', reason: '当前阵容已另外切换，已保留' };

      const restoreRevision = connectionRevision;
      let writeError;
      try {
        await sendCommand('presetteam_saveteam', { teamId }, 5000, {
          allowRestore: true,
          validateBeforeSend() {
            if (!connected() || restoreRevision !== connectionRevision) throw new Error('还原前连接已变化，未发送');
          },
        });
      } catch (error) { writeError = error; }
      if (await readSlot() === teamId) return { status: 'ok', reason: '已回读确认原阵容' };
      throw writeError ?? new Error('游戏回读未确认原阵容');
    },
    async prepareBattleVersion() {
      await session.ensure();
      if (!manager.getBattleVersion || manager.getBattleVersion(tokenId, userId)) return;
      const response = await session.send('fight_startlevel', {}, 8000);
      const version = response?.battleData?.version;
      if (!version) throw new Error('游戏未返回战斗版本');
      manager.setBattleVersion(tokenId, version, userId);
    },
    invalidate() { ready = false; },
    close() { ready = false; manager.disconnect(tokenId, userId); },
  };
  async function connectSocket(allowStopped = false) {
    manager.disconnect(tokenId, userId);
    await manager.connect(tokenId, userId, { commandPacer: pacer });
    const started = now();
    let status = manager.getWebSocketStatus(tokenId, userId);
    while (status !== 'connected') {
      if (!allowStopped && isStopped()) throw stopError();
      if (status === 'error' || status === 'disconnected') {
        throw new Error(status === 'error' ? '账号连接失败' : '账号连接在就绪前已断开');
      }
      if (now() - started >= 30000) throw new Error('等待账号连接超时');
      await wait(500);
      status = manager.getWebSocketStatus(tokenId, userId);
    }
  }
  async function initialize() {
    const remaining = 3 - attempts.length;
    if (remaining <= 0) { const error = new Error('账号本轮连接尝试已用尽'); error.stage = 'preflight'; error.retryEligible = false; throw error; }
    for (let attempt = 0; attempt < remaining; attempt++) {
      const entry = { attempt: attempts.length + 1, stage: 'connection', startedAt: new Date().toISOString() };
      attempts.push(entry);
      try {
        if (entry.attempt > 1) {
          await wait(entry.attempt === 2 ? 5000 : 15000);
          if (isStopped()) throw stopError();
          await manager._refreshCredentials?.(tokenId, userId);
        }
        if (isStopped()) throw stopError();
        if (manager.getWebSocketStatus(tokenId, userId) !== 'connected') await connectSocket();
        manager.setScheduledCommandPacer?.(tokenId, pacer, userId);
        entry.stage = 'role';
        const response = await sendCommand('role_getroleinfo', {}, 10000);
        const role = readRole(response);
        if (!role || typeof role !== 'object' || !Object.keys(role).length) throw new Error('角色信息为空，账号尚未就绪');
        entry.status = 'ok';
        ready = true;
        connectionRevision++;
        if (daily) {
          initialRole = role.dailyTask ? response : undefined;
          return;
        }
        // Refresh shared cached context, but optional query failures never authorize a business replay.
        for (const cmd of ['tower_getinfo', 'evotower_getinfo', 'presetteam_getinfo']) {
          try { await sendCommand(cmd, {}, 5000); }
          catch {
            const data = manager.getGameData?.(tokenId, userId);
            const key = ({ evotower_getinfo: 'evoTowerInfo', presetteam_getinfo: 'presetTeam' })[cmd];
            if (data && key) data[key] = null;
          }
        }
        return;
      } catch (error) {
        ready = false;
        entry.status = 'error'; entry.reason = error.message;
        manager.disconnect(tokenId, userId);
        if (error.runStopped || isRateLimited(error) || permanent(error) || attempt === remaining - 1 || submitted) {
          error.stage = 'preflight'; error.retryEligible = !submitted && !permanent(error);
          throw error;
        }
      }
    }
  }
  return session;
}
