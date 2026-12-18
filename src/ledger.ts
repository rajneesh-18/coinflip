import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Outcome = 'passed' | 'failed' | 'skipped' | 'infrastructure';
export interface TestResult { name: string; outcome: Outcome; reason?: string }

export interface RunRecord {
  id: string;
  target: string;
  commitId: string;
  dirty: boolean;
  batches: number;
  batchSize: number;
}

export class Ledger {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, target TEXT NOT NULL, commit_id TEXT NOT NULL,
        dirty INTEGER NOT NULL DEFAULT 0, batches INTEGER NOT NULL, batch_size INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS batches (
        run_id TEXT NOT NULL, batch_index INTEGER NOT NULL, PRIMARY KEY(run_id, batch_index)
      );
      CREATE TABLE IF NOT EXISTS results (
        run_id TEXT NOT NULL, batch_index INTEGER NOT NULL, iteration INTEGER NOT NULL,
        name TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT,
        FOREIGN KEY(run_id, batch_index) REFERENCES batches(run_id, batch_index)
      );
    `);
    this.ensureColumn('runs', 'dirty', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('results', 'reason', 'TEXT');
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!columns.some((item) => item.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  createRun(
    id: string,
    target: string,
    commitId: string,
    dirty: boolean,
    batches: number,
    size: number,
  ): void {
    this.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?)')
      .run(id, target, commitId, Number(dirty), batches, size);
  }

  getRun(id: string): RunRecord | undefined {
    const row = this.db.prepare(`
      SELECT id, target, commit_id AS commitId, dirty, batches, batch_size AS batchSize
      FROM runs WHERE id=?
    `).get(id) as (Omit<RunRecord, 'dirty'> & { dirty: number }) | undefined;
    return row ? { ...row, dirty: Boolean(row.dirty) } : undefined;
  }

  hasBatch(id: string, index: number): boolean {
    const statement = 'SELECT 1 FROM batches WHERE run_id=? AND batch_index=?';
    return Boolean(this.db.prepare(statement).get(id, index));
  }

  recordBatch(id: string, index: number, results: TestResult[][]): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const inserted = this.db.prepare('INSERT OR IGNORE INTO batches VALUES(?,?)').run(id, index);
      if (inserted.changes) {
        const put = this.db.prepare('INSERT INTO results VALUES(?,?,?,?,?,?)');
        results.forEach((items, iteration) => items.forEach((result) => {
          put.run(id, index, iteration, result.name, result.outcome, result.reason ?? null);
        }));
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  flaky(id: string): { name: string; failed: number; total: number }[] {
    return this.db.prepare(`
      SELECT name, SUM(outcome='failed') AS failed, COUNT(*) AS total
      FROM results WHERE run_id=? AND outcome IN ('passed','failed')
      GROUP BY name HAVING SUM(outcome='failed')>0 AND SUM(outcome='passed')>0
    `).all(id) as { name: string; failed: number; total: number }[];
  }

  progress(id: string): { batches: number; results: number; infrastructure: number } {
    return this.db.prepare(`
      SELECT (SELECT COUNT(*) FROM batches WHERE run_id=?) AS batches,
      (SELECT COUNT(*) FROM results WHERE run_id=?) AS results,
      (SELECT COUNT(*) FROM results WHERE run_id=? AND outcome='infrastructure') AS infrastructure
    `).get(id, id, id) as { batches: number; results: number; infrastructure: number };
  }

  close(): void { this.db.close(); }
}
