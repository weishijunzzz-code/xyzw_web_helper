import { createNightmareBrowserClient } from "@/utils/nightmareBrowserClient";
import {
  extractNightmareRoleInfo,
  normalizeTaskCharmSettings,
  resolveTokenRoleId,
  runNightmareCharmPurchase,
} from "@/utils/nightmareCharm";
import {
  NIGHTMARE_PREPARATION_ATTEMPTS,
  NightmareRunner,
} from "@/utils/nightmareRunner";
import { assertValidNightmareTeam } from "@/utils/nightmareSettings";
import { runNightmareStarChallenge } from "@/utils/nightmareStarChallenge";
import { claimNightmareRewards } from "./nightmareReward.js";

const MANUAL_RUN_STORAGE_PREFIX = "nightmare-manual-run:";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function loadManualRunState(teamId) {
  try {
    const raw = localStorage.getItem(`${MANUAL_RUN_STORAGE_PREFIX}${teamId}`);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function saveManualRunState(teamId, state) {
  try {
    localStorage.setItem(
      `${MANUAL_RUN_STORAGE_PREFIX}${teamId}`,
      JSON.stringify(state),
    );
  } catch {
    // The live run can still continue when localStorage is unavailable.
  }
}

function clearManualRunState(teamId) {
  try {
    localStorage.removeItem(`${MANUAL_RUN_STORAGE_PREFIX}${teamId}`);
  } catch {
    // Ignore storage cleanup failures.
  }
}

/**
 * Create ten-hall lottery and charm purchase tasks.
 * Lottery is exposed as a direct batch action; charm purchase is exposed as a
 * scheduled task option and receives its per-task layer settings from the form.
 */
export function createTasksNightmare(deps) {
  const {
    selectedTokens,
    tokens,
    tokenStatus,
    isRunning,
    shouldStop,
    ensureConnection,
    tokenStore,
    addLog,
    message,
    currentRunningTokenId,
    loadSettings,
    currentSettings,
    subscribe,
  } = deps;

  const stopped = () => shouldStop.value;
  const checkRunning = () => {
    if (stopped()) throw new Error("十殿任务已停止");
  };
  const pause = async (ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      checkRunning();
      await wait(Math.min(250, deadline - Date.now()));
    }
    checkRunning();
  };
  const logFor = (name) => (text, type = "info") => {
    addLog({ time: new Date().toLocaleTimeString(), message: `${name}：${text}`, type });
  };

  async function runAccounts(label, run) {
    if (isRunning.value || !selectedTokens.value.length) return;
    isRunning.value = true;
    shouldStop.value = false;
    const ids = [...selectedTokens.value];
    for (const id of ids) tokenStatus.value[id] = "waiting";
    try {
      for (const id of ids) {
        if (stopped()) {
          tokenStatus.value[id] = "stopped";
          continue;
        }
        let releaseConnection;
        const token = tokens.value.find(entry => entry.id === id);
        const log = logFor(token?.name || id);
        try {
          if (!token) throw new Error("找不到该账号");
          currentRunningTokenId.value = id;
          tokenStatus.value[id] = "running";
          releaseConnection = await ensureConnection(id, 2, { roleOnly: true });
          const send = (command, params, timeout) => {
            checkRunning();
            return tokenStore.sendMessageWithPromise(id, command, params, timeout);
          };
          const roleId = resolveTokenRoleId(token);
          const result = await run({ send, log, stopped, sleep: pause, roleId, expectedRoleId: roleId || null });
          tokenStatus.value[id] = stopped() ? "stopped" : result.success ? "completed" : "failed";
          log(result.summary ?? result.message ?? result.reason, result.success ? "success" : "warning");
        } catch (error) {
          tokenStatus.value[id] = stopped() ? "stopped" : "failed";
          log(error.message, stopped() ? "warning" : "error");
        } finally {
          releaseConnection?.();
        }
      }
      if (stopped()) message.info(`${label}已停止`);
      else if (ids.some(id => tokenStatus.value[id] === "failed")) message.warning(`${label}结束，部分账号未完成`);
      else message.success(`${label}已完成`);
    } finally {
      isRunning.value = false;
      currentRunningTokenId.value = null;
    }
  }

  const nightmareAutoLottery = () => runAccounts("十殿抽奖", async (options) => {
    const result = await claimNightmareRewards(options);
    return { ...result, success: result.status !== "partial" };
  });

  const nightmareStarChallenge = () => runAccounts("十殿星级挑战", ({ send, ...options }) =>
    runNightmareStarChallenge(send, options));

  const nightmareCharmPurchase = (task) => runAccounts("抢十殿符咒", async ({ send, ...options }) => {
    const result = await runNightmareCharmPurchase(send, { ...options, charmSettings: normalizeTaskCharmSettings(task) });
    return { ...result, success: result.success && result.missing.length === 0 && result.status !== "warning" };
  });

  async function connectTeam(clients) {
    const results = await Promise.allSettled([...clients.values()].map(client => client.connect(15_000)));
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  const buildTeamRuntime = (teamInput) => {
    const team = assertValidNightmareTeam(teamInput);
    const teamTokens = team.members
      .map((member) =>
        tokens.value.find(
          (token) => String(token.id) === String(member.tokenId),
        ),
      )
      .filter(Boolean);
    if (teamTokens.length !== team.members.length) {
      throw new Error("队伍中存在当前浏览器未找到的账号，请重新配置");
    }
    if (teamTokens.length < 2) {
      throw new Error("队伍中的可用浏览器账号不足 2 个");
    }
    const clients = new Map(
      teamTokens.map((token) => [
        String(token.id),
        createNightmareBrowserClient(tokenStore, token, pause, { subscribe, checkRunning }),
      ]),
    );
    const tokenMap = new Map(
      teamTokens.map((token) => [String(token.id), token]),
    );
    const arenaFormations = Object.fromEntries(
      team.members.map((member) => {
        const tokenId = String(member.tokenId);
        const saved = loadSettings?.(tokenId) || currentSettings || {};
        return [
          tokenId,
          Math.min(
            6,
            Math.max(1, Math.trunc(Number(saved.arenaFormation) || 1)),
          ),
        ];
      }),
    );
    const runner = new NightmareRunner({
      clients,
      tokens: tokenMap,
      arenaFormations,
      sleep: pause,
      log: (text, type = "info") => {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `十殿挑战：${text}`,
          type,
        });
      },
    });
    return { team, teamTokens, clients, runner };
  };

  const nightmareTeamStatus = async (teamInput) => {
    const team = assertValidNightmareTeam(teamInput);
    const leaderId = String(team.leaderTokenId);
    const leaderToken = tokens.value.find(
      (token) => String(token.id) === leaderId,
    );
    if (!leaderToken) throw new Error("队长账号未在当前浏览器中找到");
    const client = createNightmareBrowserClient(tokenStore, leaderToken, wait, { subscribe });
    const runner = new NightmareRunner({
      clients: new Map([[leaderId, client]]),
      tokens: new Map([[leaderId, leaderToken]]),
      log: () => {},
    });
    try {
      await client.connect(15_000);
      const current = await runner.currentNightmareTeam(leaderId);
      if (!current?.teamId) {
        return {
          status: "none",
          teamId: null,
          roomId: null,
          memberCount: 0,
          preparedCount: 0,
        };
      }
      const response = await client
        .sendWithPromise(
          "matchteam_getteaminfo",
          { teamId: current.teamId },
          8_000,
        )
        .catch(() => ({}));
      const members = response?.teamInfo?.fightRoleBase || [];
      const roleInfo = await runner.getRoleInfo(leaderId).catch(() => null);
      const roomId = String(extractNightmareRoleInfo(roleInfo)?.roomId || "");
      return {
        status: roomId ? "challenge" : "team",
        teamId: String(current.teamId),
        roomId: roomId || null,
        memberCount: members.length || team.members.length,
        preparedCount: members.filter(
          (member) => Number(member?.prepared) === 1,
        ).length,
      };
    } finally {
      runner.dispose();
      client.disconnect();
    }
  };

  const nightmarePrepareTeam = async (teamInput) => {
    if (isRunning.value) {
      message.warning("当前已有批量任务正在执行");
      return false;
    }
    let runtime;
    try {
      runtime = buildTeamRuntime(teamInput);
    } catch (error) {
      message.error(error.message);
      return false;
    }
      const { team, teamTokens, clients, runner } = runtime;
    isRunning.value = true;
    shouldStop.value = false;
    currentRunningTokenId.value = null;
    teamTokens.forEach((token) => {
      tokenStatus.value[token.id] = "running";
    });
    try {
      await connectTeam(clients);
      const result = await runner.prepareWithRetry(team, {
        maxAttempts: NIGHTMARE_PREPARATION_ATTEMPTS,
      });
      addLog({
        time: new Date().toLocaleTimeString(),
        message: `十殿队伍已创建或复用：${team.name}，队伍号 ${result.teamId}，可用成员 ${result.activeTokenIds.length} 人`,
        type: "success",
      });
      message.success("十殿队伍已创建并完成准备");
      return true;
    } catch (error) {
      addLog({
        time: new Date().toLocaleTimeString(),
        message: `创建十殿队伍失败：${error.message || error}`,
        type: "error",
      });
      message.error(`创建十殿队伍失败：${error.message || error}`);
      return false;
    } finally {
      runner.dispose();
      for (const client of clients.values()) client.disconnect();
      isRunning.value = false;
      currentRunningTokenId.value = null;
    }
  };

  const nightmareDisbandTeam = async (teamInput) => {
    if (isRunning.value) {
      message.warning("当前已有批量任务正在执行");
      return false;
    }
    let runtime;
    try {
      runtime = buildTeamRuntime(teamInput);
    } catch (error) {
      message.error(error.message);
      return false;
    }
    const { team, teamTokens, clients, runner } = runtime;
    isRunning.value = true;
    shouldStop.value = false;
    currentRunningTokenId.value = null;
    teamTokens.forEach((token) => {
      tokenStatus.value[token.id] = "running";
    });
    try {
      await Promise.all(
        [...clients.values()].map((client) => client.connect(15_000)),
      );
      runner.leaderTokenId = String(team.leaderTokenId);
      await runner.initializeRoleIds();
      await runner.findExistingRoom(team).catch(() => null);
      await runner.dismissChallenge(team);
      const restored = await runner.restoreFormations();
      addLog({
        time: new Date().toLocaleTimeString(),
        message: `十殿队伍“${team.name}”已解散${
          restored.success ? "，竞技场阵容已恢复" : "，部分竞技场阵容待恢复"
        }`,
        type: restored.success ? "success" : "warning",
      });
      message.success(
        restored.success
          ? "十殿队伍已解散，竞技场阵容已恢复"
          : "十殿队伍已解散，部分竞技场阵容恢复失败",
      );
      return true;
    } catch (error) {
      addLog({
        time: new Date().toLocaleTimeString(),
        message: `解散十殿队伍失败：${error.message || error}`,
        type: "error",
      });
      message.error(`解散十殿队伍失败：${error.message || error}`);
      return false;
    } finally {
      runner.dispose();
      for (const client of clients.values()) client.disconnect();
      isRunning.value = false;
      currentRunningTokenId.value = null;
    }
  };

  const nightmareChallenge = async (teamInput) => {
    if (isRunning.value) {
      message.warning("当前已有批量任务正在执行");
      return false;
    }
    let runtime;
    try {
      runtime = buildTeamRuntime(teamInput);
    } catch (error) {
      message.error(error.message);
      return false;
    }
    const { team, teamTokens, clients, runner } = runtime;
    isRunning.value = true;
    shouldStop.value = false;
    currentRunningTokenId.value = null;
    teamTokens.forEach((token) => {
      tokenStatus.value[token.id] = "waiting";
    });
    const savedState = loadManualRunState(team.id);

    const connectAll = () =>
      Promise.all(
        [...clients.values()].map((client) => client.connect(15_000)),
      );

    try {
      addLog({
        time: new Date().toLocaleTimeString(),
        message: `=== 开始十殿挑战：${team.name}，共 ${teamTokens.length} 个账号 ===`,
        type: "info",
      });
      teamTokens.forEach((token) => {
        tokenStatus.value[token.id] = "running";
      });
      await connectAll();
      const existingTeam = await runner
        .currentNightmareTeam(team.leaderTokenId)
        .catch(() => null);
      addLog({
        time: new Date().toLocaleTimeString(),
        message: existingTeam?.teamId
          ? `检测到游戏内已有十殿队伍 ${existingTeam.teamId}，按现有流程继续执行`
          : "未检测到游戏内十殿队伍，将按流程自动创建队伍",
        type: "info",
      });

      const result = await runner.runChallenge(team, {
        state: savedState || {},
        saveState: async (state) => {
          saveManualRunState(team.id, state);
        },
        onPause: async (state) => {
          saveManualRunState(team.id, state);
          throw Object.assign(
            new Error("十殿跨周暂停，进度已保存，请在周一刷新后手动再次执行"),
            { nightmarePaused: true },
          );
        },
        onResume: async () => {
          await connectAll();
          return clients;
        },
        restoreFormationsOnComplete: true,
      });

      if (result?.success) {
        clearManualRunState(team.id);
        teamTokens.forEach((token) => {
          tokenStatus.value[token.id] = "completed";
        });
        message.success(
          `十殿挑战完成：${team.name}，第 ${result.attempts} 次挑战通关 1-8 层`,
        );
      } else {
        teamTokens.forEach((token) => {
          tokenStatus.value[token.id] = "failed";
        });
        message.warning(
          `十殿挑战未完成：${team.name}，已执行 ${result?.attempts || 0} 次`,
        );
      }
      return Boolean(result?.success);
    } catch (error) {
      const paused = Boolean(error?.nightmarePaused);
      teamTokens.forEach((token) => {
        tokenStatus.value[token.id] = paused ? "pending" : "failed";
      });
      addLog({
        time: new Date().toLocaleTimeString(),
        message: paused
          ? `十殿跨周暂停：${error.message}`
          : `十殿挑战失败：${error.message || error}`,
        type: paused ? "warning" : "error",
      });
      if (paused) {
        message.info("十殿已跨周暂停，周一刷新后再次点击执行即可续战");
      } else {
        message.error(`十殿挑战失败：${error.message || error}`);
      }
      return false;
    } finally {
      runner.dispose();
      for (const client of clients.values()) {
        client.disconnect();
      }
      isRunning.value = false;
      currentRunningTokenId.value = null;
    }
  };

  return {
    nightmareAutoLottery,
    nightmareStarChallenge,
    nightmareCharmPurchase,
    nightmareTeamStatus,
    nightmarePrepareTeam,
    nightmareDisbandTeam,
    nightmareChallenge,
  };
}
