import { LOCAL_DISCOVERY_PROFILE_ID, isLocalDiscoveryProfile } from './local-discovery-profile.mjs';
import { COHORT_PROFILE_ID, isCohortResponsesProfile } from './cohort-responses-profile.mjs';
import { profileExecutionModelMatches as priorModelMatches } from './native-entity-page-profile.mjs';
import { G03_MODEL_PROFILE_ID, isG03ModelProfile } from './native-g03-date-png-profile.mjs';
import {
  RELATION_MODEL_PROFILE_ID,
  isRelationModelProfile,
} from './native-relation-model-profile.mjs';

/** Exact new workload; frozen prior execution modules and model pins remain unchanged. */
export const profileExecutionModelMatches = (profile) =>
  profile?.id === LOCAL_DISCOVERY_PROFILE_ID
    ? isLocalDiscoveryProfile(profile)
    : profile?.id === COHORT_PROFILE_ID
      ? isCohortResponsesProfile(profile)
      : profile?.id === RELATION_MODEL_PROFILE_ID
        ? isRelationModelProfile(profile)
        : profile?.id === G03_MODEL_PROFILE_ID
          ? isG03ModelProfile(profile)
          : priorModelMatches(profile);
