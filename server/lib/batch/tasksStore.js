import { appointPkRoom } from "../../../src/utils/batch/apexEventTasks.js";
import { compareBlackMarketPurchaseLists, toStorePurchaseItemList } from "../../../src/utils/batch/blackMarketConfig.js";
import { blackMarketGoodsOptions, warguessStoreGoodsOptions } from "../../../src/utils/batch/constants.js";
import { runAccountBatch } from "../../../src/utils/batch/runAccountBatch.js";
import { runShopPurchases } from "./shopPurchases.js";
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

  // 黑市购买清单（仅黑市周执行，goodsIndex 清单可在每号设置 blackMarketPurchaseList 配置）
  const blackMarketPurchaseList = async () => {
    await runBatch("黑市购买清单", async (tokenId, token) => {
      if (getActivityWeek() !== "blackMarket") {
        addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} 当前非黑市周，跳过`, type: "warning" });
        return;
      }
      let list = [];
      if (loadSettings) {
        const s = await loadSettings(tokenId);
        if (Array.isArray(s?.blackMarketPurchaseList)) list = s.blackMarketPurchaseList;
      }
      if (list.length === 0) {
        addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} 未配置黑市购买清单，跳过`, type: "warning" });
        return;
      }
      let ok = 0, fail = 0;
      for (const goodsIndex of list) {
        try {
          await tokenStore.sendMessageWithPromise(tokenId, "activity_buystoregoods", { activityId: 9, goodsIndex: Number(goodsIndex), buyNum: 1 }, 5000);
          ok++;
        } catch { fail++; }
        await new Promise((r) => setTimeout(r, delayConfig.action));
      }
      addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} 黑市购买完成: 成功${ok}, 失败${fail}`, type: "success" });
    });
  };

  // 工具：判断错误是否属于"已领取/已满/未达标"等可忽略类
  const isIgnorableErr = (msg) => {
    const m = String(msg || "");
    return ["已领取", "超出上限", "1100010", "1100060", "1100070", "12200050", "12200060", "12200040", "3500020", "200020"].some(k => m.includes(k));
  };

  // 充值累计奖励（积分好礼），循环 id 1-15
  const charge_claimaddup_rewards = async () => {
    await runBatch("积分好礼领取", async (tokenId, token) => {
      let ok = 0, skip = 0;
      for (let id = 1; id <= 15; id++) {
        try {
          await tokenStore.sendMessageWithPromise(tokenId, "charge_claimaddup", { id }, 5000);
          ok++;
        } catch (e) {
          if (isIgnorableErr(e.message)) { skip++; } else { skip++; }
        }
        await new Promise((r) => setTimeout(r, delayConfig.action));
      }
      addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} 积分好礼领取完成: 成功${ok}, 跳过${skip}`, type: ok > 0 ? "success" : "info" });
    });
  };

  // 招募福利（周福利综合：根据活动周领对应免费礼 + 锤子 + 周一礼 + 砸金蛋）
  const claim_recruit_welfare = async () => {
    await runBatch("周免费礼领取", async (tokenId, token) => {
      const week = getActivityWeek();
      const isMonday = new Date().getDay() === 1;
      const tasks = [
        { name: "招募周免费礼", cmd: "activity_buystoregoods", params: { activityId: 6, goodsIndex: 0, buyNum: 1 }, when: week === "recruit" },
        { name: "黑市周免费礼", cmd: "activity_buystoregoods", params: { activityId: 5, goodsIndex: 0, buyNum: 1 }, when: week === "blackMarket" },
        { name: "宝箱周免费礼", cmd: "activity_buystoregoods", params: { activityId: 7, goodsIndex: 0, buyNum: 1 }, when: week === "box" },
        { name: "宝箱周锤子奖励", cmd: "activity_claimredquenchreward", params: {}, when: week === "box" },
        { name: "周一免费礼", cmd: "activity_claimrolluppack", params: { id: 17 }, when: isMonday },
        { name: "砸金蛋", cmd: "item_openpack", params: { itemId: 6001, number: 10, index: 0 }, when: week === "box" },
      ];
      let ok = 0, skip = 0;
      for (const tk of tasks) {
        if (!tk.when) { skip++; continue; }
        try {
          await tokenStore.sendMessageWithPromise(tokenId, tk.cmd, tk.params, 5000);
          ok++;
          addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} ${tk.name}领取成功`, type: "success" });
        } catch (e) {
          skip++;
          if (!isIgnorableErr(e.message)) addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} ${tk.name}失败: ${e.message}`, type: "warning" });
        }
        await new Promise((r) => setTimeout(r, delayConfig.action));
      }
      addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} 周福利完成: 成功${ok}, 跳过${skip}`, type: "info" });
    });
  };

  // 怪异塔奖励全部领取（宝箱1-3 + 俱乐部目标4-9 + 俱乐部特权x4 + 通行证）
  const claim_weird_tower_all = async () => {
    await runBatch("怪异塔奖励领取", async (tokenId, token) => {
      for (let taskId = 1; taskId <= 3; taskId++) {
        try { await tokenStore.sendMessageWithPromise(tokenId, "evotower_claimtask", { taskId }, 5000); } catch {}
        await new Promise((r) => setTimeout(r, delayConfig.action));
      }
      for (let taskId = 4; taskId <= 9; taskId++) {
        try { await tokenStore.sendMessageWithPromise(tokenId, "evotower_claimlegiontask", { taskId }, 5000); } catch {}
        await new Promise((r) => setTimeout(r, delayConfig.action));
      }
      for (let i = 0; i < 4; i++) {
        try { await tokenStore.sendMessageWithPromise(tokenId, "evotower_claimlegionprivilege", {}, 5000); } catch {}
        await new Promise((r) => setTimeout(r, delayConfig.action));
      }
      try { await tokenStore.sendMessageWithPromise(tokenId, "activity_battlepassrewardclaim", { battlePassId: 1003 }, 5000); } catch {}
      addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} 怪异塔奖励领取完成`, type: "success" });
    });
  };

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
