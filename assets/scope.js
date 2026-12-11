// The five samples are embedded with the plot so inspecting the trace remains local.
function initializeScope(scope) {
  const slider = scope.querySelector('.scope-slider');
  if (!slider || !slider.disabled) return;
  const samples = JSON.parse(scope.querySelector('[data-scope-samples]').textContent);
  const actual = scope.querySelector('[data-scope-actual]');
  const reference = scope.querySelector('[data-scope-reference]');
  const status = scope.querySelector('[data-scope-status]');
  const mask = scope.querySelector('.scope-mask');
  const bits = [...mask.querySelectorAll('.scope-bits i')];
  const time = scope.querySelector('[data-scope-time]');
  const cursor = scope.querySelector('[data-scope-cursor]');
  const ticks = [...scope.querySelectorAll('.scope-scale span')];

  function showSample() {
    const index = slider.valueAsNumber - Number(slider.min);
    const sample = samples[index];
    const matches = sample.actual === sample.reference;
    actual.textContent = sample.actual;
    reference.textContent = sample.reference;
    status.textContent = matches ? 'Match' : 'Mismatch';
    status.classList.toggle('is-match', matches);
    const xor = (Number(sample.actual) ^ Number(sample.reference)) & 0xff;
    const binary = xor.toString(2).padStart(8, '0');
    bits.forEach((cell, i) => {
      cell.textContent = binary[i];
      cell.classList.toggle('scope-set', binary[i] === '1');
    });
    mask.setAttribute('aria-label', 'Actual XOR reference, bits 7 through 0: ' + binary);
    time.textContent = 'E' + sample.edge + ' · ' + sample.time_ns + ' ns';
    cursor.style.left = (100 * (index + 0.5) / samples.length) + '%';
    ticks.forEach((tick, i) => tick.classList.toggle('is-current', i === index));
    slider.setAttribute('aria-valuetext',
      'Edge ' + sample.edge + ' at ' + sample.time_ns + ' nanoseconds. Actual ' +
      sample.actual + ', reference ' + sample.reference + '. ' + status.textContent + '.');
  }

  // The ruler shows equally wide sample bins; each edge is drawn at its bin centre.
  // Keep native range keyboard and assistive-technology input, and scrub the plot in bins.
  function scrub(clientX) {
    const bounds = slider.getBoundingClientRect();
    const position = Math.floor((clientX - bounds.left) * samples.length / bounds.width);
    const index = Math.min(samples.length - 1, Math.max(0, position));
    slider.value = samples[index].edge;
    showSample();
  }

  slider.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    slider.focus({ preventScroll: true });
    slider.setPointerCapture(event.pointerId);
    scrub(event.clientX);
  });
  slider.addEventListener('pointermove', event => {
    if (slider.hasPointerCapture(event.pointerId)) scrub(event.clientX);
  });
  slider.addEventListener('input', showSample);
  slider.disabled = false;
  showSample();
}

function connectScopes() {
  const scope = document.querySelector('.logic-scope');
  if (scope) {
    initializeScope(scope);
    return;
  }
  // The workbench temporarily detaches the landing root from the body. Only
  // watch its direct children and stop as soon as the root is restored.
  const observer = new MutationObserver(() => {
    const restored = document.querySelector('.logic-scope');
    if (!restored) return;
    observer.disconnect();
    initializeScope(restored);
  });
  observer.observe(document.body, { childList: true });
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', connectScopes, { once: true });
} else {
  connectScopes();
}
