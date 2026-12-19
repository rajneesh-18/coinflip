import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ConditionProfile } from './conditions.js';

export type Outcome = 'passed' | 'failed' | 'skipped' | 'infrastructure';
export interface TestResult { name: string; outcome: Outcome; reason?: string }
export type PhaseState =
  | 'pending' | 'running' | 'completed' | 'rejected' | 'failed' | 'interrupted';
export type HuntOutcome =
  | 'fixed' | 'fixed_not_published' | 'fixed_in_test_code'
  | 'ready_for_review' | 'needs_you' | 'pending';
export interface PhaseRecord {
  testName: string;
  phase: string;
  state: PhaseState;
  attempts: number;
  beforeCount: number;
  afterCount: number;
  beforeTotal?: number;
  afterTotal?: number;
  verdict: string;
  flags: string[];
  model: string;
  durationMs: number;
  finalText?: string;
  tokenUsage?: string;
  modelRequests?: number;
  commitId?: string;
  workerModel?: string;
}

export interface RunRecord {
  id: string;
  startedAt: number;
  activeMs: number;
  target: string;
  commitId: string;
  dirty: boolean;
  batches: number;
  batchSize: number;
  kind: 'run' | 'hunt';
  maxFlakes: number;
  proveRuns: number;
  image: string;
  nodeArgs: string[];
  testFiles: string[];
  iterationTimeout: number;
  cpus: number;
  publish?: string;
  sonarProject?: string;
  conditions: ConditionProfile[];
  workerModels: string[];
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
        prove_runs INTEGER NOT NULL DEFAULT 300,
        image TEXT NOT NULL DEFAULT 'node:22-alpine',
        node_args TEXT NOT NULL DEFAULT '[]', test_files TEXT NOT NULL DEFAULT '[]',
        iteration_timeout REAL NOT NULL DEFAULT 120, cpus REAL NOT NULL DEFAULT 1,
        publish TEXT NOT NULL DEFAULT '', sonar_project TEXT NOT NULL DEFAULT '',
        conditions TEXT NOT NULL DEFAULT '["normal"]',
        started_at INTEGER NOT NULL DEFAULT 0, active_ms INTEGER NOT NULL DEFAULT 0,
        last_active_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS batches (
        run_id TEXT NOT NULL, batch_index INTEGER NOT NULL, PRIMARY KEY(run_id, batch_index)
      );
      CREATE TABLE IF NOT EXISTS batch_conditions (
        run_id TEXT NOT NULL, batch_index INTEGER NOT NULL, profile TEXT NOT NULL,
        seed INTEGER NOT NULL, PRIMARY KEY(run_id, batch_index)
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
      CREATE TABLE IF NOT EXISTS reproduce_batches (
        run_id TEXT NOT NULL, test_name TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1,
        batch_index INTEGER NOT NULL, scope TEXT NOT NULL,
        PRIMARY KEY(run_id, test_name, attempt, batch_index)
      );
      CREATE TABLE IF NOT EXISTS reproduce_results (
        run_id TEXT NOT NULL, test_name TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1,
        batch_index INTEGER NOT NULL, iteration INTEGER NOT NULL, name TEXT NOT NULL,
        outcome TEXT NOT NULL, reason TEXT, scope TEXT NOT NULL,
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
        attempts INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'pending',
        before_count INTEGER NOT NULL DEFAULT 0, after_count INTEGER NOT NULL DEFAULT 0,
        before_total INTEGER NOT NULL DEFAULT 0, after_total INTEGER NOT NULL DEFAULT 0,
        verdict TEXT NOT NULL DEFAULT '', flags TEXT NOT NULL DEFAULT '[]',
        model TEXT NOT NULL DEFAULT 'none', duration_ms INTEGER NOT NULL DEFAULT 0,
        commit_id TEXT NOT NULL DEFAULT '', final_text TEXT NOT NULL DEFAULT '',
        token_usage TEXT NOT NULL DEFAULT '', model_requests INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(run_id, test_name, phase, attempts)
      );
      CREATE TABLE IF NOT EXISTS hunt_outcomes (
        run_id TEXT NOT NULL, test_name TEXT NOT NULL, outcome TEXT NOT NULL DEFAULT 'pending',
        PRIMARY KEY(run_id, test_name)
      );
      CREATE TABLE IF NOT EXISTS hunt_flakes (
        run_id TEXT NOT NULL, slot INTEGER NOT NULL, test_name TEXT NOT NULL,
        failed INTEGER NOT NULL, total INTEGER NOT NULL,
        PRIMARY KEY(run_id, slot), UNIQUE(run_id, test_name)
      );
      CREATE TABLE IF NOT EXISTS hunt_detection (
        run_id TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS resumes (
        run_id TEXT NOT NULL, resumed_at INTEGER NOT NULL, gap_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS monitoring_results (
        run_id TEXT NOT NULL, batch_index INTEGER NOT NULL, branch TEXT NOT NULL,
        iteration INTEGER NOT NULL, name TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT
      );
      CREATE TABLE IF NOT EXISTS run_exhausted_models (
        run_id TEXT NOT NULL, model TEXT NOT NULL, PRIMARY KEY(run_id, model)
      );
    `);
    this.migratePhases();
    this.ensureColumn('runs', 'dirty', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('runs', 'kind', "TEXT NOT NULL DEFAULT 'run'");
    this.ensureColumn('runs', 'max_flakes', 'INTEGER NOT NULL DEFAULT 3');
    this.ensureColumn('runs', 'prove_runs', 'INTEGER NOT NULL DEFAULT 300');
    this.ensureColumn('runs', 'image', "TEXT NOT NULL DEFAULT 'node:22-alpine'");
    this.ensureColumn('runs', 'node_args', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('runs', 'test_files', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('runs', 'iteration_timeout', 'REAL NOT NULL DEFAULT 120');
    this.ensureColumn('runs', 'cpus', 'REAL NOT NULL DEFAULT 1');
    this.ensureColumn('runs', 'publish', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('runs', 'sonar_project', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('runs', 'conditions', "TEXT NOT NULL DEFAULT '[\"normal\"]'");
    this.ensureColumn('runs', 'worker_models', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('runs', 'started_at', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('runs', 'active_ms', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('runs', 'last_active_at', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('resumes', 'gap_ms', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('results', 'reason', 'TEXT');
    this.ensureColumn('phases', 'final_text', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('phases', 'token_usage', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('phases', 'model_requests', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('phases', 'before_total', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('phases', 'after_total', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('phases', 'worker_model', "TEXT NOT NULL DEFAULT ''");
  }

  private migratePhases(): void {
    const columns = this.db.prepare('PRAGMA table_info(phases)').all() as
      { name: string; pk: number }[];
    const hasAttemptKey = columns.some((column) => column.name === 'attempts' && column.pk > 0);
    if (hasAttemptKey) return;
    this.db.exec(`
      BEGIN IMMEDIATE;
      ALTER TABLE phases RENAME TO phases_legacy;
      CREATE TABLE phases (
        run_id TEXT NOT NULL, test_name TEXT NOT NULL, phase TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'pending',
        before_count INTEGER NOT NULL DEFAULT 0, after_count INTEGER NOT NULL DEFAULT 0,
        verdict TEXT NOT NULL DEFAULT '', flags TEXT NOT NULL DEFAULT '[]',
        model TEXT NOT NULL DEFAULT 'none', duration_ms INTEGER NOT NULL DEFAULT 0,
        commit_id TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(run_id, test_name, phase, attempts)
      );
      INSERT OR REPLACE INTO phases
        (run_id,test_name,phase,attempts,state,before_count,after_count,verdict,
         flags,model,duration_ms)
        SELECT run_id,test_name,phase,MAX(attempts,1),
          CASE WHEN state='needs_you' AND verdict LIKE '%usage_limit%' THEN 'interrupted'
            WHEN state='needs_you' THEN 'failed' ELSE state END,
          before_count,after_count,verdict,flags,model,duration_ms FROM phases_legacy;
      INSERT OR IGNORE INTO hunt_outcomes(run_id,test_name,outcome)
        SELECT run_id,test_name,'needs_you' FROM phases_legacy
        WHERE state='needs_you' AND verdict NOT LIKE '%usage_limit%';
      DROP TABLE phases_legacy;
      COMMIT;
    `);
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
    options: {
      kind?: 'run' | 'hunt'; maxFlakes?: number; proveRuns?: number;
      image?: string; nodeArgs?: string[]; testFiles?: string[];
      iterationTimeout?: number; cpus?: number; publish?: string; sonarProject?: string;
      conditions?: ConditionProfile[]; workerModels?: string[]; startedAt?: number;
    } = {},
  ): void {
    this.db.prepare(`
      INSERT INTO runs(id,target,commit_id,dirty,batches,batch_size,kind,max_flakes,prove_runs,
        image,node_args,test_files,iteration_timeout,cpus,publish,sonar_project,conditions,
        worker_models,started_at,last_active_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(id, target, commitId, Number(dirty), batches, size,
      options.kind ?? 'run', options.maxFlakes ?? 3, options.proveRuns ?? 300,
      options.image ?? 'node:22-alpine', JSON.stringify(options.nodeArgs ?? []),
      JSON.stringify(options.testFiles ?? []), options.iterationTimeout ?? 120,
      options.cpus ?? 1, options.publish ?? '', options.sonarProject ?? '',
      JSON.stringify(options.conditions ?? ['normal']),
      JSON.stringify(options.workerModels ?? []),
      options.startedAt ?? Date.now(), options.startedAt ?? Date.now());
  }

  getRun(id: string): RunRecord | undefined {
    const row = this.db.prepare(`
      SELECT id, target, commit_id AS commitId, dirty, batches, batch_size AS batchSize,
        kind, max_flakes AS maxFlakes, prove_runs AS proveRuns, image,
        node_args AS nodeArgs, test_files AS testFiles,
        iteration_timeout AS iterationTimeout, cpus, publish, sonar_project AS sonarProject,
        conditions, worker_models AS workerModels, started_at AS startedAt, active_ms AS activeMs
      FROM runs WHERE id=?
    `).get(id) as (Omit<RunRecord, 'dirty' | 'nodeArgs' | 'testFiles' | 'conditions' |
      'workerModels'> & {
      dirty: number; nodeArgs: string; testFiles: string; conditions: string;
      workerModels: string;
    }) | undefined;
    return row ? {
      ...row, dirty: Boolean(row.dirty),
      nodeArgs: JSON.parse(row.nodeArgs) as string[],
      testFiles: JSON.parse(row.testFiles) as string[],
      conditions: JSON.parse(row.conditions) as ConditionProfile[],
      workerModels: JSON.parse(row.workerModels) as string[],
    } : undefined;
  }

  batchCondition(
    id: string, index: number,
  ): { profile: ConditionProfile; seed: number } | undefined {
    return this.db.prepare(`SELECT profile, seed FROM batch_conditions
      WHERE run_id=? AND batch_index=?`).get(id, index) as
      { profile: ConditionProfile; seed: number } | undefined;
  }

  setBatchCondition(id: string, index: number, profile: ConditionProfile, seed: number):
    { profile: ConditionProfile; seed: number } {
    this.db.prepare('INSERT OR IGNORE INTO batch_conditions VALUES(?,?,?,?)')
      .run(id, index, profile, seed);
    return this.batchCondition(id, index)!;
  }

  conditionCounts(id: string, testName?: string):
    { name: string; profile: string; failed: number; total: number }[] {
    return this.db.prepare(`
      WITH combined AS (
        SELECT results.name, batch_conditions.profile, results.outcome
        FROM results
        JOIN batch_conditions ON batch_conditions.run_id=results.run_id AND
          batch_conditions.batch_index=results.batch_index
        WHERE results.run_id=? AND results.outcome IN ('passed','failed')
        UNION ALL
        SELECT monitoring_results.name, batch_conditions.profile, monitoring_results.outcome
        FROM monitoring_results
        JOIN batch_conditions ON batch_conditions.run_id=monitoring_results.run_id AND
          batch_conditions.batch_index=(1000000 + monitoring_results.batch_index)
        WHERE monitoring_results.run_id=? AND monitoring_results.branch='original' AND monitoring_results.outcome IN ('passed','failed')
      )
      SELECT name, profile, SUM(outcome='failed') AS failed, COUNT(*) AS total
      FROM combined
      WHERE (? IS NULL OR name=?)
      GROUP BY name, profile
      ORDER BY name COLLATE BINARY, profile COLLATE BINARY
    `).all(id, id, testName ?? null, testName ?? null) as
      { name: string; profile: string; failed: number; total: number }[];
  }

  hasBatch(id: string, index: number): boolean {
    const statement = 'SELECT 1 FROM batches WHERE run_id=? AND batch_index=?';
    return Boolean(this.db.prepare(statement).get(id, index));
  }

  hasMonitoringBatch(id: string, index: number): boolean {
    const statement = 'SELECT 1 FROM monitoring_results WHERE run_id=? AND batch_index=? LIMIT 1';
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
      this.recordActivity(id);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  detectedFailures(id: string): { name: string; failed: number; total: number }[] {
    return this.db.prepare(`
      SELECT name, SUM(outcome='failed') AS failed, COUNT(*) AS total
      FROM results WHERE run_id=? AND outcome IN ('passed','failed')
      GROUP BY name HAVING SUM(outcome='failed')>0
      ORDER BY name COLLATE BINARY
    `).all(id) as { name: string; failed: number; total: number }[];
  }

  flaky(id: string): { name: string; failed: number; total: number }[] {
    return this.db.prepare(`
      SELECT name, SUM(outcome='failed') AS failed, COUNT(*) AS total
      FROM results WHERE run_id=? AND outcome IN ('passed','failed')
      GROUP BY name HAVING SUM(outcome='failed')>0 AND SUM(outcome='passed')>0
      ORDER BY name COLLATE BINARY
    `).all(id) as { name: string; failed: number; total: number }[];
  }

  conditionDependent(id: string): { name: string; failed: number; total: number }[] {
    return this.db.prepare(`WITH rates AS (
      SELECT results.name, batch_conditions.profile,
        SUM(results.outcome='failed') AS failed, COUNT(*) AS total
      FROM results JOIN batch_conditions ON batch_conditions.run_id=results.run_id AND
        batch_conditions.batch_index=results.batch_index
      WHERE results.run_id=? AND results.outcome IN ('passed','failed')
      GROUP BY results.name, batch_conditions.profile
    ) SELECT name, SUM(failed) AS failed, SUM(total) AS total FROM rates GROUP BY name
      HAVING COUNT(*)>1 AND SUM(failed=total AND failed>0)=1 AND
        SUM(failed>0 AND failed<total)=0 ORDER BY name COLLATE BINARY`).all(id) as
      { name: string; failed: number; total: number }[];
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
      this.recordActivity(id);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  proofResults(id: string, testName: string, attempt = 1): (TestResult & { batch: number })[] {
    return this.db.prepare(`
      SELECT name, outcome, reason, batch_index AS batch FROM proof_results
      WHERE run_id=? AND test_name=? AND attempt=?
      ORDER BY batch_index, iteration, name COLLATE BINARY
    `).all(id, testName, attempt) as unknown as (TestResult & { batch: number })[];
  }

  hasReproduceBatch(id: string, testName: string, attempt: number, batch: number, scope: string): boolean {
    return Boolean(this.db.prepare(
      'SELECT 1 FROM reproduce_batches WHERE run_id=? AND test_name=? AND attempt=? AND batch_index=? AND scope=?',
    ).get(id, testName, attempt, batch, scope));
  }

  recordReproduceBatch(
    id: string, testName: string, attempt: number, batch: number, scope: string, results: TestResult[][],
  ): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const inserted = this.db.prepare(
        'INSERT OR IGNORE INTO reproduce_batches VALUES(?,?,?,?,?)',
      ).run(id, testName, attempt, batch, scope);
      if (inserted.changes) {
        const put = this.db.prepare('INSERT INTO reproduce_results VALUES(?,?,?,?,?,?,?,?,?)');
        results.forEach((items, iteration) => items.forEach((result) => {
          put.run(id, testName, attempt, batch, iteration, result.name, result.outcome,
            result.reason?.slice(0, 2000) ?? null, scope);
        }));
      }
      this.db.exec('COMMIT');
      this.recordActivity(id);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  reproduceResults(id: string, testName: string, attempt = 1, scope?: string): TestResult[] {
    if (scope) {
      return this.db.prepare(`
        SELECT name, outcome, reason FROM reproduce_results
        WHERE run_id=? AND test_name=? AND attempt=? AND scope=?
        ORDER BY batch_index, iteration, name COLLATE BINARY
      `).all(id, testName, attempt, scope) as unknown as TestResult[];
    }
    return this.db.prepare(`
      SELECT name, outcome, reason FROM reproduce_results
      WHERE run_id=? AND test_name=? AND attempt=?
      ORDER BY batch_index, iteration, name COLLATE BINARY
    `).all(id, testName, attempt) as unknown as TestResult[];
  }

  hasFailedBefore(id: string, testName: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 FROM (
        SELECT name, outcome FROM results WHERE run_id=?
        UNION ALL
        SELECT name, outcome FROM reproduce_results WHERE run_id=?
        UNION ALL
        SELECT name, outcome FROM monitoring_results WHERE run_id=?
      ) WHERE name=? AND outcome='failed' LIMIT 1
    `).get(id, id, id, testName);
    return Boolean(row);
  }

  setPhase(id: string, record: PhaseRecord): void {
    this.db.prepare(`
      INSERT INTO phases
        (run_id,test_name,phase,attempts,state,before_count,after_count,verdict,flags,model,
         duration_ms,commit_id,final_text,token_usage,model_requests,before_total,after_total,
         worker_model)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(run_id,test_name,phase,attempts) DO UPDATE SET
        state=excluded.state, before_count=excluded.before_count,
        after_count=excluded.after_count, verdict=excluded.verdict,
        flags=excluded.flags, model=excluded.model, duration_ms=excluded.duration_ms,
        commit_id=excluded.commit_id, final_text=excluded.final_text,
        token_usage=excluded.token_usage, model_requests=excluded.model_requests,
        before_total=excluded.before_total, after_total=excluded.after_total,
        worker_model=excluded.worker_model
    `).run(
      id, record.testName, record.phase, record.attempts, record.state,
      record.beforeCount, record.afterCount, record.verdict,
      JSON.stringify(record.flags), record.model, record.durationMs, record.commitId ?? '',
      record.finalText ?? '', record.tokenUsage ?? '', record.modelRequests ?? 0,
      record.beforeTotal ?? 0, record.afterTotal ?? 0, record.workerModel ?? '',
    );
    this.recordActivity(id);
  }

  phase(id: string, testName: string, phase: string, attempt: number): PhaseRecord | undefined {
    return this.phases(id).find((item) => item.testName === testName &&
      item.phase === phase && item.attempts === attempt);
  }

  setOutcome(id: string, testName: string, outcome: HuntOutcome): void {
    this.db.prepare(`INSERT INTO hunt_outcomes VALUES(?,?,?)
      ON CONFLICT(run_id,test_name) DO UPDATE SET outcome=excluded.outcome`)
      .run(id, testName, outcome);
  }

  outcome(id: string, testName: string): HuntOutcome {
    const row = this.db.prepare('SELECT outcome FROM hunt_outcomes WHERE run_id=? AND test_name=?')
      .get(id, testName) as { outcome: HuntOutcome } | undefined;
    return row?.outcome ?? 'pending';
  }

  setFlakes(id: string, flakes: { name: string; failed: number; total: number }[]): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM hunt_flakes WHERE run_id=?').run(id);
      this.db.prepare('INSERT OR IGNORE INTO hunt_detection VALUES(?)').run(id);
      const insert = this.db.prepare('INSERT INTO hunt_flakes VALUES(?,?,?,?,?)');
      flakes.forEach((flake, slot) => insert.run(id, slot, flake.name, flake.failed, flake.total));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  hasSavedFlakes(id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM hunt_detection WHERE run_id=?').get(id));
  }

  savedFlakes(id: string): { name: string; failed: number; total: number }[] {
    return this.db.prepare(`SELECT test_name AS name, failed, total FROM hunt_flakes
      WHERE run_id=? ORDER BY slot`).all(id) as { name: string; failed: number; total: number }[];
  }

  exhaustedModels(runId: string): string[] {
    const rows = this.db.prepare(
      'SELECT model FROM run_exhausted_models WHERE run_id = ?',
    ).all(runId) as { model: string }[];
    return rows.map((row) => row.model);
  }

  addExhaustedModel(runId: string, model: string): void {
    this.db.prepare(
      'INSERT OR IGNORE INTO run_exhausted_models(run_id, model) VALUES(?, ?)',
    ).run(runId, model);
  }

  clearExhaustedModels(runId: string): void {
    this.db.prepare('DELETE FROM run_exhausted_models WHERE run_id = ?').run(runId);
  }

  phases(id: string): PhaseRecord[] {
    const rows = this.db.prepare(`
      SELECT test_name AS testName, phase, state, attempts,
        before_count AS beforeCount, after_count AS afterCount, verdict,
        flags, model, duration_ms AS durationMs, commit_id AS commitId,
        final_text AS finalText, token_usage AS tokenUsage, model_requests AS modelRequests,
        before_total AS beforeTotal, after_total AS afterTotal, worker_model AS workerModel
      FROM phases WHERE run_id=? ORDER BY test_name COLLATE BINARY, phase COLLATE BINARY, attempts
    `).all(id) as (Omit<PhaseRecord, 'flags'> & { flags: string })[];
    return rows.map((row) => {
      const phase = { ...row, flags: JSON.parse(row.flags) as string[] };
      if (!phase.commitId) delete (phase as Partial<typeof phase>).commitId;
      if (!phase.finalText) delete (phase as Partial<typeof phase>).finalText;
      if (!phase.tokenUsage) delete (phase as Partial<typeof phase>).tokenUsage;
      if (!phase.modelRequests) delete (phase as Partial<typeof phase>).modelRequests;
      if (!phase.workerModel) delete (phase as Partial<typeof phase>).workerModel;
      return phase;
    });
  }

  recordMonitoringBatch(
    id: string, batch: number, results: { branch: string; rows: TestResult[][] }[],
  ): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const insert = this.db.prepare(`INSERT INTO monitoring_results
        VALUES(?,?,?,?,?,?,?)`);
      results.forEach((res) => {
        res.rows.forEach((items, iteration) => items.forEach((item) => insert.run(
          id, batch, res.branch, iteration, item.name, item.outcome, item.reason?.slice(0, 2000) ?? null,
        )));
      });
      this.db.exec('COMMIT');
      this.recordActivity(id);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  monitoringFlakes(id: string): { name: string; failed: number; total: number }[] {
    return this.db.prepare(`
      SELECT name, SUM(outcome='failed') AS failed, COUNT(*) AS total
      FROM monitoring_results WHERE run_id=? AND branch='original' AND outcome IN ('passed','failed')
      GROUP BY name HAVING SUM(outcome='failed')>0 AND SUM(outcome='passed')>0
      ORDER BY name COLLATE BINARY
    `).all(id) as { name: string; failed: number; total: number }[];
  }

  monitoringCount(id: string): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM monitoring_results
      WHERE run_id=?`).get(id) as { count: number };
    return row.count;
  }

  monitoringBranchStats(id: string, branch: string, testName: string): { failed: number; infrastructure: number; total: number } {
    const row = this.db.prepare(`
      SELECT 
        SUM(outcome='failed' AND name=?) AS failed, 
        SUM(outcome='infrastructure' AND name='__infrastructure__') AS infrastructure,
        SUM(outcome IN ('passed', 'failed') AND name=?) AS total
      FROM monitoring_results
      WHERE run_id=? AND branch=? AND (name=? OR name='__infrastructure__')
    `).get(testName, testName, id, branch, testName) as { failed: number; infrastructure: number; total: number } | undefined;
    return { 
      failed: row?.failed ?? 0, 
      infrastructure: row?.infrastructure ?? 0,
      total: row?.total ?? 0 
    };
  }

  recordActivity(id: string, at = Date.now()): void {
    this.db.prepare('UPDATE runs SET last_active_at=? WHERE id=?').run(at, id);
  }

  recordResume(id: string, at = Date.now()): void {
    const row = this.db.prepare('SELECT last_active_at FROM runs WHERE id=?').get(id) as
      { last_active_at: number } | undefined;
    const gap = Math.max(0, at - (row?.last_active_at ?? at));
    this.db.prepare('INSERT INTO resumes(run_id,resumed_at,gap_ms) VALUES(?,?,?)')
      .run(id, at, gap);
    this.recordActivity(id, at);
  }

  private resumeGaps(id: string): number {
    const statement = 'SELECT COALESCE(SUM(gap_ms),0) AS total FROM resumes WHERE run_id=?';
    const row = this.db.prepare(statement).get(id) as { total: number };
    return row.total;
  }

  resumeCount(id: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM resumes WHERE run_id=?')
      .get(id) as { count: number };
    return row.count;
  }

  reportStats(id: string): {
    startedAt: number; results: number; infrastructure: number; modelCalls: number;
    tokens: number; inputTokens?: number; outputTokens?: number; elapsedMs: number;
  } {
    const run = this.getRun(id);
    const totals = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM results WHERE run_id=?) +
        (SELECT COUNT(*) FROM proof_results WHERE run_id=?) +
        (SELECT COUNT(*) FROM monitoring_results WHERE run_id=?) AS results,
        (SELECT COUNT(*) FROM results WHERE run_id=? AND outcome='infrastructure') +
        (SELECT COUNT(*) FROM proof_results WHERE run_id=? AND outcome='infrastructure') +
        (SELECT COUNT(*) FROM monitoring_results WHERE run_id=? AND outcome='infrastructure')
          AS infrastructure
    `).get(id, id, id, id, id, id) as {
      results: number; infrastructure: number;
    };
    const model = this.db.prepare(`
      SELECT COALESCE(SUM(model_requests),0) +
        COALESCE(SUM(CASE WHEN model!='none' AND model_requests=0 THEN 1 ELSE 0 END),0)
          AS calls,
        GROUP_CONCAT(token_usage, '|') AS usages FROM phases WHERE run_id=?
    `).get(id) as { calls: number; usages: string | null };
    let tokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let tokenUsageFound = false;
    for (const usage of model.usages?.split('|') ?? []) {
      try {
        const data = JSON.parse(usage) as Record<string, unknown>;
        const turn = (data.turn ?? {}) as Record<string, unknown>;
        if (typeof turn.input_tokens === 'number' || typeof turn.output_tokens === 'number') {
          tokenUsageFound = true;
          inputTokens += typeof turn.input_tokens === 'number' ? turn.input_tokens : 0;
          outputTokens += typeof turn.output_tokens === 'number' ? turn.output_tokens : 0;
        }
        const total = data.total_tokens ?? data.totalTokens ?? data.total;
        if (typeof total === 'number') {
          tokens += total;
        } else {
          for (const [key, value] of Object.entries(data)) {
            if (key.toLowerCase().includes('token') && typeof value === 'number') {
              tokens += value;
            }
          }
        }
      } catch { /* Unknown token formats remain unavailable. */ }
    }
    return {
      startedAt: run?.startedAt ?? 0, results: totals.results,
      infrastructure: totals.infrastructure ?? 0, modelCalls: model.calls, tokens,
      ...(tokenUsageFound ? { inputTokens, outputTokens } : {}),
      elapsedMs: run?.startedAt ? Math.max(0, Date.now() - run.startedAt - this.resumeGaps(id)) : 0,
    };
  }

  cleanTestRuns(id: string): { name: string; total: number }[] {
    return this.db.prepare(`
      SELECT name, COUNT(*) AS total FROM results
      WHERE run_id=? AND outcome IN ('passed','failed')
      GROUP BY name HAVING SUM(outcome='failed')=0 ORDER BY name COLLATE BINARY
    `).all(id) as { name: string; total: number }[];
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
