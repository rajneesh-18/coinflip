import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function log(id: string, message: string): Promise<void> {
  await mkdir('runs', { recursive: true });
  await appendFile(join('runs', `${id}.log`), `${new Date().toISOString()} ${message}\n`);
}
