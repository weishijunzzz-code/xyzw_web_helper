import { appointPkRoom } from "../../../src/utils/batch/apexEventTasks.js";
import { compareBlackMarketPurchaseLists, toStorePurchaseItemList } from "../../../src/utils/batch/blackMarketConfig.js";
import { blackMarketGoodsOptions, warguessStoreGoodsOptions } from "../../../src/utils/batch/constants.js";
import { runAccountBatch } from "../../../src/utils/batch/runAccountBatch.js";
import { runShopPurchases } from "./shopPurchases.js";
import { taskCommandError } from "./taskState.js";
/**
 * 商店类任务
 * 包含: legion_storebuygoods, legionStoreBuySkinCoins, store_purchase, collection_claimfreereward,
 *       weeklyFreeGift, mondayFreeGift, gachaFreeDrawWeekly, batchPkRoomAppoint, blackMarketPurchaseList
 */

const ACTIVITY_CYCLE_START = new Date("2025-12-12T12:00:00+08:00").getTime();
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const ACTIVITY_CYCLE_MS = 3 * WEEK_MS;

function getActivityWeek(date = new Date()) {
  const elapsed = date.getTime() - ACTIVITY_CYCLE_START;
  if (elapsed < 0) return null;
  const cyclePos = elapsed % ACTIVITY_CYCLE_MS;
  if (cyclePos < WEEK_MS) return "blackMarket";
  if (cyclePos < 2 * WEEK_MS) return "recruit";
  return "box";
}

/**
 * 创建商店类任务执行器
 * @param {Object} deps - 依赖项
 * @returns {Object} 任务函数集合
 */
export function createTasksStore(deps) {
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
    message,
    currentRunningTokenId,
    delayConfig,
    loadSettings,
  } = deps;

  /**
   * 一键购买四圣碎片
   */
  const legion_storebuygoods = async () => {
    if (selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";

      const token = tokens.value.find((t) => t.id === tokenId);

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始购买四圣碎片: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 发送购买请求...`,
          type: "info",
        });
        const result = await tokenStore.sendMessageWithPromise(
          tokenId,
          "legion_storebuygoods",
          { id: 6 },
          5000,
        );

        await new Promise((r) => setTimeout(r, delayConfig.action));

        if (result.error) {
          if (result.error.includes("俱乐部商品购买数量超出上限")) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 本周已购买过四圣碎片，跳过`,
              type: "info",
            });
          } else if (result.error.includes("物品不存在")) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 盐锭不足或未加入军团，购买失败`,
              type: "error",
            });
            tokenStatus.value[tokenId] = "failed";
          } else {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 购买失败: ${result.error}`,
              type: "error",
            });
            tokenStatus.value[tokenId] = "failed";
          }
        } else {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 购买成功，获得四圣碎片`,
            type: "success",
          });
          tokenStatus.value[tokenId] = "completed";
        }
      } catch (error) {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 购买过程出错: ${error.message}`,
          type: "error",
        });
        tokenStatus.value[tokenId] = "failed";
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);

    currentRunningTokenId.value = null;
    isRunning.value = false;
    shouldStop.value = false;
  };

  /**
   * 一键购买俱乐部5皮肤币
   */
  const legionStoreBuySkinCoins = async () => {
    if (selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";

      const token = tokens.value.find((t) => t.id === tokenId);

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始购买俱乐部5皮肤币: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 发送购买请求...`,
          type: "info",
        });

        let result = null;
        for (let i = 0; i < 5; i++) {
          if (shouldStop.value) break;
          result = await tokenStore.sendMessageWithPromise(
            tokenId,
            "legion_storebuygoods",
            { id: 1 },
            5000,
          );

          await new Promise((r) => setTimeout(r, delayConfig.action));
        }

        if (result && result.error) {
          if (result.error.includes("俱乐部商品购买数量超出上限")) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 本周已购买过皮肤币，跳过`,
              type: "info",
            });
          } else if (result.error.includes("物品不存在")) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 盐锭不足或未加入军团，购买失败`,
              type: "error",
            });
            tokenStatus.value[tokenId] = "failed";
          } else {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 购买失败: ${result.error}`,
              type: "error",
            });
            tokenStatus.value[tokenId] = "failed";
          }
        } else {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 购买成功，获得皮肤币`,
            type: "success",
          });
          tokenStatus.value[tokenId] = "completed";
        }
      } catch (error) {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 购买过程出错: ${error.message}`,
          type: "error",
        });
        tokenStatus.value[tokenId] = "failed";
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);

    currentRunningTokenId.value = null;
    isRunning.value = false;
    shouldStop.value = false;
  };

  /**
   * 免费领取珍宝阁每日奖励
   */
  const collection_claimfreereward = async () => {
    if (selectedTokens.value.length === 0) return;
    isRunning.value = true;
    shouldStop.value = false;
    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";

      const token = tokens.value.find((t) => t.id === tokenId);

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始免费领取珍宝阁: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 发送珍宝阁免费领取请求...`,
          type: "info",
        });
        const result = await tokenStore.sendMessageWithPromise(
          tokenId,
          "collection_claimfreereward",
          {},
          5000,
        );

        await new Promise((r) => setTimeout(r, delayConfig.action));

        if (result.error) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 珍宝阁领取失败: ${result.error}`,
            type: "error",
          });
          tokenStatus.value[tokenId] = "failed";
        } else {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 珍宝阁领取成功`,
            type: "success",
          });
          tokenStatus.value[tokenId] = "completed";
        }
      } catch (error) {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 珍宝阁领取过程出错: ${error.message}`,
          type: "error",
        });
        tokenStatus.value[tokenId] = "failed";
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);

    currentRunningTokenId.value = null;
    isRunning.value = false;
    shouldStop.value = false;
  };

  /**
   * 黑市一键采购
   */
  const store_purchase = () => runAccountBatch(deps, "一键黑市采购", async ({ send, stopped }) => {
    const list = batchSettings.blackMarketPurchaseList;
    if (Array.isArray(list)) {
      if (!list.length) return { status: "skip", reason: "云端黑市采购清单为空" };
      const current = await send("store_getpurchase", {}, 5000);
      if (!Array.isArray(current?.purchaseItemList) || current.error) {
        throw new Error(current?.error || "无法读取游戏内黑市采购清单");
      }
      if (!compareBlackMarketPurchaseLists(current.purchaseItemList, list)) {
        if (stopped()) return { status: "skip", reason: "已停止" };
        const updated = await send("store_setpurchase", {
          purchaseCnt: Math.max(1, Number(current.purchaseCnt) || 1),
          purchaseItemList: toStorePurchaseItemList(list),
        }, 5000);
        if (updated?.error) throw new Error(updated.error);
        const verified = await send("store_getpurchase", {}, 5000);
        if (!Array.isArray(verified?.purchaseItemList) || verified.error ||
          !compareBlackMarketPurchaseLists(verified.purchaseItemList, list)) {
          throw new Error(verified?.error || "黑市采购清单写回后校验失败，未提交采购");
        }
      }
    }
    if (stopped()) return { status: "skip", reason: "已停止" };
    const result = await send("store_purchase", {}, 5000);
    if (!result || result.error) throw new Error(result?.error || "游戏未返回采购结果");
    return { status: "ok", reason: "黑市采购成功" };
  });

  const runBatch = async (label, handler) => {
    if (selectedTokens.value.length === 0) return;
    isRunning.value = true;
    shouldStop.value = false;
    selectedTokens.value.forEach((id) => { tokenStatus.value[id] = "waiting"; });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;
      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      if (!token) return;
      try {
        addLog({ time: new Date().toLocaleTimeString(), message: `=== 开始${label}: ${token.name} ===`, type: "info" });
        await ensureConnection(tokenId);
        await handler(tokenId, token);
        tokenStatus.value[tokenId] = "completed";
      } catch (error) {
        addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} ${label}失败: ${error.message}`, type: "error" });
        tokenStatus.value[tokenId] = "failed";
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
      }
    });

    await Promise.all(taskPromises);
    currentRunningTokenId.value = null;
    isRunning.value = false;
    shouldStop.value = false;
  };

  // 每周免费礼包（黑市周/招募周/宝箱周 各自的免费档位 goodsIndex 0）
  const weeklyFreeGift = async () => {
    await runBatch("领取每周免费礼包", async (tokenId, token) => {
      const week = getActivityWeek();
      const activityId = week === "recruit" ? 6 : (week === "blackMarket" ? 5 : (week === "box" ? 7 : null));
      if (!activityId) {
        addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} 当前活动周未知，跳过`, type: "warning" });
        return;
      }
      await tokenStore.sendMessageWithPromise(tokenId, "activity_buystoregoods", { activityId, goodsIndex: 0, buyNum: 1 }, 8000);
      addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} 每周免费礼包领取成功`, type: "success" });
    });
  };

  // 周一免费礼包
  const mondayFreeGift = async () => {
    await runBatch("领取周一免费礼包", async (tokenId, token) => {
      await tokenStore.sendMessageWithPromise(tokenId, "activity_claimrolluppack", { id: 17 }, 8000);
      addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} 周一免费礼包领取成功`, type: "success" });
    });
  };

  // 每周免费抽卡
  const gachaFreeDrawWeekly = async () => {
    await runBatch("每周免费抽卡", async (tokenId, token) => {
      await tokenStore.sendMessageWithPromise(tokenId, "gacha_drawreward", { num: 1, isGroup: false }, 8000);
      addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} 每周免费抽卡成功`, type: "success" });
    });
  };

  // PK房间预约
  const batchPkRoomAppoint = () => runAccountBatch(deps, "赛事预约", appointPkRoom);


  const runStoreAccount = (name, operation) => {
    deps.accountOutcomes ||= {};
    return runAccountBatch(deps, name, async context => {
      try { return await operation(context); }
      finally {
        tokenStore.closeWebSocketConnection(context.tokenId);
        releaseConnectionSlot();
      }
    });
  };

  const blackMarketPurchaseList = () => runStoreAccount("黑市购买清单", async (context) => {
    if (getActivityWeek() !== "blackMarket") return { status: "skip", reason: "当前非黑市周" };
    const settings = await loadSettings?.(context.tokenId);
    const list = Array.isArray(settings?.blackMarketPurchaseList)
      ? [...new Set(settings.blackMarketPurchaseList.map(Number))] : [];
    if (!list.length) return { status: "skip", reason: "未配置黑市购买清单" };
    if (list.some(index => !Number.isSafeInteger(index) || index < 0)) {
      return { status: "error", reason: "黑市购买清单包含无效商品编号" };
    }
    return runShopPurchases(context, list.map(index => ({
      name: '黑市商品 ' + index, cmd: 'activity_buystoregoods', params: { activityId: 9, goodsIndex: index, buyNum: 1 },
    })), item => runStoreCommand(context, item), delayConfig.action);
  });

  async function runStoreCommand({ send }, item, action = '购买') {
    try {
      const result = await send(item.cmd, item.params, 5000);
      if (result == null) throw new Error('游戏未确认请求结果');
      if (result?.error || (Number(result?.code) !== 0 && result?.code != null)) {
        throw Object.assign(new Error(result.hint || result.error || '游戏拒绝请求'), {
          serverRejected: true, serverErrorCode: result.code,
        });
      }
      return { status: 'ok', reason: action + '已获游戏应答' };
    } catch (error) {
      if (action === '领取' && /已领取|已领过|没有可领取|无可领取|奖励未达|领取条件不满足|没有达到领取条件/.test(error.message)) {
        return { status: 'skip', reason: error.message };
      }
      return taskCommandError(item.name, error);
    }
  }

  const claimItems = (context, items) => runShopPurchases(
    context, items, item => runStoreCommand(context, item, '领取'), delayConfig.action, '领取',
  );

  const charge_claimaddup_rewards = () => runStoreAccount("积分好礼领取", context => claimItems(context,
    Array.from({ length: 15 }, (_, index) => ({
      name: '积分好礼 ' + (index + 1), cmd: 'charge_claimaddup', params: { id: index + 1 },
    })),
  ));

  const claim_recruit_welfare = () => runStoreAccount("周免费礼领取", context => {
    const week = getActivityWeek();
    const monday = new Date(Date.now() + 8 * 3600000).getUTCDay() === 1;
    const items = [
      { name: "招募周免费礼", cmd: "activity_buystoregoods", params: { activityId: 6, goodsIndex: 0, buyNum: 1 }, when: week === "recruit" },
      { name: "黑市周免费礼", cmd: "activity_buystoregoods", params: { activityId: 5, goodsIndex: 0, buyNum: 1 }, when: week === "blackMarket" },
      { name: "宝箱周免费礼", cmd: "activity_buystoregoods", params: { activityId: 7, goodsIndex: 0, buyNum: 1 }, when: week === "box" },
      { name: "宝箱周锤子奖励", cmd: "activity_claimredquenchreward", params: {}, when: week === "box" },
      { name: "周一免费礼", cmd: "activity_claimrolluppack", params: { id: 17 }, when: monday },
      { name: "砸金蛋", cmd: "item_openpack", params: { itemId: 6001, number: 10, index: 0 }, when: week === "box" },
    ];
    return claimItems(context, items.filter(item => item.when));
  });

  const claim_weird_tower_all = () => runStoreAccount("怪异塔奖励领取", context => claimItems(context, [
    ...Array.from({ length: 3 }, (_, index) => ({
      name: '怪异塔宝箱 ' + (index + 1), cmd: 'evotower_claimtask', params: { taskId: index + 1 },
    })),
    ...Array.from({ length: 6 }, (_, index) => ({
      name: '怪异塔俱乐部目标 ' + (index + 4), cmd: 'evotower_claimlegiontask', params: { taskId: index + 4 },
    })),
    ...Array.from({ length: 4 }, (_, index) => ({
      name: '怪异塔俱乐部特权 ' + (index + 1), cmd: 'evotower_claimlegionprivilege', params: {},
    })),
    { name: '怪异塔通行证', cmd: 'activity_battlepassrewardclaim', params: { battlePassId: 1003 } },
  ]));

  /**
   * 领取周一免费礼包（活动卷轴礼包）
   */
  const activity_claimrolluppack = async () => {
    if (selectedTokens.value.length === 0) return;
    isRunning.value = true;
    shouldStop.value = false;
    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";

      const token = tokens.value.find((t) => t.id === tokenId);

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始领取周一免费礼包: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 发送周一礼包领取请求...`,
          type: "info",
        });
        const result = await tokenStore.sendMessageWithPromise(
          tokenId,
          "activity_claimrolluppack",
          { id: 17 },
          5000,
        );

        await new Promise((r) => setTimeout(r, delayConfig.action));

        if (result.error) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 周一礼包领取失败: ${result.error}`,
            type: "error",
          });
          tokenStatus.value[tokenId] = "failed";
        } else {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 周一礼包领取成功`,
            type: "success",
          });
          tokenStatus.value[tokenId] = "completed";
        }
      } catch (error) {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 周一礼包领取过程出错: ${error.message}`,
          type: "error",
        });
        tokenStatus.value[tokenId] = "failed";
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);

    currentRunningTokenId.value = null;
    isRunning.value = false;
    shouldStop.value = false;
  };

  const activityShopBuy = ({ goodsIndices = [] } = {}) => runAccountBatch(deps, "江湖黑市购买", async (context) => {
    const selected = new Set(goodsIndices.map(Number));
    const goods = blackMarketGoodsOptions.filter(item => selected.has(item.value) || selected.has(8101 + item.value));
    if (!goods.length) return { status: "skip", reason: "云端未配置江湖黑市购买商品" };

    const { send } = context;
    const reply = await send("activity_get", {}, 10000);
    const activity = reply?.activity || reply?.body?.activity || reply;
    if (!activity || typeof activity !== "object" || reply?.error) {
      throw new Error(reply?.error || "无法获取江湖黑市数据");
    }
    const completed = activity.myStoreInfo?.["9"]?.complete || {};
    return runShopPurchases(context, goods.map(item => ({ ...item, name: item.label })), async (item) => {
      const limit = item.value === 9 ? 4 : 1;
      const count = completed[item.value];
      if ((Number(count) || Number(Boolean(count))) >= limit) {
        return { status: "skip", reason: "已达到购买上限" };
      }
      const result = await send("activity_buystoregoods", { activityId: 9, goodsIndex: item.value, buyNum: 1 }, 5000);
      if (!result || result.error) throw new Error(result?.error || "游戏未返回购买结果");
      return { status: "ok", reason: "购买成功" };
    }, delayConfig.action);
  });

  const executeWarguessStoreBuy = ({ goodsIds = [] } = {}) => runAccountBatch(deps, "助威商店购买", async (context) => {
    const catalog = new Map(warguessStoreGoodsOptions.map(item => [item.id, item]));
    const goods = [...new Set(goodsIds.map(Number))].map(id => catalog.get(id)).filter(Boolean);
    if (!goods.length) return { status: "skip", reason: "云端未配置助威商店购买商品" };

    return runShopPurchases(context, goods, async ({ id }) => {
      try {
        const result = await context.send("legion_storebuygoods", { id }, 5000);
        if (!result || result.error) throw new Error(result?.error || "游戏未返回购买结果");
        return { status: "ok", reason: "购买成功" };
      } catch (error) {
        if (error.message.includes("俱乐部商品购买数量超出上限")) return { status: "skip", reason: "已达到购买上限" };
        throw error;
      }
    }, delayConfig.action);
  });

  return {
    legion_storebuygoods,
    legionStoreBuySkinCoins,
    store_purchase,
    collection_claimfreereward,
    activity_claimrolluppack,
    activityShopBuy,
    executeWarguessStoreBuy,
    weeklyFreeGift,
    mondayFreeGift,
    gachaFreeDrawWeekly,
    batchPkRoomAppoint,
    blackMarketPurchaseList,
    charge_claimaddup_rewards,
    claim_recruit_welfare,
    claim_weird_tower_all,
  };
}
