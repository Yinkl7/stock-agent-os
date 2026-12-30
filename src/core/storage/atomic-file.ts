import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const writeQueues = new Map<string, Promise<void>>();

/**
 * Atomically write UTF-8 content via a sibling temp file + rename.
 * Ensures the parent directory exists and cleans up temp files on failure.
 */
export async function atomicWriteUtf8(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, content, 'utf8');
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Serialize async operations sharing the same key while keeping individual failures isolated.
 */
export function serializeByKey<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(work);
  const tail = next.then(() => undefined, () => undefined);
  writeQueues.set(key, tail);
  void tail.finally(() => {
    if (writeQueues.get(key) === tail) {
      writeQueues.delete(key);
    }
  });
  return next;
}

/**
 * Serialize async operations targeting the same directory path.
 */
export function serializeByDir<T>(dirPath: string, work: () => Promise<T>): Promise<T> {
  return serializeByKey(resolve(dirPath), work);
}
