import React, { useState } from 'react';
import { CircleHelp } from 'lucide-react';
import { DemoSpotlight } from './DemoSpotlight.jsx';

const card = (selector, title, body) => ({ selector, title, body });

function stepCards({ step, local, hasInboxBug, hasTarget, hasMatches, canFile, modelCitation, loading }) {
  switch (step) {
    case 'run':
      return [card('#dv-desk .desk-meta-strip', 'Identify the run under review',
        'Check the DUT revision and reference used for comparison. In the table below, find a program with failing checks and note its first failing edge.')];
    case 'triage':
      return [card('#dv-cluster-select', 'Choose a group of failed checks',
        'Select a cluster, then compare the output pin, edge, actual value and expected value in its observation rows. A shared symptom gives DV a question to investigate.')];
    case 'probe':
      return [card('#dv-probe-asm', 'Test a smaller instruction sequence',
        local ? 'Edit the RV32I assembly to exercise the behavior you suspect. Running the probe compares the DUT and golden reference and requires Icarus Verilog and Yosys on the server.'
          : 'You can inspect or edit this RV32I example here. Running it requires a local server with Icarus Verilog and Yosys, and you can skip the probe.')];
    case 'file':
      return [card('#dv-bug-question', 'Tell the RTL owner what to investigate',
        local ? 'Name the failing behavior and ask a specific question about the selected cluster. Check its observations and any duplicate warning before filing the bug.'
          : 'Review the cluster and draft a question for the RTL owner. Filing the bug requires the local workflow server.')];
    case 'board':
      return [card('#dv-board-mode', 'Follow the filed bug',
        'Choose Status Board for the bug status and verdict classification, or Upstream Report for its linked evidence. The RTL verdict report contains the reviewer’s explanation and citations.')];
    case 'inbox':
      return [hasInboxBug
        ? card('#rtl-bug-select', 'Read the DV report', 'Choose a filed bug, read the DV question and check its oracle and sampling phase. Open it in Trace to inspect the linked failure.')
        : card('#rtl-inbox-empty', 'Start from a failure', local
          ? 'When the inbox is empty you can open the earliest recorded failure in Trace. To exercise the handoff, file a bug in DV or use Seed Sample DV Bug.'
          : 'Use Open Earliest Failure in Trace to inspect a recorded failure. Filing a DV bug requires the local workflow server.')];
    case 'trace':
      return [card('#rtl-obs-select', 'Follow one failing observation',
        'Choose the observation, then follow its upstream events in the diagram. Compare the selected signal and edge with its highlighted write in project.v.')];
    case 'prove':
      return [card('#rtl-load-cf', 'Compare the recorded intervention',
        'Look for an archived Icarus comparison that matches this observation. If one is available, compare the intervention arms and their output checks to see what changed.')];
    case 'verdict': {
      let first;
      if (loading && !hasMatches) {
        first = card('#rtl-desk .verdict-context', 'Check the observation and filed bugs',
          'The workspace is checking for bugs linked to this case and observation. Review the selected observation before choosing a bug.');
      } else if (!local) {
        first = card('#rtl-desk .verdict-context', 'Review the verdict context',
          'Read the case and observation here. Recording a classification and checking a workflow citation require a local RTL workspace and a linked filed bug.');
      } else if (hasTarget) {
        first = card('#rtl-verdict-kind', 'Record your engineering judgment',
          'Choose a classification for the selected bug and explain what the evidence establishes. Review the actor and cited observation before recording the verdict.');
      } else if (hasMatches) {
        first = card('#rtl-verdict-target', 'Choose the bug for this verdict',
          'Select the filed bug that asks the question you are answering. The verdict will be attached to that bug for this case and observation.');
      } else {
        first = card('#rtl-desk .verdict-context .desk-notice', 'Link a filed bug first', canFile
          ? 'Open DV bug filing to review the matching cluster and file its observations. Return to RTL Verdict and choose that bug to record your judgment.'
          : 'A verdict needs a filed bug linked to this observation. Check the case and observation, then refresh the filed bugs after DV has filed the matching check.');
      }
      return modelCitation ? [first, card(modelCitation, 'Check what the model cited',
        'Check which recorded fact the model cites. Even when validation supports that fact, you still decide whether it explains the failure.')] : [first];
    }
    default: return [];
  }
}

export function DeskStepHelp(props) {
  const [index, setIndex] = useState(null);
  const cards = stepCards(props);
  const selected = index == null ? null : cards[index];
  const close = () => setIndex(null);
  if (!cards.length) return null;
  return <>
    <style>{`
      .desk-stepper-role .desk-help-open { display: inline-flex; align-items: center; gap: 5px; flex: 0 0 auto; white-space: nowrap; }
      @media (max-width: 790px) {
        .desk-help-open .desk-help-text { display: none; }
        .desk-stepper-role .desk-help-open { min-width: 26px; min-height: 26px; justify-content: center; padding: 3px; }
      }
    `}</style>
    <button type="button" className="btn sm desk-help-open" data-testid="desk-explain-step"
      title="Explain step" aria-label={`Explain step: ${props.label}`} aria-expanded={Boolean(selected)}
      onClick={() => setIndex(0)}>
      <CircleHelp size={14} aria-hidden="true" /><span className="desk-help-text">Explain step</span>
    </button>
    {selected && <DemoSpotlight selector={selected.selector} step={index + 1} total={cards.length}
      label={props.label} title={selected.title} onClose={close}
      onBack={index > 0 ? () => setIndex(index - 1) : null}
      onNext={index + 1 < cards.length ? () => setIndex(index + 1) : close}
      nextLabel={index + 1 < cards.length ? 'Explain citation' : 'Done'}>
      <p>{selected.body}</p>
    </DemoSpotlight>}
  </>;
}
