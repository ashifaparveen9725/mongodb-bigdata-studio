import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeFieldName,
  normalizeValue,
  detectType,
  normalizeRecord,
  SchemaTracker,
} from '../src/services/processingService.js';
import { detectFileCategory } from '../src/services/ingestionService.js';

test('sanitizeFieldName replaces dots and leading dollar signs', () => {
  assert.equal(sanitizeFieldName('user.email'), 'user_email');
  assert.equal(sanitizeFieldName('$amount'), '_amount');
  assert.equal(sanitizeFieldName('  price  '), 'price');
});

test('normalizeValue infers numbers, booleans, dates, and nulls', () => {
  assert.equal(normalizeValue('42'), 42);
  assert.equal(normalizeValue('1,234.50'), 1234.5);
  assert.equal(normalizeValue('true'), true);
  assert.equal(normalizeValue('FALSE'), false);
  assert.equal(normalizeValue('N/A'), null);
  assert.equal(normalizeValue('  '), null);

  const d = normalizeValue('2026-11-29T10:00:00Z');
  assert.ok(d instanceof Date);
  assert.equal(detectType(d), 'date');
});

test('normalizeRecord and SchemaTracker summarize schema and completeness', () => {
  const tracker = new SchemaTracker();
  const r1 = normalizeRecord({ 'user.name': 'Alice', score: '95.5', active: 'true' }, 'ds1', 1);
  const r2 = normalizeRecord({ 'user.name': 'Bob', score: 'N/A', active: 'false' }, 'ds1', 2);

  tracker.observe(r1.data);
  tracker.observe(r2.data);

  const summary = tracker.summarize();
  assert.equal(summary.totalRows, 2);
  assert.equal(summary.columnCount, 3);

  const scoreCol = summary.columns.find((c) => c.name === 'score');
  assert.equal(scoreCol.dominantType, 'number');
  assert.equal(scoreCol.nonNullCount, 1);
  assert.equal(scoreCol.nullCount, 1);
  assert.equal(scoreCol.completenessPct, 50);
});

test('detectFileCategory classifies structured, text, and binary files', () => {
  assert.equal(detectFileCategory('sales.csv', 'text/csv'), 'csv');
  assert.equal(detectFileCategory('events.tsv', 'text/tab-separated-values'), 'tsv');
  assert.equal(detectFileCategory('stream.jsonl'), 'ndjson');
  assert.equal(detectFileCategory('users.json', 'application/json'), 'json');
  assert.equal(detectFileCategory('report.xlsx'), 'excel');
  assert.equal(detectFileCategory('server.log', 'text/plain'), 'text');
  assert.equal(detectFileCategory('archive.bin', 'application/octet-stream'), 'binary');
});
