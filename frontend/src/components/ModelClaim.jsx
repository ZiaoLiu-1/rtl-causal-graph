import React, { useState } from 'react';
import { copyToClipboard } from '../engine/runtime.js';
import '../styles/model-evidence.css';

function inline(text) {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).map((part, i) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 1) {
      return <code key={i}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length > 3) {
      return <strong key={i}>{part.slice(2, -2)}</strong>;
    }
    return part;
  });
}

const heading = /^#{1,6}\s+(.+)/;
const numbered = /^\s*(\d+)[.)]\s+(.+)/;
const bullet = /^\s*[-*+]\s+(.+)/;
const fence = /^\s*(`{3,}|~{3,})/;
const tableRule = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

function markdownBlocks(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  const cells = row => row.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
  const startsBlock = line => !line.trim() || heading.test(line) || fence.test(line) || bullet.test(line) || numbered.test(line);
  let i = 0;
  while (i < lines.length) {
    const start = i;
    const line = lines[i++];
    if (!line.trim()) continue;
    const delimiter = line.match(fence)?.[1];
    if (delimiter) {
      const body = [];
      while (i < lines.length && !lines[i].trimStart().startsWith(delimiter)) body.push(lines[i++]);
      if (i < lines.length) i++;
      blocks.push(<pre key={start} tabIndex={0}><code>{body.join('\n')}</code></pre>);
    } else if (heading.test(line)) {
      blocks.push(<h5 key={start}>{inline(line.replace(heading, '$1'))}</h5>);
    } else if (line.includes('|') && tableRule.test(lines[i] || '')) {
      const header = cells(line);
      const body = [];
      i++;
      while (i < lines.length && lines[i].includes('|')) body.push(cells(lines[i++]));
      blocks.push(<div key={start} className="answer-table-scroll" tabIndex={0}>
        <table><thead><tr>{header.map((cell, j) => <th key={j}>{inline(cell)}</th>)}</tr></thead>
          <tbody>{body.map((row, j) => <tr key={j}>{row.map((cell, k) => <td key={k}>{inline(cell)}</td>)}</tr>)}</tbody>
        </table>
      </div>);
    } else if (numbered.test(line) || bullet.test(line)) {
      const ordered = numbered.test(line);
      const pattern = ordered ? numbered : bullet;
      const items = [line];
      while (i < lines.length && pattern.test(lines[i])) items.push(lines[i++]);
      const List = ordered ? 'ol' : 'ul';
      blocks.push(<List key={start} start={ordered ? Number(numbered.exec(line)[1]) : undefined}>
        {items.map((item, j) => <li key={j}>{inline(item.replace(pattern, ordered ? '$2' : '$1'))}</li>)}
      </List>);
    } else {
      const paragraph = [line];
      while (i < lines.length && !startsBlock(lines[i]) &&
        !(lines[i].includes('|') && tableRule.test(lines[i + 1] || ''))) paragraph.push(lines[i++]);
      blocks.push(<p key={start}>{inline(paragraph.join('\n'))}</p>);
    }
  }
  return blocks;
}

export function AnswerMarkdown({ text }) {
  const [expandedText, setExpandedText] = useState(null);
  const answer = String(text || '').trim();
  if (!answer) return null;
  const expanded = expandedText === answer;
  const lines = answer.split('\n');
  const long = answer.length > 660 || lines.length > 7;
  let shown = answer;
  if (long && !expanded) {
    shown = lines.slice(0, 5).join('\n');
    if (shown.length > 430) {
      const cut = shown.slice(0, 430);
      const space = cut.lastIndexOf(' ');
      shown = cut.slice(0, space > 320 ? space : 430);
    }
    shown = shown.trimEnd() + '…';
  }
  return <div className="model-answer">
    {long && <button type="button" className="link-btn answer-expand" aria-expanded={expanded}
      onClick={() => setExpandedText(expanded ? null : answer)}>{expanded ? 'Show less' : 'Read full answer'}</button>}
    <div className="model-answer-body">{markdownBlocks(shown)}</div>
  </div>;
}

function scalar(value) {
  return ['string', 'number', 'boolean'].includes(typeof value) ? String(value) : '';
}

function RawEvidence({ title, value }) {
  const [feedback, setFeedback] = useState('');
  const json = JSON.stringify(value, null, 2);
  if (json === undefined) return null;
  return <details className="model-raw" onToggle={event => { if (!event.currentTarget.open) setFeedback(''); }}>
    <summary>Raw JSON<span className="sr-only"> for {title}</span></summary>
    <div className="model-raw-toolbar">
      <button type="button" className="link-btn" aria-label={'Copy ' + title + ' JSON'} onClick={async () => {
        setFeedback(await copyToClipboard(json) ? 'Copied' : 'Select the JSON to copy');
      }}>Copy JSON</button>
      <span role="status">{feedback}</span>
    </div>
    <pre tabIndex={0} aria-label={title + ' JSON'}><code>{json}</code></pre>
  </details>;
}

const validationNotes = {
  VALUE_MATCH: 'The cited field matches the value recorded for this event.',
  VALUE_MISMATCH: 'The cited field has a different value in the recorded event.',
  PATH_MATCH: 'The recorded graph contains the cited path.',
  HOP_MISMATCH: 'The graph did not contain a cited hop.',
  ROOT_MISMATCH: 'The first cited event differs from the observation’s recorded root.',
  LINE_MISMATCH: 'A cited source line differs from the recorded line.',
  EDGE_ROLE_MISMATCH: 'A cited hop has a different recorded role.',
  SCOPE_UNVERIFIED: 'The server could not verify the citation’s scope.',
  EVENT_UNVERIFIED: 'The server could not identify the cited event in this observation.',
  INVALID_CLAIM: 'The submitted citation could not be checked.',
  INVALID_FIELD: 'The submitted field is outside the supported event fields.',
  INVALID_PATH: 'The submitted sequence could not be checked as a path.',
  INDETERMINATE_VALUE: 'A value required for the comparison was indeterminate.',
  WIDTH_OR_PHASE_UNVERIFIED: 'The server could not verify the width or sampling phase.',
};

function Fact({ label, value }) {
  if (!value) return null;
  return <><dt>{label}</dt><dd>{value}</dd></>;
}

export function ModelClaim({ proposal, validation, hypothesis, onLoad }) {
  if (!proposal && !validation) return null;
  const claim = proposal?.claim;
  const event = scalar(claim?.event_n);
  const kind = scalar(claim?.kind);
  const path = Array.isArray(claim?.path) ? claim.path : null;
  const evidence = Array.isArray(validation?.evidence_rows) ? validation.evidence_rows : [];
  const recorded = kind === 'event_value' && evidence.find(row => row && (row.signal || row.line != null || row.edge != null));
  const location = recorded && [scalar(recorded.signal), recorded.edge != null && 'E' + scalar(recorded.edge),
    recorded.line != null && 'L' + scalar(recorded.line)].filter(Boolean).join(' · ');
  const recordedValue = recorded && ['value', 'pre_value', 'ref_value'].includes(claim?.field)
    ? scalar(recorded[claim.field]) : '';
  const status = scalar(validation?.status);
  const reason = scalar(validation?.reason);
  const pathSteps = path?.map(step => scalar(step?.event_n ?? step)).filter(Boolean) || [];
  const pathPreview = pathSteps.length > 4
    ? [pathSteps[0], pathSteps[1], '…', pathSteps.at(-1)]
    : pathSteps;
  const pathLabel = path && [path.length + (path.length === 1 ? ' event' : ' events'),
    pathPreview.map(step => step === '…' ? step : '#' + step).join(' → ')].filter(Boolean).join(' · ');
  const provenance = [scalar(proposal?.input_source), scalar(proposal?.model)].filter(Boolean).join(' · ');
  return <section className="model-evidence" aria-label="Model-generated claim">
    <div className="model-evidence-head">
      <div><strong>Model-generated claim</strong>{provenance && <span className="model-provenance">{provenance}</span>}</div>
      {onLoad && claim && validation && <button type="button" className="btn sm model-load" title="Open this citation in the editable Verdict draft"
        onClick={() => onLoad(proposal, validation, hypothesis)}>Load model claim into Verdict</button>}
    </div>
    <div className="model-evidence-grid">
      <section className="model-evidence-panel" aria-label="Model citation">
        <h4>Model citation</h4>
        <dl>
          <Fact label="Observation" value={scalar(claim?.obs_id) || 'Unspecified'} />
          <Fact label="Claim" value={[kind, event && 'event #' + event].filter(Boolean).join(' · ')} />
          <Fact label="Field" value={scalar(claim?.field)} />
          <Fact label="Claimed value" value={scalar(claim?.value)} />
          <Fact label="Path" value={pathLabel} />
        </dl>
        <RawEvidence title="Model citation" value={claim} />
      </section>
      <section className="model-evidence-panel" aria-label="Server validation">
        <h4>Server validation</h4>
        <div className="model-validation-status">
          <span className="model-status" data-status={status}>{status || 'Unavailable'}</span>
          {reason && <code>{reason}</code>}
        </div>
        {Object.hasOwn(validationNotes, reason) && <p className="model-validation-note">{validationNotes[reason]}</p>}
        <dl>
          <Fact label="Recorded at" value={location} />
          <Fact label="Recorded value" value={recordedValue} />
          <Fact label="Evidence" value={Array.isArray(validation?.evidence_rows) && evidence.length + (evidence.length === 1 ? ' row' : ' rows')} />
        </dl>
        <RawEvidence title="Server validation" value={validation} />
      </section>
    </div>
  </section>;
}
