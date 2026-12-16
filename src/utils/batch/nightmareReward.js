const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const skip = (reason) => ({ status: "skip", reason });

function remainingTurns(response) {
  const body = response?.body ?? response?.data ?? response;
  const turns = body?.weekAward?.turntableLeftCnt;
  return Number.isInteger(turns) && turns >= 0 ? turns : null;
}

function isClaimExhausted(error) {
  return /已经?领取|重复领取|没有可领取|无可领取|没有剩余次数|(?:寻宝|抽取|领取)次数不足|未达到领取条件/.test(error.message);
}

export async function claimNightmareRewards({ send, log, stopped, sleep = wait }) {
  if (stopped()) return skip("已停止");
  const readTurns = async () => {
    const turns = remainingTurns(await send("nightmare_getroleinfo", {}, 12000));
    if (turns === null) throw new Error("服务器未返回十殿剩余寻宝次数");
    return turns;
  };
  const confirmTurns = async (response) => remainingTurns(response) ?? readTurns();
  let left = await readTurns();
  let claimed = false;
  let rolled = 0;
  let extras = 0;
  const maxAttempts = 60;
  let attempt = 0;
  try {
    if (stopped()) return skip("已停止");
    try {
      const response = await send("nightmare_claimweekreward", {}, 12000);
      const next = await confirmTurns(response);
      const body = response?.body ?? response?.data ?? response;
      claimed = next > left || Boolean(body?.reward?.length);
      left = next;
      if (claimed) log(`已领取十殿周奖励，可寻宝 ${left} 次`, "success");
    } catch (error) {
      if (!isClaimExhausted(error)) throw error;
    }

    for (; attempt < maxAttempts && !stopped(); attempt++) {
      if (left > 0) {
        const next = await confirmTurns(await send("nightmare_clickturntable", {}, 12000));
        if (next >= left) throw new Error("服务器未确认本次寻宝");
        rolled++;
        left = next;
        log(`已寻宝 ${rolled} 次，剩余 ${left} 次`);
      } else {
        try {
          const next = await confirmTurns(await send("nightmare_claimturnrewardtimes", {}, 12000));
          if (next === 0) break;
          extras += next;
          left = next;
          log(`已补领 ${next} 次寻宝机会`);
        } catch (error) {
          if (!isClaimExhausted(error)) throw error;
          break;
        }
      }
      await sleep(1000);
    }
  } catch (error) {
    if (!claimed && !rolled && !extras) throw error;
    return { status: "partial", reason: `已寻宝 ${rolled} 次，后续步骤未完成：${error.message}` };
  }
  if (!claimed && !rolled && !extras) return skip(stopped() ? "已停止" : "没有可领取的十殿奖励");
  const reason = `已寻宝 ${rolled} 次，补领 ${extras} 次`;
  if (stopped()) return { status: "partial", reason: `${reason}，已停止` };
  if (attempt === maxAttempts) {
    return { status: "partial", reason: `${reason}，已达本轮请求上限，剩余 ${left} 次` };
  }
  return { status: "ok", reason };
}
