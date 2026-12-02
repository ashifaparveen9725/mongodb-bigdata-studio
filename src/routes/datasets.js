import fs from 'fs';
import path from 'path';
import { Router } from 'express';
import multer from 'multer';
import { ObjectId } from 'mongodb';
import { getDb, getGridFSBucket } from '../config/db.js';
import { processUploadedFile } from '../services/ingestionService.js';

const UPLOAD_DIR = path.resolve(process.cwd(), 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const maxUploadMb = Number(process.env.MAX_UPLOAD_MB || 500);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const safeName = `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    cb(null, safeName);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: maxUploadMb * 1024 * 1024 },
});

const router = Router();

// Upload any file (single or multiple) -> Store in GridFS + Stream Process + Analyze
router.post('/upload', upload.array('files', 10), async (req, res, next) => {
  try {
    const files = req.files || [];
    if (files.length === 0) {
      return res.status(400).json({ error: 'No files uploaded.' });
    }

    const datasets = [];
    for (const file of files) {
      const ds = await processUploadedFile(file);
      datasets.push(ds);
    }

    res.status(202).json({
      message: `${datasets.length} file(s) accepted for storage, processing, and analysis.`,
      datasets,
    });
  } catch (err) {
    for (const file of req.files || []) {
      fs.promises.unlink(file.path).catch(() => {});
    }
    next(err);
  }
});

// List all datasets
router.get('/', async (req, res, next) => {
  try {
    const db = getDb();
    const datasets = await db
      .collection('datasets')
      .find({})
      .sort({ uploadedAt: -1 })
      .limit(100)
      .toArray();
    res.json({ datasets });
  } catch (err) {
    next(err);
  }
});

// Get single dataset metadata & status
router.get('/:id', async (req, res, next) => {
  try {
    const db = getDb();
    const datasetId = new ObjectId(req.params.id);
    const dataset = await db.collection('datasets').findOne({ _id: datasetId });
    if (!dataset) {
      return res.status(404).json({ error: 'Dataset not found' });
    }
    res.json({ dataset });
  } catch (err) {
    next(err);
  }
});

// Paginated records preview + search
router.get('/:id/records', async (req, res, next) => {
  try {
    const db = getDb();
    const datasetId = new ObjectId(req.params.id);
    const page = Math.max(Number(req.query.page || 1), 1);
    const limit = Math.min(Math.max(Number(req.query.limit || 25), 1), 200);
    const skip = (page - 1) * limit;

    const filter = { datasetId };
    const [records, total] = await Promise.all([
      db
        .collection('records')
        .find(filter)
        .sort({ _rowIndex: 1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      db.collection('records').countDocuments(filter),
    ]);

    res.json({
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      records,
    });
  } catch (err) {
    next(err);
  }
});

// Download original raw file from MongoDB GridFS
router.get('/:id/download', async (req, res, next) => {
  try {
    const db = getDb();
    const bucket = getGridFSBucket();
    const datasetId = new ObjectId(req.params.id);
    const dataset = await db.collection('datasets').findOne({ _id: datasetId });

    if (!dataset || !dataset.gridFsFileId) {
      return res.status(404).json({ error: 'Stored GridFS file not found' });
    }

    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(dataset.filename)}"`
    );
    res.setHeader('Content-Type', dataset.mimeType || 'application/octet-stream');

    const downloadStream = bucket.openDownloadStream(dataset.gridFsFileId);
    downloadStream.on('error', next);
    downloadStream.pipe(res);
  } catch (err) {
    next(err);
  }
});

// Delete dataset, its records, analytics, and GridFS raw file
router.delete('/:id', async (req, res, next) => {
  try {
    const db = getDb();
    const bucket = getGridFSBucket();
    const datasetId = new ObjectId(req.params.id);

    const dataset = await db.collection('datasets').findOne({ _id: datasetId });
    if (!dataset) {
      return res.status(404).json({ error: 'Dataset not found' });
    }

    if (dataset.gridFsFileId) {
      try {
        await bucket.delete(dataset.gridFsFileId);
      } catch {
        // ignore if already removed
      }
    }

    await Promise.all([
      db.collection('records').deleteMany({ datasetId }),
      db.collection('analytics_results').deleteMany({ datasetId }),
      db.collection('datasets').deleteOne({ _id: datasetId }),
    ]);

    res.json({ ok: true, deletedId: req.params.id });
  } catch (err) {
    next(err);
  }
});

export default router;
