import { merchantConfig } from "../dreamConstants.js";
import { normalizeBlackMarketPurchaseList } from "./blackMarketConfig.js";
import { blackMarketGoodsOptions, warguessStoreGoodsOptions } from "./constants.js";

export const dreamShopGroups = Object.entries(merchantConfig).map(([id, merchant]) => ({
  id,
  name: merchant.name,
  items: merchant.items.map((label, index) => ({ label, value: `${id}-${index}` })),
}));

export const cloudShopLabels = {
  dreamPurchaseList: "梦境商品购买配置",
  activityShopPurchaseList: "江湖黑市购买配置",
  warguessStorePurchaseList: "助威商店购买配置",
  blackMarketPurchaseList: "黑市采购清单配置",
};

const supportedValues = {
  dreamPurchaseList: new Set(dreamShopGroups.flatMap(group => group.items.map(item => item.value))),
  activityShopPurchaseList: new Set(blackMarketGoodsOptions.map(item => item.value)),
  warguessStorePurchaseList: new Set(warguessStoreGoodsOptions.map(item => item.id)),
};

export function normalizeCloudShopList(key, list) {
  if (!Object.hasOwn(cloudShopLabels, key) || !Array.isArray(list) || list.length > 100) {
    throw new Error("购买清单格式不正确");
  }
  if (key === "blackMarketPurchaseList") {
    if (list.some(item => !Number.isSafeInteger(item?.itemId) || item.itemId < 1 ||
      !Number.isInteger(item.discount) || item.discount < 1 || item.discount > 10 ||
      (item.note != null && (typeof item.note !== "string" || item.note.length > 100)))) {
      throw new Error("黑市采购清单需要有效的商品 ID 和 1–10 折");
    }
    return normalizeBlackMarketPurchaseList(list);
  }
  if (list.some(value => !supportedValues[key].has(value))) {
    throw new Error(`${cloudShopLabels[key]}包含无效商品`);
  }
  return [...new Set(list)];
}

export function readCloudShopSettings(settings) {
  const lists = {};
  for (const key of Object.keys(cloudShopLabels)) {
    if (!Object.hasOwn(settings ?? {}, key)) continue;
    try {
      lists[key] = normalizeCloudShopList(key, settings[key]);
    } catch {
      // An explicitly saved but invalid list must never fall back to a purchase.
      lists[key] = [];
    }
  }
  return lists;
}
