import { loadSuite, sha256, suiteDigest } from '../contract/suite.mjs';
import { loadElf } from '../elf/controller.mjs';
import {
  captureBatchController,
  captureController,
  captureRecord,
  inspectEmulator,
  limits,
  sliceRecord,
  withControllers,
} from '../capture/qemu.mjs';
import { analyzeCycle } from '../trace/cycle.mjs';
import { analyzeContinuousRun } from '../trace/run.mjs';
import { compareCase, evidenceKey, makeReport } from './decision.mjs';

function abortIfRequested(signal) {
  if (signal?.aborted) throw signal.reason ?? new Error('assessment cancelled');
}

async function prepareAssessment(request) {
  const [suite, reference, candidate, emulator] = await Promise.all([
    loadSuite(request.suitePath),
    loadElf(request.referencePath),
    loadElf(request.candidatePath),
    inspectEmulator(),
  ]);
  abortIfRequested(request.signal);
  const identity = {
    suiteHash: suiteDigest(suite),
    mode: suite.mode,
    reference: reference.description,
    candidate: candidate.description,
    emulator,
    limits: limits(request.limits),
  };
  return {
    plan: { id: evidenceKey(identity), suite, ...identity },
    binaries: { reference: reference.bytes, candidate: candidate.bytes },
  };
}

async function publishTrace(publication, index, role, bytes) {
  return publication.trace(index, role, bytes);
}

/*
 * A closed item has its own complete evidence even if a later item in the same
 * continuous run stalls or exits. Items that never started are reported from
 * the actual evidence state; partial items inherit the run-level termination.
 */
function sliceTermination(analyzed, runTermination) {
  if (analyzed.analysis.closed) return 'complete';
  if (analyzed.trace.length === 0) return 'not-reached';
  return runTermination;
}

async function assessCold(context) {
  const results = [];
  for (const [index, item] of context.plan.suite.cases.entries()) {
    const sides = {};
    for (const role of ['reference', 'candidate']) {
      abortIfRequested(context.signal);
      const captured = await captureController(context.paths[role], item.reading, {
        cwd: context.cwd,
        limits: context.plan.limits,
        signal: context.signal,
      });
      abortIfRequested(context.signal);
      const analysis = analyzeCycle(context.plan[role], captured);
      const traceFile = await publishTrace(context.publication, index, role, captured.trace);
      sides[role] = { traceFile, capture: captureRecord(captured, context.plan.emulator), analysis };
    }
    const compared = compareCase(item, sides.reference.analysis, sides.candidate.analysis);
    results.push({ ...compared, reference: sides.reference, candidate: sides.candidate });
  }
  return { results, runs: [] };
}

async function captureContinuousSide(context, role) {
  abortIfRequested(context.signal);
  const captured = await captureBatchController(context.paths[role], context.plan.suite.cases, {
    cwd: context.cwd,
    limits: context.plan.limits,
    signal: context.signal,
  });
  abortIfRequested(context.signal);
  const run = analyzeContinuousRun(context.plan[role], captured, context.plan.suite.cases.length);
  const record = {
    role,
    termination: captured.termination,
    exitCode: captured.exitCode,
    signal: captured.signal,
    milliseconds: captured.milliseconds,
    items: context.plan.suite.cases.length,
    traceSha256: sha256(Buffer.concat(run.items.map((item) => item.trace))),
    issueCounts: run.issueCounts,
  };
  return { captured, run, record };
}

async function assessContinuous(context) {
  const sides = { reference: [], candidate: [] };
  const runs = [];
  for (const role of ['reference', 'candidate']) {
    const { captured, run, record } = await captureContinuousSide(context, role);
    runs.push(record);
    for (const [index, analyzed] of run.items.entries()) {
      const termination = sliceTermination(analyzed, captured.termination);
      const traceFile = await publishTrace(context.publication, index, role, analyzed.trace);
      sides[role].push({
        traceFile,
        capture: sliceRecord(captured, context.plan.emulator, {
          trace: analyzed.trace,
          stdout: analyzed.stdout,
          termination,
        }),
        analysis: analyzed.analysis,
      });
    }
  }

  const results = context.plan.suite.cases.map((item, index) => {
    const compared = compareCase(item, sides.reference[index].analysis, sides.candidate[index].analysis);
    return {
      ...compared,
      reference: sides.reference[index],
      candidate: sides.candidate[index],
    };
  });
  return { results, runs };
}

export async function assess(request) {
  const { plan, binaries } = await prepareAssessment(request);
  const existing = await request.archive.existing(plan.id);
  if (existing) return { outcome: 'reused', report: existing.report };
  const publication = await request.archive.begin(plan.id);
  try {
    await publication.controller('reference', binaries.reference);
    await publication.controller('candidate', binaries.candidate);
    const outcome = await withControllers(binaries, (paths, cwd) => {
      const context = { plan, publication, paths, cwd, signal: request.signal };
      return plan.suite.mode === 'continuous' ? assessContinuous(context) : assessCold(context);
    });
    abortIfRequested(request.signal);
    return await publication.commit(
      makeReport({ ...plan, runs: outcome.runs }, outcome.results, new Date().toISOString()),
    );
  } finally {
    await publication.discard();
  }
}
