import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

async function openLock(path) {
  if (process.versions.bun) {
    const { Database } = await import('bun:sqlite');
    return new Database(path);
  }
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(path);
}

export function createWorkflowStore(directory) {
  const root = resolve(directory);
  function files(key) {
    if (typeof key !== 'string' || !/^[a-z0-9-]{1,64}$/.test(key)) throw Error('Invalid bridge journal key');
    return { journal: join(root, key + '.json'), lock: join(root, key + '.sqlite') };
  }

  async function read(key) {
    try { return JSON.parse(await readFile(files(key).journal, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }

  async function withLock(key, run) {
    const { journal, lock } = files(key);
    await mkdir(root, { recursive: true });
    const db = await openLock(lock);
    try {
      db.exec('PRAGMA busy_timeout = 0');
      try { db.exec('BEGIN IMMEDIATE'); }
      catch (error) {
        if (error.errcode === 5 || error.code === 'SQLITE_BUSY' || /database is locked/i.test(error.message)) {
          return { busy: true };
        }
        throw error;
      }
      try {
        return await run({
          read: () => read(key),
          async write(value) {
            const temporary = journal + '.' + randomUUID() + '.tmp';
            const handle = await open(temporary, 'wx', 0o600);
            try {
              try {
                await handle.writeFile(JSON.stringify(value) + '\n', 'utf8');
                await handle.sync();
              } finally { await handle.close(); }
              await rename(temporary, journal);
            } finally {
              await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
            }
          },
        });
      } finally { db.exec('ROLLBACK'); }
    } finally { db.close(); }
  }

  function withLocks(keys, run) {
    const ordered = keys.toSorted();
    const locked = new Map();
    function next(index) {
      if (index === ordered.length) return run(locked);
      const key = ordered[index];
      return withLock(key, record => {
        locked.set(key, record);
        return next(index + 1);
      });
    }
    return next(0);
  }

  async function* legacyWorkflows(includeCurrent = false) {
    let entries;
    try { entries = await readdir(root, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      if (!entry.isFile() || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/.test(entry.name)) continue;
      const workflow = await read(entry.name.slice(0, -5));
      if (workflow?.workflowId === entry.name.slice(0, -5) &&
        (includeCurrent || workflow.mediaClaimVersion === undefined)) yield workflow;
    }
  }

  async function remove(key) {
    try { await unlink(files(key).journal); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  async function claimKeys() {
    let entries;
    try { entries = await readdir(root, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return entries.filter(entry => entry.isFile() && /^media-[a-f0-9]{58}\.json$/.test(entry.name))
      .map(entry => entry.name.slice(0, -5));
  }

  return { read, withLock, withLocks, legacyWorkflows, remove, claimKeys };
}
