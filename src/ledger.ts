import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Outcome = 'passed' | 'failed' | 'skipped' | 'infrastructure';
export interface TestResult { name: string; outcome: Outcome; reason?: string }
export type PhaseState = 'pending' | 'running' | 'completed' | 'rejected' | 'failed' | 'needs_you';
export interface PhaseRecord {
  testName: string;
  phase: string;
  state: PhaseState;
  attempts: number;
  beforeCount: number;
  afterCount: number;
  verdict: string;
  flags: string[];
  model: string;
  durationMs: number;
}

export interface RunRecord {
  id: string;
  target: string;
  commitId: string;
  dirty: boolean;
  batches: number;
  batchSize: number;
  kind: 'run' | 'hunt';
  maxFlakes: number;
  proveRuns: number;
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
        dirty INTEGER NOT NULL DEFAULT 0, batches INTEGER NOT NULL, batch_size INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'run', max_flakes INTEGER NOT NULL DEFAULT 3,
        prove_runs INTEGER NOT NULL DEFAULT 300
      );
      CREATE TABLE IF NOT EXISTS batches (
        run_id TEXT NOT NULL, batch_index INTEGER NOT NULL, PRIMARY KEY(run_id, batch_index)
      );
      CREATE TABLE IF NOT EXISTS proof_batches (
        run_id TEXT NOT NULL, test_name TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1,
        batch_index INTEGER NOT NULL,
        PRIMARY KEY(run_id, test_name, attempt, batch_index)
      );
      CREATE TABLE IF NOT EXISTS proof_results (
        run_id TEXT NOT NULL, test_name TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1,
        batch_index INTEGER NOT NULL, iteration INTEGER NOT NULL, name TEXT NOT NULL,
        outcome TEXT NOT NULL, reason TEXT,
        PRIMARY KEY(run_id, test_name, attempt, batch_index, iteration, name)
      );
      CREATE TABLE IF NOT EXISTS results (
        run_id TEXT NOT NULL, batch_index INTEGER NOT NULL, iteration INTEGER NOT NULL,
        name TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT,
        FOREIGN KEY(run_id, batch_index) REFERENCES batches(run_id, batch_index)
      );
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS phases (
        run_id TEXT NOT NULL, test_name TEXT NOT NULL, phase TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        before_count INTEGER NOT NULL DEFAULT 0, after_count INTEGER NOT NULL DEFAULT 0,
        verdict TEXT NOT NULL DEFAULT '', flags TEXT NOT NULL DEFAULT '[]',
        model TEXT NOT NULL DEFAULT 'none', duration_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(run_id, test_name, phase)
      );
    `);
    this.ensureColumn('runs', 'dirty', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('runs', 'kind', "TEXT NOT NULL DEFAULT 'run'");
    this.ensureColumn('runs', 'max_flakes', 'INTEGER NOT NULL DEFAULT 3');
    this.ensureColumn('runs', 'prove_runs', 'INTEGER NOT NULL DEFAULT 300');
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
    options: { kind?: 'run' | 'hunt'; maxFlakes?: number; proveRuns?: number } = {},
  ): void {
    this.db.prepare(`
      INSERT INTO runs(id,target,commit_id,dirty,batches,batch_size,kind,max_flakes,prove_runs)
      VALUES(?,?,?,?,?,?,?,?,?)
    `).run(id, target, commitId, Number(dirty), batches, size,
      options.kind ?? 'run', options.maxFlakes ?? 3, options.proveRuns ?? 300);
  }

  getRun(id: string): RunRecord | undefined {
    const row = this.db.prepare(`
      SELECT id, target, commit_id AS commitId, dirty, batches, batch_size AS batchSize,
        kind, max_flakes AS maxFlakes, prove_runs AS proveRuns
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
          put.run(id, index, iteration, result.name, result.outcome,
            result.reason?.slice(0, 2000) ?? null);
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
      ORDER BY name COLLATE BINARY
    `).all(id) as { name: string; failed: number; total: number }[];
  }

  failures(id: string, name: string): string[] {
    const rows = this.db.prepare(`
      SELECT reason FROM results
      WHERE run_id=? AND name=? AND outcome='failed' AND reason IS NOT NULL
      ORDER BY batch_index, iteration
    `).all(id, name) as { reason: string }[];
    return rows.map((row) => row.reason.slice(0, 2000));
  }

  hasProofBatch(id: string, testName: string, attempt: number, batch: number): boolean {
    return Boolean(this.db.prepare(
      'SELECT 1 FROM proof_batches WHERE run_id=? AND test_name=? AND attempt=? AND batch_index=?',
    ).get(id, testName, attempt, batch));
  }

  recordProofBatch(
    id: string, testName: string, attempt: number, batch: number, results: TestResult[][],
  ): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const inserted = this.db.prepare(
        'INSERT OR IGNORE INTO proof_batches VALUES(?,?,?,?)',
      ).run(id, testName, attempt, batch);
      if (inserted.changes) {
        const put = this.db.prepare('INSERT INTO proof_results VALUES(?,?,?,?,?,?,?,?)');
        results.forEach((items, iteration) => items.forEach((result) => {
          put.run(id, testName, attempt, batch, iteration, result.name, result.outcome,
            result.reason?.slice(0, 2000) ?? null);
        }));
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  proofResults(id: string, testName: string, attempt = 1): TestResult[] {
    return this.db.prepare(`
      SELECT name, outcome, reason FROM proof_results
      WHERE run_id=? AND test_name=? AND attempt=?
      ORDER BY batch_index, iteration, name COLLATE BINARY
    `).all(id, testName, attempt) as unknown as TestResult[];
  }

  setPhase(id: string, record: PhaseRecord): void {
    this.db.prepare(`
      INSERT INTO phases VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(run_id, test_name, phase) DO UPDATE SET
        state=excluded.state, attempts=excluded.attempts,
        before_count=excluded.before_count, after_count=excluded.after_count,
        verdict=excluded.verdict, flags=excluded.flags, model=excluded.model,
        duration_ms=excluded.duration_ms
    `).run(
      id, record.testName, record.phase, record.state, record.attempts,
      record.beforeCount, record.afterCount, record.verdict,
      JSON.stringify(record.flags), record.model, record.durationMs,
    );
  }

  phases(id: string): PhaseRecord[] {
    const rows = this.db.prepare(`
      SELECT test_name AS testName, phase, state, attempts,
        before_count AS beforeCount, after_count AS afterCount, verdict,
        flags, model, duration_ms AS durationMs
      FROM phases WHERE run_id=? ORDER BY test_name COLLATE BINARY, phase COLLATE BINARY
    `).all(id) as (Omit<PhaseRecord, 'flags'> & { flags: string })[];
    return rows.map((row) => ({ ...row, flags: JSON.parse(row.flags) as string[] }));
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
