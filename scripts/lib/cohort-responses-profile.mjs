import { isDeepStrictEqual } from 'node:util';
import {
  COHORT_MODEL,
  COHORT_TOOL_NAMES,
  cohortToolArguments,
} from './cohort-responses-driver.mjs';

export const COHORT_PROFILE_ID = 'cohort-responses-mixed-coverage-v1';
export const COHORT_ATTESTATION_PATH = 'docs/product/cohort-responses-live-attestation.json';
export const COHORT_LIVE_REPORT_REFRESH_PATHS = Object.freeze([
  'docs/BANGUMI_TOOL_ACCEPTANCE_TASKS.md',
  'docs/product/frontier-ledger.json',
]);

const freeze = (value) => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};

export const COHORT_RESPONSES_PROFILE = freeze({
  id: COHORT_PROFILE_ID,
  frontierId: 'A01',
  epochId: 'run95-cohort-responses-first-live',
  toolName: COHORT_TOOL_NAMES[0],
  toolNames: COHORT_TOOL_NAMES,
  argumentProfile: 'paired-cohort-mixed-coverage-responses-v1',
  claimLabelName: 'harness-r95-cohort-responses-live-v1-claimed',
  reportPath: 'docs/live-probes/cohort-responses-mixed-coverage-run95-v1.json',
  selectionEvidencePath: 'docs/research/run95-cohort-responses-driver-2026-11-30.md',
  evidenceKind: 'cohort_responses_native_agent_mcp_v1',
  answerCheckMethod: 'paired-mixed-dispersion-and-decoded-png-v1',
  acceptanceScope: 'agent-mcp-cohort-responses-synthetic-source-only',
  networkMode: 'openai-responses-no-live-bangumi-source-v1',
  model: COHORT_MODEL,
  reasoningEffort: 'xhigh',
  maxAnswerBytes: 2048,
  calls: COHORT_TOOL_NAMES.map((toolName) => ({ toolName, arguments: cohortToolArguments() })),
});

export const isCohortResponsesProfile = (profile) =>
  isDeepStrictEqual(profile, COHORT_RESPONSES_PROFILE);
