<template>
  <NModal
    :show="show"
    preset="card"
    title="云端购买设置"
    class="cloud-shop-modal"
    :mask-closable="false"
    :close-on-esc="!saving"
    :closable="!saving"
    @update:show="value => emit('update:show', value)"
  >
    <NSpin :show="loading">
      <NAlert v-if="error" type="error">{{ error }}</NAlert>
      <div v-if="ready" class="cloud-shop-body">
        <template v-if="!active">
          <p class="cloud-shop-help">清单由当前云端用户的定时任务共用，保存后新一轮执行生效。</p>
          <div v-for="(label, key) in cloudShopLabels" :key="key" class="cloud-shop-row">
            <div>
              <strong>{{ label }}</strong>
              <div class="cloud-shop-help">{{ listStatus(key) }}</div>
            </div>
            <NButton size="small" :disabled="saving" @click="active = key">配置</NButton>
          </div>
        </template>
        <template v-else>
          <div class="cloud-shop-row">
            <strong>{{ cloudShopLabels[active] }}</strong>
            <NButton size="small" quaternary :disabled="saving" @click="active = null">返回列表</NButton>
          </div>
          <fieldset class="cloud-shop-fields" :disabled="saving">
            <template v-if="active === 'blackMarketPurchaseList'">
              <p class="cloud-shop-help">用于云端「一键黑市采购」。执行时会把清单同步到游戏。折扣填 1–10，10 表示原价。</p>
              <div v-for="(item, index) in draft[active]" :key="index" class="cloud-shop-item">
                <NSelect
                  :value="item.itemId"
                  :options="marketItemOptions"
                  filterable tag
                  :on-create="createItemOption"
                  aria-label="商品 ID"
                  placeholder="选择商品或输入 ID"
                  @update:value="value => setMarketItem(index, value)"
                />
                <NInputNumber v-model:value="item.discount" :min="1" :max="10" aria-label="折扣" />
                <NButton size="small" @click="draft[active].splice(index, 1)">移除</NButton>
              </div>
              <NButton size="small" :disabled="draft[active]?.length >= 100" @click="addMarketItem">添加商品</NButton>
            </template>
            <NCheckboxGroup v-else :value="draft[active] || []" @update:value="value => draft[active] = value">
              <template v-if="active === 'dreamPurchaseList'">
                <div v-for="group in dreamShopGroups" :key="group.id" class="cloud-shop-group">
                  <strong>{{ group.name }}</strong>
                  <div class="cloud-shop-options">
                    <NCheckbox v-for="item in group.items" :key="item.value" :value="item.value" :label="item.label" />
                  </div>
                </div>
              </template>
              <div v-else class="cloud-shop-options">
                <NCheckbox v-for="item in options[active]" :key="item.value" :value="item.value" :label="item.label" />
              </div>
            </NCheckboxGroup>
            <div class="cloud-shop-choices">
              <NButton v-if="active === 'dreamPurchaseList'" size="small" @click="selectDreamGoldItems">勾选金币商品</NButton>
              <NButton size="small" quaternary @click="draft[active] = []">清空清单</NButton>
            </div>
            <p class="cloud-shop-help">保存空清单后，云端执行会跳过这类购买。</p>
          </fieldset>
        </template>
      </div>
    </NSpin>
    <template #footer>
      <div class="cloud-shop-footer">
        <NButton v-if="ready && !active" :disabled="saving" @click="importLocalLists">从批量日常导入</NButton>
        <NButton v-if="!ready && !loading" @click="loadLists">重新读取</NButton>
        <NButton :disabled="saving" @click="emit('update:show', false)">取消</NButton>
        <NButton type="primary" :loading="saving" :disabled="!ready || !hasChanges" @click="saveLists">保存设置</NButton>
      </div>
    </template>
  </NModal>
</template>

<script setup>
import { NAlert, NButton, NCheckbox, NCheckboxGroup, NInputNumber, NModal, NSelect, NSpin } from "naive-ui";
import { computed, ref, watch } from "vue";
import { settingsApi } from "@/api/serverApi";
import { blackMarketItemCatalog, createBlackMarketPurchaseEntry } from "@/utils/batch/blackMarketConfig.js";
import { cloudShopLabels, dreamShopGroups, normalizeCloudShopList } from "@/utils/batch/cloudShopSettings.js";
import { blackMarketGoodsOptions, warguessStoreGoodsOptions } from "@/utils/batch/constants.js";
import { goldItemsConfig } from "@/utils/dreamConstants.js";

const props = defineProps({ show: Boolean });
const emit = defineEmits(["update:show", "saved"]);
const active = ref(null);
const loading = ref(false);
const saving = ref(false);
const ready = ref(false);
const error = ref("");
const savedLists = ref({});
const draft = ref({});
let loadId = 0;

const options = {
  activityShopPurchaseList: blackMarketGoodsOptions.map(item => ({
    value: item.value, label: `${item.label}（${item.price ? `${item.price} 金砖` : "免费"}）`,
  })),
  warguessStorePurchaseList: warguessStoreGoodsOptions.map(item => ({ value: item.id, label: item.name })),
};
const marketItemOptions = computed(() => {
  const known = blackMarketItemCatalog.map(item => ({ value: item.itemId, label: `${item.label}（${item.itemId}）` }));
  const custom = new Set((draft.value.blackMarketPurchaseList || []).map(item => item.itemId));
  for (const id of custom) if (id && !known.some(item => item.value === id)) known.push(createItemOption(id));
  return known;
});
const changedKeys = computed(() => Object.keys(cloudShopLabels).filter(key =>
  JSON.stringify(draft.value[key]) !== JSON.stringify(savedLists.value[key])));
const hasChanges = computed(() => changedKeys.value.length > 0);

function createItemOption(input) {
  const value = Number(input);
  return { label: String(input), value, disabled: !Number.isSafeInteger(value) || value < 1 };
}

function setMarketItem(index, itemId) {
  draft.value.blackMarketPurchaseList[index] = createBlackMarketPurchaseEntry(itemId);
}

function addMarketItem() {
  draft.value.blackMarketPurchaseList = [
    ...(draft.value.blackMarketPurchaseList || []), createBlackMarketPurchaseEntry(),
  ];
}

function listStatus(key) {
  const count = draft.value[key]?.length;
  const changed = changedKeys.value.includes(key) ? " · 待保存" : "";
  if (count === undefined) return key === "blackMarketPurchaseList" ? "使用游戏内清单" : "未配置";
  return (count ? `已选 ${count} 项` : "空清单") + changed;
}

function selectDreamGoldItems() {
  const goldItems = Object.entries(goldItemsConfig).flatMap(([id, items]) => items.map(index => `${id}-${index}`));
  draft.value.dreamPurchaseList = [...new Set([...(draft.value.dreamPurchaseList || []), ...goldItems])];
}

async function loadLists() {
  const requestId = ++loadId;
  loading.value = true;
  ready.value = false;
  error.value = "";
  active.value = null;
  try {
    const lists = await settingsApi.getCloudShopLists();
    if (!props.show || requestId !== loadId) return;
    const snapshot = structuredClone(lists || {});
    savedLists.value = snapshot;
    draft.value = structuredClone(snapshot);
    ready.value = true;
  } catch (err) {
    if (requestId === loadId) error.value = err.response?.data?.error || "读取云端购买设置失败";
  } finally {
    if (requestId === loadId) loading.value = false;
  }
}

function importLocalLists() {
  try {
    const local = JSON.parse(localStorage.getItem("batchSettings") || "{}");
    const activity = localStorage.getItem("activityShopPurchaseList");
    if (activity !== null) local.activityShopPurchaseList = JSON.parse(activity);
    const lists = {};
    for (const key of Object.keys(cloudShopLabels)) {
      if (Object.hasOwn(local, key)) lists[key] = normalizeCloudShopList(key, local[key]);
    }
    if (!Object.keys(lists).length) throw new Error("当前浏览器没有已保存的购买清单");
    draft.value = { ...draft.value, ...lists };
    error.value = "";
  } catch (err) {
    error.value = err.message || "读取本地购买清单失败";
  }
}

async function saveLists() {
  error.value = "";
  saving.value = true;
  try {
    const changes = Object.fromEntries(changedKeys.value.map(key => [key, normalizeCloudShopList(key, draft.value[key])]));
    await settingsApi.saveCloudShopLists(changes);
    emit("saved");
    emit("update:show", false);
  } catch (err) {
    error.value = err.response?.data?.error || err.message || "保存云端购买设置失败";
  } finally {
    saving.value = false;
  }
}

watch(() => props.show, show => { if (show) loadLists(); });
</script>

<style scoped>
.cloud-shop-modal { width: min(620px, calc(100vw - 24px)); }
.cloud-shop-body { display: grid; gap: 4px; }
.cloud-shop-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--n-border-color); }
.cloud-shop-help { margin: 4px 0; font-size: 13px; opacity: 0.75; }
.cloud-shop-fields { min-width: 0; max-height: 52vh; padding: 8px 0; border: 0; margin: 0; overflow-y: auto; }
.cloud-shop-group { padding: 8px 0; }
.cloud-shop-options { display: flex; flex-wrap: wrap; gap: 8px 14px; margin: 6px 0; }
.cloud-shop-item { display: grid; grid-template-columns: minmax(0, 1fr) minmax(76px, 100px) auto; align-items: center; gap: 8px; margin: 8px 0; }
.cloud-shop-choices, .cloud-shop-footer { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 8px; }
</style>
