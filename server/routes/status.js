import { Router } from 'express';
import { ownsToken } from './accountOwnership.js';

export function statusRoutes(gameManager) {
  const r = Router();

  r.get('/', (req, res) => {
    res.json(gameManager.getAllStatus(req.userId));
  });

  r.param('tokenId', (req, res, next, id) => {
    if (!ownsToken(gameManager.db, req.userId, id)) return res.status(404).json({ error: 'not found' });
    next();
  });

  r.get('/:tokenId', (req, res) => {
    const { tokenId } = req.params;
    const status = gameManager.getConnectionStatus(tokenId, req.userId);
    const gd = gameManager.getGameData(tokenId, req.userId);
    res.json({ tokenId, status, gameData: gd });
  });

  r.get('/:tokenId/roleinfo', (req, res) => {
    const gd = gameManager.getGameData(req.params.tokenId, req.userId);
    if (!gd?.roleInfo) return res.status(404).json({ error: 'no role info' });
    res.json(gd.roleInfo);
  });

  return r;
}
