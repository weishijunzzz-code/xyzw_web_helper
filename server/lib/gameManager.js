import fs from 'fs';
import axios from 'axios';
import { isReadOnlyCommand } from './accountSessions.js';
import { getGUtils } from './bonProtocol.js';
import { registerDefaultCommands } from './commandRegistry.js';
import { gameLogger, tokenLogger, wsLogger } from './logger.js';
import { CommandRegistry, XyzwWebSocketClient } from './xyzwWebSocket.js';

const XOR_A = 2118920861;
const XOR_B = 797788954;
const XOR_C = 1513922175;

// ==================== 临时协议抓包（默认关闭，按需用环境变量开启）====================
// 用法：PROTO_CAPTURE=activity_startactegame,activity_actegamestageclaim pm2 restart xyzw-server --update-env
// 匹配到的命令会把 请求参数 + 完整响应 追加写入 server/data/proto-capture.log（JSON行）。
// 不设置环境变量时完全不生效，零开销、不影响线上。
// 默认抓换皮抽奖相关命令（想抓别的就改这个列表；不想抓了把列表清空成 [] 即可）
const DEFAULT_CAPTURE_CMDS = ['activity_startactegame', 'activity_actegamestageclaim', 'activity_commonbuygoods', 'towers_getinfo', 'towers_start', 'towers_fight'];
const PROTO_CAPTURE_CMDS = (process.env.PROTO_CAPTURE
  ? process.env.PROTO_CAPTURE.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  : DEFAULT_CAPTURE_CMDS.map(s => s.toLowerCase()));
const PROTO_CAPTURE_FILE = process.env.PROTO_CAPTURE_FILE || './data/proto-capture.log';
function protoCapture(tokenId, cmd, params, response, error) {
  if (PROTO_CAPTURE_CMDS.length === 0) return;
  const lc = String(cmd || '').toLowerCase();
  if (!PROTO_CAPTURE_CMDS.includes(lc)) return;
  try {
    const line = JSON.stringify({
      t: new Date().toISOString(),
      tokenId, cmd,
      params,
      response: response !== undefined ? response : null,
      error: error ? String(error.message || error) : undefined,
    }) + '\n';
    fs.appendFile(PROTO_CAPTURE_FILE, line, () => {});
  } catch {}
}

function generateRandomSeed(lastLoginTime) {
  if (lastLoginTime === undefined || lastLoginTime === null) return 0;
  const numericTime = Number(lastLoginTime);
  if (Number.isNaN(numericTime)) return 0;
  let seed = numericTime | 0;
  seed ^= XOR_A;
  seed = ((seed << 16) | (seed >>> 16)) >>> 0;
  seed ^= XOR_B;
  seed ^= XOR_C;
  return seed >>> 0;
}

function connectionFor(manager, tokenId, userId) {
  const connection = manager.connections.get(tokenId);
  return userId === undefined || connection?.userId === userId ? connection : undefined;
}

export class GameManager {
  constructor(db, pushService) {
    this.db = db;
    this.push = pushService;
    this.connections = new Map();
    this.gameData = new Map();
    this.gameDataOwners = new Map();
    this.g_utils = null;
    this.ready = false;
    this.onDisconnectHook = null;
  }

  async init() {
    this.g_utils = await getGUtils();
    this.ready = true;
    tokenLogger.info('GameManager 初始化完成');
  }

  getConnectionStatus(tokenId, userId) {
    return connectionFor(this, tokenId, userId)?.status ?? 'disconnected';
  }

  getGameData(tokenId, userId) {
    if (userId !== undefined && this.gameDataOwners.get(tokenId) !== userId) return null;
    return this.gameData.get(tokenId) ?? null;
  }

  getAllStatus(userId) {
    const tokens = this.db.getAllTokens(userId);
    return tokens.map(t => ({
      id: t.id,
      name: t.name,
      avatar: t.avatar,
      status: this.getConnectionStatus(t.id, userId),
      gameData: this.getGameData(t.id, userId),
    }));
  }

  async connect(tokenId, userId = '', { commandPacer } = {}) {
    const token = this.db.getToken(tokenId, userId);
    if (!token) throw new Error(`Token not found: ${tokenId}`);

    const reuseConnection = () => {
      const existing = connectionFor(this, tokenId, userId);
      if (existing?.status !== 'connected' && existing?.status !== 'connecting') return false;
      if (commandPacer) this.setScheduledCommandPacer(tokenId, commandPacer, userId);
      return true;
    };
    if (reuseConnection()) return;

    const parseResult = this._parseBase64Token(token.token);
    let actualToken = parseResult.success ? parseResult.data.actualToken : token.token;

    // bin 数据就是游戏连接凭证（root credential）：持有有效 BIN 即可在服务端
    // 独立换出新 token，无需浏览器参与。覆盖面与浏览器 attemptTokenRefresh 一致。
    if (['bin', 'wxQrcode', 'mobile'].includes(token.importMethod)) {
      const binData = this.db.getBinData(tokenId, userId);
      if (binData) {
        try {
          actualToken = await this._transformBinToken(binData);
          if (!this.db.updateToken(tokenId, { token: actualToken }, userId)) throw new Error(`Token not found: ${tokenId}`);
          wsLogger.info(`Bin token 刷新成功: ${token.name}`);
        } catch (e) {
          wsLogger.error(`Bin token 刷新失败: ${token.name}: ${e.message}`);
          throw new Error(`Bin token 认证失败: ${e.message}`);
        }
      } else {
        wsLogger.warn(`未找到 bin 数据: ${token.name}, 使用已有 token`);
      }
    }
    if (reuseConnection()) return;
    const previousConnection = this.connections.get(tokenId);
    if (previousConnection) this.disconnect(tokenId, previousConnection.userId);

    const wsUrl = token.wsUrl || `wss://xxz-xyzw.hortorgames.com/agent?p=${encodeURIComponent(actualToken)}&e=x&lang=chinese`;

    const client = new XyzwWebSocketClient({
      url: wsUrl,
      utils: this.g_utils,
      heartbeatMs: 5000,
      commandPacer,
    });

    const registry = registerDefaultCommands(new CommandRegistry(this.g_utils, "x"));
    client.setRegistry(registry);

    const connState = {
      client,
      status: 'connecting',
      tokenId,
      userId,
      actualToken,
      connectedAt: null,
      randomSeedSynced: false,
      lastRandomSeedSource: null,
    };
    this.connections.set(tokenId, connState);

    if (!this.getGameData(tokenId, userId)) {
      this.gameDataOwners.set(tokenId, userId);
      this.gameData.set(tokenId, {
        roleInfo: null,
        legionInfo: null,
        commonActivityInfo: null,
        evoTowerInfo: null,
        presetTeam: null,
        battleVersion: null,
        studyStatus: { isAnswering: false, questionCount: 0, answeredCount: 0, status: "", timestamp: null },
        lastUpdated: null,
      });
    }

    this.push.connectionStatus(tokenId, 'connecting');

    client.onConnect = () => {
      if (this.connections.get(tokenId) !== connState) return;
      connState.status = 'connected';
      connState.connectedAt = new Date().toISOString();
      wsLogger.info(`已连接: ${token.name} [${tokenId}]`);
      this.push.connectionStatus(tokenId, 'connected');
      if (!client.commandPacer) {
        try { client.send("role_getroleinfo"); } catch {}
      }
    };

    client.onDisconnect = (evt) => {
      if (this.connections.get(tokenId) !== connState) return;
      connState.status = 'disconnected';
      wsLogger.info(`已断开: ${token.name} [${tokenId}] ${evt.code}`);
      this.push.connectionStatus(tokenId, 'disconnected', { code: evt.code, reason: evt.reason });
      if (typeof this.onDisconnectHook === 'function') {
        try { this.onDisconnectHook(tokenId, evt, userId); } catch {}
      }
    };

    client.onError = (error) => {
      if (this.connections.get(tokenId) !== connState) return;
      connState.status = 'error';
      wsLogger.error(`连接错误: ${token.name} [${tokenId}]`, error.message);
      this.push.connectionStatus(tokenId, 'error', { error: error.message });
    };

    client.setMessageListener((message) => {
      if (this.connections.get(tokenId) === connState) this._handleGameMessage(tokenId, message, client);
    });

    client.init();
    return connState;
  }

  disconnect(tokenId, userId) {
    const conn = this.connections.get(tokenId);
    if (conn && userId !== undefined && conn.userId !== userId) return;
    if (!conn && userId !== undefined && !this.db.getToken(tokenId, userId)) return;
    this.connections.delete(tokenId);
    conn?.client?.disconnect();
    this.push.connectionStatus(tokenId, 'disconnected');
  }

  disconnectAll() {
    for (const [tokenId] of this.connections) {
      this.disconnect(tokenId);
    }
  }

  setScheduledCommandPacer(tokenId, pacer, userId) {
    connectionFor(this, tokenId, userId)?.client?.setScheduledCommandPacer?.(pacer);
  }

  scopedSendOptions(tokenId, conn, options) {
    if (options.userId === undefined) return options;
    return { ...options, validateBeforeSend: () => {
      if (this.connections.get(tokenId) !== conn || !this.db.getToken(tokenId, options.userId)) {
        throw Object.assign(new Error('账号连接或归属已变更，未发送命令'), { requestSent: false });
      }
      options.validateBeforeSend?.();
    } };
  }

  sendMessage(tokenId, cmd, params = {}, options = {}) {
    const conn = connectionFor(this, tokenId, options.userId);
    if (!conn || conn.status !== 'connected') {
      throw Object.assign(new Error(`未连接: ${tokenId}`), { requestSent: false });
    }
    const sendOptions = this.scopedSendOptions(tokenId, conn, options);
    if (options.waitForSend && conn.client.commandPacer) return conn.client.sendQueued(cmd, params, sendOptions);
    return conn.client.send(cmd, params, sendOptions);
  }

  async sendMessageWithPromise(tokenId, cmd, params = {}, timeout = 5000, options = {}) {
    const conn = connectionFor(this, tokenId, options.userId);
    if (!conn || conn.status !== 'connected') {
      return Promise.reject(Object.assign(new Error(`未连接: ${tokenId}`), { requestSent: false }));
    }
    const sendOptions = this.scopedSendOptions(tokenId, conn, options);

    const battleCommands = ["fight_startareaarena", "fight_startpvp", "fight_starttower", "fight_startboss", "fight_startlegionboss", "fight_startdungeon"];
    if (battleCommands.includes(cmd)) {
      const gd = this.gameData.get(tokenId);
      const version = options.requireBattleVersion ? conn.preparedBattleVersion : gd?.battleVersion;
      if (version) {
        params = { battleVersion: version, ...params };
      } else if (options.requireBattleVersion) {
        throw Object.assign(new Error('本连接未准备战斗版本，未发送命令'), { requestSent: false });
      } else {
        try {
          const levelResp = await conn.client.sendWithPromise("fight_startlevel", {}, 8000, sendOptions);
          const ver = levelResp?.battleData?.version;
          if (ver && gd) {
            gd.battleVersion = ver;
            gameLogger.info(`获取战斗版本号 [${tokenId}]: ${ver}`);
          }
          if (ver) params = { battleVersion: ver, ...params };
        } catch {}
      }
    }

    try {
      const resp = await conn.client.sendWithPromise(cmd, params, timeout, sendOptions);
      protoCapture(tokenId, cmd, params, resp);
      return resp;
    } catch (e) {
      protoCapture(tokenId, cmd, params, undefined, e);
      // 超时后尝试断开重连再重试一次
      const owner = options.userId ?? conn.userId;
      if (!conn.client.commandPacer && options.retry !== false && isReadOnlyCommand(cmd) && e.message?.includes('超时') &&
        owner !== undefined && this.connections.get(tokenId) === conn && this.db.getToken(tokenId, owner)) {
        gameLogger.warn(`命令超时，尝试重连重试: ${cmd} [${tokenId}]`);
        try {
          this.disconnect(tokenId, owner);
          await new Promise(r => setTimeout(r, 2000));
          if (await this.connectWithRetry(tokenId, owner, 2)) {
            await new Promise(r => setTimeout(r, 2000));
            return await this.sendMessageWithPromise(tokenId, cmd, params, timeout, { ...options, userId: owner, retry: false });
          }
        } catch (retryErr) {
          gameLogger.warn(`重连重试失败: ${cmd} [${tokenId}]: ${retryErr.message}`);
        }
      }
      throw e;
    }
  }

  _handleGameMessage(tokenId, message, client) {
    try {
      if (!message) return;
      if (message.error) {
        gameLogger.warn(`消息错误 [${tokenId}]:`, String(message.error));
        return;
      }

      const cmd = message.cmd?.toLowerCase();
      const body = typeof message.getData === 'function' ? message.getData() : (message.rawData || message.decodedBody || message.body);
      const gd = this.gameData.get(tokenId);

      if (cmd === 'role_getroleinforesp' && body) {
        if (gd) {
          gd.roleInfo = body;
          gd.lastUpdated = new Date().toISOString();
        }
        this._syncRandomSeed(tokenId, body, client);
        if (body?.role?.headImg) {
          const conn = this.connections.get(tokenId);
          this.db.updateToken(tokenId, { avatar: body.role.headImg }, conn?.userId || '');
        }
        this.push.gameData(tokenId, 'roleInfo', body);
      } else if (cmd === 'legion_getinforesp' && body && gd) {
        gd.legionInfo = body;
        this.push.gameData(tokenId, 'legionInfo', body);
      } else if (cmd === 'activity_getresp' && body && gd) {
        gd.commonActivityInfo = body;
        this.push.gameData(tokenId, 'commonActivityInfo', body);
      } else if (cmd === 'evotowerinforesp' && body && gd) {
        gd.evoTowerInfo = body;
        this.push.gameData(tokenId, 'evoTowerInfo', body);
      } else if (cmd === 'presetteam_getinforesp' && body && gd) {
        gd.presetTeam = body;
        this.push.gameData(tokenId, 'presetTeam', body);
      } else if (cmd === 'system_getdatabundleverresp' && body && gd) {
        if (body.battleVersion) {
          gd.battleVersion = body.battleVersion;
        }
      } else if (cmd === 'fight_startlevelresp' && body && gd) {
        if (body.battleData?.version) {
          gd.battleVersion = body.battleData.version;
          gameLogger.info(`获取战斗版本号 [${tokenId}]: ${body.battleData.version}`);
          this.push.gameData(tokenId, 'battleVersion', body.battleData.version);
        }
      }

      this.push.log(tokenId, 'debug', `游戏消息: ${cmd}`);
    } catch (error) {
      gameLogger.error(`处理消息失败 [${tokenId}]:`, error.message);
    }
  }

  _syncRandomSeed(tokenId, rolePayload, client) {
    if (!client) return;
    const conn = this.connections.get(tokenId);
    if (!conn || conn.status !== 'connected') return;

    const lastLoginTime = this._extractLastLoginTimestamp(rolePayload);
    if (!lastLoginTime) return;
    if (conn.randomSeedSynced && conn.lastRandomSeedSource === lastLoginTime) return;

    const randomSeed = generateRandomSeed(lastLoginTime);
    try {
      client.send("system_custom", { key: "randomSeed", value: randomSeed });
      conn.randomSeedSynced = true;
      conn.lastRandomSeedSource = lastLoginTime;
      wsLogger.info(`同步 randomSeed [${tokenId}]`, { lastLoginTime, randomSeed });
    } catch (error) {
      wsLogger.error(`发送 randomSeed 失败 [${tokenId}]`, error.message);
    }
  }

  _extractLastLoginTimestamp(payload) {
    if (!payload) return null;
    const sources = [payload?.role?.statistics, payload?.statistics, payload?.role?.statisticsTime, payload?.statisticsTime];
    const keys = ["last:login:time", "lastLoginTime", "last_login_time"];
    for (const stats of sources) {
      if (!stats) continue;
      for (const key of keys) {
        let value;
        if (typeof stats.get === "function") value = stats.get(key);
        else if (Object.prototype.hasOwnProperty.call(stats, key)) value = stats[key];
        if (value !== undefined && value !== null) {
          const numeric = Number(value);
          if (!Number.isNaN(numeric) && numeric > 0) return numeric;
        }
      }
    }
    return null;
  }

  _parseBase64Token(base64String) {
    try {
      if (!base64String || typeof base64String !== "string") throw new Error("Token字符串无效");
      const cleanBase64 = base64String.replace(/^data:.*base64,/, "").trim();
      if (cleanBase64.length === 0) throw new Error("Token字符串为空");

      let decoded;
      try { decoded = Buffer.from(cleanBase64, 'base64').toString('utf-8'); } catch { decoded = base64String.trim(); }

      let tokenData;
      try { tokenData = JSON.parse(decoded); } catch { tokenData = { token: decoded }; }

      const actualToken = tokenData.token || tokenData.gameToken || decoded;
      if (!actualToken || typeof actualToken !== "string" || actualToken.trim().length < 10) {
        throw new Error(`提取的token无效`);
      }
      return { success: true, data: { ...tokenData, actualToken } };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async _transformBinToken(binData) {
    const res = await axios.post(
      'https://xxz-xyzw.hortorgames.com/login/authuser',
      binData,
      {
        params: { _seq: 1 },
        headers: { 'Content-Type': 'application/octet-stream' },
        responseType: 'arraybuffer',
        timeout: 15000,
        signal: AbortSignal.timeout(15000),
      }
    );
    const msg = this.g_utils.parse(Buffer.from(res.data));
    const data = msg.getData();
    const currentTime = Date.now();
    const sessId = currentTime * 100 + Math.floor(Math.random() * 100);
    const connId = currentTime + Math.floor(Math.random() * 10);
    return JSON.stringify({ ...data, sessId, connId, isRestore: 0 });
  }

  // === 以下为批量任务系统需要的补全方法 ===

  getWebSocketStatus(tokenId, userId) {
    return this.getConnectionStatus(tokenId, userId);
  }

  setBattleVersion(tokenId, version, userId) {
    const gd = this.getGameData(tokenId, userId);
    if (gd) gd.battleVersion = version;
    const conn = connectionFor(this, tokenId, userId);
    if (conn) conn.preparedBattleVersion = version;
  }

  getBattleVersion(tokenId, userId) {
    return connectionFor(this, tokenId, userId)?.preparedBattleVersion;
  }

  async sendGetRoleInfo(tokenId, userId) {
    if (this.getConnectionStatus(tokenId, userId) !== 'connected') return null;
    try {
      return await this.sendMessageWithPromise(tokenId, 'role_getroleinfo', {}, 10000, { userId, retry: false });
    } catch (e) {
      gameLogger.warn(`获取角色信息失败 [${tokenId}]: ${e.message}`);
      return null;
    }
  }

  /** 获取当前连接使用的实际登录 token（盐场连接 URL 需要） */
  getActualToken(tokenId, userId) {
    return connectionFor(this, tokenId, userId)?.actualToken || null;
  }

  /** 获取 g_utils（盐场客户端 BON 编解码需要） */
  getGUtils() {
    return this.g_utils;
  }

  async createWebSocketConnection(tokenId, userId) {
    return this.connect(tokenId, userId);
  }

  closeWebSocketConnection(tokenId, userId) {
    this.disconnect(tokenId, userId);
  }

  async connectWithRetry(tokenId, userId = '', maxRetries = 5) {
    for (let i = 0; i < maxRetries; i++) {
      try {
        if (!this.db.getToken(tokenId, userId)) return false;
        // 重试前刷新可自动续期的凭证（对齐批量页"失败→刷新数据→重试"的自愈链）：
        // bin/wxQrcode/mobile 账号在 connect 内部已用 BIN 快照重新认证；
        // url 导入账号在重连时重新拉取 sourceUrl。失败不阻塞重试流程。
        if (i > 0) {
          await this._refreshCredentials(tokenId, userId);
          if (!this.db.getToken(tokenId, userId)) return false;
        }
        // 先确保旧连接断开
        this.disconnect(tokenId, userId);
        await new Promise(r => setTimeout(r, 500));

        await this.connect(tokenId, userId);
        // 等待连接建立
        const start = Date.now();
        while (Date.now() - start < 30000) {
          if (this.getWebSocketStatus(tokenId, userId) === 'connected') return true;
          await new Promise(r => setTimeout(r, 500));
        }
        this.disconnect(tokenId, userId);
      } catch (e) {
        gameLogger.warn(`连接重试 ${i + 1}/${maxRetries} [${tokenId}]: ${e.message}`);
      }
      if (i < maxRetries - 1) {
        const delay = Math.min(2000 * Math.pow(2, i), 32000);
        await new Promise(r => setTimeout(r, delay));
      }
    }
    return false;
  }

  /**
   * 重连前刷新凭证：url 导入的账号重新拉取 sourceUrl 获取新 token 并写库。
   * bin/wxQrcode/mobile 账号的刷新在 connect() 内部（_transformBinToken）处理；
   * combUser 刷新依赖浏览器内游戏加密模块，无法在服务端执行——由浏览器端
   * 刷新凭证后自动推送覆盖（见 tokenStore.attemptTokenRefresh）。
   * @returns {boolean} 是否成功获取到新 token
   */
  async _refreshCredentials(tokenId, userId) {
    try {
      const token = this.db.getToken(tokenId, userId);
      if (!token) return false;
      if (token.importMethod === 'url' && token.sourceUrl) {
        wsLogger.info(`刷新 sourceUrl token [${tokenId}]`);
        const resp = await axios.get(token.sourceUrl, { timeout: 10000 });
        if (resp.data?.token) {
          this.db.updateToken(tokenId, { token: resp.data.token }, userId);
          wsLogger.info(`sourceUrl token 刷新成功 [${tokenId}]`);
          return true;
        }
        wsLogger.warn(`sourceUrl 响应中没有 token [${tokenId}]`);
      }
    } catch (e) {
      wsLogger.warn(`刷新凭证失败 [${tokenId}]: ${e.message}`);
    }
    return false;
  }

  /**
   * 发送命令，超时后自动重连重试
   */
  async sendWithReconnect(tokenId, userId, cmd, params = {}, timeout = 20000, maxRetries = 2) {
    if (!isReadOnlyCommand(cmd)) maxRetries = 0;
    for (let i = 0; i <= maxRetries; i++) {
      try {
        return await this.sendMessageWithPromise(tokenId, cmd, params, timeout, { userId, retry: false });
      } catch (e) {
        if (i < maxRetries && (e.message.includes('超时') || e.message.includes('timeout') || e.message.includes('未连接'))) {
          gameLogger.warn(`命令超时，重连重试 ${i + 1}/${maxRetries} [${tokenId}]: ${cmd}`);
          this.disconnect(tokenId, userId);
          await new Promise(r => setTimeout(r, 2000));
          const reconnected = await this.connectWithRetry(tokenId, userId, 2);
          if (!reconnected) throw new Error(`重连失败: ${tokenId}`);
          await new Promise(r => setTimeout(r, 2000));
          continue;
        }
        throw e;
      }
    }
  }
}
