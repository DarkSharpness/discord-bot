// One JSON file, replaced atomically, with one writer.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export class Document<T> {
  readonly data: T;
  private readonly file: string;
  private writing: Promise<void> = Promise.resolve();
  private next: Promise<void> | undefined;

  constructor(file: string, data: T) {
    this.file = file;
    this.data = data;
  }

  static async load<T>(file: string): Promise<Document<T>> {
    return new Document(file, JSON.parse(await readFile(file, 'utf8')) as T);
  }

  /** Resolves once everything in `data` at the time of the call is on disk. Calls made meanwhile share a write. */
  save(): Promise<void> {
    this.next ??= this.writing.catch(() => {}).then(() => {
      this.next = undefined;
      return (this.writing = this.write());
    });
    return this.next;
  }

  private async write(): Promise<void> {
    const body = JSON.stringify(this.data, null, 1);
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    await writeFile(`${this.file}.tmp`, body, { mode: 0o600 });
    await rename(`${this.file}.tmp`, this.file);
  }
}
