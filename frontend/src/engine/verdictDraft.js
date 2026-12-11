// Filing scope is case + exact recorded observation. Titles and RTL locations can repeat.
export function matchingVerdictBugs(state, caseId, obsId) {
  if (!caseId || !obsId || state?.case_id !== caseId) return [];
  return (state.bugs || []).filter(bug => bug.obs_ids?.includes(obsId));
}

export function matchesVerdictScope(claim, caseId, obsId) {
  return Boolean(caseId && obsId && claim?.case_id === caseId && claim?.obs_id === obsId);
}

export function draftStorageKey(caseKey, digest, obsId) {
  return JSON.stringify(['rtl-verdict-draft-v1', caseKey, digest || '', obsId]);
}

export function incomingCitationAction(draft, candidate, caseId, obsId) {
  if (!matchesVerdictScope(candidate.proposal?.claim, caseId, obsId)) return 'wrong-scope';
  const changesEvidence = draft.text !== JSON.stringify(candidate.proposal.claim, null, 2)
    || draft.hypothesis !== (candidate.hypothesis || '');
  return draft.edited && changesEvidence ? 'review' : 'apply';
}
