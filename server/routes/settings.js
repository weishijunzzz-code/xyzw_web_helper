import { Router } from 'express';
import { normalizeCloudShopList, readCloudShopSettings } from '../../src/utils/batch/cloudShopSettings.js';

const isRunHistoryKey = key => typeof key === 'string' && (key.startsWith('cloud-run:') || key.startsWith('cloud-runs:'));

export function settingsRoutes(db) {
  const r = Router();

  r.get('/cloud-batch', (req, res) => {
    res.json({ value: readCloudShopSettings(db.getKV('batchSettings', req.userId)) });
  });

  r.put('/cloud-batch', (req, res) => {
    const value = req.body?.value;
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) {
      return res.status(400).json({ error: '请选择要保存的购买清单' });
    }
    let lists;
    try {
      lists = Object.fromEntries(Object.entries(value).map(([key, list]) => [
        key, normalizeCloudShopList(key, list),
      ]));
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    const current = db.getKV('batchSettings', req.userId);
    const settings = current && typeof current === 'object' && !Array.isArray(current) ? { ...current, ...lists } : lists;
    db.setKV('batchSettings', settings, req.userId);
    res.json({ value: readCloudShopSettings(settings) });
  });

  r.get('/:key', (req, res) => {
    if (isRunHistoryKey(req.params.key)) return res.status(404).json({ error: 'not found' });
    const val = db.getKV(req.params.key, req.userId);
    res.json({ key: req.params.key, value: val !== undefined ? val : null });
  });

  r.put('/:key', (req, res) => {
    if (isRunHistoryKey(req.params.key)) return res.status(404).json({ error: 'not found' });
    if (req.body.ifAbsent === true) {
      const created = db.setKV(req.params.key, req.body.value, req.userId, { ifAbsent: true });
      return res.json({ ok: true, created });
    }
    db.setKV(req.params.key, req.body.value, req.userId);
    res.json({ ok: true });
  });

  r.delete('/:key', (req, res) => {
    if (isRunHistoryKey(req.params.key)) return res.status(404).json({ error: 'not found' });
    db.deleteKV(req.params.key, req.userId);
    res.json({ ok: true });
  });

  r.post('/batch', (req, res) => {
    const { keys } = req.body;
    if (!Array.isArray(keys)) return res.status(400).json({ error: 'keys array required' });
    if (keys.some(isRunHistoryKey)) return res.status(404).json({ error: 'not found' });
    const result = {};
    for (const key of keys) {
      const val = db.getKV(key, req.userId);
      result[key] = val !== undefined ? val : null;
    }
    res.json(result);
  });

  r.put('/batch/save', (req, res) => {
    const { items } = req.body;
    if (!items || typeof items !== 'object') return res.status(400).json({ error: 'items object required' });
    if (Object.keys(items).some(isRunHistoryKey)) return res.status(404).json({ error: 'not found' });
    for (const [key, value] of Object.entries(items)) {
      db.setKV(key, value, req.userId);
    }
    res.json({ ok: true });
  });

  return r;
}
