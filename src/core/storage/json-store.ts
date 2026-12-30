import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { atomicWriteUtf8 } from './atomic-file.js';

export interface JsonStoreOptions<T> {
  filePath: string;
  parse: (raw: unknown) => T;
  invalidFormatMessage: string;
  createIfMissing?: boolean;
  emptyValue: T;
}

/**
 * Serialized, atomic JSON file store with optional lazy creation on missing file
 * and corruption protection (never overwrites invalid JSON).
 */
export class JsonStore<T> {
  private queue = Promise.resolve();

  constructor(private readonly options: JsonStoreOptions<T>) {}

  private async serialized<R>(operation: () => Promise<R>): Promise<R> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async readInternal(): Promise<T> {
    let text: string;
    try {
      text = await readFile(this.options.filePath, 'utf8');
    } catch (error) {
      if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') throw error;
      if (!this.options.createIfMissing) {
        return structuredClone(this.options.emptyValue);
      }
      await mkdir(dirname(this.options.filePath), { recursive: true });
      try {
        await writeFile(this.options.filePath, JSON.stringify(this.options.emptyValue, null, 2) + '\n', { flag: 'wx' });
      } catch (createError) {
        if (typeof createError !== 'object' || createError === null || !('code' in createError) || createError.code !== 'EEXIST') {
          throw createError;
        }
      }
      text = await readFile(this.options.filePath, 'utf8');
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error(this.options.invalidFormatMessage);
    }
    try {
      return this.options.parse(value);
    } catch {
      throw new Error(this.options.invalidFormatMessage);
    }
  }

  private async writeInternal(data: T): Promise<void> {
    await atomicWriteUtf8(this.options.filePath, JSON.stringify(data, null, 2) + '\n');
  }

  read(): Promise<T> {
    return this.serialized(() => this.readInternal());
  }

  update<R>(mutator: (current: T) => { next?: T; result: R }): Promise<R> {
    return this.serialized(async () => {
      const current = await this.readInternal();
      const { next, result } = mutator(current);
      if (next !== undefined) {
        await this.writeInternal(next);
      }
      return result;
    });
  }
}
