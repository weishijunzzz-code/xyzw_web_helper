export const MAX_CLOUD_ACCOUNT_CONCURRENCY = 3;

export function getCloudAccountConcurrency(value) {
  const count = Number(value);
  return Number.isFinite(count) && count >= 1
    ? Math.min(Math.floor(count), MAX_CLOUD_ACCOUNT_CONCURRENCY)
    : MAX_CLOUD_ACCOUNT_CONCURRENCY;
}
