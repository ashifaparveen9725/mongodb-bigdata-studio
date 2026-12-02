import { MongoClient, GridFSBucket, ServerApiVersion } from 'mongodb';

let client = null;
let db = null;
let bucket = null;
let connectionState = {
  connected: false,
  uriConfigured: false,
  dbName: process.env.MONGODB_DB_NAME || 'bigdata_studio',
  error: null,
  lastConnectedAt: null,
  hostInfo: null,
};

function sanitizeUri(uri) {
  if (!uri) return null;
  try {
    return uri.replace(/\/\/([^:]+):([^@]+)@/, '//$1:****@');
  } catch {
    return 'configured';
  }
}

export async function connectToMongo(customUri, customDbName) {
  const uri = customUri || process.env.MONGODB_URI;
  const dbName = customDbName || process.env.MONGODB_DB_NAME || 'bigdata_studio';

  connectionState.dbName = dbName;
  connectionState.uriConfigured = Boolean(
    uri && !uri.includes('<username>') && !uri.includes('<password>')
  );

  if (!uri || uri.includes('<username>') || uri.includes('<password>')) {
    connectionState.connected = false;
    connectionState.error =
      'MONGODB_URI is not configured with real credentials. Set it in .env or connect via the UI.';
    return connectionState;
  }

  if (client) {
    try {
      await client.close();
    } catch {
      // ignore close error on reconnect
    }
    client = null;
    db = null;
    bucket = null;
  }

  try {
    client = new MongoClient(uri, {
      serverApi: {
        version: ServerApiVersion.v1,
        strict: false,
        deprecationErrors: true,
      },
      maxPoolSize: 20,
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
      family: 4,
    });

    await client.connect();
    await client.db('admin').command({ ping: 1 });

    db = client.db(dbName);
    bucket = new GridFSBucket(db, { bucketName: 'raw_files' });

    await ensureIndexes(db);

    connectionState = {
      connected: true,
      uriConfigured: true,
      dbName,
      error: null,
      lastConnectedAt: new Date().toISOString(),
      hostInfo: sanitizeUri(uri),
    };

    return connectionState;
  } catch (err) {
    let message = err.message;
    if (
      message.includes('tlsv1 alert internal error') ||
      message.includes('SSL alert number 80')
    ) {
      message +=
        ' — In MongoDB Atlas, verify Network Access > IP Access List includes your current IP (or 0.0.0.0/0).';
    }
    connectionState = {
      connected: false,
      uriConfigured: true,
      dbName,
      error: message,
      lastConnectedAt: null,
      hostInfo: sanitizeUri(uri),
    };
    return connectionState;
  }
}

async function ensureIndexes(database) {
  await Promise.all([
    database.collection('datasets').createIndex({ uploadedAt: -1 }),
    database.collection('datasets').createIndex({ status: 1 }),
    database.collection('records').createIndex({ datasetId: 1, _rowIndex: 1 }),
    database
      .collection('analytics_results')
      .createIndex({ datasetId: 1 }, { unique: true }),
  ]);
}

export function getDb() {
  if (!db || !connectionState.connected) {
    const err = new Error(
      connectionState.error || 'Database is not connected to MongoDB Atlas.'
    );
    err.statusCode = 503;
    throw err;
  }
  return db;
}

export function getGridFSBucket() {
  if (!bucket || !connectionState.connected) {
    const err = new Error(
      connectionState.error || 'GridFS is not available: MongoDB Atlas is not connected.'
    );
    err.statusCode = 503;
    throw err;
  }
  return bucket;
}

export function getConnectionStatus() {
  return { ...connectionState };
}

export async function closeConnection() {
  if (client) {
    await client.close();
    client = null;
    db = null;
    bucket = null;
    connectionState.connected = false;
  }
}
