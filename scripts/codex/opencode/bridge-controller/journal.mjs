import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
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
  return { read, withLock };
}
