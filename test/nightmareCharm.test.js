import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeTaskCharmSettings, runNightmareCharmPurchase } from '../src/utils/nightmareCharm.js';

test('charm purchase fills only selected layers and confirms the count from the server', async () => {
  const buys = [];
  let count = 1;
  const send = async (command, params) => {
    switch (command) {
      case 'role_getroleinfo': return { role: { serverId: 123 } };
      case 'nightmare_getroleinfo': return { nightMareData: { roleId: 42, love: 100, charmData: { 2: count } } };
      case 'nightmare_getcharm':
        assert.deepEqual(params, { serverId: 123 });
        return { charmLeftNumMap: { 2: 5, 5: 5 } };
      case 'nightmare_buycharm':
        buys.push(params);
        return { num: ++count, love: 90 };
      default: throw new Error(`Unexpected command: ${command}`);
    }
  };
  const charmSettings = normalizeTaskCharmSettings({ charmLayers: [2], charmTargets: { 2: 2, 5: 4 } });
  const result = await runNightmareCharmPurchase(send, { roleId: 42, expectedRoleId: 42, charmSettings });
  assert.equal(result.status, 'success');
  assert.deepEqual(buys, [{ charmId: 2, buyNum: 1 }]);
  assert.equal(result.counts[2], 2);

  buys.length = 0;
  const rerun = await runNightmareCharmPurchase(send, { roleId: 42, expectedRoleId: 42, charmSettings });
  assert.equal(rerun.status, 'info');
  assert.deepEqual(buys, []);
});
