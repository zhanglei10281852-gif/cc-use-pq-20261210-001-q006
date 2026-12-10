import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Archive } from '../src/evidence/archive.mjs';
import { evidenceServer } from '../src/http/evidence.mjs';

const root = await mkdtemp(join(tmpdir(), 'sortline-acceptance-'));
const archive = new Archive(join(root, 'evidence'));
const maxMilliseconds = 60000;
const maxRssKiB = 256 * 1024;

function cli(args, expectedCode) {
  const result = spawnSync(process.execPath, ['src/cli.mjs', ...args], {
    encoding: 'utf8',
    timeout: maxMilliseconds,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expectedCode, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function cliError(args, expectedCode, messagePattern) {
  const result = spawnSync(process.execPath, ['src/cli.mjs', ...args], {
    encoding: 'utf8',
    timeout: maxMilliseconds,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expectedCode, result.stderr || result.stdout);
  const decoded = JSON.parse(result.stderr);
  assert.match(decoded.message, messagePattern);
  return decoded;
}

function run(candidate, disposition, extra = []) {
  return cli([
    'assess', '--suite', 'fixtures/intake.json', '--reference', 'build/reference.elf',
    '--candidate', 'build/' + candidate + '.elf', '--store', archive.root, ...extra,
  ], disposition);
}

async function verifyEndpoints(blockedId) {
  const server = evidenceServer(archive);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  try {
    const response = await fetch(endpoint + '/reports/' + blockedId);
    assert.equal(response.status, 200);
    const report = await response.json();
    const changed = report.cases.find(({ id }) => id === 'reflective');
    assert.equal(changed.candidate.observedRoute, 'optical');
    assert.equal(changed.reference.observedRoute, 'optical');
    assert.ok(changed.candidate.buildPath.includes('uncertain'));
    assert.ok(changed.reference.buildPath.includes('valid'));
    assert.equal(report.summary.decision, 'blocked');
    const verification = await fetch(endpoint + '/reports/' + blockedId + '/verify');
    assert.equal(verification.status, 200);
    const decoded = await verification.json();
    assert.equal(decoded.traces.length, 10);
    assert.equal(decoded.controllers.length, 2);
    return { observedRoute: changed.candidate.observedRoute, pathChanged: changed.pathChanged };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function continuous(candidate, disposition, extra = []) {
  return cli([
    'assess', '--suite', 'fixtures/continuous-intake.json', '--reference', 'build/reference.elf',
    '--candidate', 'build/' + candidate + '.elf', '--store', archive.root, ...extra,
  ], disposition);
}

async function verifyContinuousQueries(previousId, pendingAssessment) {
  const server = evidenceServer(archive);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const samples = [];
  try {
    const limit = performance.now() + 4000;
    while (performance.now() < limit) {
      const tick = performance.now();
      const response = await fetch(endpoint + '/reports/' + previousId);
      const latency = performance.now() - tick;
      assert.ok(latency < 1000, 'archived report query exceeded one second: ' + Math.round(latency) + 'ms');
      assert.equal(response.status, 200);
      samples.push(Math.round(latency));
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, 1000 - latency)));
    }
    const created = await pendingAssessment;
    const fresh = await fetch(endpoint + '/reports/' + created.report.id);
    assert.equal(fresh.status, 200);
    const body = await fresh.json();
    assert.equal(body.mode, 'continuous');
    assert.ok(samples.length >= 3, 'expected at least three per-second archived queries');
    return { id: created.report.id, querySamples: samples.length, slowestQueryMs: Math.max(...samples) };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

try {
  const started = performance.now();
  const signals = cli(['doctor'], 0);
  assert.equal(signals.node, '22.23.4');
  const clean = run('reference', 0);
  const blocked = run('rollout', 3);
  const interrupted = run('interrupted', 4);
  const bounded = run('rollout', 4, ['--trace-bytes', '128']);
  const repeated = run('rollout', 3);
  assert.equal(clean.counts.approved, 5);
  assert.deepEqual(blocked.affected, ['reflective']);
  assert.deepEqual(interrupted.affected, ['reflective']);
  assert.equal(bounded.counts.inconclusive, 5);
  assert.equal(repeated.outcome, 'reused');
  assert.equal(repeated.id, blocked.id);
  const stopped = await archive.read(interrupted.id);
  assert.equal(stopped.cases[1].candidate.capture.exitCode, 71);
  const clipped = await archive.read(bounded.id);
  assert.ok(clipped.cases.every(({ candidate }) => candidate.capture.traceBytes === 128));
  const endpoint = await verifyEndpoints(blocked.id);
  const delta = cli(['compare', '--before', blocked.id, '--after', clean.id, '--store', archive.root], 0);
  assert.equal(delta.counts.cleared, 1);

  /* Continuous run condition: the carried scan state blocks both follow-up items. */
  const carried = continuous('rollout', 3);
  assert.deepEqual(carried.affected, ['solar-followup', 'battery-followup']);
  const carriedReport = await archive.read(carried.id);
  assert.equal(carriedReport.mode, 'continuous');
  assert.equal(carriedReport.runs.length, 2);
  assert.deepEqual(carriedReport.cases.map(({ id }) => id),
    ['manual-first', 'solar-followup', 'battery-followup']);
  assert.deepEqual(
    carriedReport.cases[1].candidate.analysis.path,
    ['begin', 'uncertain', 'optical', 'commit', 'end'],
  );
  /* A cold re-run of the same ordered inputs is a distinct archived record. */
  const twinPath = join(root, 'cold-twin.json');
  const coldSuite = JSON.stringify({ ...carriedReport.suite, mode: 'single' });
  await writeFile(twinPath, coldSuite);
  const coldTwin = cli([
    'assess', '--suite', twinPath, '--reference', 'build/reference.elf',
    '--candidate', 'build/rollout.elf', '--store', archive.root,
  ], 3);
  assert.notEqual(coldTwin.id, carried.id);
  assert.equal(coldTwin.counts.blocked, 1);
  cliError(
    ['compare', '--before', coldTwin.id, '--after', carried.id, '--store', archive.root],
    2, /differ/,
  );

  /* Early exit: the confirmed first item stays reviewable, later items are not-reached. */
  const early = continuous('interrupted', 4);
  const earlyReport = await archive.read(early.id);
  assert.equal(earlyReport.cases[0].decision, 'approved');
  assert.equal(earlyReport.cases[0].candidate.capture.termination, 'complete');
  assert.equal(earlyReport.cases[1].candidate.capture.termination, 'not-reached');
  assert.equal(earlyReport.cases[2].candidate.capture.traceSha256, null);
  assert.equal(earlyReport.runs.find(({ role }) => role === 'candidate').exitCode, 71);

  /* Deadline-bound continuous run while archived reports keep answering every second. */
  const pending = import('../src/release/assess.mjs').then(({ assess }) => assess({
    archive,
    suitePath: 'fixtures/continuous-intake.json',
    referencePath: 'build/reference.elf',
    candidatePath: 'build/stalled.elf',
    limits: { milliseconds: 2000 },
  }));
  const served = await verifyContinuousQueries(blocked.id, pending);
  const stalledReport = await archive.read(served.id);
  assert.equal(stalledReport.cases[0].candidate.capture.termination, 'complete');
  assert.equal(stalledReport.cases[1].candidate.capture.termination, 'deadline');
  assert.equal(stalledReport.cases[2].candidate.capture.termination, 'not-reached');

  const observedMilliseconds = Math.round(performance.now() - started);
  const rssKiB = process.resourceUsage().maxRSS;
  assert.ok(observedMilliseconds < maxMilliseconds, 'acceptance scenarios exceeded time budget');
  assert.ok(rssKiB < maxRssKiB, 'review process exceeded RSS budget');
  console.log(JSON.stringify({
    toolchain: signals,
    baseline: clean.decision,
    sameOutputDifferentPath: endpoint,
    candidate: blocked.decision,
    earlyExit: interrupted.decision,
    truncated: bounded.decision,
    recovered: delta.counts.cleared,
    continuousCarriedState: carried.affected,
    coldTwinArchivedSeparately: coldTwin.id !== carried.id,
    continuousEarlyExit: earlyReport.cases.map(({ decision }) => decision),
    archivedQueryService: served,
    elapsedMilliseconds: observedMilliseconds,
    reviewProcessPeakRssKiB: rssKiB,
  }));
} finally {
  await rm(root, { recursive: true, force: true });
}
