import { Router } from 'express';

export function forceOnlineRoutes(forceOnlineService) {
  const r = Router();

  // 获取开启强制在线的账号列表
  r.get('/enabled', (req, res) => {
    res.json({ tokenIds: forceOnlineService.getEnabledTokens(req.userId) });
  });

  // 批量设置开启强制在线的账号列表
  r.post('/enabled', (req, res) => {
    const { tokenIds } = req.body;
    try {
      const list = forceOnlineService.setEnabledTokens(req.userId, tokenIds);
      for (const id of list) forceOnlineService.ensureOnline(id, req.userId).catch(() => {});
      res.json({ ok: true, tokenIds: list });
    } catch (e) {
      if (e.status) return res.status(e.status).json({ error: e.message });
      throw e;
    }
  });

  // 开/关单个账号
  r.post('/set', async (req, res) => {
    const { tokenId, enabled, tokenName } = req.body;
    if (!tokenId) return res.status(400).json({ error: 'tokenId required' });
    try {
      const result = await forceOnlineService.setOne(tokenId, req.userId, !!enabled, tokenName);
      res.json(result);
    } catch (e) {
      if (e.status) return res.status(e.status).json({ error: e.message });
      res.status(500).json({ ok: false, msg: e.message });
    }
  });

  // 全部状态
  r.get('/status', (req, res) => {
    res.json(forceOnlineService.getAllStatus(req.userId));
  });

  return r;
}
