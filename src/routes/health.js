import { Router } from 'express';
import { connectToMongo, getConnectionStatus } from '../config/db.js';

const router = Router();

router.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'MongoDB Big Data Studio',
    mongodb: getConnectionStatus(),
  });
});

router.post('/connect', async (req, res) => {
  const { uri, dbName } = req.body || {};
  if (!uri || typeof uri !== 'string') {
    return res.status(400).json({ error: 'A valid MongoDB Atlas URI is required.' });
  }
  const status = await connectToMongo(uri.trim(), dbName?.trim());
  if (!status.connected) {
    return res.status(400).json({ error: status.error, mongodb: status });
  }
  return res.json({ ok: true, mongodb: status });
});

export default router;
