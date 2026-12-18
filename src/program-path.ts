import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';

const SEARCH_DIRECTORIES = ['/usr/bin', '/usr/local/bin', '/bin', '/opt/homebrew/bin'];
const programPaths = new Map<string, string | undefined>();

export function findProgram(program: string): string | undefined {
  const cached = programPaths.get(program);
  if (programPaths.has(program)) return cached;

  let resolved: string | undefined;
  if (/^[A-Za-z0-9._+-]+$/.test(program)) {
    for (const directory of SEARCH_DIRECTORIES) {
      const candidate = join(directory, program);
      try {
        accessSync(candidate, constants.X_OK);
        resolved = candidate;
        break;
      } catch {
        // Continue through the fixed system-directory list.
      }
    }
  }
  programPaths.set(program, resolved);
  return resolved;
}

export function requireProgram(program: string): string {
  const path = findProgram(program);
  if (!path) throw new Error(`${program} executable not found in fixed system directories`);
  return path;
}

export function requireDocker(): string {
  try {
    return requireProgram('docker');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`infrastructure:${reason}`);
  }
}
