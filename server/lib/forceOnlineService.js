import { gameLogger } from './logger.js';
import { ownsToken, validateOwnedTokenIds } from '../routes/accountOwnership.js';

const KV_KEY = 'force-online-tokens';
const MAX_FAIL = 3000;      // 累计重连失败上限，超过则自动关闭该号
const PATROL_MS = 3000;     // 巡检间隔
const accountKey = (userId, tokenId) => JSON.stringify([userId, tokenId]);

/**
 * 强制在线服务：让指定账号强制保持在线，被顶下线立即重连抢回（秒顶）。
 * - 每号独立开关，存 KV（按 userId）
 * - 事件驱动：onDisconnect 时若该号开启，立即重连
 * - 兜底巡检：每 PATROL_MS 扫一遍，掉线的补回
 * - 失败计数：连续/累计重连失败达 MAX_FAIL 次，自动关闭该号并清理其失败日志
 */
export class ForceOnlineService {
  constructor(gameManager, pushService, db) {
    this.gm = gameManager;
    this.push = pushService;
    this.db = db;
    this.failCount = new Map();
    this.reconnecting = new Set();
    this.patrolTimer = null;
  }

  _log(type, message) {
    try { this.push.log('forceonline', type || 'info', message); } catch {}
    gameLogger.info(`[强制在线] ${message}`);
  }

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

  /** 开/关单个号 */
  async setOne(tokenId, userId, enabled, tokenName) {
    if (!ownsToken(this.db, userId, tokenId)) throw Object.assign(new Error('not found'), { status: 404 });
    const list = new Set(this.getEnabledTokens(userId));
    if (enabled) list.add(tokenId); else list.delete(tokenId);
    this.setEnabledTokens(userId, [...list]);
    const key = accountKey(userId, tokenId);
    if (enabled) {
      this.failCount.set(key, 0);
      this._log('info', `${tokenName || tokenId} 已开启强制在线`);
      this.ensureOnline(tokenId, userId).catch(() => {});
    } else {
      this.failCount.delete(key);
      this._log('info', `${tokenName || tokenId} 已关闭强制在线`);
    }
    return { ok: true, enabled };
  }

  getAllStatus(userId) {
    return Object.fromEntries(this.getEnabledTokens(userId).map(id => [id, {
      enabled: true,
      status: this.gm.getConnectionStatus(id, userId),
      fail: this.failCount.get(accountKey(userId, id)) || 0,
    }]));
  }

  /** 启动兜底巡检：定时扫描所有开启的号，掉线的补回 */
  startPatrol() {
    if (this.patrolTimer) return;
    this.patrolTimer = setInterval(() => {
      for (const { id: userId } of this.db.getAllUsers?.() || []) {
        for (const tokenId of this.getEnabledTokens(userId)) {
          this.ensureOnline(tokenId, userId).catch(() => {});
        }
      }
    }, PATROL_MS);
    this._log('info', `强制在线巡检已启动（每${PATROL_MS / 1000}秒）`);
  }

  /** 确保某号在线：不在线就立即重连一次。失败累计到上限则自动关闭。 */
  async ensureOnline(tokenId, userId) {
    const key = accountKey(userId, tokenId);
    if (this.reconnecting.has(key) || !ownsToken(this.db, userId, tokenId)) return;
    const status = this.gm.getConnectionStatus(tokenId, userId);
    if (status === 'connected' || status === 'connecting') return;
    this.reconnecting.add(key);
    try {
      const ok = await this.gm.connectWithRetry(tokenId, userId, 1);
      if (ok) {
        this.failCount.set(key, 0);
        this._log('success', `${tokenId} 重连成功，已抢回在线`);
      } else {
        await this._onFail(tokenId, userId);
      }
    } catch (e) {
      await this._onFail(tokenId, userId);
    } finally {
      this.reconnecting.delete(key);
    }
  }

  async _onFail(tokenId, userId) {
    const list = this.getEnabledTokens(userId);
    if (!list.includes(tokenId)) return;
    const key = accountKey(userId, tokenId);
    const n = (this.failCount.get(key) || 0) + 1;
    this.failCount.set(key, n);
    // 日志节流：每 50 次失败才记一条，避免刷屏
    if (n % 50 === 0) {
      this._log('warning', `${tokenId} 重连失败累计 ${n}/${MAX_FAIL} 次`);
    }
    if (n >= MAX_FAIL) {
      // 达到上限：关闭该号的强制在线，停止重连（不再刷日志）
      this.setEnabledTokens(userId, list.filter(id => id !== tokenId));
      this.failCount.delete(key);
      this._log('error', `${tokenId} 重连失败已达 ${MAX_FAIL} 次，自动关闭强制在线（可能bin失效，请重新导入后再开启）`);
    }
  }

  /** 被 gameManager 的 onDisconnect 调用：若该号强制在线，立即抢回（秒顶） */
  onDisconnected(tokenId, userId) {
    if (!this.getEnabledTokens(userId).includes(tokenId)) return;
    this._log('warning', `${tokenId} 检测到掉线（可能被顶），立即重连抢回...`);
    this.ensureOnline(tokenId, userId).catch(() => {});
  }
}

