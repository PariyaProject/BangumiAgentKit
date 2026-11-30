import { isDeepStrictEqual } from 'node:util';
import {
  LOCAL_DISCOVERY_ARGS,
  LOCAL_DISCOVERY_MODEL,
  LOCAL_DISCOVERY_TOOLS,
} from './local-discovery-chat.mjs';

export const LOCAL_DISCOVERY_PROFILE_ID = 'local-discovery-ties-completion-v1';
export const LOCAL_DISCOVERY_ATTESTATION =
  'docs/product/local-discovery-activation-attestation.json';
export const OLLAMA_VERSION = '0.30.11';
export const OLLAMA_EXECUTABLE_SHA256 =
  '4ef169fbba38c53e09facd977cd89b16301db67e50935a73128563f117e21d16';
export const OLLAMA_MANIFEST_SHA256 =
  '8f68893c685c3ddff2aa3fffce2aa60a30bb2da65ca488b61fff134a4d1730e7';
export const LOCAL_DISCOVERY_PROFILE = Object.freeze({
  id: LOCAL_DISCOVERY_PROFILE_ID,
  frontierId: 'G14',
  epochId: 'run95-local-discovery-activation-v1',
  toolName: LOCAL_DISCOVERY_TOOLS[0],
  toolNames: LOCAL_DISCOVERY_TOOLS,
  argumentProfile: 'score-ties-asc-completion-proxy-native-png-v1',
  claimLabelName: 'harness-r95-local-discovery-v1-claimed',
  reportPath: 'docs/live-probes/local-discovery-ties-completion-run95-v1.json',
  selectionEvidencePath: 'docs/research/run95-local-discovery-activation-2026-11-30.md',
  evidenceKind: 'local_discovery_native_agent_mcp_v1',
  answerCheckMethod: 'partial-completion-proxy-score-ties-and-decoded-png-v1',
  acceptanceScope: 'agent-mcp-local-discovery-synthetic-source-only',
  networkMode: 'owned-macos-loopback-ollama-no-live-source-v1',
  model: LOCAL_DISCOVERY_MODEL,
  reasoningEffort: 'disabled',
  maxAnswerBytes: 2048,
  calls: Object.freeze(
    LOCAL_DISCOVERY_TOOLS.map((toolName) =>
      Object.freeze({ toolName, arguments: LOCAL_DISCOVERY_ARGS }),
    ),
  ),
});
export const isLocalDiscoveryProfile = (profile) =>
  isDeepStrictEqual(profile, LOCAL_DISCOVERY_PROFILE);
