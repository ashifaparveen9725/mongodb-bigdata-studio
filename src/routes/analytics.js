import { Router } from 'express';
import { ObjectId } from 'mongodb';
import { getDb } from '../config/db.js';
import { analyzeDataset, runCustomAggregation } from '../services/analyticsService.js';

const router = Router();

// Get stored analytics for a dataset (or compute on demand)
router.get('/:id', async (req, res, next) => {
  try {
    const db = getDb();
    const datasetId = new ObjectId(req.params.id);
    let analysis = await db.collection('analytics_results').findOne({ datasetId });

    if (!analysis) {
      analysis = await analyzeDataset(datasetId);
    }

    res.json({ analysis });
  } catch (err) {
    next(err);
  }
});

// Re-run MongoDB Aggregation analysis
router.post('/:id/run', async (req, res, next) => {
  try {
    const analysis = await analyzeDataset(req.params.id);
    res.json({ analysis });
  } catch (err) {
    next(err);
  }
});

// Run custom interactive MongoDB aggregation query
router.post('/:id/query', async (req, res, next) => {
  try {
    const result = await runCustomAggregation(req.params.id, req.body || {});
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Export analysis report as JSON
router.get('/:id/export', async (req, res, next) => {
  try {
    const db = getDb();
    const datasetId = new ObjectId(req.params.id);
    const analysis = await db.collection('analytics_results').findOne({ datasetId });
    if (!analysis) {
      return res.status(404).json({ error: 'Analysis not found' });
    }
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="analysis-${req.params.id}.json"`
    );
    res.json(analysis);
  } catch (err) {
    next(err);
  }
});

export default router;
