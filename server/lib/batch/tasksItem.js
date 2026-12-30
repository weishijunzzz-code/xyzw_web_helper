import { HERO_DICT } from "../HeroList.js";
import { PEACH_TASKS } from "../PeachTaskIds.js";
import { runAccountBatch } from "../../../src/utils/batch/runAccountBatch.js";
import { claimFishingPoints, readItemStock, readTaskRole, taskCommandError, waitForTask } from "./taskState.js";

/**
 * 开箱、钓鱼、招募类任务
 * 包含: batchOpenBox, batchClaimBoxPointReward, batchFish, batchRecruit,
 *       batchTopUpBoxWeekWithoutClaim, batchTopUpBoxWeekWithClaim,
 *       batchClaimRollUpPack, batchGachaDrawReward
 */

/**
 * 计算最优开箱方案
 * @param {Object} params - { boxCounts, targetPoints, woodenReserve }
 * @returns {Object|null} 开箱方案 { wooden, bronze, gold, platinum, totalPoints, excess } 或 null（无法达成）
 */
function calculateBoxOpenPlan(params) {
  const { boxCounts, targetPoints, woodenReserve = 200 } = params;

  const woodenTotal = boxCounts[2001] || 0;
  const woodenUsable = Math.max(0, woodenTotal - woodenReserve);
  const available = (id, points) => Math.min(Math.floor((boxCounts[id] || 0) / 10),
    Math.ceil(targetPoints / (10 * points))) * 10;
  const bronzeAvailable = available(2002, 10);
  const goldAvailable = available(2003, 20);
  const platinumAvailable = available(2004, 50);
  if (woodenTotal + bronzeAvailable * 10 + goldAvailable * 20 + platinumAvailable * 50 < targetPoints) return null;

  let bestPlan = null;
  let minExcess = Infinity;
  let minPlatinum = Infinity;
  let minGold = Infinity;
  let minBronze = Infinity;
  let minWooden = Infinity;

  // 遍历木质箱子（以10个为单位，从小到大）
  const woodenBy10 = Math.floor(woodenUsable / 10) * 10;
  for (let w = 0; w <= woodenBy10; w += 10) {
    const pointsFromWood = w;

    if (pointsFromWood >= targetPoints) {
      // 木质箱子已经够用
      const excess = pointsFromWood - targetPoints;
      const isBetter = excess < minExcess || (excess === minExcess && w < minWooden);

      if (isBetter) {
        minExcess = excess;
        minPlatinum = 0;
        minGold = 0;
        minBronze = 0;
        minWooden = w;
        bestPlan = { wooden: w, bronze: 0, gold: 0, platinum: 0 };
      }
      break;
    }

    // 需要高级箱子补齐
    const remaining = targetPoints - pointsFromWood;

    // 遍历高级箱子组合（从小到大）
    for (let p = 0; p <= platinumAvailable; p += 10) {
      for (let g = 0; g <= goldAvailable; g += 10) {
        for (let b = 0; b <= bronzeAvailable; b += 10) {
          const pointsFromHigh = p * 50 + g * 20 + b * 10;
          const totalPoints = pointsFromWood + pointsFromHigh;

          if (totalPoints >= targetPoints) {
            const excess = totalPoints - targetPoints;
            const isBetter =
              excess < minExcess ||
              (excess === minExcess && p < minPlatinum) ||
              (excess === minExcess && p === minPlatinum && g < minGold) ||
              (excess === minExcess && p === minPlatinum && g === minGold && b < minBronze) ||
              (excess === minExcess && p === minPlatinum && g === minGold && b === minBronze && w < minWooden);

            if (isBetter) {
              minExcess = excess;
              minPlatinum = p;
              minGold = g;
              minBronze = b;
              minWooden = w;
              bestPlan = { wooden: w, bronze: b, gold: g, platinum: p };
            }
            break;
          }

          // 检查是否可以用木质箱子凑零（凑零时允许使用保留的木质箱子）
          const remainingAfterAll = targetPoints - totalPoints;
          if (remainingAfterAll < 100 && remainingAfterAll > 0) {
            const woodenForFill = Math.ceil(remainingAfterAll / 10) * 10;
            const totalWooden = w + woodenForFill;
            // 凑零时允许使用所有木质箱子
            if (totalWooden <= woodenTotal) {
              const excess = totalPoints + woodenForFill - targetPoints;
              const isBetter =
                excess < minExcess ||
                (excess === minExcess && p < minPlatinum) ||
                (excess === minExcess && p === minPlatinum && g < minGold) ||
                (excess === minExcess && p === minPlatinum && g === minGold && b < minBronze) ||
                (excess === minExcess && p === minPlatinum && g === minGold && b === minBronze && totalWooden < minWooden);

              if (isBetter) {
                minExcess = excess;
                minPlatinum = p;
                minGold = g;
                minBronze = b;
                minWooden = totalWooden;
                bestPlan = { wooden: totalWooden, bronze: b, gold: g, platinum: p };
              }
              break;
            }
          }
        }
      }
    }
  }

  if (!bestPlan) {
    return null;
  }

  const totalPoints = bestPlan.wooden * 1 + bestPlan.bronze * 10 + bestPlan.gold * 20 + bestPlan.platinum * 50;

  return {
    ...bestPlan,
    totalPoints,
    excess: totalPoints - targetPoints
  };
}

/**
 * 判断当前是否为箱子周
 * 活动周顺序：黑市周 -> 招募周 -> 宝箱周
 * 校准后起始日期：2025-12-12（黑市周开始）
 * @returns {Object} { isBoxWeek: boolean, current: string }
 */
const isBoxWeek = () => {
  const now = new Date();
  // 校准后的起始日期：2025-12-12是黑市周开始
  // 根据用户反馈，2026-04-03应该是招募周
  const start = new Date('2025-12-12T12:00:00');
  const weekDuration = 7 * 24 * 60 * 60 * 1000;
  const cycleDuration = 3 * weekDuration;

  const elapsed = now - start;
  const cyclePosition = elapsed % cycleDuration;

  if (cyclePosition < weekDuration) {
    return { isBoxWeek: false, current: '黑市周' };
  } else if (cyclePosition < 2 * weekDuration) {
    return { isBoxWeek: false, current: '招募周' };
  } else {
    return { isBoxWeek: true, current: '宝箱周' };
  }
};

/**
 * 创建物品类任务执行器
 * @param {Object} deps - 依赖项
 * @returns {Object} 任务函数集合
 */
export function createTasksItem(deps) {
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
    helperSettings,
    delayConfig,
  } = deps;

  const boxNames = {
    2001: "木质宝箱",
    2002: "青铜宝箱",
    2003: "黄金宝箱",
    2004: "铂金宝箱",
  };


  const heroIds = Object.keys(HERO_DICT).map(Number);

  /**
   * 批量英雄升星
   */
  const batchHeroUpgrade = async () => {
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
          message: `=== 开始英雄升星: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        for (const heroId of heroIds) {
          if (shouldStop.value) break;

          // 每个英雄尝试最多10次升星（只要成功就继续，失败则跳过该英雄）
          for (let i = 1; i <= 10; i++) {
            if (shouldStop.value) break;

            try {
              const res = await tokenStore.sendMessageWithPromise(
                tokenId,
                "hero_heroupgradestar",
                { heroId },
                5000,
              );
              const ok =
                res &&
                (res.code === 0 || res.success === true || res.result === 0);

              if (ok) {
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 英雄ID:${heroId} 升星成功 (第${i}次)`,
                  type: "success",
                });
                // 成功了继续尝试下一级，直到失败或达到10次
              } else {
                // 失败说明无法继续升星（碎片不足或满星），跳出循环处理下一个英雄
                throw new Error("升星失败");
              }
            } catch (err) {
              // 失败则停止当前英雄的升星尝试
              break;
            }
            await new Promise((r) => setTimeout(r, delayConfig.action));
          }
        }

        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} === 英雄升星完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `英雄升星失败: ${error.message}`,
          type: "error",
        });
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
      }
    });

    await Promise.all(taskPromises);
    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量英雄升星结束");
  };

  /**
   * 批量图鉴升星
   */
  const batchBookUpgrade = async () => {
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
          message: `=== 开始图鉴升星: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        for (const heroId of heroIds) {
          if (shouldStop.value) break;

          // 每个英雄尝试最多10次图鉴升星（只要成功就继续，失败则跳过该英雄）
          for (let i = 1; i <= 10; i++) {
            if (shouldStop.value) break;

            try {
              const res = await tokenStore.sendMessageWithPromise(
                tokenId,
                "book_upgrade",
                { heroId },
                5000,
              );
              const ok =
                res &&
                (res.code === 0 || res.success === true || res.result === 0);

              if (ok) {
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 英雄ID:${heroId} 图鉴升星成功 (第${i}次)`,
                  type: "success",
                });
                // 成功了继续尝试下一级，直到失败或达到10次
              } else {
                // 失败说明无法继续图鉴升星（碎片不足或满星），跳出循环处理下一个英雄
                throw new Error("图鉴升星失败");
              }
            } catch (err) {
              // 失败则停止当前英雄的图鉴升星尝试
              break;
            }
            await new Promise((r) => setTimeout(r, delayConfig.action));
          }
        }

        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} === 图鉴升星完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `图鉴升星失败: ${error.message}`,
          type: "error",
        });
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
      }
    });

    await Promise.all(taskPromises);
    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量图鉴升星结束");
  };

  /**
   * 批量领取图鉴奖励
   */
  const batchClaimStarRewards = async () => {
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
          message: `=== 开始领取图鉴奖励: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        for (let i = 1; i <= 10; i++) {
          if (shouldStop.value) break;
          try {
            const res = await tokenStore.sendMessageWithPromise(
              tokenId,
              "book_claimpointreward",
              {},
              5000,
            );
            const ok =
              res && (res.code === 0 || res.success === true || res.result === 0);

            if (ok) {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 领取图鉴奖励成功`,
                type: "success",
              });
            } else {
              // 如果领取失败（比如没有奖励可领了），停止尝试
              throw new Error("领取奖励失败");
            }
          } catch (err) {
            // 失败则停止尝试
            break;
          }
          await new Promise((r) => setTimeout(r, delayConfig.action));
        }

        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} === 领取图鉴奖励完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `领取图鉴奖励失败: ${error.message}`,
          type: "error",
        });
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
      }
    });

    await Promise.all(taskPromises);
    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量领取图鉴奖励结束");
  };

  /**
   * 领取宝箱积分
   */
  const batchClaimBoxPointReward = async () => {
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
          message: `=== 开始领取宝箱积分: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        await tokenStore.sendMessageWithPromise(
          tokenId,
          "item_batchclaimboxpointreward",
          {},
          5000,
        );
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 宝箱积分领取成功`,
          type: "success",
        });

        await tokenStore.sendMessage(tokenId, "role_getroleinfo");
        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} === 领取完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `领取失败: ${error.message}`,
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
    message.success("批量领取宝箱积分结束");
  };

  /**
   * 批量领取蟠桃园任务
   */
  const batchClaimPeachTasks = async () => {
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
          message: `=== 开始领取蟠桃园任务奖励: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        const res = await tokenStore.sendMessageWithPromise(
          tokenId,
          "legion_getpayloadtask",
          {},
          5000
        );

        const payloadTask = res?.payloadTask || res?.data?.payloadTask;

        if (payloadTask && payloadTask.taskMap) {
          const taskMap = payloadTask.taskMap;
          const tasks = [];
          Object.values(taskMap).forEach((item) => {
            const availableTasks = PEACH_TASKS.filter(
              (t) =>
                t.type === item.typ &&
                item.progress >= t.target &&
                item.claimedProgress < t.target,
            );
            tasks.push(...availableTasks);
          });

          let claimedCount = 0;

          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 获取到 ${tasks.length} 个任务奖励`,
            type: "info",
          });

          for (const task of tasks) {
            if (shouldStop.value) break;
            try {
              const claimRes = await tokenStore.sendMessageWithPromise(
                tokenId,
                "legion_claimpayloadtask",
                { taskId: task.id },
                5000
              );
              const ok = claimRes && claimRes.payloadTask;
              if (ok) {
                claimedCount++;
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 领取${task.desc}任务奖励成功`,
                  type: "success",
                });
              }

            } catch (err) {
              // ignore
            }
            await new Promise((r) => setTimeout(r, delayConfig.action));
          }

          try {
            const progressMapres = await tokenStore.sendMessageWithPromise(
              tokenId,
              "legion_getpayloadtask",
              {},
              5000
            );
            
            if (progressMapres && progressMapres.payloadTask) {
                const legionPoint = progressMapres.payloadTask.legionPoint || 0;
                const selfPoint = progressMapres.payloadTask.selfPoint || 0;
                const progressMap = progressMapres.payloadTask.progressMap || {};
                const taskGroupprogressMap = progressMap[1] || progressMap["1"] || 0;
                const selfPointprogressMap = progressMap[2] || progressMap["2"] || 0;

                if (legionPoint > taskGroupprogressMap) {
                  try {
                    await tokenStore.sendMessageWithPromise(
                      tokenId,
                      "legion_claimpayloadtaskprogress",
                      { taskGroup: 1 },
                      5000
                    );
                    addLog({
                      time: new Date().toLocaleTimeString(),
                      message: `${token.name} 领取俱乐部任务奖励 (当前积分: ${legionPoint})`,
                      type: "success",
                    });
                    await new Promise((r) => setTimeout(r, 1000));
                  } catch (e) {
                    addLog({
                      time: new Date().toLocaleTimeString(),
                      message: `${token.name} 领取俱乐部任务奖励失败: ${e.message}`,
                      type: "error",
                    });
                  }
                }

                if (selfPoint > selfPointprogressMap) {
                  try {
                    await tokenStore.sendMessageWithPromise(
                      tokenId,
                      "legion_claimpayloadtaskprogress",
                      { taskGroup: 2 },
                      5000
                    );
                    addLog({
                      time: new Date().toLocaleTimeString(),
                      message: `${token.name} 领取个人任务奖励 (当前积分: ${selfPoint})`,
                      type: "success",
                    });
                    await new Promise((r) => setTimeout(r, 1000));
                  } catch (e) {
                    addLog({
                      time: new Date().toLocaleTimeString(),
                      message: `${token.name} 领取个人任务奖励失败: ${e.message}`,
                      type: "error",
                    });
                  }
                }
            }
          } catch (err) {
             console.error("领取蟠桃园积分奖励异常:", err);
             addLog({
               time: new Date().toLocaleTimeString(),
               message: `${token.name} 领取积分奖励异常: ${err.message}`,
               type: "error",
             });
          }

          if (claimedCount === 0) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 没有可领取的任务奖励`,
              type: "info",
            });
          }

        } else {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 未获取到任务奖励列表`,
            type: "warning",
          });
        }

        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} === 领取蟠桃园任务奖励完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 领取蟠桃园任务奖励失败: ${error.message}`,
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
    message.success("批量领取蟠桃园任务奖励结束");
  };

  /**
   * 一键灯神扫荡
   */
  const batchGenieSweep = async () => {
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
          message: `=== 开始灯神扫荡: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        const roleInfoRes = await tokenStore.sendMessageWithPromise(
          tokenId,
          "role_getroleinfo",
          {},
          5000
        );
        
        const role = roleInfoRes?.role || roleInfoRes?.data?.role || {};
        const genieData = role.genie || {};
        const sweepTicketCount = role.items?.[1021]?.quantity || 0;

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 当前扫荡券数量: ${sweepTicketCount}`,
          type: "info",
        });

        if (sweepTicketCount <= 0) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 扫荡券不足，停止扫荡`,
            type: "warning",
          });
          tokenStatus.value[tokenId] = "completed";
          return;
        }

        let maxLayer = -1;
        let bestGenieId = -1;

        for (let i = 1; i <= 4; i++) {
          if (genieData[i] !== undefined) {
            const currentLayer = genieData[i] + 1;
            if (currentLayer > maxLayer) {
              maxLayer = currentLayer;
              bestGenieId = i;
            }
          }
        }

        if (bestGenieId === -1) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 未找到可扫荡的灯神关卡`,
            type: "warning",
          });
          tokenStatus.value[tokenId] = "completed";
          return;
        }

        const genieNames = { 1: "魏国", 2: "蜀国", 3: "吴国", 4: "群雄", 5: "深海" };
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 扫荡: ${genieNames[bestGenieId]}灯神 (第${maxLayer}层)`,
          type: "info",
        });

        let remainingTickets = sweepTicketCount;
        
        while (remainingTickets > 0 && !shouldStop.value) {
          const sweepCnt = Math.min(remainingTickets, 20);
          
          try {
            const res = await tokenStore.sendMessageWithPromise(
              tokenId,
              "genie_sweep",
              { 
                genieId: bestGenieId,
                sweepCnt: sweepCnt 
              },
              5000
            );

            const ok = res && (res.role || res.role.items);
            
            if (ok) {
               addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 扫荡成功 ${sweepCnt} 次`,
                type: "success",
              });
              remainingTickets = res.role.items?.[1021]?.quantity || 0;
            } else {
               addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 扫荡失败: ${res.hint || "未知错误"}`,
                type: "error",
              });
              break;
            }
          } catch (err) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 扫荡请求异常: ${err.message}`,
              type: "error",
            });
            break;
          }

          if (remainingTickets > 0) {
             await new Promise((r) => setTimeout(r, delayConfig.action));
          }
        }

        await tokenStore.sendMessage(tokenId, "role_getroleinfo");
        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} === 灯神扫荡完成 ===`,
          type: "success",
        });

      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `灯神扫荡失败: ${error.message}`,
          type: "error",
        });
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
      }
    });

    await Promise.all(taskPromises);

    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("一键灯神扫荡结束");
  };


  const runItemAccount = (name, operation) => {
    deps.accountOutcomes ||= {};
    return runAccountBatch(deps, name, async context => {
      try { return await operation(context); }
      finally {
        tokenStore.closeWebSocketConnection(context.tokenId);
        releaseConnectionSlot();
      }
    });
  };

  const configuredItemBatch = (name, count, operation) => runItemAccount(name, async context => {
    const quantity = Number(count);
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10000) {
      return { status: 'error', reason: name + '数量必须是 1–10000 的整数' };
    }
    return operation(context, quantity);
  });

  async function consumeItemBatch({ tokenId, send, stopped }, { quantity, itemId, name, consume, reward }) {
    const readRole = () => readTaskRole(tokenStore, tokenId);
    let remaining = Math.min(quantity, readItemStock(await readRole(), itemId));
    let done = 0;
    const steps = [];
    while (remaining > 0 && !stopped()) {
      const count = Math.min(remaining, 10);
      try {
        await consume(send, count);
        done += count;
        remaining -= count;
      } catch (error) {
        steps.push(taskCommandError(name, error));
        break;
      }
      if (remaining && !stopped()) await waitForTask(delayConfig.action);
      if (remaining && done % 50 === 0 && !stopped()) {
        try { remaining = Math.min(remaining, readItemStock(await readRole(), itemId)); }
        catch (error) { steps.push(taskCommandError('复查道具库存', error)); break; }
      }
    }
    if (done && reward && !stopped()) steps.push(...await reward({ readRole, send, stopped }));
    const failed = steps.find(step => step.status === 'error' || step.status === 'unverified');
    let status = done === quantity ? 'ok' : 'incomplete';
    if (failed) status = done ? 'partial' : failed.status;
    else if (stopped() && !done) status = 'skip';
    const reason = ['游戏确认' + name + ' ' + done + '/' + quantity + ' 次',
      failed?.reason || (stopped() ? '用户停止本轮' : done < quantity ? '道具库存不足' : '')].filter(Boolean).join('；');
    return { status, reason, steps };
  }

  const batchOpenBox = (scheduled = false) => configuredItemBatch(
    '开箱', scheduled ? batchSettings.boxCount : helperSettings.count, (context, quantity) => {
      const itemId = Number(scheduled ? batchSettings.defaultBoxType : helperSettings.boxType);
      if (!Object.hasOwn(boxNames, itemId)) return { status: 'error', reason: '宝箱类型无效' };
      return consumeItemBatch(context, {
        quantity, itemId, name: '开箱',
        consume: (send, number) => send('item_openbox', { itemId, number }, 5000),
        reward: async ({ send }) => {
          try {
            await send('item_batchclaimboxpointreward', {}, 8000);
            return [{ name: '领取宝箱积分奖励', status: 'ok', reason: '游戏已响应' }];
          } catch (error) { return [taskCommandError('领取宝箱积分奖励', error)]; }
        },
      });
    },
  );

  const batchFish = (scheduled = false) => configuredItemBatch(
    '钓鱼', scheduled ? batchSettings.fishCount : helperSettings.count, (context, quantity) => {
      const type = Number(scheduled ? batchSettings.defaultFishType : helperSettings.fishType);
      if (type !== 1 && type !== 2) return { status: 'error', reason: '鱼竿类型无效' };
      return consumeItemBatch(context, {
        quantity, itemId: type === 1 ? 1011 : 1012, name: '钓鱼',
        consume: (send, lotteryNumber) => send('artifact_lottery', { type, lotteryNumber, newFree: true }, 8000),
        reward: claimFishingPoints,
      });
    },
  );

  const batchRecruit = (scheduled = false) => configuredItemBatch(
    '招募', scheduled ? batchSettings.recruitCount : helperSettings.count, (context, quantity) =>
      consumeItemBatch(context, {
        quantity, itemId: 1001, name: '招募',
        consume: (send, recruitNumber) => send('hero_recruit', { recruitType: 1, recruitNumber }, 5000),
      }),
  );

  async function openPlannedBoxes({ send, stopped }, boxCounts, targetPoints, claimReward) {
    if (!Number.isSafeInteger(targetPoints) || targetPoints < 1 || targetPoints > 1000000) {
      return { status: 'error', reason: '目标积分无效' };
    }
    const plan = calculateBoxOpenPlan({ boxCounts, targetPoints, woodenReserve: 200 });
    if (!plan) return { status: 'incomplete', reason: '现有宝箱不足以补齐目标积分，已保留库存' };

    const boxes = [
      { id: 2001, count: plan.wooden, points: 1 },
      { id: 2002, count: plan.bronze, points: 10 },
      { id: 2003, count: plan.gold, points: 20 },
      { id: 2004, count: plan.platinum, points: 50 },
    ];
    let confirmedPoints = 0;
    const steps = [];
    openBoxes: for (const { id, count, points } of boxes) {
      for (let remaining = count; remaining > 0 && !stopped();) {
        const number = Math.min(10, remaining);
        try {
          await send('item_openbox', { itemId: id, number }, 8000);
          remaining -= number;
          confirmedPoints += number * points;
        } catch (error) {
          steps.push(taskCommandError('开启' + boxNames[id], error));
          break openBoxes;
        }
        if (!stopped()) await waitForTask(delayConfig.action);
      }
    }
    if (claimReward && confirmedPoints >= targetPoints && !stopped()) {
      try {
        await send('item_batchclaimboxpointreward', {}, 8000);
        steps.push({ name: '领取宝箱积分奖励', status: 'ok', reason: '游戏已响应' });
      } catch (error) { steps.push(taskCommandError('领取宝箱积分奖励', error)); }
    }
    const failure = steps.find(step => step.status === 'error' || step.status === 'unverified');
    const status = failure ? (confirmedPoints ? 'partial' : failure.status)
      : confirmedPoints >= targetPoints ? 'ok' : stopped() && !confirmedPoints ? 'skip' : 'incomplete';
    const reason = ['开箱已确认积分 ' + confirmedPoints + '/' + targetPoints,
      failure?.reason || (stopped() ? '用户停止本轮' : '')].filter(Boolean).join('；');
    return { status, reason, steps };
  }

  async function boxStock(tokenId) {
    const role = await readTaskRole(tokenStore, tokenId);
    return Object.fromEntries([2001, 2002, 2003, 2004].map(id => [id, readItemStock(role, id)]));
  }

  const batchOpenBoxByPoints = (scheduled = false) => runItemAccount('按积分开箱', async context => {
    const points = Number(scheduled ? batchSettings.targetBoxPoints : helperSettings.targetPoints);
    return openPlannedBoxes(context, await boxStock(context.tokenId), points, false);
  });

  // 批量开碎片礼包/福袋
  const batchOpenFragmentPacks = async () => {
    if (selectedTokens.value.length === 0) return;
    isRunning.value = true;
    shouldStop.value = false;
    selectedTokens.value.forEach((id) => { tokenStatus.value[id] = "waiting"; });

    const packs = [
      { itemId: 3007, name: "随机红将碎片" }, { itemId: 3005, name: "随机紫将碎片" },
      { itemId: 3006, name: "随机橙将碎片" }, { itemId: 3008, name: "精铁福袋" },
      { itemId: 3009, name: "进阶石福袋" }, { itemId: 3011, name: "白玉福袋" },
      { itemId: 3012, name: "扳手福袋" }, { itemId: 35011, name: "赛车改装礼盒" },
      { itemId: 3001, name: "金币礼包" }, { itemId: 3002, name: "金砖礼包" },
      { itemId: 3010, name: "晶石福袋" }, { itemId: 37005, name: "怪异礼包" },
    ];

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;
      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      if (!token) return;
      try {
        addLog({ time: new Date().toLocaleTimeString(), message: `=== 开始开碎片礼包: ${token.name} ===`, type: "info" });
        await ensureConnection(tokenId);
        const resp = await tokenStore.sendMessageWithPromise(tokenId, "role_getroleinfo", {}, 8000);
        const items = resp?.role?.items || {};
        let opened = 0;
        for (const pack of packs) {
          if (shouldStop.value) break;
          let qty = Number(items[pack.itemId]?.quantity || 0);
          while (qty > 0 && !shouldStop.value) {
            const num = Math.min(qty, 999);
            try {
              await tokenStore.sendMessageWithPromise(tokenId, "item_openpack", { itemId: pack.itemId, number: num, index: 0 }, 10000);
              opened += num;
              qty -= num;
              await new Promise((r) => setTimeout(r, delayConfig.action));
            } catch { break; }
          }
        }
        addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} 碎片礼包开启完成: 共${opened}个`, type: "success" });
        tokenStatus.value[tokenId] = "completed";
      } catch (error) {
        addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} 开碎片礼包失败: ${error.message}`, type: "error" });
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

  // 领取宝箱周达标奖励
  const batchClaimBoxWeeklyRewards = async () => {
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
        addLog({ time: new Date().toLocaleTimeString(), message: `=== 开始领取宝箱达标奖励: ${token.name} ===`, type: "info" });
        await ensureConnection(tokenId);
        let ok = 0;
        for (let i = 0; i < 1; i++) {
          try {
            await tokenStore.sendMessageWithPromise(tokenId, "activity_selectrewards", { rewardIndex: 5 }, 5000);
            ok++;
          } catch {}
          await new Promise((r) => setTimeout(r, delayConfig.action));
        }
        addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} 宝箱达标奖励领取完成`, type: ok > 0 ? "success" : "info" });
        tokenStatus.value[tokenId] = "completed";
      } catch (error) {
        addLog({ time: new Date().toLocaleTimeString(), message: `${token.name} 领取宝箱达标奖励失败: ${error.message}`, type: "error" });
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

  /**
   * 一键补齐箱子周任务
   * @param {boolean} claimReward - 是否领取积分奖励
   */

  const batchTopUpBoxWeek = (claimReward = false) => runItemAccount('补齐箱子周', async context => {
    if (!isBoxWeek().isBoxWeek) return { status: 'skip', reason: '当前不是箱子周' };
    const response = await context.send('activity_get', {}, 10000);
    const activity = response?.activity ?? response?.body?.activity ?? response?.data?.activity ?? response;
    if (!activity?.myTotalInfo) throw new Error('游戏未返回箱子周进度');
    const current = Number(activity.myTotalInfo[2]?.num ?? 0);
    const request = Array.isArray(activity.activity) ? activity.activity.find(item => item.id === 2) : undefined;
    const limit = Number(request?.data?.rewards?.at(-1)?.num ?? 8000);
    if (!Number.isSafeInteger(current) || current < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new Error('箱子周进度无效');
    if (!current || current >= limit) return { status: 'skip', reason: '当前箱子周轮次无需补齐' };
    return openPlannedBoxes(context, await boxStock(context.tokenId), limit - current, claimReward);
  });

  /**
   * 一键补齐箱子周任务（不领积分）
   */
  const batchTopUpBoxWeekWithoutClaim = async () => {
    await batchTopUpBoxWeek(false);
  };

  /**
   * 一键补齐箱子周任务（领积分）
   */
  const batchTopUpBoxWeekWithClaim = async () => {
    await batchTopUpBoxWeek(true);
  };

  /**
   * 领取十殿精选礼包
   */
  const batchClaimRollUpPack = async () => {
    if (selectedTokens.value.length === 0)
      return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value)
        return;

      tokenStatus.value[tokenId] = "running";

      const token = tokens.value.find((t) => t.id === tokenId);

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始领取十殿精选礼包: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 获取活动信息...`,
          type: "info",
        });
        await tokenStore.sendMessageWithPromise(
          tokenId,
          "activity_get",
          {},
          10000,
        );

        await new Promise((r) => setTimeout(r, delayConfig.action));

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 发送领取请求...`,
          type: "info",
        });
        const result = await tokenStore.sendMessageWithPromise(
          tokenId,
          "activity_claimrolluppack",
          { id: 17 },
          10000,
        );

        await new Promise((r) => setTimeout(r, delayConfig.action));

        if (result.error) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 十殿精选礼包领取失败: ${result.error}`,
            type: "error",
          });
          tokenStatus.value[tokenId] = "failed";
        } else {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 十殿精选礼包领取成功`,
            type: "success",
          });
          await tokenStore.sendMessage(tokenId, "role_getroleinfo");
          tokenStatus.value[tokenId] = "completed";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} === 领取完成 ===`,
            type: "success",
          });
        }
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 领取过程出错: ${error.message}`,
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

    currentRunningTokenId.value = null;
    isRunning.value = false;
    shouldStop.value = false;
    message.success("批量领取十殿精选礼包结束");
  };

  /**
   * 一键免费扭蛋
   */
  const batchGachaDrawReward = async () => {
    if (selectedTokens.value.length === 0)
      return;
    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value)
        return;
      tokenStatus.value[tokenId] = "running";

      const token = tokens.value.find((t) => t.id === tokenId);
      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始免费扭蛋: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        const result = await tokenStore.sendMessageWithPromise(
          tokenId,
          "gacha_drawreward",
          { num: 1, isGroup: false },
          5000,
        );

        if (result && !result.error) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `=== ${token.name} 免费扭蛋成功`,
            type: "success",
          });
        } else {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `=== ${token.name} 免费扭蛋失败: ${result?.error || "未知错误"}`,
            type: "error",
          });
        }

        tokenStatus.value[tokenId] = "completed";
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== ${token.name} 免费扭蛋失败: ${error.message || "未知错误"}`,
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
    message.success("批量免费扭蛋结束");
  };

  return {
    batchOpenBox,
    batchOpenBoxByPoints,
    batchClaimBoxPointReward,
    batchFish,
    batchRecruit,
    batchHeroUpgrade,
    batchBookUpgrade,
    batchClaimStarRewards,
    batchClaimPeachTasks,
    batchGenieSweep,
    batchOpenFragmentPacks,
    batchClaimBoxWeeklyRewards,
    batchTopUpBoxWeekWithoutClaim,
    batchTopUpBoxWeekWithClaim,
    batchClaimRollUpPack,
    batchGachaDrawReward,
  };
}