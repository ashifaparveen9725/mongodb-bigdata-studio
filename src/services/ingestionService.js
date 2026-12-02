import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import readline from 'readline';
import { ObjectId } from 'mongodb';
import { parse } from 'csv-parse';
import XLSX from 'xlsx';
import { getDb, getGridFSBucket } from '../config/db.js';
import { normalizeRecord, SchemaTracker } from './processingService.js';
import { analyzeDataset } from './analyticsService.js';

const BATCH_SIZE = Number(process.env.BATCH_SIZE || 2000);

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.log',
  '.md',
  '.xml',
  '.yml',
  '.yaml',
  '.sql',
  '.html',
  '.htm',
  '.css',
  '.js',
  '.ts',
  '.py',
  '.java',
  '.c',
  '.cpp',
  '.env',
  '.ini',
  '.conf',
]);

export function detectFileCategory(filename, mimeType = '') {
  const ext = path.extname(filename || '').toLowerCase();
  if (ext === '.csv' || mimeType === 'text/csv') return 'csv';
  if (ext === '.tsv' || mimeType === 'text/tab-separated-values') return 'tsv';
  if (ext === '.jsonl' || ext === '.ndjson' || mimeType === 'application/x-ndjson') {
    return 'ndjson';
  }
  if (ext === '.json' || mimeType === 'application/json') return 'json';
  if (
    ext === '.xlsx' ||
    ext === '.xls' ||
    mimeType.includes('spreadsheetml') ||
    mimeType.includes('ms-excel')
  ) {
    return 'excel';
  }
  if (TEXT_EXTENSIONS.has(ext) || mimeType.startsWith('text/')) {
    return 'text';
  }
  return 'binary';
}

async function storeInGridFS(filePath, originalName, mimeType, datasetId) {
  const bucket = getGridFSBucket();
  const hash = crypto.createHash('sha256');

  return new Promise((resolve, reject) => {
    const readStream = fs.createReadStream(filePath);
    const uploadStream = bucket.openUploadStream(originalName, {
      metadata: {
        datasetId,
        mimeType,
        uploadedAt: new Date(),
      },
    });

    readStream.on('data', (chunk) => hash.update(chunk));
    readStream.on('error', reject);
    uploadStream.on('error', reject);
    uploadStream.on('finish', () => {
      resolve({
        gridFsFileId: uploadStream.id,
        sha256: hash.digest('hex'),
      });
    });

    readStream.pipe(uploadStream);
  });
}

async function createBatchInserter(datasetId, schemaTracker, onProgress) {
  const db = getDb();
  const recordsCol = db.collection('records');
  let buffer = [];
  let rowIndex = 0;

  async function flush() {
    if (buffer.length === 0) return;
    const batch = buffer;
    buffer = [];
    await recordsCol.insertMany(batch, { ordered: false });
    if (onProgress) {
      await onProgress(rowIndex);
    }
  }

  async function push(rawRecord) {
    rowIndex += 1;
    const doc = normalizeRecord(rawRecord, datasetId, rowIndex);
    schemaTracker.observe(doc.data);
    buffer.push(doc);
    if (buffer.length >= BATCH_SIZE) {
      await flush();
    }
  }

  return {
    push,
    flush,
    getRowCount: () => rowIndex,
  };
}

async function ingestCsvOrTsv(filePath, delimiter, inserter) {
  const parser = fs.createReadStream(filePath).pipe(
    parse({
      columns: true,
      delimiter,
      skip_empty_lines: true,
      trim: true,
      relax_column_count: true,
      bom: true,
    })
  );

  for await (const record of parser) {
    await inserter.push(record);
  }
}

async function ingestNdjson(filePath, inserter) {
  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      await inserter.push(parsed);
    } catch {
      await inserter.push({ rawLine: trimmed, parseError: true });
    }
  }
}

async function ingestJson(filePath, inserter) {
  const raw = await fs.promises.readFile(filePath, 'utf8');
  const parsed = JSON.parse(raw);

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      await inserter.push(item);
    }
  } else if (parsed && typeof parsed === 'object') {
    const arrayKey = Object.keys(parsed).find((k) => Array.isArray(parsed[k]));
    if (arrayKey && Object.keys(parsed).length <= 3) {
      for (const item of parsed[arrayKey]) {
        await inserter.push(item);
      }
    } else {
      await inserter.push(parsed);
    }
  } else {
    await inserter.push({ value: parsed });
  }
}

async function ingestExcel(filePath, inserter) {
  const workbook = XLSX.readFile(filePath, { cellDates: true });
  const multiSheet = workbook.SheetNames.length > 1;

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: null });
    for (const row of rows) {
      if (multiSheet) {
        row._sheet = sheetName;
      }
      await inserter.push(row);
    }
  }
}

async function ingestTextLines(filePath, inserter) {
  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  let lineNumber = 0;
  for await (const line of rl) {
    lineNumber += 1;
    const trimmed = line.trim();
    const words = trimmed ? trimmed.split(/\s+/).length : 0;
    await inserter.push({
      lineNumber,
      text: line,
      charCount: line.length,
      wordCount: words,
      isBlank: trimmed.length === 0,
    });
  }
}

async function ingestBinaryMetadata(filePath, fileInfo, sha256, inserter) {
  const fd = await fs.promises.open(filePath, 'r');
  try {
    const sampleSize = Math.min(fileInfo.size, 65536);
    const buf = Buffer.alloc(sampleSize);
    await fd.read(buf, 0, sampleSize, 0);

    let printable = 0;
    const freq = new Array(256).fill(0);
    for (let i = 0; i < sampleSize; i += 1) {
      const b = buf[i];
      freq[b] += 1;
      if ((b >= 32 && b <= 126) || b === 9 || b === 10 || b === 13) {
        printable += 1;
      }
    }

    let entropy = 0;
    if (sampleSize > 0) {
      for (let i = 0; i < 256; i += 1) {
        if (freq[i] > 0) {
          const p = freq[i] / sampleSize;
          entropy -= p * Math.log2(p);
        }
      }
    }

    await inserter.push({
      filename: fileInfo.originalname,
      extension: path.extname(fileInfo.originalname).toLowerCase() || 'none',
      mimeType: fileInfo.mimetype,
      sizeBytes: fileInfo.size,
      sha256,
      magicHeaderHex: buf.subarray(0, 16).toString('hex'),
      asciiPrintablePct:
        sampleSize > 0 ? Number(((printable / sampleSize) * 100).toFixed(2)) : 0,
      shannonEntropy: Number(entropy.toFixed(4)),
    });
  } finally {
    await fd.close();
  }
}

/**
 * Full end-to-end pipeline: Store raw file in GridFS -> Stream & Process records -> Analyze via MongoDB Aggregation.
 */
export async function processUploadedFile(fileInfo) {
  const db = getDb();
  const datasetsCol = db.collection('datasets');
  const datasetId = new ObjectId();
  const category = detectFileCategory(fileInfo.originalname, fileInfo.mimetype);
  const startedAt = Date.now();

  const initialDoc = {
    _id: datasetId,
    filename: fileInfo.originalname,
    mimeType: fileInfo.mimetype || 'application/octet-stream',
    sizeBytes: fileInfo.size,
    category,
    status: 'storing',
    rowsProcessed: 0,
    uploadedAt: new Date(),
    updatedAt: new Date(),
  };

  await datasetsCol.insertOne(initialDoc);

  // Run ingestion & analysis asynchronously so large uploads return immediately or await if small?
  // We run the pipeline in background and return datasetId so client can poll live progress,
  // OR we can await small files and background large ones. Returning immediately with datasetId
  // and updating status works uniformly for all file sizes!
  setImmediate(async () => {
    try {
      const { gridFsFileId, sha256 } = await storeInGridFS(
        fileInfo.path,
        fileInfo.originalname,
        fileInfo.mimetype,
        datasetId
      );

      await datasetsCol.updateOne(
        { _id: datasetId },
        {
          $set: {
            gridFsFileId,
            sha256,
            status: 'processing',
            updatedAt: new Date(),
          },
        }
      );

      const schemaTracker = new SchemaTracker();
      const inserter = await createBatchInserter(
        datasetId,
        schemaTracker,
        async (rowsSoFar) => {
          await datasetsCol.updateOne(
            { _id: datasetId },
            { $set: { rowsProcessed: rowsSoFar, updatedAt: new Date() } }
          );
        }
      );

      if (category === 'csv') {
        await ingestCsvOrTsv(fileInfo.path, ',', inserter);
      } else if (category === 'tsv') {
        await ingestCsvOrTsv(fileInfo.path, '\t', inserter);
      } else if (category === 'ndjson') {
        await ingestNdjson(fileInfo.path, inserter);
      } else if (category === 'json') {
        await ingestJson(fileInfo.path, inserter);
      } else if (category === 'excel') {
        await ingestExcel(fileInfo.path, inserter);
      } else if (category === 'text') {
        await ingestTextLines(fileInfo.path, inserter);
      } else {
        await ingestBinaryMetadata(fileInfo.path, fileInfo, sha256, inserter);
      }

      await inserter.flush();

      const schema = schemaTracker.summarize();
      const processingMs = Date.now() - startedAt;

      await datasetsCol.updateOne(
        { _id: datasetId },
        {
          $set: {
            status: 'analyzing',
            rowsProcessed: schema.totalRows,
            columnCount: schema.columnCount,
            schema: schema.columns,
            processingMs,
            updatedAt: new Date(),
          },
        }
      );

      const analysis = await analyzeDataset(datasetId);

      const totalMs = Date.now() - startedAt;
      await datasetsCol.updateOne(
        { _id: datasetId },
        {
          $set: {
            status: 'completed',
            totalDurationMs: totalMs,
            summaryMetrics: {
              totalRows: analysis.totalRows,
              numericColumns: analysis.numericStats.length,
              categoricalColumns: analysis.categoricalStats.length,
              dateColumns: analysis.dateStats.length,
            },
            updatedAt: new Date(),
          },
        }
      );
    } catch (err) {
      await datasetsCol.updateOne(
        { _id: datasetId },
        {
          $set: {
            status: 'failed',
            error: err.message,
            updatedAt: new Date(),
          },
        }
      );
    } finally {
      fs.promises.unlink(fileInfo.path).catch(() => {});
    }
  });

  return initialDoc;
}
