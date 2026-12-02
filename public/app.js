const state = {
  datasets: [],
  activeDatasetId: null,
  activeDataset: null,
  activeAnalysis: null,
  recordsPage: 1,
  pollTimer: null,
};

const $ = (id) => document.getElementById(id);

function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

async function checkHealth() {
  const badge = $('atlasBadge');
  try {
    const data = await apiFetch('/api/health');
    if (data.mongodb.connected) {
      badge.textContent = `Atlas Connected (${data.mongodb.dbName})`;
      badge.className = 'status-pill connected';
      return true;
    }
    badge.textContent = 'Atlas Not Connected';
    badge.className = 'status-pill disconnected';
    return false;
  } catch {
    badge.textContent = 'Server Offline';
    badge.className = 'status-pill disconnected';
    return false;
  }
}

async function loadDatasets() {
  try {
    const { datasets } = await apiFetch('/api/datasets');
    state.datasets = datasets;
    renderDatasetsList();

    const anyPending = datasets.some((d) =>
      ['storing', 'processing', 'analyzing'].includes(d.status)
    );
    if (anyPending && !state.pollTimer) {
      state.pollTimer = setInterval(async () => {
        await loadDatasets();
        if (state.activeDatasetId) {
          await selectDataset(state.activeDatasetId, true);
        }
      }, 1500);
    } else if (!anyPending && state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  } catch (err) {
    $('datasetsList').innerHTML = `<p class="muted">${escapeHtml(err.message)}</p>`;
  }
}

function renderDatasetsList() {
  const container = $('datasetsList');
  if (!state.datasets.length) {
    container.innerHTML = '<p class="muted empty-state">No datasets uploaded yet.</p>';
    return;
  }

  container.innerHTML = state.datasets
    .map((ds) => {
      const isActive = ds._id === state.activeDatasetId;
      return `
        <div class="dataset-item ${isActive ? 'active' : ''}" data-id="${ds._id}">
          <div>
            <div class="dataset-item-title">${escapeHtml(ds.filename)}</div>
            <div class="dataset-item-meta">
              <span class="badge badge-${escapeHtml(ds.status)}">${escapeHtml(ds.status)}</span>
              · ${ds.rowsProcessed ?? 0} rows · ${formatBytes(ds.sizeBytes)}
            </div>
          </div>
          <button class="btn btn-sm btn-danger delete-ds-btn" data-id="${ds._id}" title="Delete">✕</button>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.dataset-item').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('.delete-ds-btn')) return;
      selectDataset(el.dataset.id);
    });
  });

  container.querySelectorAll('.delete-ds-btn').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      if (!confirm('Delete this dataset, its records, and its GridFS raw file?')) return;
      await apiFetch(`/api/datasets/${id}`, { method: 'DELETE' });
      if (state.activeDatasetId === id) {
        state.activeDatasetId = null;
        $('datasetWorkspace').classList.add('hidden');
        $('emptyWorkspace').classList.remove('hidden');
      }
      await loadDatasets();
    });
  });
}

async function selectDataset(id, silent = false) {
  state.activeDatasetId = id;
  if (!silent) state.recordsPage = 1;
  renderDatasetsList();

  const { dataset } = await apiFetch(`/api/datasets/${id}`);
  state.activeDataset = dataset;

  $('emptyWorkspace').classList.add('hidden');
  $('datasetWorkspace').classList.remove('hidden');

  $('dsTitle').textContent = dataset.filename;
  $('dsMeta').textContent = `Category: ${dataset.category.toUpperCase()} · Status: ${dataset.status.toUpperCase()} · SHA-256: ${dataset.sha256 ? dataset.sha256.slice(0, 12) + '...' : 'pending'}`;
  $('downloadRawBtn').href = `/api/datasets/${id}/download`;
  $('exportJsonBtn').href = `/api/analytics/${id}/export`;

  $('kpiRows').textContent = (dataset.rowsProcessed ?? 0).toLocaleString();
  $('kpiCols').textContent = dataset.columnCount ?? (dataset.schema?.length || 0);
  $('kpiSize').textContent = formatBytes(dataset.sizeBytes);
  $('kpiDuration').textContent = dataset.totalDurationMs
    ? `${(dataset.totalDurationMs / 1000).toFixed(2)}s`
    : '—';

  renderSchemaTable(dataset.schema || []);
  populateExplorerSelects(dataset.schema || []);

  if (dataset.status === 'completed') {
    const { analysis } = await apiFetch(`/api/analytics/${id}`);
    state.activeAnalysis = analysis;
    $('kpiCompleteness').textContent = `${analysis.quality?.avgCompletenessPct ?? 100}%`;
    renderAnalytics(analysis);
    await loadRecordsPreview();
  } else if (dataset.status === 'failed') {
    $('analyticsContent').innerHTML = `<div class="card"><p style="color:#fca5a5">Pipeline failed: ${escapeHtml(dataset.error)}</p></div>`;
  } else {
    $('kpiCompleteness').textContent = '...';
    $('analyticsContent').innerHTML = `<div class="card"><p class="muted">Pipeline is currently <strong>${escapeHtml(dataset.status)}</strong> (${dataset.rowsProcessed ?? 0} rows processed)...</p></div>`;
  }
}

function renderAnalytics(analysis) {
  const container = $('analyticsContent');
  const cards = [];

  for (const num of analysis.numericStats || []) {
    const maxBucket = Math.max(...(num.histogram || []).map((h) => h.count), 1);
    const barsHtml = (num.histogram || [])
      .map(
        (b) => `
        <div class="bar-row">
          <span class="bar-label" title="${b.min} – ${b.max}">${b.min}..${b.max}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${(b.count / maxBucket) * 100}%"></div></div>
          <span class="bar-count">${b.count}</span>
        </div>`
      )
      .join('');

    cards.push(`
      <div class="stat-card">
        <h4><span>${escapeHtml(num.column)}</span><span class="badge badge-completed">Numeric</span></h4>
        <div class="mini-stats">
          <div class="mini-stat"><span>Min / Max</span>${num.min} / ${num.max}</div>
          <div class="mini-stat"><span>Mean (Avg)</span>${num.avg}</div>
          <div class="mini-stat"><span>StdDev / Outliers</span>${num.stdDev} / ${num.outlierCount}</div>
        </div>
        ${barsHtml || '<p class="muted">Single value distribution</p>'}
      </div>
    `);
  }

  for (const cat of analysis.categoricalStats || []) {
    const maxVal = Math.max(...(cat.topValues || []).map((v) => v.count), 1);
    const barsHtml = (cat.topValues || [])
      .map(
        (v) => `
        <div class="bar-row">
          <span class="bar-label" title="${escapeHtml(v.value)}">${escapeHtml(v.value)}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${(v.count / maxVal) * 100}%"></div></div>
          <span class="bar-count">${v.count}</span>
        </div>`
      )
      .join('');

    cards.push(`
      <div class="stat-card">
        <h4><span>${escapeHtml(cat.column)}</span><span class="badge badge-processing">${cat.distinctCount} distinct</span></h4>
        ${barsHtml || '<p class="muted">No non-null values</p>'}
      </div>
    `);
  }

  for (const dt of analysis.dateStats || []) {
    cards.push(`
      <div class="stat-card">
        <h4><span>${escapeHtml(dt.column)}</span><span class="badge badge-processing">Date</span></h4>
        <div class="mini-stats">
          <div class="mini-stat"><span>Earliest</span>${new Date(dt.earliest).toISOString().slice(0, 10)}</div>
          <div class="mini-stat"><span>Latest</span>${new Date(dt.latest).toISOString().slice(0, 10)}</div>
          <div class="mini-stat"><span>Count</span>${dt.count}</div>
        </div>
      </div>
    `);
  }

  container.innerHTML =
    cards.length > 0
      ? cards.join('')
      : '<div class="card"><p class="muted">No numeric, categorical, or date columns detected.</p></div>';
}

function renderSchemaTable(columns) {
  const tbody = $('schemaTable').querySelector('tbody');
  tbody.innerHTML = columns
    .map(
      (c) => `
      <tr>
        <td><strong>${escapeHtml(c.name)}</strong></td>
        <td><span class="badge badge-processing">${escapeHtml(c.dominantType)}</span></td>
        <td>${c.nonNullCount}</td>
        <td>${c.nullCount}</td>
        <td>${c.completenessPct}%</td>
      </tr>`
    )
    .join('');
}

function populateExplorerSelects(columns) {
  const names = columns.map((c) => c.name);
  const numNames = columns.filter((c) => c.dominantType === 'number').map((c) => c.name);

  $('aggGroupBy').innerHTML =
    '<option value="">(None - Entire Dataset)</option>' +
    names.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');

  $('aggMetricField').innerHTML =
    '<option value="">(N/A for Count)</option>' +
    numNames.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');

  $('aggFilterField').innerHTML =
    '<option value="">(No Filter)</option>' +
    names.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
}

async function loadRecordsPreview() {
  if (!state.activeDatasetId) return;
  const data = await apiFetch(
    `/api/datasets/${state.activeDatasetId}/records?page=${state.recordsPage}&limit=20`
  );
  $('pageInfo').textContent = `Page ${data.page} of ${Math.max(data.totalPages, 1)} (${data.total.toLocaleString()} total)`;

  const cols = (state.activeDataset?.schema || []).slice(0, 12).map((c) => c.name);
  const thead = $('recordsTable').querySelector('thead');
  const tbody = $('recordsTable').querySelector('tbody');

  thead.innerHTML = `<tr><th>#</th>${cols.map((c) => `<th>${escapeHtml(c)}</th>`).join('')}</tr>`;
  tbody.innerHTML = data.records
    .map(
      (r) => `
      <tr>
        <td>${r._rowIndex}</td>
        ${cols.map((c) => `<td>${escapeHtml(r.data?.[c] ?? '')}</td>`).join('')}
      </tr>`
    )
    .join('');
}

async function uploadFiles(fileList) {
  if (!fileList || !fileList.length) return;
  const statusEl = $('uploadStatus');
  statusEl.classList.remove('hidden');
  statusEl.textContent = `Uploading ${fileList.length} file(s) to MongoDB Atlas...`;

  const formData = new FormData();
  for (const f of fileList) {
    formData.append('files', f);
  }

  try {
    const res = await apiFetch('/api/datasets/upload', {
      method: 'POST',
      body: formData,
    });
    statusEl.textContent = res.message;
    await loadDatasets();
    if (res.datasets?.[0]?._id) {
      await selectDataset(res.datasets[0]._id);
    }
  } catch (err) {
    statusEl.textContent = `Upload error: ${err.message}`;
  }
}

function initEvents() {
  const dropZone = $('dropZone');
  const fileInput = $('fileInput');

  $('browseBtn').addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('click', (e) => {
    if (e.target.id !== 'browseBtn') fileInput.click();
  });

  fileInput.addEventListener('change', () => uploadFiles(fileInput.files));
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('dragover');
  });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    uploadFiles(e.dataTransfer.files);
  });

  $('refreshDatasetsBtn').addEventListener('click', loadDatasets);

  $('reanalyzeBtn').addEventListener('click', async () => {
    if (!state.activeDatasetId) return;
    await apiFetch(`/api/analytics/${state.activeDatasetId}/run`, { method: 'POST' });
    await selectDataset(state.activeDatasetId);
  });

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(btn.dataset.tab).classList.add('active');
    });
  });

  $('aggForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.activeDatasetId) return;
    const payload = {
      groupBy: $('aggGroupBy').value,
      metricOp: $('aggOp').value,
      metricField: $('aggMetricField').value,
      filterField: $('aggFilterField').value,
      filterValue: $('aggFilterValue').value,
    };
    const res = await apiFetch(`/api/analytics/${state.activeDatasetId}/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    $('aggResultsArea').classList.remove('hidden');
    $('aggPipelineJson').textContent = JSON.stringify(res.pipeline, null, 2);
    $('aggResultsTable').querySelector('tbody').innerHTML = res.results
      .map(
        (r) =>
          `<tr><td>${escapeHtml(r.group)}</td><td>${escapeHtml(r.value)}</td><td>${r.recordCount}</td></tr>`
      )
      .join('');
  });

  $('prevPageBtn').addEventListener('click', async () => {
    if (state.recordsPage > 1) {
      state.recordsPage -= 1;
      await loadRecordsPreview();
    }
  });
  $('nextPageBtn').addEventListener('click', async () => {
    state.recordsPage += 1;
    await loadRecordsPreview();
  });

  $('openAtlasModalBtn').addEventListener('click', () => $('atlasModal').classList.remove('hidden'));
  $('closeAtlasModalBtn').addEventListener('click', () => $('atlasModal').classList.add('hidden'));
  $('atlasForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const msgEl = $('atlasFormMsg');
    msgEl.textContent = 'Connecting to MongoDB Atlas...';
    try {
      await apiFetch('/api/health/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uri: $('atlasUriInput').value,
          dbName: $('atlasDbInput').value,
        }),
      });
      msgEl.style.color = 'var(--accent)';
      msgEl.textContent = 'Connected to MongoDB Atlas!';
      await checkHealth();
      await loadDatasets();
      setTimeout(() => $('atlasModal').classList.add('hidden'), 600);
    } catch (err) {
      msgEl.style.color = '#fca5a5';
      msgEl.textContent = err.message;
    }
  });
}

(async function bootstrap() {
  initEvents();
  const ok = await checkHealth();
  if (ok) {
    await loadDatasets();
  }
})();
