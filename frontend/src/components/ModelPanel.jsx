import React, { useEffect, useRef, useState } from 'react';
import { Cpu } from 'lucide-react';
import { copyToClipboard, resolveAsset } from '../engine/runtime.js';

const START_COMMAND = `git clone https://github.com/ZiaoLiu-1/rtl-causal-graph.git && cd rtl-causal-graph
python3 -m venv .venv && source .venv/bin/activate && pip install -r requirements.txt
python3 agent/server.py`;
const LOCAL_DEBUG_URL = 'http://127.0.0.1:8000/?app=1&case=picorv32-m06&view=debug&obsId=p03_branches%3Amem_addr%3A122';
const SCRIPTED = 'scripted test sequence';
const CUSTOM = '__custom__';

// The key is read from the password field on submit, sent once to this page's own server, and the field is
// cleared. It is never put in React state, storage, cookies or a URL.
async function modelRequest(method, path, body) {
  const r = await fetch(resolveAsset(path), {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
    cache: 'no-store',
    credentials: 'omit',
  });
  let res = {};
  try { res = await r.json(); } catch { /* non-JSON error page */ }
  return { ok: r.ok, status: r.status, res };
}

export function canConfigureModel(agent) {
  return agent.local && agent.model !== SCRIPTED && agent.workflowRole !== 'DV';
}

export function modelLabel(agent) {
  if (!agent.local) return 'local server only';
  if (agent.model === SCRIPTED) return 'scripted';
  if (agent.workflowRole === 'DV') return 'off in DV session';
  if (!agent.keySource) return 'no key';
  return agent.model || 'no model';
}

export function ModelPanel({ open, setOpen, agent, onStatus }) {
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null); // { kind: 'ok' | 'error', text, note }
  const [listed, setListed] = useState(null); // { available: [...], other: [...] } after a test
  const [customOpen, setCustomOpen] = useState(false);
  const keyRef = useRef(null);
  const customRef = useRef(null);
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = e => { if (e.key === 'Escape') setOpen(false); };
    const onDown = e => { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open]);

  const label = modelLabel(agent);
  const live = canConfigureModel(agent);
  const needsKey = live && !agent.keySource;
  const suggested = agent.suggestedModels || [];

  const testConnection = async () => {
    const key = keyRef.current ? keyRef.current.value.trim() : '';
    if (keyRef.current) keyRef.current.value = '';
    if (!key && !agent.keySource) {
      setResult({ kind: 'error', text: 'Paste an OpenAI API key first.' });
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      const { res } = await modelRequest('POST', 'api/model/connect', key ? { key } : {});
      onStatus(res);
      if (res.ok) {
        setListed({ available: res.available_suggested || [], other: res.other_models || [] });
        const n = (res.available_suggested || []).length + (res.other_models || []).length;
        setResult({ kind: 'ok', text: `Connected. This key can use ${n} model${n === 1 ? '' : 's'}.`, note: res.note });
      } else {
        setResult({ kind: 'error', text: res.error || 'The connection test failed.' });
      }
    } catch (err) {
      setResult({ kind: 'error', text: `The local server did not answer: ${err?.message || err}` });
    } finally {
      setBusy(false);
    }
  };

  const forgetKey = async () => {
    setBusy(true);
    try {
      const { res } = await modelRequest('DELETE', 'api/model/key');
      onStatus(res);
      setListed(null);
      setResult({ kind: 'ok', text: res.key_source === 'environment'
        ? 'Key forgotten. The server is back on OPENAI_API_KEY from its environment.'
        : 'Key forgotten. Ask is back in Guided mode.' });
    } finally {
      setBusy(false);
    }
  };

  const selectModel = async model => {
    if (!model) return;
    setBusy(true);
    try {
      const { res } = await modelRequest('POST', 'api/model/select', { model });
      if (res.model) onStatus(res);
      setResult(res.ok ? { kind: 'ok', text: `Model set to ${res.model}.` } : { kind: 'error', text: res.error || 'Not a valid model id.' });
    } finally {
      setBusy(false);
    }
  };

  const optionLabel = m => {
    if (!listed) return m;
    return listed.available.includes(m) ? `${m} (available)` : `${m} (not available to this key)`;
  };
  const known = [...suggested, ...(listed?.other || [])];
  const selectValue = customOpen ? CUSTOM : (known.includes(agent.model) ? agent.model : CUSTOM);

  return (
    <div className="model-control" ref={wrapRef}>
      <button
        type="button"
        id="model-control"
        className={`btn sm model-pill${needsKey ? ' primary' : ''}`}
        data-state={!agent.local ? 'hosted' : agent.keySource ? 'key' : 'nokey'}
        aria-expanded={open}
        aria-controls="model-panel"
        onClick={() => { setCopied(false); setOpen(v => !v); }}
        title="Model for the Ask agent"
      >
        <Cpu size={13} strokeWidth={1.75} aria-hidden="true" />
        {needsKey
          ? <strong id="model-status">Add OpenAI key</strong>
          : <span>Model: <strong id="model-status">{label}</strong></span>}
      </button>

      {open && (
        <div id="model-panel" className="model-panel" role="dialog" aria-label="Model settings">
          {!agent.local && (
            <>
              <p>The AI agent runs on a local server with your own OpenAI key. Start it in three lines:</p>
              <code className="model-cmd">{START_COMMAND}</code>
              <button type="button" className="btn xs" onClick={async () => setCopied(await copyToClipboard(START_COMMAND))}>
                {copied ? 'Copied' : 'Copy commands'}
              </button>
              <p>Then open <a href={LOCAL_DEBUG_URL}>{LOCAL_DEBUG_URL}</a> and click Model to paste your key.</p>
              <p>With Docker instead: <code>docker compose up --build</code> (the first build takes several minutes).</p>
            </>
          )}

          {agent.local && agent.model === SCRIPTED && (
            <p>This server runs the scripted test sequence (<code>--scripted</code>). Restart it without <code>--scripted</code> to use a model.</p>
          )}

          {agent.local && agent.model !== SCRIPTED && agent.workflowRole === 'DV' && (
            <p>Live Ask is off in a DV session.</p>
          )}

          {live && (
            <>
              <p className="model-key-source">
                Key: <strong>{agent.keySource === 'page' ? 'pasted in this page'
                  : agent.keySource === 'environment' ? 'OPENAI_API_KEY on the server' : 'none'}</strong>
              </p>
              <label className="model-field">
                <span>OpenAI API key</span>
                <input
                  ref={keyRef}
                  id="model-key"
                  type="password"
                  name="model-api-key"
                  autoComplete="off"
                  spellCheck={false}
                  data-lpignore="true"
                  data-1p-ignore="true"
                  placeholder={agent.keySource ? 'Paste a new key to replace it' : 'sk-…'}
                  onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); testConnection(); } }}
                />
              </label>
              <p className="model-note">
                The key is sent only to the server on this machine and kept in its memory. It is gone when the
                server stops or when you click Forget key. It is not saved to disk or sent back to this page.
              </p>

              <label className="model-field">
                <span>Model</span>
                <select
                  id="model-select"
                  value={selectValue}
                  disabled={busy}
                  onChange={e => {
                    if (e.target.value === CUSTOM) { setCustomOpen(true); return; }
                    setCustomOpen(false);
                    selectModel(e.target.value);
                  }}
                >
                  {suggested.map(m => <option key={m} value={m}>{optionLabel(m)}</option>)}
                  {listed?.other?.length > 0 && (
                    <optgroup label="Other models this key can use">
                      {listed.other.map(m => <option key={m} value={m}>{m}</option>)}
                    </optgroup>
                  )}
                  <option value={CUSTOM}>{selectValue === CUSTOM && !customOpen ? `${agent.model} (custom)` : 'Custom model id…'}</option>
                </select>
              </label>
              {customOpen && (
                <div className="model-custom">
                  <input ref={customRef} id="model-custom" className="desk-input" placeholder="model id" maxLength={100}
                    spellCheck={false} autoComplete="off"
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); selectModel(customRef.current.value.trim()).then(() => setCustomOpen(false)); } }} />
                  <button type="button" className="btn xs" disabled={busy}
                    onClick={() => selectModel(customRef.current.value.trim()).then(() => setCustomOpen(false))}>Use</button>
                </div>
              )}

              <div className="model-actions">
                <button type="button" id="model-test" className="btn sm primary" disabled={busy} onClick={testConnection}>
                  {busy ? 'Working…' : 'Test connection'}
                </button>
                <button type="button" id="model-forget" className="btn sm" disabled={busy || agent.keySource !== 'page'} onClick={forgetKey}>
                  Forget key
                </button>
              </div>
              {result && (
                <div id="model-result" role="status" className={`model-result ${result.kind}`}>
                  <span>{result.text}</span>
                  {result.note && <span id="model-note"> {result.note}</span>}
                </div>
              )}
              {listed && (
                <p id="model-availability" className="model-note">
                  Suggested models this key can use: {listed.available.length ? listed.available.join(', ') : 'none'}.
                  {listed.other.length > 0 && ` ${listed.other.length} other model${listed.other.length === 1 ? '' : 's'} in the Model list.`}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
