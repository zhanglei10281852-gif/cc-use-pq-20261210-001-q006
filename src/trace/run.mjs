import { phases, stations } from '../contract/suite.mjs';
import { analyzeCycle } from './cycle.mjs';

const traceLine = /^Trace (\d+): 0x[0-9a-f]+ \[[0-9a-f]+\/([0-9a-f]{16})\/[0-9a-f]+\/[0-9a-f]+\](?: .*)?$/;
const runIssueLimit = 24;

function describeMap(controller) {
  return new Map(controller.probes.map((probe) => [probe.pc, probe]));
}

function makeRunIssueRecorder() {
  const issues = [];
  const counts = new Map();
  function add(code, line = null, detail = null) {
    counts.set(code, (counts.get(code) ?? 0) + 1);
    if (issues.length < runIssueLimit) issues.push({ code, line, detail });
  }
  return {
    add,
    result() {
      return {
        issues,
        issueCounts: Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b))),
      };
    },
  };
}

function splitOutput(stdout, expected) {
  const normalized = stdout.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  /* A trailing newline produces one empty final element, which is not an item. */
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const outputs = [];
  for (let index = 0; index < expected; index += 1) {
    outputs.push(index < lines.length ? lines[index] + '\n' : '');
  }
  return outputs;
}

function eventFor(probe) {
  if (phases.includes(probe.event)) return 'phase';
  if (stations.includes(probe.event)) return 'route';
  return probe.event;
}

function sliceTermination(slice, runTermination) {
  if (slice.ends >= 1) return 'complete';
  if (slice.begins === 0) return 'not-reached';
  return runTermination;
}

/*
 * A continuous capture is one QEMU process that serves an ordered intake
 * sequence. The trace is cut at cycle probe hits so every item keeps the exact
 * raw instructions of its own cycle; slices can then be replayed through the
 * single-cycle analyzer without losing line ordering.
 */
export function analyzeContinuousRun(controller, capture, expectedCount) {
  const indexed = describeMap(controller);
  const recorder = makeRunIssueRecorder();
  const slices = Array.from({ length: expectedCount }, () => ({ chunks: [], begins: 0, ends: 0 }));
  let active = -1;
  let line = 0;
  let start = 0;
  let firstThread = null;
  let unknownLines = 0;

  while (start < capture.trace.length) {
    const newline = capture.trace.indexOf(10, start);
    const end = newline === -1 ? capture.trace.length : newline;
    line += 1;
    const rawLine = capture.trace.subarray(start, end + (newline === -1 ? 0 : 1));
    if (end > start) {
      const text = capture.trace.toString('utf8', start, Math.min(start + 2048, end));
      const entry = traceLine.exec(text);
      if (!entry) {
        unknownLines += 1;
        recorder.add('unexpected-trace-line', line, text.slice(0, 160));
      } else {
        const [, thread, pc] = entry;
        firstThread ??= thread;
        if (firstThread !== thread) recorder.add('multiple-threads', line, thread);
        const probe = indexed.get(pc);
        if (probe) {
          const stage = eventFor(probe);
          if (stage === 'begin') {
            active += 1;
            if (active >= expectedCount) {
              recorder.add('extra-cycle', line, 'expected ' + expectedCount + ' items');
            }
          }
          if (active >= 0 && active < expectedCount) {
            const slice = slices[active];
            slice.chunks.push(rawLine);
            if (stage === 'begin') slice.begins += 1;
            if (stage === 'end') slice.ends += 1;
          } else {
            recorder.add('probe-outside-cycle', line, probe.event);
          }
        }
      }
    }
    start = end + 1;
  }

  const outputs = splitOutput(capture.stdout, expectedCount);
  const items = slices.map((slice, index) => {
    const trace = Buffer.concat(slice.chunks);
    if (slice.begins > 1 || slice.ends > 1) recorder.add('overlapping-cycle', index + 1);
    const synthetic = {
      ...capture,
      trace,
      stdout: outputs[index],
      termination: sliceTermination(slice, capture.termination),
    };
    const analysis = analyzeCycle(controller, synthetic);
    return { trace, stdout: outputs[index], analysis };
  });
  const diagnostics = recorder.result();
  return {
    state: Object.keys(diagnostics.issueCounts).length === 0 ? 'verified' : 'insufficient',
    unknownLines,
    ...diagnostics,
    items,
  };
}
