import { normalizeAgentMcpProfileDiagnostics } from './agent-mcp-profile-claims.mjs';
import { isProducedFailureObservation } from './agent-mcp-failure-observation.mjs';

const PROCESS_FAILURES = new Map([
  ['timeout', 'AGENT_MCP_PROCESS_TIMED_OUT'],
  ['output_limit', 'AGENT_MCP_PROCESS_OUTPUT_LIMIT'],
  ['spawn_failed', 'AGENT_MCP_PROCESS_SPAWN_FAILED'],
  ['cancelled', 'AGENT_MCP_PROCESS_CANCELLED'],
]);

/** Project a locally produced observation into the canonical Harness envelope. */
export function terminalMcpObservation(observation, { diagnosticPublished }) {
  if (!isProducedFailureObservation(observation) || typeof diagnosticPublished !== 'boolean')
    throw new TypeError('TERMINAL_MCP_OBSERVATION_INVALID');

  const { process, stream } = observation;
  const reason =
    PROCESS_FAILURES.get(process.reason) ??
    (process.reason === 'unrecognized' || process.exitCode === null
      ? 'AGENT_MCP_PROCESS_OBSERVATION_FAILED'
      : process.exitCode !== 0
        ? 'AGENT_MCP_PROCESS_EXIT_NONZERO'
        : stream.status !== 'complete'
          ? 'AGENT_MCP_EVENT_STREAM_INVALID'
          : !diagnosticPublished
            ? 'AGENT_MCP_DIAGNOSTIC_PUBLICATION_FAILED'
            : null);
  // Complete successful streams need their own semantic/source/answer verdict.
  if (reason === null) return null;
  return normalizeAgentMcpProfileDiagnostics({
    schemaVersion: 1,
    reasonCode: reason,
    checks: {
      diagnosticPublished,
      codexExecutionSucceeded: process.reason === null && process.exitCode === 0,
      eventStreamComplete: stream.status === 'complete',
      ...(process.exitCode !== null || process.reason === 'spawn_failed'
        ? { processSpawned: process.reason !== 'spawn_failed' }
        : {}),
      processTimedOut: process.reason === 'timeout',
      outputLimitExceeded: process.reason === 'output_limit',
    },
    counters: {
      processExitCode: process.exitCode !== null && process.exitCode >= 0 ? process.exitCode : null,
      // Retained bytes and deduplicated observer summaries do not establish process totals.
      codexStdoutBytes: process.reportedStdoutBytes,
      codexStderrBytes: process.reportedStderrBytes,
      codexMcpToolEvents: null,
      shellCalls: null,
    },
  });
}
