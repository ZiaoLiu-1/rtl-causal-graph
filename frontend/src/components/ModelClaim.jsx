import React from 'react';

export function ModelClaim({ proposal, validation, hypothesis, onLoad }) {
  if (!proposal || !validation) return null;
  return (
    <section className="desk-notice" aria-label="Model-generated claim" style={{ display: 'grid' }}>
      <strong>Model-generated claim</strong>
      <div>{proposal.input_source} · {proposal.model}</div>
      <div>Observation {proposal.claim?.obs_id || 'unspecified'}</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 245px), 1fr))', gap: 12 }}>
        <div style={{ minWidth: 0 }}>
          <strong>Model citation</strong>
          <pre style={{ overflow: 'auto' }}>{JSON.stringify(proposal.claim, null, 2)}</pre>
        </div>
        <div style={{ minWidth: 0 }}>
          <strong>Server validation</strong>
          <pre style={{ overflow: 'auto' }}>{JSON.stringify(validation, null, 2)}</pre>
        </div>
      </div>
      <button type="button" className="btn sm" onClick={() => onLoad(proposal, validation, hypothesis)}>
        Load model claim into Verdict
      </button>
    </section>
  );
}
