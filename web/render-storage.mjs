function openDatabase(name, createStores) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => createStores(request.result);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// A separate database lets older tabs finish without accessing these checkpoints.
const database = openDatabase('documentary-render-jobs', (db) => {
  db.createObjectStore('jobs', { keyPath: 'id' });
  db.createObjectStore('frames', { keyPath: ['jobId', 'start'] });
});

function transact(db, stores, mode, work) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    const request = work(tx);
    tx.oncomplete = () => resolve(request?.result);
    tx.onabort = () => reject(tx.error ?? new Error('Could not save rendering progress.'));
  });
}

async function transaction(stores, mode, work) {
  return transact(await database, stores, mode, work);
}

function frameRange(jobId) {
  return IDBKeyRange.bound([jobId, 0], [jobId, Number.MAX_SAFE_INTEGER]);
}

export const loadJob = (id) => transaction(['jobs'], 'readonly', (tx) => tx.objectStore('jobs').get(id));

export async function loadLatestJob() {
  const latest = await loadJob('latest');
  return latest ? loadJob(latest.jobId) : undefined;
}

export const loadBatch = (jobId, start) => transaction(['frames'], 'readonly', (tx) =>
  tx.objectStore('frames').get([jobId, start]));

export const saveJob = (job) => transaction(['jobs'], 'readwrite', (tx) =>
  tx.objectStore('jobs').put(job));

export const resetJob = (job, latest = false) => transaction(['jobs', 'frames'], 'readwrite', (tx) => {
  tx.objectStore('frames').delete(frameRange(job.id));
  const jobs = tx.objectStore('jobs');
  jobs.put(job);
  if (latest) jobs.put({ id: 'latest', jobId: job.id });
});

export const saveBatch = (job, start, chunks) => transaction(['jobs', 'frames'], 'readwrite', (tx) => {
  tx.objectStore('frames').put({ jobId: job.id, start, chunks });
  tx.objectStore('jobs').put(job);
});

export const removeCompletedJob = (id) => transaction(['jobs', 'frames'], 'readwrite', (tx) => {
  const jobs = tx.objectStore('jobs');
  const request = jobs.get(id);
  request.onsuccess = () => {
    if (request.result?.output) {
      jobs.delete(id);
      tx.objectStore('frames').delete(frameRange(id));
    }
  };
});

export async function importLegacyRender() {
  const legacy = await openDatabase('documentary-render', (db) => {
    db.createObjectStore('jobs', { keyPath: 'id' });
    db.createObjectStore('frames', { keyPath: 'start' });
  });
  try {
    const oldJob = await transact(legacy, ['jobs'], 'readonly', (tx) => tx.objectStore('jobs').get('current'));
    if (!oldJob) return undefined;
    const { runId, ...settings } = oldJob;
    const job = { ...settings, id: crypto.randomUUID() };
    const frames = oldJob.nextFrame && !oldJob.output
      ? await transact(legacy, ['frames'], 'readonly', (tx) => tx.objectStore('frames').getAll()) : [];
    await transaction(['jobs', 'frames'], 'readwrite', (tx) => {
      const jobs = tx.objectStore('jobs');
      const latest = jobs.get('latest');
      latest.onsuccess = () => {
        if (latest.result) return;
        for (const frame of frames) tx.objectStore('frames').put({ ...frame, jobId: job.id });
        jobs.put(job);
        jobs.put({ id: 'latest', jobId: job.id });
      };
    });
    return loadLatestJob();
  } finally {
    legacy.close();
  }
}
