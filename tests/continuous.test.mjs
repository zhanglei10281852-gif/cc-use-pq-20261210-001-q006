import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Archive } from '../src/evidence/archive.mjs';
import { assess } from '../src/release/assess.mjs';
import { review } from '../src/evidence/review.mjs';
import { excerpt } from '../src/evidence/excerpt.mjs';
import { compareReports } from '../src/release/history.mjs';
import { evidenceServer } from '../src/http/evidence.mjs';
import { loadSuite } from '../src/contract/suite.mjs';

const continuousPath = 'fixtures/continuous-intake.json';
const referencePath = 'build/reference.elf';
const rolloutPath = 'build/rollout.elf';
const interruptedPath = 'build/interrupted.elf';
const stalledPath = 'build/stalled.elf';

async function workspace(t) {
  const path = await mkdtemp(join(tmpdir(), 'sortline-continuous-test-'));
  t.after(() => rm(path, { force: true, recursive: true }));
  return path;
}

async function coldTwinPath(root) {
  const suite = await loadSuite(continuousPath);
  const path = join(root, 'cold-twin.json');
  await writeFile(path, JSON.stringify({ ...suite, mode: 'single' }));
  return path;
}

test('continuous runs preserve order, per-item paths and expose the carried scan state', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const result = await assess({
    archive, suitePath: continuousPath, referencePath, candidatePath: rolloutPath,
  });
  assert.equal(result.outcome, 'created');
  const report = result.report;
  assert.equal(report.mode, 'continuous');
  assert.deepEqual(report.cases.map(({ id }) => id), ['manual-first', 'solar-followup', 'battery-followup']);
  assert.equal(report.runs.length, 2);
  assert.deepEqual(report.runs.map(({ role }) => role), ['reference', 'candidate']);
  assert.ok(report.runs.every(({ termination }) => termination === 'complete'));

  const [manual, solar, battery] = report.cases;
  /* First item: both firmware versions independently mark the manual review item. */
  assert.equal(manual.decision, 'approved');
  assert.deepEqual(manual.reference.analysis.path, ['begin', 'uncertain', 'review', 'commit', 'end']);
  assert.deepEqual(manual.candidate.analysis.path, manual.reference.analysis.path);
  /* Second item: the reference clears its scan state, the rollout keeps the first item's state. */
  assert.equal(solar.decision, 'blocked');
  assert.deepEqual(solar.reference.analysis.path, ['begin', 'valid', 'optical', 'commit', 'end']);
  assert.deepEqual(solar.candidate.analysis.path, ['begin', 'uncertain', 'optical', 'commit', 'end']);
  assert.equal(solar.pathChanged, true);
  assert.ok(solar.reasons.some(({ code }) => code === 'phase'));
  /* Third item proves the latch stays carried for the whole continuous run. */
  assert.equal(battery.decision, 'blocked');
  assert.equal(battery.candidate.analysis.phase, 'uncertain');
  assert.equal(battery.reference.analysis.phase, 'valid');
  assert.equal(battery.candidate.analysis.route, 'battery');

  const verified = await review(archive, report.id);
  assert.equal(verified.status, 'verified');
  /* Two sides times three items, plus two run-level reconstructions. */
  assert.equal(verified.traces.length, 8);
});

test('an early exit still publishes the confirmed first item and reports later items by evidence state', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const { report } = await assess({
    archive, suitePath: continuousPath, referencePath, candidatePath: interruptedPath,
  });
  const [manual, solar, battery] = report.cases;
  assert.equal(manual.decision, 'approved');
  assert.equal(manual.candidate.capture.termination, 'complete');
  assert.equal(manual.candidate.analysis.state, 'verified');
  assert.equal(manual.candidate.analysis.closed, true);
  for (const later of [solar, battery]) {
    assert.equal(later.decision, 'inconclusive');
    assert.equal(later.candidate.capture.termination, 'not-reached');
    assert.equal(later.candidate.capture.traceBytes, 0);
    assert.equal(later.candidate.capture.traceSha256, null);
    assert.equal(later.candidate.analysis.issueCounts['missing-execution'], 1);
  }
  const candidateRun = report.runs.find(({ role }) => role === 'candidate');
  assert.equal(candidateRun.termination, 'guest-error');
  assert.equal(candidateRun.exitCode, 71);
  const verified = await review(archive, report.id);
  assert.equal(verified.results[0].disposition, 'approved');
  assert.equal(verified.results[1].disposition, 'inconclusive');

  /* Excerpts describe not-reached slices without inventing instructions. */
  const empty = await excerpt(archive, report.id, {
    caseId: 'solar-followup', role: 'candidate', event: null, radius: 3,
  });
  assert.equal(empty.termination, 'not-reached');
  assert.equal(empty.traceSha256, null);
  assert.deepEqual(empty.lines, []);
  await assert.rejects(
    excerpt(archive, report.id, { caseId: 'solar-followup', role: 'candidate', event: 'begin', radius: 3 }),
    /not observed/,
  );
  const first = await excerpt(archive, report.id, {
    caseId: 'manual-first', role: 'candidate', event: 'end', radius: 0,
  });
  assert.equal(first.lines[0].probe.symbol, 'cycle_end');
});

test('a deadline inside the second item waits the full limit but keeps the first item reviewable', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const started = performance.now();
  const { report } = await assess({
    archive, suitePath: continuousPath, referencePath, candidatePath: stalledPath,
    limits: { milliseconds: 1500 },
  });
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 1400, 'the stalled trial must run until its deadline: ' + Math.round(elapsed) + 'ms');
  const [manual, solar, battery] = report.cases;
  assert.equal(manual.decision, 'approved');
  assert.equal(manual.candidate.capture.termination, 'complete');
  assert.equal(manual.candidate.capture.stdout, 'review\n');
  assert.equal(solar.candidate.capture.termination, 'deadline');
  assert.deepEqual(solar.candidate.analysis.path, ['begin']);
  assert.equal(solar.candidate.analysis.closed, false);
  assert.equal(battery.candidate.capture.termination, 'not-reached');
  assert.equal(report.runs.find(({ role }) => role === 'candidate').termination, 'deadline');
  assert.equal((await review(archive, report.id)).status, 'verified');
});

test('cold and continuous runs on the same inputs are separate archived cases with distinct applicability', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const cold = await assess({
    archive, suitePath: await coldTwinPath(root), referencePath, candidatePath: rolloutPath,
  });
  const continuous = await assess({
    archive, suitePath: continuousPath, referencePath, candidatePath: rolloutPath,
  });
  assert.notEqual(cold.report.id, continuous.report.id);
  assert.equal(cold.report.mode, 'single');
  assert.equal(continuous.report.mode, 'continuous');
  assert.equal(cold.report.runs.length, 0);
  assert.equal(continuous.report.runs.length, 2);
  /* Cold runs clear state per process: only the genuinely uncertain optical item is blocked. */
  assert.equal(cold.report.summary.counts.blocked, 1);
  /* Continuous runs carry the state: both follow-up items are blocked. */
  assert.equal(continuous.report.summary.counts.blocked, 2);
  const listed = await archive.list();
  assert.deepEqual(listed.map(({ mode }) => mode).sort(), ['continuous', 'single']);
  /* The two conditions cannot be reconciled as the same run context. */
  await assert.rejects(
    compareReports(archive, cold.report.id, continuous.report.id),
    /differ/,
  );
  /* Repeating either assessment reuses its own archived record. */
  const again = await assess({
    archive, suitePath: continuousPath, referencePath, candidatePath: rolloutPath,
  });
  assert.equal(again.outcome, 'reused');
  assert.equal(again.report.id, continuous.report.id);
});

test('compare rejects differing run conditions even when suite hashes happen to match', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const cold = await assess({
    archive, suitePath: await coldTwinPath(root), referencePath, candidatePath: rolloutPath,
  });
  const continuous = await assess({
    archive, suitePath: continuousPath, referencePath, candidatePath: rolloutPath,
  });
  const originalRead = archive.read.bind(archive);
  /* Simulate the same input digest being run under two different run conditions.
   * Only the plain report reads used for the condition gate are projected; the
   * full integrity verification later keeps reading the untouched archive. */
  let calls = 0;
  archive.read = async (id, options) => {
    const report = await originalRead(id, options);
    if (!options?.full && id === continuous.report.id) {
      calls += 1;
      return { ...report, suiteHash: cold.report.suiteHash };
    }
    return report;
  };
  await assert.rejects(
    compareReports(archive, cold.report.id, continuous.report.id),
    /run condition differs: single cold evidence cannot be compared with continuous runs/,
  );
  assert.ok(calls >= 1);
});

test('previously published reports answer within one second throughout a deadline-bound assessment', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const older = await assess({
    archive, suitePath: 'fixtures/intake.json', referencePath, candidatePath: rolloutPath,
  });
  const server = evidenceServer(archive);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + server.address().port;

  const pending = assess({
    archive, suitePath: continuousPath, referencePath, candidatePath: stalledPath,
    limits: { milliseconds: 2000 },
  });
  const samples = [];
  const deadline = performance.now() + 4000;
  while (performance.now() < deadline) {
    const tick = performance.now();
    const response = await fetch(endpoint + '/reports/' + older.report.id);
    const latency = performance.now() - tick;
    assert.ok(latency < 1000, 'old report query exceeded one second: ' + Math.round(latency) + 'ms');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.id, older.report.id);
    samples.push(Math.round(latency));
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, 1000 - (performance.now() - tick))));
  }
  const created = await pending;
  assert.equal(created.report.summary.decision, 'inconclusive');
  /* At least one query per second from start until the new result could be queried. */
  assert.ok(samples.length >= 3, 'expected at least three per-second queries, got ' + samples.length);
  const fresh = await fetch(endpoint + '/reports/' + created.report.id);
  assert.equal(fresh.status, 200);
  assert.equal((await fresh.json()).mode, 'continuous');
});
