const NULL_TOKENS = new Set(['', 'null', 'NULL', 'N/A', 'NA', 'n/a', 'undefined', 'NaN']);

const ISO_DATE_REGEX =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const NUMBER_REGEX = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const COMMA_NUMBER_REGEX = /^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;

/**
 * Sanitize a MongoDB field key so it never contains '.' or starts with '$'.
 */
export function sanitizeFieldName(key) {
  const str = String(key ?? 'field').trim() || 'field';
  return str.replace(/\./g, '_').replace(/^\$+/, '_');
}

/**
 * Infer and normalize a scalar value for consistent MongoDB storage & aggregation.
 */
export function normalizeValue(value) {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === 'boolean') {
    return value;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => normalizeValue(item));
  }

  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[sanitizeFieldName(k)] = normalizeValue(v);
    }
    return out;
  }

  const trimmed = String(value).trim();
  if (NULL_TOKENS.has(trimmed)) {
    return null;
  }

  const lower = trimmed.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;

  if (NUMBER_REGEX.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isSafeInteger(num) || (!Number.isInteger(num) && Number.isFinite(num))) {
      return num;
    }
  }

  if (COMMA_NUMBER_REGEX.test(trimmed)) {
    const num = Number(trimmed.replace(/,/g, ''));
    if (Number.isFinite(num)) {
      return num;
    }
  }

  if (ISO_DATE_REGEX.test(trimmed)) {
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }

  return trimmed;
}

/**
 * Determine the logical type label for a normalized value.
 */
export function detectType(val) {
  if (val === null || val === undefined) return 'null';
  if (val instanceof Date) return 'date';
  if (Array.isArray(val)) return 'array';
  return typeof val; // 'number' | 'string' | 'boolean' | 'object'
}

/**
 * Normalize a raw record object into a MongoDB document shape.
 */
export function normalizeRecord(rawObj, datasetId, rowIndex) {
  const data = {};
  if (rawObj && typeof rawObj === 'object' && !Array.isArray(rawObj)) {
    for (const [key, val] of Object.entries(rawObj)) {
      const safeKey = sanitizeFieldName(key);
      data[safeKey] = normalizeValue(val);
    }
  } else {
    data.value = normalizeValue(rawObj);
  }

  return {
    datasetId,
    _rowIndex: rowIndex,
    data,
  };
}

/**
 * Tracks field types, null counts, and completeness across a streaming dataset.
 */
export class SchemaTracker {
  constructor() {
    this.totalRows = 0;
    this.fields = new Map();
  }

  observe(dataObj) {
    this.totalRows += 1;
    if (!dataObj || typeof dataObj !== 'object') return;

    for (const [key, val] of Object.entries(dataObj)) {
      let entry = this.fields.get(key);
      if (!entry) {
        entry = {
          name: key,
          nonNullCount: 0,
          nullCount: 0,
          types: {},
        };
        this.fields.set(key, entry);
      }

      const t = detectType(val);
      if (t === 'null') {
        entry.nullCount += 1;
      } else {
        entry.nonNullCount += 1;
        entry.types[t] = (entry.types[t] || 0) + 1;
      }
    }
  }

  summarize() {
    const columns = [];
    for (const entry of this.fields.values()) {
      const missingRows = this.totalRows - entry.nonNullCount;
      const typeEntries = Object.entries(entry.types).sort((a, b) => b[1] - a[1]);
      const dominantType = typeEntries.length > 0 ? typeEntries[0][0] : 'null';
      const completeness =
        this.totalRows > 0
          ? Number(((entry.nonNullCount / this.totalRows) * 100).toFixed(2))
          : 0;

      columns.push({
        name: entry.name,
        dominantType,
        types: entry.types,
        nonNullCount: entry.nonNullCount,
        nullCount: missingRows,
        completenessPct: completeness,
      });
    }
    return {
      totalRows: this.totalRows,
      columnCount: columns.length,
      columns,
    };
  }
}
