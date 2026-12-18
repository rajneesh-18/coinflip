import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateFeedback, pollGate } from './gate-phase.js';

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

test('Sonar gate waits for its commit and returns conditions and issues', async () => {
  let clock = 0;
  let lists = 0;
  let tokenSeen = false;
  const result = await pollGate({
    project: 'crew-project', commit: 'wanted-commit', pullRequest: 42, token: 'secret-token',
    now: () => clock,
    wait: async (milliseconds) => { clock += milliseconds; },
    fetcher: async (input, init) => {
      const url = String(input);
      tokenSeen ||= new Headers(init?.headers).get('authorization') === 'Bearer secret-token';
      if (url.includes('project_pull_requests/list')) {
        lists += 1;
        return response({ pullRequests: [{ key: '42', analysisDate: 'today',
          commit: { sha: lists === 1 ? 'old-commit' : 'wanted-commit' } }] });
      }
      if (url.includes('qualitygates/project_status')) {
        return response({ projectStatus: { status: 'ERROR', conditions: [{ status: 'ERROR' }] } });
      }
      return response({ issues: [{ rule: 'S1234', component: 'src/a.ts', line: 7,
        message: 'avoid this' }] });
    },
  });
  assert.equal(result.status, 'ERROR');
  assert.equal(lists, 2);
  assert.equal(tokenSeen, true);
  assert.match(gateFeedback(JSON.stringify(result)), /S1234/);
  assert.equal(JSON.stringify(result).includes('secret-token'), false);
});

test('Sonar gate timeout remains unknown when no analysis has our commit', async () => {
  let clock = 0;
  const result = await pollGate({
    project: 'public-project', commit: 'ours', pullRequest: 9,
    now: () => clock,
    wait: async (milliseconds) => { clock += milliseconds; },
    fetcher: async () => response({ pullRequests: [{ key: '9', analysisDate: 'today',
      commit: { sha: 'other' } }] }),
  });
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(clock >= 10 * 60_000, true);
});

test('Sonar NONE means keep polling until a result is ready', async () => {
  let clock = 0;
  let gateCalls = 0;
  const result = await pollGate({
    project: 'crew-project', commit: 'sha', pullRequest: 12,
    now: () => clock,
    wait: async (milliseconds) => { clock += milliseconds; },
    fetcher: async (input) => {
      const url = String(input);
      if (url.includes('project_pull_requests/list')) {
        return response({ pullRequests: [{ key: '12', analysisDate: 'today',
          commit: { sha: 'sha' } }] });
      }
      if (url.includes('qualitygates/project_status')) {
        gateCalls += 1;
        return response({ projectStatus: { status: gateCalls === 1 ? 'NONE' : 'OK' } });
      }
      return response({ issues: [] });
    },
  });
  assert.equal(result.status, 'OK');
  assert.equal(gateCalls, 2);
});

test('Sonar outage for the full window is resumably interrupted', async () => {
  let clock = 0;
  const result = await pollGate({
    project: 'crew-project', commit: 'sha', pullRequest: 12,
    now: () => clock,
    wait: async (milliseconds) => { clock += milliseconds; },
    fetcher: async () => { throw new Error('network unreachable'); },
  });
  assert.equal(result.status, 'INTERRUPTED');
  assert.match(String(result.conditions[0]), /can be resumed/);
});
