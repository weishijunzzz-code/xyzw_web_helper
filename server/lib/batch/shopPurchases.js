export async function runShopPurchases({ stopped, log }, items, purchase, delay, action = '购买') {
  const steps = [];
  for (const [index, item] of items.entries()) {
    if (stopped()) break;
    let result;
    try {
      result = await purchase(item);
    } catch (error) {
      result = { status: 'error', reason: error.message };
    }
    steps.push({ name: item.name, ...result });
    log(`${item.name} · ${result.reason}`, result.status === 'error' ? 'error' : 'info');
    if (delay > 0 && index < items.length - 1) await new Promise(resolve => setTimeout(resolve, delay));
  }
  const success = steps.filter(step => step.status === 'ok').length;
  const failures = steps.filter(step => step.status === 'error' || step.status === 'unverified');
  if (failures.length) {
    const status = success ? 'partial' : failures.some(step => step.status === 'unverified') ? 'unverified' : 'error';
    return { status, reason: failures.map(step => `${step.name}：${step.reason}`).join('；'), steps };
  }
  if (stopped()) return { status: success ? 'partial' : 'skip', reason: '已停止', steps };
  if (success) return { status: 'ok', reason: `成功${action} ${success} 项`, steps };
  return { status: 'skip', reason: steps[0]?.reason || `本轮没有可${action}的项目`, steps };
}
