// Runtime ES-module bridge resolving unmodified Relate WASM and visualization modules
// relative to document.baseURI so Vite's hashed app-bundle/ chunks never break relative URLs.

export const resolveAsset = rel => new URL(rel, document.baseURI).href;

let modulesPromise = null;
let wasmInitPromise = null;
let geistFontsLoaded = false;

export function loadGeistFontsDeferred() {
  if (geistFontsLoaded || typeof window === 'undefined' || typeof FontFace === 'undefined' || !document.fonts) return;
  geistFontsLoaded = true;
  const loadNow = () => {
    const specs = [
      ['Geist', 'fonts/geist-sans-latin-400-normal.woff2', '400'],
      ['Geist', 'fonts/geist-sans-latin-500-normal.woff2', '500'],
      ['Geist', 'fonts/geist-sans-latin-600-normal.woff2', '600'],
      ['Geist Mono', 'fonts/geist-mono-latin-400-normal.woff2', '400'],
      ['Geist Mono', 'fonts/geist-mono-latin-500-normal.woff2', '500'],
      ['Geist Mono', 'fonts/geist-mono-latin-600-normal.woff2', '600'],
    ];
    for (const [family, rel, weight] of specs) {
      try {
        const face = new FontFace(family, `url(${resolveAsset(rel)}) format("woff2")`, { weight, display: 'swap' });
        face.load().then(loaded => {
          try { document.fonts.add(loaded); } catch {}
        }).catch(() => {});
      } catch {}
    }
  };
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(loadNow, { timeout: 1500 });
  } else {
    setTimeout(loadNow, 300);
  }
}

export async function fetchCaseDataWithDigest(c, gzipRequest = null) {
  if (typeof c.embeddedRawText === 'string' && c.embeddedRawText.length > 0) {
    const exportSha256 = await sha256Hex(c.embeddedRawText);
    return { raw: JSON.parse(c.embeddedRawText), rawText: c.embeddedRawText, exportSha256 };
  }
  const plainUrl = resolveAsset(c.file);
  let text = null;
  if (typeof DecompressionStream === 'function') {
    try {
      const r = await (gzipRequest || fetch(resolveAsset(c.file + '.gz'), { cache: 'no-store' }));
      if (r?.ok && r.body) {
        text = await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).text();
      }
    } catch { /* fall back to plain JSON */ }
  }
  if (text == null) {
    const res = await fetch(plainUrl, { cache: 'no-store' });
    if (!res.ok) throw new Error(`Case data unavailable (${res.status})`);
    text = await res.text();
  }
  const exportSha256 = await sha256Hex(text);
  return { raw: JSON.parse(text), rawText: text, exportSha256 };
}

export async function loadRuntimeModules() {
  if (!modulesPromise) {
    modulesPromise = (async () => {
      const pre = typeof window !== 'undefined' ? window.__rtlBoot : null;
      const [relateMod, graphMod, diagramMod, coneMod, explorerMod] = await Promise.all([
        pre?.relateMod || import(/* @vite-ignore */ resolveAsset('vendor/relate/relate.js')),
        pre?.graphMod || import(/* @vite-ignore */ resolveAsset('js/graph.js')),
        pre?.diagramMod || import(/* @vite-ignore */ resolveAsset('js/diagram.js')),
        pre?.coneMod || import(/* @vite-ignore */ resolveAsset('js/cone.js')),
        pre?.explorerMod || import(/* @vite-ignore */ resolveAsset('js/explorer.js')),
      ]);
      if (!wasmInitPromise) {
        wasmInitPromise = pre?.wasmReady || relateMod.default({
          module_or_path: pre?.wasmResp || resolveAsset('vendor/relate/relate_bg.wasm'),
        });
      }
      await wasmInitPromise;
      return {
        RelateDb: relateMod.RelateDb,
        ...graphMod,
        renderDiagram: diagramMod.renderDiagram,
        renderCone: coneMod.renderCone,
        createExplorer: explorerMod.createExplorer,
      };
    })();
  }
  return modulesPromise;
}

export const fmt = n => Number(n ?? 0).toLocaleString('en-US');
export const hexv = v => (v == null ? '?' : String(v));
export const bare = v => (v == null ? '?' : String(v).replace(/^0x/i, ''));
export const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;
export const strip = s => (s || '').replace(/\/\/.*$/, '').trim();

export function parseBigIntSafe(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s || /[xz?]/i.test(s.replace(/^0x/i, ''))) return null;
  try {
    return BigInt(s);
  } catch {
    return null;
  }
}

export function wrongBitList(mask, width = 32) {
  const m = parseBigIntSafe(mask);
  if (m == null) return [];
  const out = [];
  for (let b = width - 1; b >= 0; b--) {
    if ((m >> BigInt(b)) & 1n) out.push(b);
  }
  return out;
}

export function hasXZ(v) {
  if (v == null) return false;
  return /[xz?]/i.test(String(v).trim().replace(/^0x/i, ''));
}

export function formatBigHex(n) {
  if (n == null) return '?';
  const s = n.toString(16);
  return '0x' + (s.length % 2 ? '0' + s : s);
}

// Classify an event's reference delta into 6 explicit, non-conflated evidence states:
// 'no_ref' | 'unknown' | 'same' | 'bit_diff' | 'outside_mask_diff' | 'word_diff'
export function classifyEventDelta(ev) {
  if (!ev) return { kind: 'no_ref', label: 'No event', short: 'No ref', bits: [], xorHex: null, maskHex: null };
  const act = ev.value;
  const ref = ev.kind === 'pin_mismatch' ? (ev.expected_value ?? ev.ref_value) : ev.ref_value;
  const mask = ev.bit_mask;

  if (ref == null || ev.delta === 'no_ref') {
    return { kind: 'no_ref', label: 'No reference recorded', short: 'No ref', bits: [], xorHex: null, maskHex: mask ? hexv(mask) : null };
  }
  if (act == null || hasXZ(act) || hasXZ(ref) || ev.delta === 'unknown') {
    return { kind: 'unknown', label: 'Unknown value (X/Z)', short: 'Unknown (X/Z)', bits: [], xorHex: null, maskHex: mask ? hexv(mask) : null };
  }

  const a = parseBigIntSafe(act);
  const r = parseBigIntSafe(ref);
  if (a == null || r == null) {
    if (String(act).toLowerCase() === String(ref).toLowerCase()) {
      return { kind: 'same', label: 'Matched reference at this sample', short: 'Matched ref', bits: [], xorHex: '0x00', maskHex: mask ? hexv(mask) : null };
    }
    return { kind: 'unknown', label: 'Unparsed / unknown value', short: 'Unknown', bits: [], xorHex: null, maskHex: mask ? hexv(mask) : null };
  }

  const xorVal = a ^ r;
  if (xorVal === 0n) {
    return {
      kind: 'same',
      label: 'Matched reference at this sample',
      short: 'Matched ref',
      bits: [],
      xorHex: '0x00',
      maskHex: mask ? hexv(mask) : null,
    };
  }

  const xorHex = formatBigHex(xorVal);
  const m = parseBigIntSafe(mask);
  const width = Math.max((bare(act).length || 1) * 4, (bare(ref).length || 1) * 4, 1);
  if (m != null && m > 0n) {
    const overlap = xorVal & m;
    const maskHex = formatBigHex(m);
    if (overlap === 0n) {
      return {
        kind: 'outside_mask_diff',
        label: `Visited bits agree (XOR ${xorHex}, visited mask ${maskHex} — differs outside mask)`,
        short: 'Outside mask',
        bits: [],
        xorHex,
        maskHex,
      };
    }
    const bits = [];
    for (let b = width - 1; b >= 0; b--) {
      if ((overlap >> BigInt(b)) & 1n) bits.push(b);
    }
    return {
      kind: 'bit_diff',
      label: `Bit-level diff on ${bits.length === 1 ? `bit ${bits[0]}` : `bits ${bits.join(', ')}`} (XOR ${xorHex}, visited mask ${maskHex})`,
      short: bits.length === 1 ? `Bit ${bits[0]} diff` : `${bits.length} bits diff`,
      bits,
      xorHex,
      maskHex,
    };
  }

  const allBits = [];
  for (let b = width - 1; b >= 0; b--) {
    if ((xorVal >> BigInt(b)) & 1n) allBits.push(b);
  }
  return {
    kind: 'word_diff',
    label: `Word-level diff (XOR ${xorHex}; bit mask unavailable)`,
    short: 'Word diff (no mask)',
    bits: allBits,
    xorHex,
    maskHex: null,
  };
}

// Compute differing bits intersected with tracked bit_mask so untracked bit noise is never misattributed.
export function maskedDiffBits(actual, ref, bitMask) {
  const c = classifyEventDelta({ value: actual, ref_value: ref, bit_mask: bitMask });
  return c.bits;
}

export const isValidFullSha256 = s => /^[0-9a-f]{64}$/i.test(String(s || '').trim());

// Synchronous pure-JS SHA-256 hex digest (identical to Web Crypto SHA-256; enables deterministic query digests inside useMemo).
export function sha256HexSync(input) {
  const bytes = input instanceof Uint8Array ? input : new TextEncoder().encode(String(input));
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return H.map(x => x.toString(16).padStart(8, '0')).join('');
}

// Compute full 64-hex SHA-256 digest of a Uint8Array or UTF-8 string (Web Crypto with pure-JS fallback).
export async function sha256Hex(input) {
  const bytes = input instanceof Uint8Array ? input : new TextEncoder().encode(String(input));
  if (globalThis.crypto?.subtle) {
    const buf = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256HexSync(bytes);
}

export function normalizeAsm(asm) {
  return String(asm || '')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .join('\n');
}

// Compute the actual pre-posedge sample timestamp in ns when edge start is known (1 ps before next rising edge).
export function formatSamplePhase(edgeTimeNs, nextEdgeTimeNs = null) {
  if (edgeTimeNs == null) return 'pre-posedge (1 ps before next rising edge)';
  const period = (nextEdgeTimeNs != null && nextEdgeTimeNs > edgeTimeNs) ? (nextEdgeTimeNs - edgeTimeNs) : 10;
  const sampleVal = Number(edgeTimeNs) + period - 0.001;
  const sampleNs = sampleVal.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
  return `Edge start ${fmt(edgeTimeNs)} ns · sampled ${sampleNs} ns (pre-posedge)`;
}

export function verbFor(e) {
  if (!e) return '';
  if (e.kind === 'pin_mismatch') return `read ${hexv(e.value)} (expected ${hexv(e.expected_value)})`;
  if (e.kind === 'hold') return `kept ${hexv(e.value)}`;
  if (e.kind === 'mem_write') return `was written with ${hexv(e.value)}`;
  return `went from ${hexv(e.pre_value)} to ${hexv(e.value)}`;
}

export function plainEnglishFailure(f, bits) {
  if (!f) return '';
  const bitNote = bits.length === 1
    ? ` (bit ${bits[0]} flipped)`
    : bits.length > 1 ? ` (${bits.length} bits differ)` : '';
  const actNum = parseBigIntSafe(f.actual);
  const expNum = parseBigIntSafe(f.expected);
  if (f.out === 'mem_addr') {
    return `During ${f.test}, the CPU requested memory address ${hexv(f.actual)} instead of ${hexv(f.expected)}${bitNote}. Follow the causal chain below to isolate the exact register write that produced that address.`;
  }
  if (f.out === 'mem_instr') {
    if (actNum === 0n && expNum === 1n) {
      return `During ${f.test}, the instruction-fetch flag (mem_instr) was ${hexv(f.actual)} while the reference held ${hexv(f.expected)} (deasserted during an expected instruction fetch). Reference deltas prevent equal-value upstream wires from being falsely blamed.`;
    }
    if (actNum === 1n && expNum === 0n) {
      return `During ${f.test}, the instruction-fetch flag (mem_instr) was ${hexv(f.actual)} while the reference held ${hexv(f.expected)} (asserted when the reference indicated a non-fetch access). Follow the causal chain below to see which state or bus control diverged.`;
    }
    return `During ${f.test}, the instruction-fetch flag (mem_instr) read ${hexv(f.actual)} instead of ${hexv(f.expected)}${bitNote}.`;
  }
  if (f.out === 'trap') {
    if (actNum === 1n && expNum === 0n) {
      return `During ${f.test}, the CPU asserted its error trap pin (${hexv(f.actual)}) while the reference kept executing (${hexv(f.expected)}). Follow control guards backward to see which branch triggered the trap.`;
    }
    if (actNum === 0n && expNum === 1n) {
      return `During ${f.test}, the CPU left trap deasserted (${hexv(f.actual)}) while the reference asserted trap (${hexv(f.expected)}). Follow control guards backward to see why the trap condition diverged.`;
    }
    return `During ${f.test}, the error trap pin read ${hexv(f.actual)} instead of ${hexv(f.expected)}${bitNote}.`;
  }
  return `Output pin ${f.out} disagreed with the reference run during ${f.test} (${hexv(f.actual)} vs ${hexv(f.expected)})${bitNote}.`;
}

export async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

export const VERILOG_KW = /\b(module|endmodule|input|output|inout|wire|reg|always|posedge|negedge|begin|end|if|else|case|casez|casex|endcase|default|assign|localparam|parameter|task|endtask|function|endfunction|for|integer)\b/g;

export function tokenizeVerilog(text) {
  if (!text) return [{ type: 'blank', value: ' ' }];
  const tokens = [];
  const lead = text.match(/^\s*/)[0];
  if (lead) tokens.push({ type: 'ind', value: lead });
  const rest = text.slice(lead.length);
  const ci = rest.indexOf('//');
  const code = ci >= 0 ? rest.slice(0, ci) : rest;
  const comment = ci >= 0 ? rest.slice(ci) : '';
  const re = new RegExp(`${VERILOG_KW.source}|(\\d+'[bdhBDH][0-9a-fA-FxzXZ_]+|\\b\\d+\\b)`, 'g');
  let last = 0;
  let m;
  while ((m = re.exec(code))) {
    if (m.index > last) tokens.push({ type: 'plain', value: code.slice(last, m.index) });
    tokens.push({ type: m[1] ? 'kw' : 'num', value: m[0] });
    last = m.index + m[0].length;
  }
  if (last < code.length) tokens.push({ type: 'plain', value: code.slice(last) });
  if (comment) tokens.push({ type: 'comment', value: comment });
  return tokens;
}

const CY_KW = /\b(MATCH|OPTIONAL|WHERE|RETURN|WITH|ORDER|BY|LIMIT|SKIP|UNWIND|AS|DISTINCT|CREATE|MERGE|SET|DELETE|DETACH|REMOVE|CALL|YIELD|AND|OR|NOT|XOR|IN|IS|NULL|ASC|DESC|CASE|WHEN|THEN|ELSE|END|INDEX|FOR|ON|UNION|ALL|EXISTS|TRUE|FALSE)\b/gi;

export function tidyCypher(q) {
  const lines = String(q || '').replace(/\s+$/, '').split('\n');
  const ind = Math.min(...lines.slice(1).filter(l => l.trim()).map(l => l.match(/^ */)[0].length), 99);
  return lines.map((l, i) => (i && ind < 99 ? l.slice(ind) : l)).join('\n');
}

export function tokenizeCypher(q) {
  const tokens = [];
  const re = new RegExp(`(//[^\\n]*)|('(?:[^'\\\\]|\\\\.)*'|"(?:[^"\\\\]|\\\\.)*")|(\\$[A-Za-z_]\\w*)|${CY_KW.source}`, 'gi');
  let last = 0;
  let m;
  while ((m = re.exec(q))) {
    if (m.index > last) tokens.push({ type: 'plain', value: q.slice(last, m.index) });
    tokens.push({ type: m[1] ? 'c' : m[2] ? 'str' : m[3] ? 'p' : 'k', value: m[0] });
    last = m.index + m[0].length;
  }
  if (last < q.length) tokens.push({ type: 'plain', value: q.slice(last) });
  return tokens;
}

export const PICORV32_BLOCKS = [
  { id: 'ports', title: 'Module Ports & Parameters', start: 62, end: 254, desc: 'Top-level clock, reset, memory bus (mem_valid, mem_addr, mem_instr), and trap pins.' },
  { id: 'mem', title: 'Memory Interface', start: 349, end: 643, desc: 'Bus handshake FSM, word/byte strobes, address alignment, and instruction-fetch flag.' },
  { id: 'decode', title: 'Instruction Decoder', start: 644, end: 1169, desc: 'Decodes RV32I opcodes (BEQ, BNE, BLT, ADD, LW, SW) and sign-extended immediates.' },
  { id: 'fsm', title: 'Main CPU FSM & ALU', start: 1170, end: 2167, desc: 'Program counter (reg_pc), ALU result register (reg_out), and branch execution loop.' },
  { id: 'regs', title: 'Register File & PCPI Cores', start: 2174, end: 2510, desc: '32 architectural registers (cpuregs) plus optional multiply and divide coprocessors.' },
  { id: 'bus', title: 'AXI4-Lite & Wishbone Wrappers', start: 2517, end: 3049, desc: 'Standard SoC bus adapters wrapping the core PicoRV32 CPU module.' },
];

export function detectRtlBlocks(lines, textMap) {
  const total = lines.length;
  if (total >= 2500 && /\bmodule\s+picorv32\b/.test(textMap.get(62) || '')) {
    return PICORV32_BLOCKS;
  }
  const mods = [];
  for (const l of lines) {
    const m = (l.text || '').match(/^\s*module\s+([A-Za-z_]\w*)/);
    if (m) mods.push({ id: m[1], title: `module ${m[1]}`, start: l.no, end: total, desc: `Verilog module definition starting at L${l.no}.` });
  }
  for (let i = 0; i < mods.length - 1; i++) mods[i].end = Math.max(mods[i].start, mods[i + 1].start - 1);
  if (!mods.length && total) mods.push({ id: 'all', title: 'Full RTL source', start: 1, end: total, desc: `${fmt(total)} lines of Verilog source.` });
  return mods;
}

export const PROMPT_LABELS = new Map([
  ['What is the data path of this error?', 'Trace inputs'],
  ['Which tests pass and fail, and where does each failing test diverge first?', 'Compare tests'],
  ['Which register writes sit on the most failure cause chains?', 'Shared writes'],
]);

export const TESTCASE_PRESETS = [
  {
    label: 'Forward branch (BNE +8)',
    name: 't_bne_offset',
    desc: 'Take a forward branch over one instruction and store the result.',
    asm: `addi x1, x0, 1\naddi x2, x0, 2\nbne  x1, x2, target\naddi x1, x0, 9\ntarget:\nsw   x1, 0x100(x0)\nebreak`,
  },
  {
    label: 'Backward loop (BNE -4)',
    name: 't_back_loop',
    desc: 'Count down from two with a backward branch, then store the counter.',
    asm: `addi x1, x0, 2\nloop:\naddi x1, x1, -1\nbne  x1, x0, loop\nsw   x1, 0x100(x0)\nebreak`,
  },
  {
    label: 'Signed less-than branch (BLT)',
    name: 't_blt_signed',
    desc: 'Compare a negative operand with zero and store the branch result.',
    asm: `addi x1, x0, -1\naddi x2, x0, 1\nblt  x1, x0, less\naddi x2, x0, 0\nless:\nsw   x2, 0x100(x0)\nebreak`,
  },
  {
    label: 'Straight-line ALU and store',
    name: 't_alu_store',
    desc: 'Add two register values, subtract one operand, and store the result.',
    asm: `addi x1, x0, 7\naddi x2, x0, 5\nadd  x3, x1, x2\nsub  x4, x3, x1\nsw   x4, 0x100(x0)\nebreak`,
  },
];
