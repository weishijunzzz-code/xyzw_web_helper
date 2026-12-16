import { SaltFieldRunner } from './saltFieldRunner.js';
import { gameLogger } from '../logger.js';
import { ownsToken, validateOwnedTokenIds } from '../../routes/accountOwnership.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 时间窗：周六 20:00-20:30（北京时间，服务器已是CST） */
export function inSaltWindow(now = new Date()) {
  const isSat = now.getDay() === 6;
  const mins = now.getHours() * 60 + now.getMinutes();
  return isSat && mins >= 20 * 60 && mins <= 20 * 60 + 30;
}

const KV_KEY = 'saltfield-enabled-tokens';

/**
 * 盐场创地服务：管理多账号 runner + 参与账号配置 + 定时触发
 */
export class SaltFieldService {
  constructor(gameManager, pushService, db) {
    this.gm = gameManager;
    this.push = pushService;
    this.db = db;
    this.runners = new Map(); // tokenId -> SaltFieldRunner
  }

  _log(type, message) {
    try { this.push.log('saltfield', type || 'info', message); } catch {}
    gameLogger.info(`[盐场] ${message}`);
  }

  /** 读取参与盐场的 tokenId 列表（按 userId 存） */
  getEnabledTokens(userId) {
    try {
      const raw = this.db.getKV(KV_KEY, userId);
      const list = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (Array.isArray(list)) return [...new Set(list)].filter(id => ownsToken(this.db, userId, id));
    } catch {}
    return [];
  }

  setEnabledTokens(userId, tokenIds) {
    const invalid = validateOwnedTokenIds(this.db, userId, tokenIds);
    if (invalid) throw Object.assign(new Error(invalid.error), { status: invalid.status });
    const list = [...new Set(tokenIds)];
    this.db.setKV(KV_KEY, list, userId);
    return list;
  }

  getStatus(tokenId, userId) {
    const r = this.runners.get(tokenId);
    if (!r || r._userId !== userId || !ownsToken(this.db, userId, tokenId)) return { running: false, status: 'idle' };
    return r.getStatus();
  }

  getAllStatus(userId) {
    return Object.fromEntries([...this.runners]
      .filter(([id, runner]) => runner._userId === userId && ownsToken(this.db, userId, id))
      .map(([id, runner]) => [id, runner.getStatus()]));
  }

  /** 启动单个账号创地 */
  async start(tokenId, userId, tokenName) {
    const ownsAccount = () => ownsToken(this.db, userId, tokenId);
    if (!ownsAccount()) throw Object.assign(new Error('not found'), { status: 404 });
    if (this.getStatus(tokenId, userId).running) return { ok: false, msg: '该账号盐场创地已在运行' };

    let status = this.gm.getConnectionStatus(tokenId, userId);
    if (status !== 'connected') {
      this._log('info', `${tokenName || tokenId} 未连接，正在连接...`);
      try {
        await this.gm.connectWithRetry(tokenId, userId, 3);
        await sleep(2000);
      } catch (e) {
        return { ok: false, msg: '连接失败: ' + e.message };
      }
      if (!ownsAccount()) throw Object.assign(new Error('not found'), { status: 404 });
      status = this.gm.getConnectionStatus(tokenId, userId);
      if (status !== 'connected') return { ok: false, msg: '连接失败，状态: ' + status };
      if (this.getStatus(tokenId, userId).running) return { ok: false, msg: '该账号盐场创地已在运行' };
    }

    const runner = new SaltFieldRunner({
      gameManager: this.gm,
      tokenId,
      tokenName,
      userId,
      ownsAccount,
      addLog: (entry) => { try { this.push.log('saltfield', entry.type || 'info', entry.message); } catch {} },
      isInWindow: () => inSaltWindow(),
    });
    this.runners.set(tokenId, runner);
    runner.start().catch((e) => this._log('error', `${tokenName || tokenId} 异常: ${e.message}`));
    return { ok: true, msg: '已启动盐场创地' };
  }

  stop(tokenId, userId) {
    if (!ownsToken(this.db, userId, tokenId)) throw Object.assign(new Error('not found'), { status: 404 });
    const r = this.runners.get(tokenId);
    if (r?._userId === userId) r.stop();
    return { ok: true };
  }

  stopAll() {
    for (const [, r] of this.runners) { try { r.stop(); } catch {} }
  }

  /** 定时入口：对所有用户的参与账号启动 */
  /** 盐场报名：对勾选的号轮流发一次 legion_signup */
  async runSignup() {
    this._log('info', '盐场报名开始');
    const users = this.db.getAllUsers ? this.db.getAllUsers() : [];
    const userList = users.length ? users : [{ id: '' }];
    for (const { id: userId } of userList) {
      const tokenIds = this.getEnabledTokens(userId);
      for (const tokenId of tokenIds) {
        const tk = this.db.getToken(tokenId, userId);
        if (!tk) continue;
        const name = tk.name || tokenId;
        try {
          if (this.gm.getConnectionStatus(tokenId, userId) !== 'connected') {
            await this.gm.connectWithRetry(tokenId, userId, 3);
            await sleep(1500);
          }
          if (!ownsToken(this.db, userId, tokenId)) continue;
          await this.gm.sendMessageWithPromise(tokenId, 'legion_signup', {}, 8000, { userId });
          this._log('success', `${name} 报名成功`);
        } catch (e) {
          this._log('warning', `${name} 报名失败: ${e.message}`);
        }
        await sleep(1500);
      }
    }
    this._log('info', '盐场报名结束');
  }

  async runScheduled() {
    if (!inSaltWindow()) return;
    this._log('info', '盐场时间窗到达，开始批量创地');
    const users = this.db.getAllUsers ? this.db.getAllUsers() : [];
    const userList = users.length ? users : [{ id: '' }];
    for (const { id: userId } of userList) {
      const tokenIds = this.getEnabledTokens(userId);
      for (const tokenId of tokenIds) {
        const tk = this.db.getToken(tokenId, userId);
        if (!tk) continue;
        try {
          await this.start(tokenId, userId, tk.name);
        } catch (error) {
          if (error.status !== 404) throw error;
        }
        await sleep(1500); // 控制并发节奏，避免同IP大量连接
      }
    }
  }
}

export default SaltFieldService;
