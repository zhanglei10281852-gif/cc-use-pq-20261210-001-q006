import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeContinuousRun } from '../src/trace/run.mjs';
import { analyzeCycle } from '../src/trace/cycle.mjs';
import { loadElf } from '../src/elf/controller.mjs';

const { description } = await loadElf('build/reference.elf');
const byEvent = new Map(description.probes.map((probe) => [probe.event, probe]));

function frame(pc, thread = 0) {
  return 'Trace ' + thread + ': 0x7f7700012345 [0000000000000000/' + pc + '/1040c0b3/00000201] symbol\n';
}

function traceOf(events, thread = 0) {
  return Buffer.from(events.map((event) => frame(byEvent.get(event).pc, thread)).join(''));
}

const reviewCycle = ['begin', 'uncertain', 'review', 'commit', 'end'];
const opticalCycle = ['begin', 'valid', 'optical', 'commit', 'end'];
const batteryCycle = ['begin', 'valid', 'battery', 'commit', 'end'];
const baseCapture = {
  stdout: 'review\noptical\nbattery\n',
  exitCode: 0,
  signal: null,
  termination: 'complete',
};

test('a continuous trace is split into ordered per-item slices with independent paths', () => {
  const capture = { ...baseCapture, trace: traceOf([...reviewCycle, ...opticalCycle, ...batteryCycle]) };
  const run = analyzeContinuousRun(description, capture, 3);
  assert.equal(run.state, 'verified');
  assert.deepEqual(run.items.map((item) => item.analysis.path), [reviewCycle, opticalCycle, batteryCycle]);
  assert.deepEqual(run.items.map((item) => item.analysis.route), ['review', 'optical', 'battery']);
  assert.deepEqual(run.items.map((item) => item.stdout), ['review\n', 'optical\n', 'battery\n']);
  for (const item of run.items) {
    assert.equal(item.analysis.state, 'verified');
    assert.equal(item.analysis.cycleInstructionCount, 5);
  }
  /* Slicing is lossless: the slices reconstruct the original trace. */
  assert.ok(Buffer.concat(run.items.map((item) => item.trace)).equals(capture.trace));
  /* Each slice analyzed on its own produces the same facts as the run analysis. */
  for (const [index, item] of run.items.entries()) {
    const solo = analyzeCycle(description, {
      ...capture,
      trace: item.trace,
      stdout: item.stdout,
      termination: 'complete',
    });
    assert.deepEqual(solo, item.analysis);
  }
});

test('a guest exit after the first item leaves a reviewable item and not-reached followers', () => {
  const capture = {
    ...baseCapture,
    stdout: 'review\n',
    exitCode: 71,
    signal: null,
    termination: 'guest-error',
    trace: traceOf(reviewCycle),
  };
  const run = analyzeContinuousRun(description, capture, 3);
  assert.equal(run.items[0].analysis.state, 'verified');
  assert.equal(run.items[0].analysis.closed, true);
  assert.deepEqual(run.items[0].analysis.path, reviewCycle);
  assert.equal(run.items[1].trace.length, 0);
  assert.equal(run.items[1].analysis.state, 'insufficient');
  assert.equal(run.items[1].analysis.issueCounts['missing-execution'], 1);
  assert.equal(run.items[2].trace.length, 0);
});

test('a deadline inside the second item keeps its partial context and hides nothing of the first', () => {
  const capture = {
    ...baseCapture,
    stdout: 'review\n',
    exitCode: null,
    signal: 'SIGKILL',
    termination: 'deadline',
    trace: traceOf([...reviewCycle, 'begin']),
  };
  const run = analyzeContinuousRun(description, capture, 3);
  assert.equal(run.items[0].analysis.state, 'verified');
  assert.deepEqual(run.items[0].analysis.path, reviewCycle);
  assert.equal(run.items[1].analysis.state, 'insufficient');
  assert.deepEqual(run.items[1].analysis.path, ['begin']);
  assert.equal(run.items[1].analysis.closed, false);
  assert.equal(run.items[1].analysis.issueCounts['incomplete-execution'], 1);
  assert.equal(run.items[2].trace.length, 0);
  assert.equal(run.items[2].analysis.issueCounts['missing-execution'], 1);
});

test('malformed trace lines inside a batch remain visible as run-level evidence gaps', () => {
  const outsider = '0000000000600000';
  const capture = {
    ...baseCapture,
    trace: Buffer.concat([
      Buffer.from(frame(outsider) + frame(outsider) + Buffer.from('warning\n')),
      traceOf([...reviewCycle, ...opticalCycle]),
    ]),
  };
  const run = analyzeContinuousRun(description, capture, 2);
  assert.equal(run.issueCounts['unexpected-trace-line'], 1);
  assert.equal(run.unknownLines, 1);
  assert.equal(run.state, 'insufficient');
  assert.deepEqual(run.items.map((item) => item.analysis.path), [reviewCycle, opticalCycle]);
  assert.deepEqual(run.items.map((item) => item.analysis.instructionCount), [5, 5]);
});

test('multi-thread execution inside a batch cannot be attributed to a single line', () => {
  const trace = Buffer.concat([
    traceOf(reviewCycle, 0),
    traceOf(opticalCycle, 1),
  ]);
  const run = analyzeContinuousRun(description, { ...baseCapture, stdout: 'review\noptical\n', trace }, 2);
  assert.equal(run.issueCounts['multiple-threads'], 5);
  assert.equal(run.state, 'insufficient');
});

test('more cycles than advertised intake items are flagged rather than silently dropped', () => {
  const capture = {
    ...baseCapture,
    trace: traceOf([...reviewCycle, ...opticalCycle, ...batteryCycle]),
  };
  const run = analyzeContinuousRun(description, capture, 2);
  assert.equal(run.issueCounts['extra-cycle'], 1);
  assert.equal(run.state, 'insufficient');
  assert.equal(run.items.length, 2);
});
