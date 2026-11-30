import { LOCAL_DISCOVERY_DIAGNOSTICS } from './agent-mcp-profile-claims.mjs';

export const localDiscoveryDiagnostic = (error) =>
  LOCAL_DISCOVERY_DIAGNOSTICS.includes(error?.message)
    ? error.message
    : 'LOCAL_DISCOVERY_EXECUTION_INCOMPLETE';
