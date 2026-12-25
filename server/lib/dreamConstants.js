// 商人配置
export const merchantConfig = {
  1: {
    name: "初级商人",
    items: [
      "进阶石",
      "精铁",
      "木质宝箱",
      "青铜宝箱",
      "普通鱼竿",
      "咸神门票",
      "咸神火把",
    ],
  },
  2: {
    name: "中级商人",
    items: [
      "梦魇晶石",
      "进阶石",
      "精铁",
      "黄金宝箱",
      "黄金鱼竿",
      "招募令",
      "橙将碎片",
      "紫将碎片",
    ],
  },
  3: {
    name: "高级商人",
    items: [
      "梦魇晶石",
      "铂金宝箱",
      "黄金鱼竿",
      "招募令",
      "红将碎片",
      "橙将碎片",
      "红将碎片",
      "普通鱼竿",
    ],
  },
};

// 金币购买的商品配置 [商人ID][商品索引]
export const goldItemsConfig = {
  1: [5, 6], // 初级商人: 咸神门票, 咸神火把
  2: [6, 7], // 中级商人: 橙将碎片, 紫将碎片
  3: [5, 6, 7], // 高级商人: 橙将碎片, 红将碎片, 普通鱼竿
};

// 检查梦境开放时间（周三/周四/周日/周一）
const weekdayInGame = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "Asia/Shanghai" });

export function isDungeonOpen(now = new Date()) {
  return ["Sun", "Mon", "Wed", "Thu"].includes(weekdayInGame.format(now));
}
