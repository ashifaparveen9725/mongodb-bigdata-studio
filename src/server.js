import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import cors from 'cors';
import { connectToMongo, closeConnection } from './config/db.js';
import healthRouter from './routes/health.js';
import datasetsRouter from './routes/datasets.js';
import analyticsRouter from './routes/analytics.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.resolve(__dirname, '../public')));

app.use('/api/health', healthRouter);
app.use('/api/datasets', datasetsRouter);
app.use('/api/analytics', analyticsRouter);

// Global error handler
app.use((err, req, res, _next) => {
  const status = err.statusCode || 500;
  res.status(status).json({
    error: err.message || 'Internal Server Error',
  });
});

async function start() {
  const mongoStatus = await connectToMongo();
  if (mongoStatus.connected) {
    console.log(`Connected to MongoDB Atlas (db: ${mongoStatus.dbName})`);
  } else {
    console.warn(`MongoDB Atlas not connected yet: ${mongoStatus.error}`);
  }

  const server = app.listen(PORT, () => {
    console.log(`MongoDB Big Data Studio running at http://localhost:${PORT}`);
  });

  const shutdown = async () => {
    console.log('Shutting down gracefully...');
    server.close();
    await closeConnection();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start();
