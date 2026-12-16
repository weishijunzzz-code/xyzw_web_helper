const STAR_COSTS = [8, 40, 80, 200, 400, 400];
const MAX_HERO_STAR = 30;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const skip = (reason) => ({ status: "skip", reason });

function readRole(response) {
  return response?.role ?? response?.body?.role ?? response?.data?.role;
}

async function getRole(send) {
  const role = readRole(await send("role_getroleinfo", {}, 12000));
  if (!role?.heroes || typeof role.heroes !== "object") {
    throw new Error("服务器未返回当前账号的英雄数据");
  }
  return role;
}

function shardCount(items, id) {
  const item = items?.[id];
  const count = Number(item?.quantity ?? item?.num);
  return Number.isInteger(count) && count >= 0 ? count : undefined;
}

export async function upgradeHeroStars({ send, log, stopped, sleep = wait, delay = 500 }) {
  if (stopped()) return skip("已停止");
  const role = await getRole(send);
  if (!role.items || typeof role.items !== "object") {
    throw new Error("服务器未返回当前账号的碎片数据");
  }
  let upgraded = 0;
  try {
    for (const [id, hero] of Object.entries(role.heroes)) {
      const heroId = Number(id);
      let star = Number(hero?.star);
      if (!Number.isSafeInteger(heroId) || heroId <= 0 || !Number.isInteger(star) || star < 0) continue;
      let shards = shardCount(role.items, id) ?? 0;
      while (star < MAX_HERO_STAR && !stopped()) {
        const cost = STAR_COSTS[Math.floor(star / 5)];
        if (shards < cost) break;
        let reply;
        try {
          reply = readRole(await send("hero_heroupgradestar", { heroId }));
        } catch (error) {
          if (/碎片不足|材料不足|已满星|已满级/.test(error.message)) break;
          throw error;
        }
        let next = Number(reply?.heroes?.[id]?.star);
        if (!Number.isInteger(next) || next <= star) {
          reply = await getRole(send);
          next = Number(reply.heroes[id]?.star);
        }
        if (!Number.isInteger(next) || next <= star) {
          throw new Error(`服务器未确认英雄 ${id} 的升星结果`);
        }
        upgraded += next - star;
        log(`英雄 ${id} 升至 ${next} 星`);
        shards = shardCount(reply.items, id) ?? Math.max(0, shards - cost);
        star = next;
        await sleep(Math.max(500, delay));
      }
      if (stopped()) break;
    }
  } catch (error) {
    if (!upgraded) throw error;
    return { status: "partial", reason: `已升 ${upgraded} 星，后续升星未完成：${error.message}` };
  }
  if (!upgraded) return skip(stopped() ? "已停止" : "碎片不足或英雄已满星");
  return { status: stopped() ? "partial" : "ok", reason: `已升 ${upgraded} 星` };
}

export async function upgradeBookStars({ send, log, stopped, sleep = wait, delay = 500 }) {
  if (stopped()) return skip("已停止");
  const role = await getRole(send);
  const stars = new Map(Object.entries(role.heroes).map(([id, hero]) => [id, Number(hero?.bookStar) || 0]));
  let upgraded = 0;
  try {
    for (let round = 0; round < 50 && !stopped(); round++) {
      const response = await send("book_batchupgrade", { club: 1, isArtifact: false, isSkin: false });
      const heroes = readRole(response)?.heroes ?? (await getRole(send)).heroes;
      let changed = 0;
      for (const [id, hero] of Object.entries(heroes)) {
        const next = Number(hero?.bookStar);
        const previous = stars.get(id) ?? 0;
        if (!Number.isInteger(next) || next <= previous) continue;
        stars.set(id, next);
        changed += next - previous;
      }
      if (!changed) {
        return upgraded ? { status: "ok", reason: `图鉴累计升 ${upgraded} 星` } : skip("没有可升星的图鉴");
      }
      upgraded += changed;
      log(`图鉴累计升 ${upgraded} 星`);
      await sleep(Math.max(500, delay));
    }
  } catch (error) {
    if (!upgraded) throw error;
    return { status: "partial", reason: `图鉴已升 ${upgraded} 星，后续升星未完成：${error.message}` };
  }
  if (!upgraded) return skip("已停止");
  return { status: "partial", reason: `图鉴已升 ${upgraded} 星，${stopped() ? "已停止" : "本轮已达请求上限"}` };
}
