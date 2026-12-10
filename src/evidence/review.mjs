import { join } from 'node:path';
import { readBounded, sha256 } from '../contract/suite.mjs';
import { analyzeCycle } from '../trace/cycle.mjs';
import { compareCase } from '../release/decision.mjs';
import { ArchiveError } from './archive.mjs';

function equal(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function predicate(flag, message) {
  if (!flag) throw new ArchiveError('integrity', message);
}

async function reconstruct(directory, report, side, role) {
  const trace = await readBounded(join(directory, side.traceFile), report.limits.traceBytes);
  if (trace.length === 0) {
    predicate(side.capture.traceSha256 === null, role + ' empty trace marker changed during review');
  } else {
    predicate(side.capture.traceSha256 === sha256(trace), role + ' trace changed during review');
  }
  const captured = { ...side.capture, trace };
  const analysis = analyzeCycle(report.controllers[role], captured);
  return {
    capture: {
      emulator: side.capture.emulator,
      termination: side.capture.termination,
      exitCode: side.capture.exitCode,
      signal: side.capture.signal,
      milliseconds: side.capture.milliseconds,
      stdout: side.capture.stdout,
      stdoutBytes: side.capture.stdoutBytes,
      traceBytes: side.capture.traceBytes,
      traceSha256: side.capture.traceSha256,
    },
    analysis,
  };
}

export async function review(archive, id) {
  const { report, controllers, traces } = await archive.read(id, { full: true });
  const directory = archive.path(id);
  const results = [];
  for (const [index, item] of report.cases.entries()) {
    const reference = await reconstruct(directory, report, item.reference, 'reference');
    const candidate = await reconstruct(directory, report, item.candidate, 'candidate');
    predicate(equal(reference.analysis, item.reference.analysis), 'reference path changed on replay: ' + item.id);
    predicate(equal(candidate.analysis, item.candidate.analysis), 'candidate path changed on replay: ' + item.id);
    predicate(equal(reference.capture, item.reference.capture), 'reference capture identity mismatch: ' + item.id);
    predicate(equal(candidate.capture, item.candidate.capture), 'candidate capture identity mismatch: ' + item.id);
    const comparison = compareCase(report.suite.cases[index], reference.analysis, candidate.analysis);
    predicate(comparison.id === item.id && comparison.decision === item.decision &&
      comparison.pathChanged === item.pathChanged && equal(comparison.reasons, item.reasons),
      'comparison changed on replay: ' + item.id);
    results.push({
      id: item.id,
      disposition: comparison.decision,
      referenceInstructions: reference.analysis.cycleInstructionCount,
      candidateInstructions: candidate.analysis.cycleInstructionCount,
    });
  }
  return { id, status: 'verified', mode: report.mode, controllers, traces, results };
}
