import React, { useEffect, useRef, useState } from 'react';
import { PROMPT_LABELS } from '../engine/runtime.js';
import { DemoSpotlight } from './DemoSpotlight.jsx';

const TRACE = '[data-demo="trace-inputs"]';
const ASK_CONTROLS = '[data-demo="ask-controls"]';
const RUN = '[data-demo="run-cypher"]';
const ANSWER = '.ask-result[data-demo-answer-seq]';
const HANDOFF = '#handoff-dialog .handoff-actions-bar';
const LAST = 9;

function answerOnScreen() {
  const node = document.querySelector(ANSWER);
  if (!node) return null;
  const question = node.querySelector('.ask-result-question')?.textContent?.trim();
  const reply = node.querySelector(':scope > .model-answer .model-answer-body');
  const traceLead = node.dataset.demoAnswerObs === 'p03_branches:mem_addr:122'
    && PROMPT_LABELS.get(question) === 'Trace inputs' && Boolean(reply)
    && /\breg_out\b[^.\n]{0,90}\b(?:E|edge\s*)121\b[^.\n]{0,40}\b(?:L|line\s*)1806\b/i.test(reply.innerText);
  return {
    traceLead,
    seq: Number(node.dataset.demoAnswerSeq),
    state: node.dataset.demoAnswerState,
    engine: node.dataset.demoAnswerEngine,
  };
}

function originReceipt(store, start) {
  const log = store.qlog || [];
  const origin = store.modsRef.current?.Q.divergenceOrigin;
  for (let i = log.length - 1; i >= start; i--) {
    const entry = log[i];
    if (!entry.name.startsWith('Your query')) continue;
    if (entry.cypher !== origin || entry.caseId !== store.activeCase?.id
        || entry.params?.n !== store.sel || entry.obsN !== store.sel) {
      return { error: 'That run used a different query or observation. Reload the example to check this write.' };
    }
    if (entry.error) return { error: 'The query returned an error. You can reload the example or continue without a receipt.' };
    const rowIndex = (entry.table || []).findIndex(row =>
      row.signal === 'reg_out' && Number(row.edge) === 121 && Number(row.line) === 1806);
    if (rowIndex < 0) return { error: 'This receipt has no matching reg_out write at E121. Inspect its rows or continue without this result.' };
    return { selector: `.q-item[data-qidx="${i}"] tbody tr:nth-child(${rowIndex + 1})`, row: entry.table[rowIndex] };
  }
  return null;
}

export function CaseWalkthrough({
  onClose, store, onOpenQueries, onCloseQueries, queriesOpen,
  onOpenHandoff, onCloseHandoff, handoffOpen, onReveal, startAtAnswer = false,
}) {
  const [step, setStep] = useState(() => startAtAnswer && answerOnScreen()?.state === 'ok' ? 3 : 1);
  const [answer, setAnswer] = useState(() => startAtAnswer ? answerOnScreen() : null);
  const [waveChoice, setWaveChoice] = useState('');
  const [asked, setAsked] = useState(false);
  const [slow, setSlow] = useState(false);
  const [problem, setProblem] = useState('');
  const [receipt, setReceipt] = useState(null);
  const [revealing, setRevealing] = useState(false);
  const answerStart = useRef(0);
  const runStart = useRef(0);
  const closeRef = useRef(null);
  const revealOnEntry = useRef(store.reveal);
  const ownsReveal = useRef(false);
  const releaseReveal = () => {
    if (ownsReveal.current) {
      ownsReveal.current = false;
      onReveal(false);
    }
  };

  const close = () => {
    releaseReveal();
    if (queriesOpen) onCloseQueries();
    if (handoffOpen) onCloseHandoff();
    onClose();
  };
  closeRef.current = close;

  useEffect(() => {
    const escape = event => {
      if (event.key !== 'Escape' || document.querySelector('dialog[data-demo="answer-explanation"][open]')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closeRef.current?.();
    };
    const manualReveal = event => {
      if (event.target.closest?.('#reveal, [data-testid="next-steps"] > button:first-child')) ownsReveal.current = false;
    };
    window.addEventListener('keydown', escape, true);
    window.addEventListener('click', manualReveal, true);
    return () => {
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('click', manualReveal, true);
      releaseReveal();
    };
  }, []);

  const enter = n => {
    if (n < 8) releaseReveal();
    setProblem('');
    setSlow(false);
    if (n === 2) {
      answerStart.current = Math.max(answerOnScreen()?.seq || 0,
        Number(document.querySelector(ASK_CONTROLS)?.dataset.demoAskSeq) || 0);
      setAsked(false);
      setAnswer(null);
    }
    if (n === 6) {
      runStart.current = store.qlog?.length || 0;
      setReceipt(null);
      onOpenQueries();
    } else if (queriesOpen && n !== 7) onCloseQueries();
    if (n === 9) onOpenHandoff();
    else if (handoffOpen) onCloseHandoff();
    if (n === 4) setWaveChoice('');
    if (n === 8) setRevealing(false);
    setStep(n);
  };

  useEffect(() => {
    if (step !== 2) return;
    const panel = document.querySelector('.ask-bar');
    if (!panel) return;
    const started = () => { setAsked(true); setSlow(false); setProblem(''); };
    const click = event => {
      if (event.target.closest('.ask-top button')) started();
    };
    const read = () => {
      const result = answerOnScreen();
      if (!result || result.seq <= answerStart.current) return;
      answerStart.current = result.seq;
      setAsked(false);
      if (result.state === 'error') {
        setProblem('The request returned an error. Try Trace inputs again or continue to the waveform.');
      } else if (result.state === 'ok') {
        setAnswer(result);
        setProblem('');
        setStep(3);
      }
    };
    panel.addEventListener('click', click, true);
    panel.addEventListener('submit', started, true);
    const observer = new MutationObserver(read);
    observer.observe(panel, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['data-demo-answer-seq', 'data-demo-answer-state'] });
    read();
    return () => {
      observer.disconnect();
      panel.removeEventListener('click', click, true);
      panel.removeEventListener('submit', started, true);
    };
  }, [step]);

  useEffect(() => {
    if (step !== 3) return;
    const panel = document.querySelector('.ask-bar');
    if (!panel) return;
    const update = () => {
      const current = answerOnScreen();
      setAnswer(old => old?.seq === current?.seq && old?.state === current?.state && old?.traceLead === current?.traceLead ? old : current);
    };
    const observer = new MutationObserver(update);
    observer.observe(panel, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['data-demo-answer-seq', 'data-demo-answer-state'] });
    update();
    return () => observer.disconnect();
  }, [step]);

  useEffect(() => {
    if (step !== 2 || !asked) return;
    const timeout = window.setTimeout(() => setSlow(true), 15000);
    return () => window.clearTimeout(timeout);
  }, [step, asked]);

  useEffect(() => {
    if (step !== 6 || !queriesOpen) return;
    const result = originReceipt(store, runStart.current);
    if (!result) return;
    if (result.error) { setProblem(result.error); return; }
    const accept = () => {
      if (!document.querySelector(result.selector)) return false;
      setReceipt(result);
      setProblem('');
      setStep(7);
      return true;
    };
    if (accept()) return;
    const observer = new MutationObserver(accept);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [step, queriesOpen, store.qlog, store.queryBump, store.sel]);

  const extraButton = (text, action) => <button type="button" className="btn sm" onClick={action}>{text}</button>;
  const queryAgain = () => enter(6);
  const run = () => {
    const input = document.querySelector('#qinput');
    if (!input || input.value.trim() !== store.modsRef.current?.Q.divergenceOrigin) {
      setProblem('The console text has changed. Reload the example to restore the walkthrough query, then run it.');
      return;
    }
    const button = document.querySelector(RUN);
    if (button && !button.disabled) button.click();
    else setProblem('The console is unavailable. Reopen the query or continue to the source comparison.');
  };

  let selector, label, title, body, next, nextLabel, extra;
  switch (step) {
    case 1:
      selector = '#failure .observed-mismatch'; label = 'Failing check'; title = 'Compare the address at Edge 122';
      body = 'The CPU requested address 4 (0x04). The reference run requested 20 (0x14). Only bit 4 differs.';
      next = () => enter(2); nextLabel = 'Trace the inputs';
      break;
    case 2:
      selector = ASK_CONTROLS; label = 'Ask'; title = 'Ask where the address came from';
      body = problem || (slow ? 'The request is taking longer than usual. You can keep waiting or inspect the recorded waveform now.'
        : asked ? 'Waiting for the answer to your question. The waveform remains available if you want to continue.'
        : store.agent?.on ? 'Choose Trace inputs to send that question to the configured model, or type your own question in Ask. You can also skip to the recorded evidence.'
        : 'Choose Trace inputs to ask the guided debugger about the recorded data path. You can also enter your own question.');
      next = asked ? null : () => {
        const button = document.querySelector(TRACE);
        if (button && !button.disabled) button.click();
        else setProblem('Trace inputs is unavailable. Use the Ask box or continue to the waveform.');
      };
      nextLabel = asked ? 'Waiting for answer…' : store.agent?.on ? 'Send Trace inputs to model' : 'Run Trace inputs';
      extra = extraButton('Skip to waveform', () => enter(4));
      break;
    case 3:
      label = 'Answer';
      if (queriesOpen) {
        selector = document.querySelector('#qlog .q-item.is-hi') ? '#qlog .q-item.is-hi' : '#qlog';
        title = 'Inspect the answer’s query receipts';
        body = 'These are the reads performed in this session. The highlighted receipt shows the query selected by Inspect queries.';
        next = onCloseQueries; nextLabel = 'Return to answer';
      } else if (!answer || answer.state !== 'ok') {
        selector = ASK_CONTROLS; title = 'The answer is no longer visible';
        body = 'Ask again to inspect a fresh response or continue directly to the recorded waveform.';
        next = () => enter(2); nextLabel = 'Return to Ask';
        extra = extraButton('Skip to waveform', () => enter(4));
      } else {
        selector = ANSWER; title = 'Read the answer as a lead';
        body = answer.engine === 'guided'
          ? 'Guided mode assembled this response from recorded graph queries. Inspect queries opens the receipts behind the answer you see here.'
          : answer.engine === 'scripted'
            ? 'This is a scripted model response. If it includes a supported citation, the receipt verifies that particular recorded fact. The engineering conclusion still needs review.'
            : 'This is a model-generated hypothesis. If it includes a supported citation, the receipt verifies that particular recorded fact. Use the waveform and RTL to assess the explanation.';
        if (answer.traceLead && store.activeCase?.id === 'picorv32-m06') {
          title = 'Check the write one clock earlier';
          const speaker = answer.engine === 'guided' ? 'The guided trace' : answer.engine === 'scripted' ? 'The scripted answer' : 'The model';
          body = speaker + ' points to reg_out at E121 (L1806), one clock before mem_addr failed at E122. Check this candidate against the waveform.';
          if (answer.engine !== 'guided') body += ' A citation can confirm the recorded write. Its cause still needs review.';
        }
        next = () => enter(4); nextLabel = 'Inspect waveform';
      }
      break;
    case 4:
      selector = '.diagram-host:not([hidden])'; label = 'Waveform'; title = 'Which differing sample came first?';
      body = waveChoice === 'reg_out' ? 'Yes. The reg_out write at E121 supplies the value checked on mem_addr at E122.'
        : waveChoice === 'mem_addr' ? 'E122 is the output check. Follow its data-flow arrow back one edge to the register write at E121.'
        : 'Compare the two labeled edges on the waveform. Choose a sample or continue to inspect the source.';
      extra = <>{extraButton('reg_out · E121', () => setWaveChoice('reg_out'))}
        {extraButton('mem_addr · E122', () => setWaveChoice('mem_addr'))}</>;
      next = () => enter(5); nextLabel = 'Inspect source';
      break;
    case 5:
      selector = '.source-pane #L1806'; label = 'RTL source'; title = 'Inspect the write to reg_out';
      body = 'At project.v line 1806, the register takes the result of reg_pc - decoded_imm. The annotation ties this source line to the sampled write at E121.';
      next = queryAgain; nextLabel = 'Open prefilled Cypher';
      break;
    case 6:
      selector = queriesOpen ? '.q-console' : '#open-queries'; label = 'Relate WASM'; title = 'Run the upstream-write query';
      body = problem || 'The query follows recorded dependencies from this observation. Run it in the console to find a differing write whose recorded inputs matched the reference.';
      next = !queriesOpen || problem ? queryAgain : run;
      nextLabel = !queriesOpen ? 'Reopen Cypher' : problem ? 'Reload example' : 'Run Cypher';
      extra = extraButton('Skip query', () => enter(8));
      break;
    case 7:
      selector = queriesOpen ? receipt?.selector || '.qlog-list' : '#open-queries';
      label = 'Query result'; title = 'Read the row returned by your query';
      body = receipt ? `The result identifies ${receipt.row.signal} at E${receipt.row.edge}, L${receipt.row.line}. Its recorded immediate inputs matched their references. Use the design specification to decide whether the RTL operation was intended.`
        : 'Rerun the query to inspect its receipt.';
      next = queriesOpen ? () => enter(8) : queryAgain;
      nextLabel = queriesOpen ? 'Close query and continue' : 'Reopen and rerun';
      break;
    case 8: {
      const shown = Boolean(store.reveal && store.reference?.mutated_lines?.length);
      selector = shown ? '.reveal-note' : '[data-testid="next-steps"] > button:first-child';
      label = 'Planted comparison'; title = shown ? 'Compare the disclosed change' : 'Check the planted change if you choose';
      const lineEdit = shown && store.reference.mutated_lines.includes(1806)
        && /reg_out\s*<=\s*reg_pc\s*\+\s*decoded_imm\s*;\s*->\s*reg_out\s*<=\s*reg_pc\s*-\s*decoded_imm/.test(store.reference.mutant_note);
      body = lineEdit ? 'At L1806 the original RTL added decoded_imm to reg_pc. The planted edit changed + to −, so reg_out received the difference at E121. The next clock exposed the wrong address on mem_addr.'
        : shown ? 'The revealed note identifies the edit in this example. Compare it with the source line and the evidence you traced before opening it.'
        : store.referenceStatus || 'The waveform and query are available to an engineer investigating an unknown failure. This example also includes a sealed change you can now choose to inspect.';
      next = shown ? () => enter(9) : () => {
        setRevealing(true);
        if (!store.reveal && !revealOnEntry.current) ownsReveal.current = true;
        onReveal(true);
      };
      nextLabel = shown ? 'Open Copy investigation' : revealing && store.referenceStatus?.includes('Loading') ? 'Loading change…' : 'Reveal planted change';
      if (!shown && revealing && store.referenceStatus?.includes('Loading')) next = null;
      if (!shown) extra = extraButton('Skip to handoff', () => enter(9));
      break;
    }
    default:
      selector = handoffOpen ? HANDOFF : '#debug-open-handoff'; label = 'Handoff'; title = 'Share the same observation';
      body = 'The handoff records the case, observation and cycle window. Copy a link or export the packet to let another engineer reopen this check and compare the same evidence.';
      next = handoffOpen ? close : () => onOpenHandoff();
      nextLabel = handoffOpen ? 'Finish walkthrough' : 'Reopen handoff';
  }
  const back = step <= 1 ? null : () => {
    if (step === 8 && receipt) {
      releaseReveal();
      onOpenQueries();
      setStep(7);
    } else enter(step === 4 && !answer ? 2 : step === 8 ? 6 : step - 1);
  };
  return <DemoSpotlight selector={selector} step={step} total={LAST} label={label} title={title}
    onBack={back} onNext={next} nextLabel={nextLabel} onClose={close} extra={extra}>
    <p>{body}</p>
  </DemoSpotlight>;
}
