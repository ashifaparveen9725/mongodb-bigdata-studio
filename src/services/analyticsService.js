import { ObjectId } from 'mongodb';
import { getDb } from '../config/db.js';

function toObjectId(id) {
  return id instanceof ObjectId ? id : new ObjectId(String(id));
}

async function computeNumericStats(recordsCol, datasetId, colName) {
  const fieldPath = `$data.${colName}`;
  const statsPipeline = [
    { $match: { datasetId, [`data.${colName}`]: { $type: 'number' } } },
    {
      $group: {
        _id: null,
        count: { $sum: 1 },
        min: { $min: fieldPath },
        max: { $max: fieldPath },
        sum: { $sum: fieldPath },
        avg: { $avg: fieldPath },
        stdDev: { $stdDevPop: fieldPath },
      },
    },
  ];

  const [stats] = await recordsCol.aggregate(statsPipeline).toArray();
  if (!stats) {
    return null;
  }

  let histogram = [];
  if (stats.count >= 2 && stats.min !== stats.max) {
    const bucketPipeline = [
      { $match: { datasetId, [`data.${colName}`]: { $type: 'number' } } },
      {
        $bucketAuto: {
          groupBy: fieldPath,
          buckets: Math.min(10, stats.count),
        },
      },
    ];
    const buckets = await recordsCol.aggregate(bucketPipeline).toArray();
    histogram = buckets.map((b) => ({
      min: Number(b._id.min.toFixed(4)),
      max: Number(b._id.max.toFixed(4)),
      count: b.count,
    }));
  }

  let outlierCount = 0;
  if (stats.stdDev && stats.stdDev > 0) {
    const low = stats.avg - 3 * stats.stdDev;
    const high = stats.avg + 3 * stats.stdDev;
    outlierCount = await recordsCol.countDocuments({
      datasetId,
      [`data.${colName}`]: { $type: 'number', $not: { $gte: low, $lte: high } },
    });
  }

  return {
    column: colName,
    count: stats.count,
    min: Number(stats.min.toFixed(4)),
    max: Number(stats.max.toFixed(4)),
    sum: Number(stats.sum.toFixed(4)),
    avg: Number(stats.avg.toFixed(4)),
    stdDev: stats.stdDev !== null ? Number(stats.stdDev.toFixed(4)) : 0,
    outlierCount,
    histogram,
  };
}

async function computeCategoricalStats(recordsCol, datasetId, colName) {
  const fieldPath = `$data.${colName}`;
  const pipeline = [
    { $match: { datasetId, [`data.${colName}`]: { $ne: null } } },
    {
      $facet: {
        topValues: [
          { $sortByCount: fieldPath },
          { $limit: 10 },
          { $project: { _id: 0, value: '$_id', count: 1 } },
        ],
        distinct: [{ $group: { _id: fieldPath } }, { $count: 'total' }],
      },
    },
  ];

  const [res] = await recordsCol.aggregate(pipeline).toArray();
  const distinctCount = res?.distinct?.[0]?.total || 0;
  const topValues = (res?.topValues || []).map((item) => ({
    value: String(item.value),
    count: item.count,
  }));

  return {
    column: colName,
    distinctCount,
    topValues,
  };
}

async function computeDateStats(recordsCol, datasetId, colName) {
  const fieldPath = `$data.${colName}`;
  const pipeline = [
    { $match: { datasetId, [`data.${colName}`]: { $type: 'date' } } },
    {
      $group: {
        _id: null,
        count: { $sum: 1 },
        earliest: { $min: fieldPath },
        latest: { $max: fieldPath },
      },
    },
  ];

  const [stats] = await recordsCol.aggregate(pipeline).toArray();
  if (!stats) return null;

  let timeline = [];
  if (stats.count >= 2 && stats.earliest.getTime() !== stats.latest.getTime()) {
    const bucketPipeline = [
      { $match: { datasetId, [`data.${colName}`]: { $type: 'date' } } },
      {
        $bucketAuto: {
          groupBy: fieldPath,
          buckets: Math.min(12, stats.count),
        },
      },
    ];
    const buckets = await recordsCol.aggregate(bucketPipeline).toArray();
    timeline = buckets.map((b) => ({
      start: b._id.min,
      end: b._id.max,
      count: b.count,
    }));
  }

  return {
    column: colName,
    count: stats.count,
    earliest: stats.earliest,
    latest: stats.latest,
    timeline,
  };
}

/**
 * Run full MongoDB Aggregation-based analytics on a dataset and persist results.
 */
export async function analyzeDataset(rawDatasetId) {
  const db = getDb();
  const datasetId = toObjectId(rawDatasetId);
  const datasetsCol = db.collection('datasets');
  const recordsCol = db.collection('records');
  const analyticsCol = db.collection('analytics_results');

  const dataset = await datasetsCol.findOne({ _id: datasetId });
  if (!dataset) {
    const err = new Error('Dataset not found');
    err.statusCode = 404;
    throw err;
  }

  const columns = dataset.schema || [];
  const totalRows = dataset.rowsProcessed || (await recordsCol.countDocuments({ datasetId }));

  const numericCols = columns
    .filter((c) => c.dominantType === 'number')
    .slice(0, 20);
  const categoricalCols = columns
    .filter((c) => c.dominantType === 'string' || c.dominantType === 'boolean')
    .slice(0, 15);
  const dateCols = columns
    .filter((c) => c.dominantType === 'date')
    .slice(0, 5);

  const [numericStatsRaw, categoricalStats, dateStatsRaw] = await Promise.all([
    Promise.all(numericCols.map((c) => computeNumericStats(recordsCol, datasetId, c.name))),
    Promise.all(
      categoricalCols.map((c) => computeCategoricalStats(recordsCol, datasetId, c.name))
    ),
    Promise.all(dateCols.map((c) => computeDateStats(recordsCol, datasetId, c.name))),
  ]);

  const numericStats = numericStatsRaw.filter(Boolean);
  const dateStats = dateStatsRaw.filter(Boolean);

  const avgCompleteness =
    columns.length > 0
      ? Number(
          (
            columns.reduce((acc, c) => acc + (c.completenessPct || 0), 0) / columns.length
          ).toFixed(2)
        )
      : 100;

  const analysisDoc = {
    datasetId,
    filename: dataset.filename,
    category: dataset.category,
    totalRows,
    columnCount: columns.length,
    quality: {
      avgCompletenessPct: avgCompleteness,
      columnsWithMissing: columns.filter((c) => c.nullCount > 0).length,
    },
    numericStats,
    categoricalStats,
    dateStats,
    analyzedAt: new Date(),
  };

  await analyticsCol.updateOne(
    { datasetId },
    { $set: analysisDoc },
    { upsert: true }
  );

  return analysisDoc;
}

/**
 * Execute an interactive custom MongoDB Aggregation Pipeline on a dataset.
 */
export async function runCustomAggregation(
  rawDatasetId,
  { groupBy, metricField, metricOp = 'count', filterField, filterValue, limit = 25 }
) {
  const db = getDb();
  const datasetId = toObjectId(rawDatasetId);
  const recordsCol = db.collection('records');

  const matchStage = { datasetId };
  if (filterField && filterValue !== undefined && filterValue !== '') {
    const numVal = Number(filterValue);
    matchStage[`data.${filterField}`] =
      !Number.isNaN(numVal) && String(filterValue).trim() !== ''
        ? { $in: [filterValue, numVal] }
        : filterValue;
  }

  const pipeline = [{ $match: matchStage }];

  const groupKey = groupBy ? `$data.${groupBy}` : null;
  let metricAccumulator = { $sum: 1 };

  if (metricField && metricOp !== 'count') {
    const fieldExpr = `$data.${metricField}`;
    if (metricOp === 'sum') metricAccumulator = { $sum: fieldExpr };
    else if (metricOp === 'avg') metricAccumulator = { $avg: fieldExpr };
    else if (metricOp === 'min') metricAccumulator = { $min: fieldExpr };
    else if (metricOp === 'max') metricAccumulator = { $max: fieldExpr };
  }

  pipeline.push({
    $group: {
      _id: groupKey,
      value: metricAccumulator,
      recordCount: { $sum: 1 },
    },
  });

  pipeline.push({ $sort: { value: -1 } });
  pipeline.push({ $limit: Math.min(Math.max(Number(limit) || 25, 1), 200) });

  const results = await recordsCol.aggregate(pipeline).toArray();

  return {
    pipeline,
    results: results.map((r) => ({
      group: r._id === null ? '(All / Null)' : String(r._id),
      value: typeof r.value === 'number' ? Number(r.value.toFixed(4)) : r.value,
      recordCount: r.recordCount,
    })),
  };
}
