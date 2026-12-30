import { getDailyFreeArenaRemaining } from "../../src/utils/dailyArena.js";
import { runCloudDailyArena } from './dailyArena.js';
import { getDailyTaskStates } from '../../src/utils/dailyTaskState.js';
import { gameErrorCode, isRateLimited, isReadOnlyCommand, SCHEDULED_COMMAND_INTERVAL_MS } from './accountSessions.js';
import { aggregateStatus } from './executionResults.js';
import { DAILY_REWARD_CHECK, isDailyRewardSelectionStep, prefetchDailyConfig, reconcileDailyRewards } from './dailyRewards.js';
/**
 * 后端版 DailyTaskRunner - 完整搬运前端 dailyTaskRunner.js
 */

const isTodayAvailable = (statisticsTime) => {
  if (!statisticsTime) return true;
  const today = new Date().toDateString();
  const recordDate = new Date(statisticsTime * 1000).toDateString();
  return today !== recordDate;
};

const getTodayBossId = () => {
  const DAY_BOSS_MAP = [9904, 9905, 9901, 9902, 9903, 9904, 9905];
  return DAY_BOSS_MAP[new Date().getDay()];
};
const getRole = response => response?.role || response?.body?.role || response?.data?.role;
const DAY_MS = 86400000;
const gameDate = () => Math.floor((Date.now() + 8 * 3600000) / DAY_MS);
const optionalTaskOutcomes = new Map([
  ['collection_claimfreereward:12000116', '今日已领取免费奖励'],
  ['genie_buysweep:3300050', '免费扫荡券已达今日上限'],
  ['activity_recyclewarorderrewardclaim:3500020', '没有可领取的通行证奖励'],
  ['dungeon_selecthero:2600040', '已经选择过上阵咸将'],
]);
const goldSteps = ['免费点金 1/3', '免费点金 2/3', '免费点金 3/3'];
const sweepTicketSteps = ['领取免费扫荡卷 1/3', '领取免费扫荡卷 2/3', '领取免费扫荡卷 3/3'];
const progressSteps = new Set(['分享一次游戏', '赠送好友金币', '免费招募', '付费招募', '领取挂机奖励', '开启木质宝箱', '领取盐罐奖励', '黑市购买1次物品', ...goldSteps]);
const formationSteps = new Set(['竞技场免费战斗', '军团BOSS阵容检查', '每日BOSS阵容检查', '阵容还原']);
const usesDailyProgress = selection => !selection || selection.some(name => progressSteps.has(name));
export const needsDailyConfig = selection => usesDailyProgress(selection) || selection.some(isDailyRewardSelectionStep);

export class DailyTaskRunner {
  constructor(tokenStore, delaySettings = null, rewardOptions = {}) {
    this.tokenStore = tokenStore;
    this.delaySettings = delaySettings || { commandDelay: 500, taskDelay: 500 };
    this.rewardOptions = rewardOptions;
  }

  log(message, type = "info") {
    if (type === "error" && this.stepErrors) this.stepErrors.push(message);
    if (this.callbacks?.onLog) {
      this.callbacks.onLog({ time: new Date().toLocaleTimeString(), message, type });
    }
  }

  checkGameDate() {
    const expired = this.gameDayEndsAt ? Date.now() >= this.gameDayEndsAt : this.gameDate !== gameDate();
    if (expired) {
      throw Object.assign(new Error('游戏日已重置，已停止本轮写操作'), { dailyReset: true, requestSent: false });
    }
  }

  async readRewardRole(tokenId, options) {
    this.checkGameDate();
    const role = getRole(await this.tokenStore.sendGetRoleInfo(tokenId, options));
    this.checkGameDate();
    const day = role?.dailyTask?.dailyTime;
    if (!Number.isFinite(day) || day <= 0 || !Number.isFinite(this.dailyTime) || this.dailyTime <= 0) {
      throw new Error('无法核对游戏日，已停止领奖');
    }
    if (day !== this.dailyTime) {
      throw Object.assign(new Error('游戏日已重置，已停止本轮写操作'), { dailyReset: true, requestSent: false });
    }
    return role;
  }

  async waitForNextCommand(ms) {
    const duration = Number(ms);
    if (duration <= 0 || !Number.isFinite(duration)) return;
    if (this.tokenStore.deferDailyCommand && duration <= SCHEDULED_COMMAND_INTERVAL_MS) this.tokenStore.deferDailyCommand(duration);
    else await new Promise(resolve => setTimeout(resolve, duration));
  }

  rememberFormation(response) {
    const id = response?.presetTeamInfo?.useTeamId;
    const revision = this.tokenStore.connectionRevision?.();
    this.formation = revision != null && id != null ? { id, revision } : null;
    return id;
  }

  async executeGameCommand(tokenId, cmd, params = {}, description = "", timeout = 8000, validateRetry, options = {}) {
    try {
      if (description) this.log(`执行: ${description}`);
      this.stepCommands = (this.stepCommands || 0) + 1;
      const validateBeforeSend = () => {
        if (!isReadOnlyCommand(cmd)) this.checkGameDate();
        options.validateBeforeSend?.();
      };
      validateBeforeSend?.();
      const result = await this.tokenStore.sendMessageWithPromise(tokenId, cmd, params, timeout, {
        validateBeforeSend,
        requireBattleVersion: options.requireBattleVersion,
        beforeRateLimitRetry: options.reconcileArena ? undefined : async () => {
          this.log(`${description || cmd}被服务器限频，等待后核对每日状态`, 'warning');
          if (validateRetry) await validateRetry();
          else await this.readRewardRole(tokenId);
        },
      });
      await this.waitForNextCommand(this.delaySettings.commandDelay);
      if (description) this.log(`${description} - 成功`, "success");
      return result;
    } catch (error) {
      const skipReason = optionalTaskOutcomes.get(`${cmd}:${gameErrorCode(error)}`);
      if (skipReason) {
        error.dailySkipReason = skipReason;
        throw error;
      }
      if (description) this.log(`${description} - 失败: ${error.message}`, options.reconcileArena ? "warning" : "error");
      throw error;
    }
  }

  async runBossBattle(tokenId, command, params, description) {
    this.checkGameDate();
    await this.tokenStore.prepareBattleVersion?.(tokenId);
    return this.executeGameCommand(tokenId, command, params, description, 12000, undefined, { requireBattleVersion: true });
  }

  async switchToFormationIfNeeded(tokenId, targetFormation, formationName) {
    try {
      this.log(`检查${formationName}配置...`);
      const currentFormation = this.formation && this.formation.revision === this.tokenStore.connectionRevision?.()
        ? this.formation.id
        : this.rememberFormation(await this.executeGameCommand(tokenId, "presetteam_getinfo", {}, "获取阵容信息"));
      this.log(`当前阵容: ${currentFormation}`);
      if (currentFormation != null && String(currentFormation) === String(targetFormation)) {
        this.log(`当前已是${formationName}${targetFormation}，无需切换`, "success");
        return false;
      }
      this.log(`当前阵容: ${currentFormation}, 目标阵容: ${targetFormation}，开始切换...`);
      this.formation = null;
      this.rememberFormation(await this.executeGameCommand(tokenId, "presetteam_saveteam", { teamId: targetFormation }, `切换到${formationName}${targetFormation}`));
      this.formationChanged = true;
      this.log(`成功切换到${formationName}${targetFormation}`, "success");
      return true;
    } catch (error) {
      if (error.dailyReset || error.runStopped || isRateLimited(error)) throw error;
      this.log(`阵容检查失败，尝试强制切换: ${error.message}`, "warning");
      try {
        this.formation = null;
        this.rememberFormation(await this.executeGameCommand(tokenId, "presetteam_saveteam", { teamId: targetFormation }, `强制切换到${formationName}${targetFormation}`));
        this.formationChanged = true;
        return true;
      } catch (fallbackError) {
        this.log(`强制切换也失败: ${fallbackError.message}`, "error");
        throw fallbackError;
      }
    }
  }

  async run(tokenId, callbacks = {}, customSettings = null) {
    this.callbacks = callbacks;
    this.stepErrors = [];
    this.gameDate = gameDate();
    this.gameDayEndsAt = null;
    this.formation = null;
    this.formationChanged = false;
    let arenaOutcome;
    const clock = this.tokenStore.dailyClock || (() => performance.now());
    const workedMs = () => clock() - (this.tokenStore.dailyMetrics?.().connectionMs ?? 0);
    const startedAt = workedMs();
    const selection = customSettings?.retryStepNames;
    const rewardSelection = selection?.filter(isDailyRewardSelectionStep);
    const runRewards = !rewardSelection || rewardSelection.length > 0;
    const configLoad = this.rewardOptions.configLoad ?? (needsDailyConfig(selection)
      ? prefetchDailyConfig({ loadConfig: this.rewardOptions.loadConfig, clock }) : undefined);
    const measuredSteps = [];
    let measuring = false;
    const measure = async (name, execute) => {
      if (measuring) return execute();
      measuring = true;
      const before = this.tokenStore.dailyMetrics?.();
      const start = clock();
      let reason;
      try { return await execute(); }
      catch (error) { reason = error.dailySkipReason || error.message; throw error; }
      finally {
        const after = this.tokenStore.dailyMetrics?.();
        measuredSteps.push({ name, durationMs: Math.round(clock() - start),
          rateLimitCount: (after?.rateLimitCount ?? 0) - (before?.rateLimitCount ?? 0),
          requestTimeoutCount: (after?.requestTimeoutCount ?? 0) - (before?.requestTimeoutCount ?? 0),
          reason });
        measuring = false;
      }
    };
    const settings = customSettings || {
      arenaFormation: 1, bossFormation: 1, bossTimes: 2,
      claimBottle: true, payRecruit: true, openBox: true,
      arenaEnable: true, claimHangUp: true, claimEmail: true, blackMarketPurchase: true,
    };

    this.log("正在获取角色信息...");
    let roleInfoResp;
    try {
      roleInfoResp = this.tokenStore.readInitialDailyRole
        ? await this.tokenStore.readInitialDailyRole()
        : await this.tokenStore.sendGetRoleInfo(tokenId);
      if (!roleInfoResp) throw new Error("返回为空");
      this.log("角色信息获取成功", "success");
    } catch (error) {
      if (this.tokenStore.readInitialDailyRole) throw error;
      this.log(`获取角色信息失败，尝试重连: ${error.message}`, "warning");
      try {
        this.tokenStore.closeWebSocketConnection(tokenId);
        await new Promise(r => setTimeout(r, 2000));
        await this.tokenStore.createWebSocketConnection(tokenId);
        await new Promise(r => setTimeout(r, 5000));
        roleInfoResp = await this.tokenStore.sendGetRoleInfo(tokenId);
        if (!roleInfoResp) throw new Error("重连后仍返回为空");
        this.log("重连后角色信息获取成功", "success");
      } catch (retryError) {
        this.log(`重连后仍失败: ${retryError.message}`, "error");
        throw retryError;
      }
    }

    const roleData = getRole(roleInfoResp);
    if (!roleData) {
      this.log(`角色数据解析失败，原始数据keys: ${Object.keys(roleInfoResp || {}).join(',')}`, "error");
      throw new Error("角色数据不存在");
    }
    this.dailyTime = roleData.dailyTask?.dailyTime;
    const cycleStart = this.dailyTime * 1000;
    const now = Date.now();
    if (cycleStart > 0 && cycleStart <= now && now - cycleStart < DAY_MS) this.gameDayEndsAt = cycleStart + DAY_MS;

    this.log("开始执行每日任务补差");

    let arenaUsedUp = false;
    if (settings.arenaEnable && (!selection || selection.includes('竞技场免费战斗'))) {
      try { arenaUsedUp = getDailyFreeArenaRemaining(roleData) === 0; }
      catch { /* Missing counters require a fresh arena precheck. */ }
    }
    let originalFormation = null;
    if (!selection || selection.some(name => formationSteps.has(name) && (name !== '竞技场免费战斗' || !arenaUsedUp))) {
      try {
        this.log("读取当前阵容信息...");
        const teamInfo = await measure('获取当前阵容信息', () => this.executeGameCommand(tokenId, "presetteam_getinfo", {}, "获取当前阵容信息"));
        originalFormation = this.rememberFormation(teamInfo);
        this.log(`当前阵容: ${originalFormation}`);
      } catch (error) {
        this.log(`读取当前阵容失败: ${error.message}`, "warning");
      }
    }

    const completedTasks = roleData.dailyTask?.complete ?? {};
    let progress;
    if (usesDailyProgress(selection)) {
      const config = await configLoad?.forProgress();
      if (config) {
        try { progress = new Map(getDailyTaskStates(roleData, config).map(state => [state.condition, state])); }
        catch (error) { this.log(`沿用原有日常判断：${error.message}`, 'warning'); }
      }
    }
    const isTaskCompleted = condition => completedTasks[condition] === -1 || progress?.get(condition)?.remaining === 0;
    const statistics = roleData.statistics ?? {};
    const statisticsTime = roleData.statisticsTime ?? {};
    const doneThisGameDay = stamp => Number.isFinite(this.dailyTime) && this.dailyTime > 0 &&
      Number.isFinite(stamp) && stamp >= this.dailyTime && stamp < this.dailyTime + DAY_MS / 1000;

    const taskList = [];

    // 1. 基础任务
    if (!isTaskCompleted(2)) {
      taskList.push({ name: "分享一次游戏", execute: () => this.executeGameCommand(tokenId, "system_mysharecallback", { isSkipShareCard: true, type: 2 }, "分享游戏") });
    }
    if (!isTaskCompleted(3)) {
      taskList.push({ name: "赠送好友金币", execute: () => this.executeGameCommand(tokenId, "friend_batch", {}, "赠送好友金币") });
    }
    if (!isTaskCompleted(4)) {
      const remaining = progress?.get(4)?.remaining;
      const freeUsed = [statisticsTime['recruit:one:free'], statistics['recruit:one:free']].some(stamp => Number(stamp) >= this.dailyTime);
      const freeAvailable = remaining == null || !freeUsed;
      if (freeAvailable) {
        taskList.push({ name: "免费招募", execute: () => this.executeGameCommand(tokenId, "hero_recruit", { recruitType: 3, recruitNumber: 1 }, "免费招募") });
      }
      const paidRecruit = remaining == null ? 1 : remaining - (freeAvailable ? 1 : 0);
      if (settings.payRecruit && paidRecruit > 0) {
        taskList.push({ name: "付费招募", execute: () => this.executeGameCommand(tokenId, "hero_recruit", { recruitType: 1, recruitNumber: paidRecruit }, "付费招募") });
      }
    }
    const goldRemaining = progress?.get(6)?.remaining;
    if (!isTaskCompleted(6) && (goldRemaining != null || isTodayAvailable(statisticsTime["buy:gold"]))) {
      const candidates = selection ? goldSteps.filter(name => selection.includes(name)) : goldSteps;
      for (const name of candidates.slice(0, goldRemaining ?? goldSteps.length)) {
        taskList.push({ name, execute: () => this.executeGameCommand(tokenId, "system_buygold", { buyNum: 1 }, name) });
      }
    }
    if (!isTaskCompleted(5) && settings.claimHangUp) {
      taskList.push({ name: "领取挂机奖励", execute: () => this.executeGameCommand(tokenId, "system_claimhangupreward", {}, "领取挂机奖励") });
    }
    if (completedTasks[5] !== -1 && settings.claimHangUp) {
      for (let i = 0; i < 4; i++) {
        taskList.push({ name: `挂机加钟 ${i + 1}/4`, execute: () => this.executeGameCommand(tokenId, "system_mysharecallback", { isSkipShareCard: true, type: 2 }, `挂机加钟 ${i + 1}`) });
      }
    }
    if (!isTaskCompleted(7) && settings.openBox) {
      taskList.push({ name: "开启木质宝箱", execute: () => this.executeGameCommand(tokenId, "item_openbox", { itemId: 2001, number: 10 }, "开启木质宝箱10个") });
    }

    taskList.push({ name: "停止盐罐计时", execute: () => this.executeGameCommand(tokenId, "bottlehelper_stop", {}, "停止盐罐计时") });
    taskList.push({ name: "开始盐罐计时", execute: () => this.executeGameCommand(tokenId, "bottlehelper_start", {}, "开始盐罐计时") });

    if (!isTaskCompleted(14) && settings.claimBottle) {
      taskList.push({ name: "领取盐罐奖励", execute: () => this.executeGameCommand(tokenId, "bottlehelper_claim", {}, "领取盐罐奖励") });
    }

    if (settings.arenaEnable) {
      taskList.push({
        name: "竞技场免费战斗",
        execute: async () => {
          const hour = new Date(Date.now() + 8 * 3600000).getUTCHours();
          if (!settings.ignoreTimeCheck && (hour < 6 || hour >= 22)) {
            return { status: 'skip', reason: '竞技场未开放，跳过免费战斗' };
          }
          if (arenaUsedUp) {
            return { status: 'skip', reason: '游戏已确认今日竞技场免费次数已用完' };
          }
          arenaOutcome = await runCloudDailyArena({
            readRole: () => this.readRewardRole(tokenId),
            prepare: async () => {
              await this.switchToFormationIfNeeded(tokenId, settings.arenaFormation, "竞技场阵容");
              this.checkGameDate();
              await this.tokenStore.prepareBattleVersion?.(tokenId);
            },
            command: (cmd, params, description, timeout, options) =>
              this.executeGameCommand(tokenId, cmd, params, description, timeout, undefined, options),
            revision: this.tokenStore.connectionRevision,
            stopped: this.tokenStore.isStopped,
            pause: ms => this.waitForNextCommand(ms),
            validateDay: () => this.checkGameDate(),
          });
          return arenaOutcome;
        },
      });
    }

    // 3. BOSS
    if (settings.bossEnable !== false && settings.bossTimes > 0) {
      let alreadyLegionBoss = statistics["legion:boss"] ?? 0;
      if (isTodayAvailable(statisticsTime["legion:boss"])) alreadyLegionBoss = 0;
      const remainingLegionBoss = Math.max(settings.bossTimes - alreadyLegionBoss, 0);
      if (remainingLegionBoss > 0) {
        taskList.push({ name: "军团BOSS阵容检查", execute: () => this.switchToFormationIfNeeded(tokenId, settings.bossFormation, "BOSS阵容") });
        for (let i = 0; i < remainingLegionBoss; i++) {
          taskList.push({ name: `军团BOSS ${i + 1}/${remainingLegionBoss}`, execute: () => this.runBossBattle(tokenId, "fight_startlegionboss", {}, `军团BOSS ${i + 1}`) });
        }
      }
    }

    const todayBossId = getTodayBossId();
    taskList.push({ name: "每日BOSS阵容检查", execute: () => this.switchToFormationIfNeeded(tokenId, settings.bossFormation, "BOSS阵容") });
    for (let i = 0; i < 3; i++) {
      taskList.push({ name: `每日BOSS ${i + 1}/3`, execute: () => this.runBossBattle(tokenId, "fight_startboss", { bossId: todayBossId }, `每日BOSS ${i + 1}`) });
    }

    // 4. 固定奖励
    const fixedRewards = [
      { name: "福利签到", cmd: "system_signinreward", claimed: Object.values(roleData.signInReward ?? {}).some(doneThisGameDay) },
      { name: "俱乐部", cmd: "legion_signin", claimed: doneThisGameDay(statisticsTime["legion:sign:in"]) },
      { name: "领取每日礼包", cmd: "discount_claimreward" },
      { name: "领取每日免费奖励", cmd: "collection_claimfreereward" },
      { name: "领取免费礼包", cmd: "card_claimreward", claimed: doneThisGameDay(roleData.cardTime?.[1]?.lastClaimTime) },
      { name: "领取永久卡礼包", cmd: "card_claimreward", params: { cardId: 4003 },
        claimed: doneThisGameDay(roleData.cardTime?.[4003]?.lastClaimTime) },
    ];
    if (settings.claimEmail) {
      fixedRewards.push({ name: "领取邮件奖励", cmd: "mail_claimallattachment" });
    }
    let collectionRewardConfirmed = false;
    const claimCollectionReward = async (name) => {
      if (collectionRewardConfirmed) return;
      try {
        await this.executeGameCommand(tokenId, "collection_claimfreereward", {}, name);
        collectionRewardConfirmed = true;
      } catch (error) {
        if (error.dailySkipReason) collectionRewardConfirmed = true;
        throw error;
      }
    };
    fixedRewards.forEach(reward => {
      const execute = reward.cmd === "collection_claimfreereward"
        ? () => claimCollectionReward(reward.name)
        : () => this.executeGameCommand(tokenId, reward.cmd, reward.params || {}, reward.name);
      taskList.push({ name: reward.name, execute, skipReason: reward.claimed ? '游戏已确认本日领取' : undefined });
    });

    taskList.push({ name: "开始领取珍宝阁礼包", execute: () => {
      if (!collectionRewardConfirmed) return this.executeGameCommand(tokenId, "collection_goodslist", {}, "开始领取珍宝阁礼包");
    } });
    taskList.push({ name: "领取珍宝阁免费礼包", execute: () => claimCollectionReward("领取珍宝阁免费礼包") });

    // 5. 免费活动
    if (isTodayAvailable(statistics["artifact:normal:lottery:time"])) {
      for (let i = 0; i < 3; i++) {
        taskList.push({ name: `免费钓鱼 ${i + 1}/3`, execute: () => this.executeGameCommand(tokenId, "artifact_lottery", { lotteryNumber: 1, newFree: true, type: 1 }, `免费钓鱼 ${i + 1}`) });
      }
    }

    // 免费扭蛋
    if (settings.freeGachaEnable !== false && isTodayAvailable(statisticsTime["gacha:free"])) {
      taskList.push({ name: "免费扭蛋", execute: () => this.executeGameCommand(tokenId, "gacha_drawreward", { num: 1, isGroup: false }, "免费扭蛋") });
    }

    const kingdoms = ["魏国", "蜀国", "吴国", "群雄"];
    for (let gid = 1; gid <= 4; gid++) {
      if (isTodayAvailable(statisticsTime[`genie:daily:free:${gid}`])) {
        taskList.push({ name: `${kingdoms[gid - 1]}灯神免费扫荡`, execute: () => this.executeGameCommand(tokenId, "genie_sweep", { genieId: gid }, `${kingdoms[gid - 1]}灯神免费扫荡`) });
      }
    }
    const sweepTicketCount = statistics['genie:sweep:buy'];
    const claimedSweepTickets = doneThisGameDay(statisticsTime['genie:sweep:buy']) && Number.isInteger(sweepTicketCount) && sweepTicketCount >= 0
      ? Math.min(sweepTicketCount, sweepTicketSteps.length) : 0;
    const scheduledSweepTickets = new Set(selection
      ? sweepTicketSteps.filter(name => selection.includes(name)).slice(0, sweepTicketSteps.length - claimedSweepTickets)
      : sweepTicketSteps.slice(claimedSweepTickets));
    for (const name of sweepTicketSteps) {
      taskList.push({ name, freeSweepTicket: true,
        skipReason: scheduledSweepTickets.has(name) ? undefined : `游戏已确认本日领取 ${claimedSweepTickets} 张免费扫荡券`,
        execute: () => this.executeGameCommand(tokenId, "genie_buysweep", {}, name),
      });
    }

    // 6. 黑市
    if (!isTaskCompleted(12) && settings.blackMarketPurchase) {
      taskList.push({ name: "黑市购买1次物品", execute: () => this.executeGameCommand(tokenId, "store_purchase", { goodsId: 1 }, "黑市购买1次物品") });
    }

    // 咸王梦境
    const dayOfWeek = new Date().getDay();
    if (dayOfWeek === 0 || dayOfWeek === 1 || dayOfWeek === 3 || dayOfWeek === 4) {
      const mjbattleTeam = { 0: 107 };
      taskList.push({ name: "咸王梦境", execute: () => this.executeGameCommand(tokenId, "dungeon_selecthero", { battleTeam: mjbattleTeam }, "咸王梦境") });
    }

    // 深海灯神
    if (dayOfWeek === 1 && isTodayAvailable(statisticsTime["genie:daily:free:5"])) {
      taskList.push({ name: "深海灯神", execute: () => this.executeGameCommand(tokenId, "genie_sweep", { genieId: 5, sweepCnt: 1 }, "深海灯神") });
    }

    // 阵容还原
    if (originalFormation) {
      taskList.push({ name: "阵容还原", execute: async () => {
        await this.switchToFormationIfNeeded(tokenId, originalFormation, "初始阵容");
        this.formationChanged = false;
      } });
    }

    taskList.push({ name: "领取通行证奖励", execute: () => this.executeGameCommand(tokenId, "activity_recyclewarorderrewardclaim", { actId: 1 }, "领取通行证奖励") });

    if (Array.isArray(selection)) {
      const allowed = new Set(selection);
      taskList.splice(0, taskList.length, ...taskList.filter(task => allowed.has(task.name)));
    }

    // 执行
    const totalTasks = taskList.length;
    this.log(`共有 ${totalTasks} 个任务待执行`);

    const steps = [];
    let interrupted;
    let sweepTicketLimit;
    for (let i = 0; i < taskList.length; i++) {
      const task = taskList[i];
      if (this.tokenStore.isStopped?.()) {
        steps.push(...taskList.slice(i).map(next => ({
          name: next.name, status: 'skip', stage: 'not_started', reason: '用户停止本轮，尚未执行',
        })));
        break;
      }
      const skipReason = task.skipReason || (task.freeSweepTicket && sweepTicketLimit);
      if (skipReason) {
        steps.push({ name: task.name, status: 'skip', reason: skipReason });
        continue;
      }
      const status = this.tokenStore.getWebSocketStatus(tokenId);
      if (status !== 'connected') {
        this.log(`连接已断开，尝试重连...`, "warning");
        try {
          await this.tokenStore.createWebSocketConnection(tokenId);
          if (!this.tokenStore.readInitialDailyRole) await new Promise(r => setTimeout(r, 3000));
          if (this.tokenStore.getWebSocketStatus(tokenId) !== 'connected') throw new Error('重连失败');
          this.log(`重连成功`, "success");
        } catch (e) {
          this.log(`重连失败，剩余任务跳过: ${e.message}`, "error");
          steps.push(...taskList.slice(i).map(t => ({ name: t.name, status: 'error', reason: `重连失败，未执行：${e.message}` })));
          interrupted = e;
          break;
        }
      }
      this.stepErrors = [];
      this.stepCommands = 0;
      try {
        const outcome = await measure(task.name, task.execute);
        steps.push(outcome?.status && task.name === '竞技场免费战斗' ? { name: task.name, ...outcome } :
          { name: task.name, status: this.stepErrors.length ? 'error' : this.stepCommands ? 'ok' : 'skip',
            reason: this.stepErrors.join('；') || (this.stepCommands ? undefined : '无需执行或条件不满足') });
        if (this.callbacks?.onProgress) this.callbacks.onProgress(Math.floor(((i + 1) / (totalTasks + Number(runRewards))) * 100));
        await this.waitForNextCommand(this.delaySettings.taskDelay);
      } catch (error) {
        if (error.dailySkipReason) {
          if (task.freeSweepTicket) sweepTicketLimit = error.dailySkipReason;
          steps.push({ name: task.name, status: 'skip', reason: error.dailySkipReason });
          this.log(`${task.name} · ${error.dailySkipReason}`);
          continue;
        }
        steps.push({ name: task.name, status: error.runStopped ? "skip" : "error", reason: error.message });
        this.log(`任务执行失败: ${task.name} - ${error.message}`, "error");
        if (error.dailyReset) {
          interrupted = error;
          steps.push(...taskList.slice(i + 1).map(next => ({
            name: next.name, status: 'incomplete', stage: 'not_started', reason: `未执行：${error.message}`,
          })));
          break;
        }
      }
    }

    const rewardStartedAt = workedMs();
    if (runRewards) {
      if (this.tokenStore.isStopped?.()) steps.push(...(rewardSelection || [DAILY_REWARD_CHECK]).map(name => ({
        name, stage: 'not_started', status: 'skip', attempted: false, reason: '用户停止本轮，领奖尚未执行',
      })));
      else if (interrupted) steps.push(...(rewardSelection || [DAILY_REWARD_CHECK]).map(name => ({ name, stage: 'not_started', status: interrupted.dailyReset ? 'incomplete' : 'error', attempted: false, reason: `领奖未执行：${interrupted.message}` })));
      else steps.push(...await reconcileDailyRewards({
        ...this.rewardOptions,
        loadConfig: configLoad?.forRewards,
        measure,
        selection: rewardSelection,
        stopped: this.tokenStore.isStopped,
        checkOnly: customSettings?.retryRewardChecks,
        readRole: options => this.readRewardRole(tokenId, options),
        claim: (item, validateRetry) => this.executeGameCommand(tokenId, item.command, item.params, item.name, 8000, validateRetry),
      }));
    }

    if (this.tokenStore.isStopped?.() && originalFormation && this.formationChanged && this.tokenStore.restoreFormation) {
      try {
        await this.tokenStore.restoreFormation(tokenId, originalFormation);
        steps.push({ name: '停止后还原阵容', status: 'ok' });
      } catch (error) {
        steps.push({ name: '停止后还原阵容', status: 'error', reason: error.message });
      }
    }
    if (runRewards && !interrupted && !this.tokenStore.isStopped?.()) this.callbacks?.onProgress?.(100);
    const effectiveSteps = steps.filter(step => step.status !== 'skip');
    const status = aggregateStatus(effectiveSteps);
    this.log(`日常任务结束：${steps.filter(s => s.status === 'ok').length}/${totalTasks} 项成功`, status === 'ok' ? 'success' : 'warning');
    const timing = {
      taskMs: Math.max(0, Math.round(rewardStartedAt - startedAt)),
      rewardMs: runRewards && !interrupted ? Math.max(0, Math.round(workedMs() - rewardStartedAt)) : 0,
      configMs: configLoad?.elapsedMs() ?? 0,
      slowSteps: measuredSteps.sort((a, b) => b.durationMs - a.durationMs).filter(step => step.durationMs > 0).slice(0, 3),
    };
    return { status, steps, timing, ...(arenaOutcome && { arena: arenaOutcome.arena }) };
  }
}
