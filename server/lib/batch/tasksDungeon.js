import { runAccountBatch } from "../../../src/utils/batch/runAccountBatch.js";
import { isDungeonOpen, merchantConfig } from "../dreamConstants.js";
import { runShopPurchases } from "./shopPurchases.js";

/**
 * 梦境类任务
 * 包含: batchmengjing, batchBuyDreamItems
 */

/**
 * 创建梦境类任务执行器
 * @param {Object} deps - 依赖项
 * @returns {Object} 任务函数集合
 */
export function createTasksDungeon(deps) {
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
  } = deps;

  /**
   * 一键梦境
   */
  const batchmengjing = async () => {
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
          message: `=== 开始咸王梦境: ${token.name} ===`,
          type: "info",
        });
        await ensureConnection(tokenId);
        if (shouldStop.value) return;
        const mjbattleTeam = { 0: 107 };
        const dayOfWeek = new Date().getDay();
        if (
          dayOfWeek === 0 ||
          dayOfWeek === 1 ||
          dayOfWeek === 3 ||
          dayOfWeek === 4
        ) {
          await tokenStore.sendMessageWithPromise(
            tokenId,
            "dungeon_selecthero",
            { battleTeam: mjbattleTeam },
            5000,
          );
          await new Promise((r) => setTimeout(r, 500));
          tokenStatus.value[tokenId] = "completed";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `=== ${token.name} 咸王梦境已完成 ===`,
            type: "success",
          });
        } else {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `=== ${token.name} 当前未在开放时间 ===`,
            type: "error",
          });
        }
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 咸王梦境失败: ${error.message || "未知错误"}`,
          type: "error",
        });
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
    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量梦境结束");
  };

  /**
   * 一键购买梦境商品
   */
  const batchBuyDreamItems = () => runAccountBatch(deps, "梦境购物", async (context) => {
    const { send } = context;
    const purchaseList = batchSettings.dreamPurchaseList;
    if (!Array.isArray(purchaseList) || !purchaseList.length) {
      return { status: "skip", reason: "云端未配置梦境购买商品" };
    }
    if (!isDungeonOpen()) {
      return { status: "skip", reason: "当前不是梦境开放时间（北京时间周三、周四、周日、周一）" };
    }

    const { role } = await send("role_getroleinfo", {}, 15000);
    const merchant = role?.dungeon?.merchant;
    if (!merchant || typeof merchant !== "object") throw new Error("无法获取梦境商店数据");
    if (!(Number(role.levelId) >= 4000)) return { status: "skip", reason: "未确认达到 4000 关，无法购买" };

    const purchases = [];
    for (const itemKey of purchaseList) {
      const [id, index] = itemKey.split("-").map(Number);
      const items = merchant[id];
      if (!Array.isArray(items)) continue;
      items.forEach((item, pos) => {
        if (item === index) purchases.push({
          id, index, pos,
          name: merchantConfig[id].name + " · " + merchantConfig[id].items[index],
        });
      });
    }
    purchases.sort((a, b) => a.id - b.id || b.pos - a.pos);
    return runShopPurchases(context, purchases, async ({ id, index, pos }) => {
      const reply = await send("dungeon_buymerchant", { id, index, pos }, 5000);
      if (reply?.error || !reply?.reward) throw new Error(reply?.error || "游戏未返回购买奖励");
      return { status: "ok", reason: "游戏返回购买奖励" };
    }, 500);
  });

  return {
    batchmengjing,
    batchBuyDreamItems,
  };
}
