import { Router } from 'express';
import { ownsToken } from './accountOwnership.js';

const BIN_MAX_BYTES = 10 * 1024 * 1024;
const isIdConflict = error => error?.code === 'SQLITE_CONSTRAINT_PRIMARYKEY';

export function tokenRoutes(db, gameManager) {
  const r = Router();

  r.get('/', (req, res) => {
    res.json(db.getAllTokens(req.userId));
  });

  r.post('/', (req, res) => {
    const { id: clientId, name, token, wsUrl, server, remark, importMethod, sourceUrl, avatar } = req.body;
    if (!name || !token) return res.status(400).json({ error: 'name and token required' });
    const id = clientId || `token_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const tokenData = {
      id, name, token, wsUrl: wsUrl || null, server: server || '',
      remark: remark || '', importMethod: importMethod || 'manual',
      sourceUrl: sourceUrl || null, avatar: avatar || '',
      upgradedToPermanent: false, upgradedAt: null,
      createdAt: new Date().toISOString(), updatedAt: null,
      lastUsed: new Date().toISOString(),
    };
    try {
      db.addToken(tokenData, req.userId);
    } catch (error) {
      if (isIdConflict(error)) return res.status(409).json({ error: '账号 ID 不可用' });
      throw error;
    }
    res.json(tokenData);
  });

  r.post('/import', (req, res) => {
    const { tokens } = req.body;
    if (!Array.isArray(tokens)) return res.status(400).json({ error: 'tokens array required' });
    let created = 0;
    let updated = 0;
    const results = [];
    for (const t of tokens) {
      if (typeof t?.token !== 'string' || !t.token || (t.id != null && typeof t.id !== 'string')) {
        results.push({ id: typeof t?.id === 'string' ? t.id : null, status: 'error', error: '账号 ID 或凭证无效' });
        continue;
      }
      const id = t.id || `token_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
      const now = new Date().toISOString();
      try {
        const current = db.getToken(id, req.userId);
        const name = t.name ?? current?.name;
        if (typeof name !== 'string' || !name) {
          results.push({ id, status: 'error', error: '缺少账号名称' });
          continue;
        }
        const data = { ...t, id, name, lastUsed: now };
        if (current) {
          if (!db.updateToken(id, data, req.userId)) {
            results.push({ id, status: 'error', error: '账号 ID 不可用' });
            continue;
          }
          updated++;
          results.push({ id, status: 'updated' });
        } else {
          db.addToken({ ...data, createdAt: t.createdAt || now }, req.userId);
          created++;
          results.push({ id, status: 'created' });
        }
      } catch (error) {
        results.push({ id, status: 'error', error: isIdConflict(error) ? '账号 ID 不可用' : '账号保存失败' });
      }
    }
    const imported = created + updated;
    res.json({ imported, created, updated, failed: results.length - imported, results });
  });

  r.get('/export/all', (req, res) => {
    res.json({ tokens: db.getAllTokens(req.userId), exportedAt: new Date().toISOString(), version: "2.0" });
  });

  r.get('/groups/all', (req, res) => {
    res.json(db.getAllGroups(req.userId));
  });

  r.post('/groups', (req, res) => {
    const { name, color } = req.body;
    const group = {
      id: "group_" + Date.now() + Math.random().toString(36).slice(2),
      name, color: color || '#1677ff', tokenIds: [],
      createdAt: new Date().toISOString(), updatedAt: null,
    };
    db.addGroup(group, req.userId);
    res.json(group);
  });

  r.put('/groups/:gid', (req, res) => {
    db.updateGroup(req.params.gid, req.body, req.userId);
    res.json({ ok: true });
  });

  r.delete('/groups/:gid', (req, res) => {
    db.removeGroup(req.params.gid, req.userId);
    res.json({ ok: true });
  });

  r.param('id', (req, res, next, id) => {
    if (!ownsToken(db, req.userId, id)) return res.status(404).json({ error: 'not found' });
    next();
  });

  r.get('/:id', (req, res) => {
    const token = db.getToken(req.params.id, req.userId);
    if (!token) return res.status(404).json({ error: 'not found' });
    res.json(token);
  });

  r.put('/:id', (req, res) => {
    const ok = db.updateToken(req.params.id, req.body, req.userId);
    if (!ok) return res.status(404).json({ error: 'not found' });
    res.json(db.getToken(req.params.id, req.userId));
  });

  r.delete('/:id', (req, res) => {
    gameManager.disconnect(req.params.id, req.userId);
    db.removeToken(req.params.id, req.userId);
    res.json({ ok: true });
  });

  r.post('/:id/connect', async (req, res) => {
    try {
      await gameManager.connect(req.params.id, req.userId);
      res.json({ status: 'connecting' });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  r.post('/:id/disconnect', (req, res) => {
    gameManager.disconnect(req.params.id, req.userId);
    res.json({ status: 'disconnected' });
  });

  r.post('/:id/send', async (req, res) => {
    try {
      const { cmd, params, timeout } = req.body;
      if (!cmd) return res.status(400).json({ error: 'cmd required' });
      const result = await gameManager.sendMessageWithPromise(req.params.id, cmd, params || {}, timeout || 5000, { userId: req.userId });
      res.json({ result });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  r.post('/:id/bin', (req, res, next) => {
    const oversized = () => res.status(413).json({ error: 'BIN 文件不能超过 10 MB' });
    if (Number(req.headers['content-length']) > BIN_MAX_BYTES) {
      req.resume();
      return oversized();
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > BIN_MAX_BYTES) {
        settled = true;
        chunks.length = 0;
        oversized();
        return;
      }
      chunks.push(chunk);
    });
    req.once('error', () => {
      if (settled) return;
      settled = true;
      res.status(400).json({ error: 'BIN 文件读取失败' });
    });
    req.once('end', () => {
      if (settled) return;
      settled = true;
      if (!size) return res.status(400).json({ error: 'BIN 文件为空' });
      try {
        // The account may have been deleted or transferred while the upload was in flight.
        if (!ownsToken(db, req.userId, req.params.id)) return res.status(404).json({ error: 'not found' });
        db.storeBinData(req.params.id, Buffer.concat(chunks, size), req.userId);
        res.json({ ok: true, size });
      } catch (error) {
        next(error);
      }
    });
  });

  r.get('/:id/bin', (req, res) => {
    const data = db.getBinData(req.params.id, req.userId);
    if (!data) return res.status(404).json({ error: 'not found' });
    res.set('Content-Type', 'application/octet-stream');
    res.send(data);
  });

  return r;
}
