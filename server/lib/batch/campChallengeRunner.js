import { gameErrorCode } from '../accountSessions.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const AREA_ORDER = [2, 1, 3];
const MAX_ATTACKS = 10; // Existing protocol fallback; explicit server exhaustion takes precedence.
const volatile = new Set(['challengeCnt', 'failCnt', 'attackCnt', 'defeated', 'updatedAt', 'created', 'time']);
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().filter(key => !volatile.has(key)).map(key => [key, stable(value[key])]));
}
export function campCalendar(date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date).map(p => [p.type, p.value]));
  return { key: `${parts.year.slice(-2)}${parts.month}${parts.day}`, weekday: String(new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00Z`).getUTCDay()) };
}
export function campVictory(response) {
  const result = response?.battleData?.result;
  if (typeof result?.isWin === 'boolean') return result.isWin;
  if (result?.isWin === 0 || result?.isWin === 1) return result.isWin === 1;
  const hp = result?.accept?.ext?.curHP;
  return typeof hp === 'number' && Number.isFinite(hp) && hp >= 0 ? hp === 0 : null;
}
function formation(preset, info) {
  const role = info?.role || info?.body?.role || info?.data?.role;
  const root = preset?.presetTeamInfo;
  const slot = root?.useTeamId;
  const teams = root?.presetTeamInfo || root;
  const selected = teams?.[String(slot)];
  if (!role || slot == null || !selected?.teamInfo) throw new Error('无法确认当前存档阵容');
  const battleTeam = {};
  for (const [position, hero] of Object.entries(selected.teamInfo)) {
    const id = Number(hero?.heroId ?? hero?.id);
    if (Number.isFinite(id) && id > 0) battleTeam[position] = id;
  }
  if (!Object.keys(battleTeam).length) throw new Error('当前阵容没有可确认的英雄');
  const weapon = selected.lordWeaponId ?? role.lordWeaponId;
  if (weapon == null) throw new Error('无法确认当前武器');
  if (selected.lordWeaponId != null && role.lordWeaponId != null && String(selected.lordWeaponId) !== String(role.lordWeaponId)) throw new Error('存档武器与角色武器不一致，无法确认模拟阵容');
  // Do not replace a configured pet with an empty string.
  const pet = selected.petUId ?? selected.petUid ?? role.petUId ?? role.petUid;
  const storedPet = selected.petUId ?? selected.petUid;
  const activePet = role.petUId ?? role.petUid;
  if (storedPet != null && activePet != null && String(storedPet) !== String(activePet)) throw new Error('存档宠物与角色宠物不一致，无法确认模拟阵容');
  const params = { battleTeam, lordWeaponId: weapon, ...(pet != null ? { petUId: pet } : {}) };
  return { slot: String(slot), params, fingerprint: JSON.stringify(stable({ slot: String(slot), params, selected })) };
}
const exhausted = error => /(?:挑战次数|进攻次数).*(?:不足|用尽|用完|耗尽|上限)|今日.*挑战.*(?:上限|用完)/.test(error.message || '');
const staleTarget = error => /200760|目标.*(?:不存在|已击败)|界面.*变化/.test(error.message || '');
const rejected = error => error.serverRejected === true || Number.isFinite(gameErrorCode(error)) || /服务器错误|server error/i.test(error.message || '');
const stoppedError = error => error.crossDay || error.stopped || error.runStopped;

export async function runCampChallenge({ send, prepareBattle, connectionRevision, restoreFormation, settings = {}, stopped = () => false, log = () => {}, now = () => new Date(), wait = sleep }) {
  const day = campCalendar(now());
  const stats = { initialUsed: null, finalUsed: null, maxAttacks: MAX_ATTACKS, remaining: null, usedThisRun: 0, confirmedBattles: 0, wins: 0, losses: 0, unknown: 0, quotaConfirmed: false, stateConfirmed: true, battles: [], issues: [] };
  let reason = ''; let originalSlot = null; let switched = false; let board = null; let fatal = false;
  const unstable = new Set();
  const wonTargets = new Map();
  const desired = String(settings.arenaFormation || 1);
  let phase = '读取营地状态';
  let lastObservedUsed = null;
  let battleRevision;
  let refreshedRejectedAttack = false;
  let retryRejectedAt = null;
  let connectionRecoveries = 0;
  function noteIssue(stage, error) {
    const code = gameErrorCode(error);
    const detail = { stage, reason: error.message, ...(Number.isFinite(code) ? { code } : {}),
      ...(typeof error.requestSent === 'boolean' ? { requestSent: error.requestSent } : {}) };
    if (stats.issues.length < 15) stats.issues.push(detail);
    return detail;
  }
  function connectionChanged() {
    return Boolean(connectionRevision) && (battleRevision == null || connectionRevision() !== battleRevision);
  }
  function checkDay() {
    if (campCalendar(now()).key !== day.key) { const error = new Error('运行跨日，已停止本轮营地挑战'); error.crossDay = true; throw error; }
    if (stopped()) { const error = new Error('用户停止，保留剩余机会'); error.stopped = true; throw error; }
  }
  async function read(command, params = {}, timeout = 8000) {
    checkDay();
    const simulation = command === 'fight_startpvp';
    const guardConnection = simulation || command === 'club_attack';
    const response = await send(command, params, timeout, {
      campSimulation: simulation || undefined,
      requireBattleVersion: simulation && prepareBattle ? true : undefined,
      validateBeforeSend() {
        checkDay();
        if (guardConnection && connectionChanged()) {
          throw Object.assign(new Error('连接已变化，本场请求未发送'), { requestSent: false, campSnapshotChanged: true });
        }
      },
    });
    if (response?.code != null && Number(response.code) !== 0) {
      throw Object.assign(new Error(`服务器错误: ${response.code} - ${response.hint || response.error || '未知错误'}`), {
        serverRejected: true, serverErrorCode: response.code,
      });
    }
    return response;
  }
  async function readFormation() {
    const preset = await read('presetteam_getinfo');
    const role = await read('role_getroleinfo', {}, 15000);
    return formation(preset, role);
  }
  async function readBoard() {
    const response = await read('club_getinfo');
    checkDay();
    if (!response?.club?.oppoMap) throw new Error('今日比赛对手信息缺失');
    const opponent = response.club.oppoMap[day.weekday] || null;
    if (!opponent && !response?.siege?.attackMap) return { used: null, opponent: null, defenders: {} };
    if (!response?.siege?.attackMap) throw new Error('今日次数信息缺失，无法确认剩余机会');
    const entry = response.siege.attackMap[day.key];
    const used = entry == null ? 0 : entry.attackCnt;
    if (!Number.isInteger(used) || used < 0) throw new Error('今日挑战次数无效');
    if (lastObservedUsed != null && used < lastObservedUsed) throw new Error('今日次数发生回退，服务端状态尚未同步');
    if (opponent && (!opponent.defenders || typeof opponent.defenders !== 'object')) throw new Error('今日目标信息缺失');
    const snapshot = opponent ? structuredClone(opponent) : null;
    const result = { used, opponent: snapshot, defenders: snapshot?.defenders || {} };
    lastObservedUsed = used;
    stats.initialUsed ??= used;
    stats.stateConfirmed = true;
    stats.finalUsed = used; stats.remaining = Math.max(0, MAX_ATTACKS - used);
    if (used >= MAX_ATTACKS) stats.quotaConfirmed = true;
    return result;
  }
  const usedIncreased = (before, after) => after.used != null && after.used > before.used;
  const targetState = target => target && JSON.stringify([
    String(target.roleId), Number(target.challengeCnt || 0), Number(target.failCnt || 0), Boolean(target.defeated),
  ]);
  async function verify(before, hasProgress = usedIncreased) {
    let latest = null;
    let lastReadConfirmed = false;
    for (let round = 0; round < 2; round++) {
      try {
        latest = await readBoard();
        lastReadConfirmed = true;
        if (hasProgress(before, latest)) return { board: latest, changed: true, lastReadConfirmed };
      } catch (error) {
        if (stoppedError(error)) throw error;
        lastReadConfirmed = false;
        noteIssue('战后复核', error);
        log(`战后复核${round + 1}失败：${error.message}`, 'warning');
      }
      if (round === 0) await wait(1000);
    }
    if (!lastReadConfirmed) { stats.finalUsed = null; stats.remaining = null; stats.stateConfirmed = false; }
    return { board: latest || before, changed: false, lastReadConfirmed };
  }
  async function spar(roleId) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await read('fight_startpvp', { targetId: Number(roleId) }, 10000);
        const outcome = campVictory(result);
        if (outcome === null) noteIssue('切磋模拟', new Error('游戏未返回可识别的模拟胜负'));
        return outcome;
      } catch (error) {
        if (stoppedError(error)) throw error;
        if (error.campSnapshotChanged || connectionChanged()) throw error;
        if (gameErrorCode(error) === 400340 && attempt === 0) { await wait(11000); continue; }
        noteIssue('切磋模拟', error);
        log(`模拟不可用：${error.message}`, 'warning'); return null;
      }
    }
    return null;
  }
  function targetKey(nodeId, defender, ours, enemy) { return JSON.stringify([nodeId, String(defender.roleId), ours.fingerprint, stable(enemy)]); }
  async function choose(ours) {
    let unavailable = false;
    for (const area of AREA_ORDER) {
      const candidates = Object.entries(board.defenders).filter(([node, target]) => Math.ceil(Number(node) / 10) === area && Number(target?.roleId) > 0 && !target.defeated).sort((a, b) => Number(a[0]) - Number(b[0]));
      for (const [nodeId, defender] of candidates) {
        checkDay();
        if (wonTargets.get(nodeId) === targetState(defender)) continue;
        let enemy;
        try { enemy = await read('club_gettargetteam', { targetId: defender.roleId }, 5000); }
        catch (error) {
          if (stoppedError(error) || connectionChanged()) throw error;
          unavailable = true;
          noteIssue('读取目标阵容', error);
          log(`目标${defender.name || nodeId}数据不可用：${error.message}`, 'warning');
          continue;
        }
        if (!enemy || typeof enemy !== 'object') {
          unavailable = true;
          noteIssue('读取目标阵容', new Error(`目标${defender.name || nodeId}缺少阵容数据`));
          continue;
        }
        const key = targetKey(nodeId, defender, ours, enemy);
        if (unstable.has(key)) continue;
        let victories = 0;
        for (let i = 0; i < 3; i++) {
          const won = await spar(defender.roleId);
          if (won === null) unavailable = true;
          if (won !== true) break;
          victories++;
          if (i < 2) await wait(500);
        }
        log(`区域${area} ${defender.name || nodeId}：模拟连续获胜 ${victories}/3`, 'info');
        if (victories === 3) return { target: { nodeId, defender, enemy, key } };
      }
      log(`区域${area}暂未找到合格目标，检查下一区域`, 'info');
    }
    return { unavailable };
  }
  try {
    board = await readBoard();
    if (!board.opponent) { reason = '服务端未返回本账号今日的营地对手'; return { status: 'skip', reason, camp: stats }; }
    if (stats.quotaConfirmed) return { status: 'skip', reason: '今日次数已用完', camp: stats };
    phase = '读取当前阵容';
    let ours = await readFormation();
    originalSlot = ours.slot;
    if (ours.slot !== desired) {
      phase = '切换阵容';
      switched = true;
      try { await read('presetteam_saveteam', { teamId: Number(desired) }, 5000); }
      catch (error) {
        if (error.requestSent === false || rejected(error) || stoppedError(error)) switched = false;
        throw error;
      }
      ours = await readFormation();
      if (ours.slot !== desired) throw new Error('阵容切换未得到服务端确认');
    }
    let noProgressRounds = 0;
    while (!stats.quotaConfirmed) {
      checkDay();
      battleRevision = undefined;
      try {
        phase = '准备战斗版本';
        await prepareBattle?.();
        battleRevision = connectionRevision?.();
        phase = '刷新营地状态';
        board = await readBoard();
        if (retryRejectedAt !== null && board.used !== retryRejectedAt) {
          reason = '服务端拒绝挑战（13000070）后次数已变化，停止补试'; fatal = true; break;
        }
        if (stats.quotaConfirmed) break;
        if (!board.opponent) { reason = '比赛对手已不可用，保留剩余机会'; break; }
        ours = await readFormation();
        if (ours.slot !== desired) throw new Error('存档阵容发生变化，已停止');
        phase = '切磋模拟';
        const { target, unavailable } = await choose(ours);
        if (connectionChanged()) throw Object.assign(new Error('择敌期间连接已变化，未提交实战'), { campSnapshotChanged: true });
        if (!target) {
          reason = unavailable ? '部分目标数据或模拟结果未确认，保留剩余机会' : '无三局模拟全胜的合格目标，保留剩余机会';
          break;
        }
        phase = '核对实战目标和阵容';
        const fresh = await readBoard();
        if (retryRejectedAt !== null && fresh.used !== retryRejectedAt) {
          reason = '服务端拒绝挑战（13000070）后次数已变化，停止补试'; fatal = true; break;
        }
        const currentOurs = await readFormation();
        const currentDefender = fresh.defenders[target.nodeId];
        if (stats.quotaConfirmed) break;
        const targetChanged = !currentDefender || currentDefender.defeated || targetState(currentDefender) !== targetState(target.defender);
        const enemy = targetChanged ? null : await read('club_gettargetteam', { targetId: currentDefender.roleId }, 5000);
        if (targetChanged || currentOurs.fingerprint !== ours.fingerprint || targetKey(target.nodeId, currentDefender, currentOurs, enemy) !== target.key) {
          if (++noProgressRounds >= 2) { reason = '连续两轮阵容或目标状态变化且无有效进展，保留机会'; break; }
          continue;
        }
        const battle = { nodeId: Number(target.nodeId), roleId: String(currentDefender.roleId), name: currentDefender.name || String(target.nodeId), simulatedWins: 3 };
        let outcome = null; let attackError = null;
        phase = '提交实战';
        try {
          const response = await read('club_attack', { nodeId: Number(target.nodeId), targetId: currentDefender.roleId, challengeCnt: currentDefender.challengeCnt || 0, failCnt: currentDefender.failCnt || 0, useItem: false, teamSetParams: currentOurs.params }, 8000);
          outcome = campVictory(response);
        } catch (error) { attackError = error; }
        if (attackError && (stoppedError(attackError) || attackError.requestSent === false)) throw attackError;
        retryRejectedAt = null;
        stats.stateConfirmed = false; stats.finalUsed = null; stats.remaining = null;
        const attackCode = attackError && gameErrorCode(attackError);
        const campRejection = attackCode === 13000070 || attackCode === 13000090;
        if (attackError && !campRejection && exhausted(attackError)) {
          stats.quotaConfirmed = true; stats.stateConfirmed = true; stats.finalUsed = fresh.used; stats.remaining = 0; reason = '服务端确认挑战次数已用尽'; break;
        }
        if (attackError && rejected(attackError)) {
          const issue = noteIssue(phase, attackError);
          const rejection = { ...battle, status: 'error', requestState: 'rejected', reason: issue.reason,
            code: issue.code, usedBefore: fresh.used, challengeCnt: currentDefender.challengeCnt || 0, failCnt: currentDefender.failCnt || 0 };
          stats.battles.push(rejection);
          if (campRejection || !staleTarget(attackError)) {
            const checked = await verify(fresh);
            board = checked.board;
            if (checked.lastReadConfirmed) rejection.usedAfter = board.used;
            if (issue.code === 13000070 && !refreshedRejectedAttack && checked.lastReadConfirmed &&
                !checked.changed && board.used === fresh.used && board.opponent && !stats.quotaConfirmed) {
              refreshedRejectedAttack = true;
              retryRejectedAt = board.used;
              log('实战被拒绝（13000070），已回读确认次数未扣，刷新角色和目标再试一次', 'info');
              continue;
            }
            reason = `服务端拒绝挑战：${attackError.message}`; fatal = true; break;
          }
        }
        if (attackError && staleTarget(attackError)) {
          const checked = await verify(fresh, (before, after) => usedIncreased(before, after) ||
            targetState(before.defenders[target.nodeId]) !== targetState(after.defenders[target.nodeId]));
          board = checked.board;
          if (usedIncreased(fresh, board)) {
            noProgressRounds = 0;
          } else if (++noProgressRounds >= 2) {
            reason = '连续两轮目标变化且无有效进展，保留剩余机会';
            break;
          }
          continue;
        }
        battle.requestState = outcome === null ? 'unverified' : 'acknowledged';
        if (outcome === true) {
          stats.wins++; battle.status = 'ok';
          wonTargets.set(target.nodeId, targetState(currentDefender));
        } else if (outcome === false) { stats.losses++; battle.status = 'error'; unstable.add(target.key); }
        else { stats.unknown++; battle.status = 'unverified'; }
        battle.reason = attackError?.message;
        if (attackError) {
          const issue = noteIssue(phase, attackError);
          if (connectionChanged()) stats.firstConnectionIssue ??= issue;
        }
        stats.battles.push(battle);
        log(`实战${battle.name}：${outcome === true ? '胜利' : outcome === false ? '失败' : '结果未确认'}`, outcome === true ? 'success' : 'warning');
        const checked = await verify(fresh, (before, after) => {
          if (usedIncreased(before, after)) return true;
          // A defeat may increase the target's failure counter without consuming a chance.
          const defenderAfter = after.defenders[target.nodeId];
          return outcome === false && defenderAfter && String(defenderAfter.roleId) === String(currentDefender.roleId) &&
            defenderAfter.failCnt > (currentDefender.failCnt || 0);
        });
        board = checked.board;
        if (checked.changed) {
          noProgressRounds = 0;
          stats.confirmedBattles++;
          stats.usedThisRun += Math.max(0, board.used - fresh.used);
        }
        if (outcome === null) { reason = '实战结果未确认，已复核服务端状态，禁止自动重发'; break; }
        if (!checked.changed) {
          stats.quotaConfirmed = false;
          reason = stats.stateConfirmed ? '连续两轮复核无进展，保留机会并停止' : '连续两轮无法读取战后状态，停止并保留机会';
          battle.status = 'unverified';
          battle.reason = reason;
          break;
        }
      } catch (error) {
        const needsNewSnapshot = error.campSnapshotChanged || (battleRevision !== undefined && connectionChanged());
        if (stoppedError(error) || !needsNewSnapshot) throw error;
        const issue = noteIssue(phase, error);
        stats.firstConnectionIssue ??= issue;
        if (++connectionRecoveries > 2) {
          reason = '连接多次变化，无法重新确认挑战条件，保留剩余机会';
          break;
        }
        log('连接已变化，将重新准备战斗版本并刷新目标', 'warning');
      }
    }
    if (!reason && stats.quotaConfirmed) reason = '服务端确认今日挑战次数已用尽';
  } catch (error) {
    reason = error.message;
    fatal = !stoppedError(error);
    const issue = noteIssue(phase, error);
    if (error.stage === 'preflight') stats.firstConnectionIssue ??= issue;
  } finally {
    if (switched && originalSlot != null) {
      try {
        if (restoreFormation) stats.restore = await restoreFormation(Number(originalSlot), Number(desired));
        else {
          const getSlot = async () => String((await send('presetteam_getinfo', {}, 5000))?.presetTeamInfo?.useTeamId);
          const slot = await getSlot();
          if (!/^\d+$/.test(slot) || Number(slot) < 1) throw new Error('无法确认当前阵容槽位');
          if (slot === desired) await send('presetteam_saveteam', { teamId: Number(originalSlot) }, 5000);
          if (slot !== desired && slot !== originalSlot) stats.restore = { status: 'skip', reason: '当前阵容已另外切换，已保留' };
          else if (await getSlot() === originalSlot) stats.restore = { status: 'ok', reason: '已回读确认原阵容' };
          else throw new Error('游戏回读未确认原阵容');
        }
      } catch (error) {
        stats.restore = { status: 'error', reason: error.message };
        noteIssue('还原阵容', error);
        log(`还原阵容失败：${error.message}`, 'warning');
        reason += `；还原阵容失败：${error.message}`;
        fatal = true;
      }
    }
  }
  const status = stats.unknown || !stats.stateConfirmed ? 'unverified'
    : stats.losses || fatal ? (stats.wins ? 'partial' : 'error')
    : !stats.quotaConfirmed ? 'incomplete'
    : stats.confirmedBattles ? 'ok' : 'skip';
  log(`${reason}；确认胜利${stats.wins}，失败${stats.losses}，未确认${stats.unknown}，剩余${stats.remaining ?? '未知'}`, status === 'ok' ? 'success' : 'warning');
  return { status, reason, camp: stats };
}
