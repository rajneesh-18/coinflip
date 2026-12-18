import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function log(id: string, message: string): Promise<void> {
  await mkdir('runs', { recursive: true });
  const line = message.replace(/[\r\n]+/g, ' ').split(/\s+/)
    .map((value) => value.slice(0, 200)).join(' ');
  await appendFile(join('runs', `${id}.log`), `${new Date().toISOString()} ${line}\n`);
}
