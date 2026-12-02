# MongoDB Big Data Studio (Atlas Cloud)

A Node.js + Express + MongoDB Atlas application to **store**, **process**, and **analyze** any uploaded file (big data CSV/TSV/JSON/NDJSON/Excel, logs/text, or arbitrary binary files).

## Features

1. **Universal File Storage (MongoDB GridFS)**
   - Every uploaded file (including files >16 MB) is streamed directly into MongoDB Atlas GridFS (`raw_files` bucket) with SHA-256 checksums and downloadable at any time.
2. **Streaming Big Data Processing**
   - Streams CSV, TSV, NDJSON/JSONL, JSON, Excel (`.xlsx`/`.xls`), text/logs, and binary metadata into MongoDB `records` collection using chunked `insertMany` batches (`BATCH_SIZE=2000` by default).
   - Automatically normalizes values (numbers, dates, booleans, nulls), sanitizes MongoDB keys, and infers dataset schema & completeness.
3. **Server-Side MongoDB Aggregation Analytics**
   - Computes numeric statistics (`min`, `max`, `sum`, `avg`, `$stdDevPop`, `$bucketAuto` histograms, 3-sigma outlier counts), categorical top values (`$sortByCount`, distinct counts), and date timelines.
   - Includes an interactive **Aggregation Explorer** to run custom `$match` + `$group` pipelines and inspect the generated MongoDB pipeline JSON.

## Setup with MongoDB Atlas

1. Copy `.env.example` to `.env` and set your MongoDB Atlas connection string:
   ```env
   MONGODB_URI=mongodb+srv://<username>:<password>@<cluster-url>/?retryWrites=true&w=majority&appName=BigDataStudio
   MONGODB_DB_NAME=bigdata_studio
   PORT=3000
   ```
   *(You can also start the app first and click **Configure Atlas** in the top-right UI to paste your Atlas URI directly.)*
2. Install dependencies and start the server:
   ```bash
   npm install
   npm start
   ```
3. Open `http://localhost:3000` in your browser.

## Running Tests

```bash
npm test
```
