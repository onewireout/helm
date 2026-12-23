const log = document.getElementById('log');
const input = document.getElementById('input');
const nodeSel = document.getElementById('nodeSel');
const modelSel = document.getElementById('model');
const reasonSel = document.getElementById('reasoning');
const toolsToggle = document.getElementById('toolsToggle');
const sendBtn = document.getElementById('send');
const stopBtn = document.getElementById('stop');
const errorBox = document.getElementById('error');
const ctxUsage = document.getElementById('ctxUsage');
const compactBtn = document.getElementById('compactBtn');
const unitLabel = document.getElementById('unitLabel');
const telState = document.getElementById('telState');
const telQuant = document.getElementById('telQuant');
const telRate = document.getElementById('telRate');
const telKv = document.getElementById('telKv');
const telSplit = document.getElementById('telSplit');
const spillBar = document.getElementById('spillBar');
const spillText = document.getElementById('spillText');
const layerSeam = document.getElementById('layerSeam');
const layerStrip = document.getElementById('layerStrip');
const ctxTicks = document.getElementById('ctxTicks');
const ctxPct = document.getElementById('ctxPct');
const sparkEl = document.getElementById('spark');
const lifeStrip = document.getElementById('lifeStrip');
const lifeText = document.getElementById('lifeText');
const lifeTimer = document.getElementById('lifeTimer');
const toolsRocker = document.getElementById('toolsRocker');
const toolsStateText = document.getElementById('toolsStateText');

const EFFORT_BUDGETS = { low: 512, medium: 2048, high: -1, xhigh: -1 };
const BUDGET_MESSAGE =
  'Reasoning budget exhausted. Stop thinking now, and proceed directly to your answer with what you have.';
const AUTO_COMPACT_THRESHOLD = 0.85;

const history = [];
const sessionTurns = [];
const modelCtx = new Map();
const modelMeta = new Map();
const tpsHistory = [];
let lastCtxTokens = 0;
let lastTps = 0;
let lifeStart = 0;
let lifeInterval = null;
let controller = null;
let compacting = false;
let attached = true;

if (toolsToggle && toolsRocker && toolsStateText) {
  const syncRocker = () => {
    toolsRocker.classList.toggle('armed', toolsToggle.checked);
    toolsStateText.textContent = toolsToggle.checked ? 'ON' : 'OFF';
  };
  toolsToggle.addEventListener('change', syncRocker);
  syncRocker();
}

function setLifeState(busy, text) {
  if (!lifeStrip || !lifeText || !lifeTimer) return;
  lifeStrip.classList.toggle('busy', busy);
  lifeText.textContent = text;
  if (busy) {
    if (!lifeInterval) {
      lifeStart = performance.now();
      lifeTimer.textContent = '0.0s';
      lifeInterval = setInterval(() => {
        lifeTimer.textContent = ((performance.now() - lifeStart) / 1000).toFixed(1) + 's';
      }, 100);
    }
  } else if (lifeInterval) {
    clearInterval(lifeInterval);
    lifeInterval = null;
  }
}

function formatStreamMark(date) {
  const d = date || new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `+ ${y}-${m}-${day} // STREAM`;
}
const streamMarkEl = document.getElementById('streamMark');
if (streamMarkEl) streamMarkEl.textContent = formatStreamMark();

function updateTelemetryPanel() {
  const opt = nodeSel && nodeSel.selectedOptions && nodeSel.selectedOptions[0];
  const host = (opt ? opt.textContent : (nodeSel && nodeSel.value ? nodeSel.value : 'LOCAL')).toUpperCase();
  if (unitLabel) unitLabel.textContent = `LCPP // ${host}`;
  const meta = modelMeta.get(modelSel.value) || {};
  if (telState) {
    const raw = (meta.status || 'ready').toLowerCase();
    telState.textContent = raw === 'sleeping' ? 'UNLOADED' : raw.toUpperCase();
    telState.className = 'kv-v ' + (raw === 'loaded' ? 'teal' : 'copper');
  }
  if (telQuant) telQuant.textContent = meta.quant || '--';
  if (telRate) telRate.textContent = lastTps ? `${lastTps.toFixed(1)} tok/s` : '-- tok/s';
  if (telKv) telKv.textContent = meta.kv || '--';
  if (telSplit) telSplit.textContent = meta.split || '--';
  const total = meta.nLayers || 40;
  const cpuMoeN = Math.min(total, meta.cpuMoe || 0);
  const nglN = (meta.ngl !== null && meta.ngl !== undefined) ? Math.max(0, Math.min(total, meta.ngl)) : total;
  let gpuCount = 0;
  const states = [];
  for (let i = 0; i < total; i++) {
    if (i >= nglN) {
      states.push('cpu');
    } else if (i < cpuMoeN) {
      states.push('cpu-moe');
    } else {
      states.push('gpu');
      gpuCount++;
    }
  }
  const cpuCount = total - gpuCount;
  if (spillBar && spillText) {
    spillBar.hidden = cpuCount <= 0;
    if (cpuCount > 0) spillText.textContent = `${cpuCount}/${total} LAYERS`;
  }
  if (layerSeam) {
    const label = meta.nLayers
      ? (cpuCount > 0 ? `LAYER_ALLOC // ${gpuCount} GPU · ${cpuCount} CPU` : `LAYER_ALLOC // ${gpuCount}/${total} GPU`)
      : 'LAYER_ALLOC';
    layerSeam.textContent = label;
    layerSeam.title = meta.nExperts
      ? `${total} layers · ${meta.nExperts} experts (${meta.nExpertsUsed || '?'} active/token)`
      : (meta.nLayers ? `${total} layers (dense)` : 'Layer count unavailable');
  }
  if (layerStrip) {
    layerStrip.innerHTML = '';
    for (let i = 0; i < total; i++) {
      const st = states[i];
      const d = document.createElement('div');
      d.className = 'layer-cell' + (st === 'gpu' ? '' : ' cpu');
      d.title = `Layer ${i} · ${st === 'gpu' ? 'GPU' : (st === 'cpu-moe' ? 'CPU-MOE' : 'CPU')}`;
      layerStrip.appendChild(d);
    }
  }
  if (sparkEl) {
    sparkEl.innerHTML = '';
    const slots = 14;
    const vals = tpsHistory.slice(-slots);
    const max = Math.max(10, ...vals);
    for (let i = 0; i < slots; i++) {
      const b = document.createElement('div');
      const idx = i - (slots - vals.length);
      if (idx < 0) {
        b.className = 'spark-bar empty';
      } else {
        const v = vals[idx];
        b.className = 'spark-bar' + (idx === vals.length - 1 ? ' hi' : '');
        b.style.height = Math.max(18, Math.round((v / max) * 100)) + '%';
        b.title = `${v.toFixed(1)} tok/s`;
      }
      sparkEl.appendChild(b);
    }
  }
}

function updateCtxDisplay() {
  if (compactBtn) compactBtn.hidden = history.length < 4;
  const maxCtx = modelCtx.get(modelSel.value) || 0;
  const pct = maxCtx ? Math.min(100, Math.round((lastCtxTokens / maxCtx) * 100)) : 0;
  if (ctxTicks) {
    const ticks = ctxTicks.children;
    const lit = maxCtx ? Math.round((pct / 100) * ticks.length) : 0;
    const cls = pct >= 90 ? 'high' : pct >= 75 ? 'warn' : 'on';
    for (let i = 0; i < ticks.length; i++) {
      ticks[i].className = 'tick' + (i < lit ? ' ' + cls : '');
    }
  }
  if (ctxPct) ctxPct.textContent = `${pct}%`;
  if (!lastCtxTokens && !maxCtx) {
    ctxUsage.textContent = '0 ctx';
    if (compactBtn) compactBtn.className = '';
    return;
  }
  if (maxCtx) {
    const fmt = n => n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K` : String(n);
    ctxUsage.textContent = `CTX ${fmt(lastCtxTokens)}/${fmt(maxCtx)}`;
    if (pct >= 90) {
      if (compactBtn) compactBtn.className = 'high';
    } else if (pct >= 75) {
      if (compactBtn) compactBtn.className = 'warn';
    } else if (compactBtn) {
      compactBtn.className = '';
    }
  } else {
    ctxUsage.textContent = `CTX ${lastCtxTokens.toLocaleString()}`;
    if (compactBtn) compactBtn.className = '';
  }
}

function syncReasoningOptions(modelId) {
  const id = (modelId || '').toLowerCase();
  const isQwen4 = id.includes('qwen4');
  const isGlimmer = id.includes('glimmer');
  const levels = isQwen4
    ? ['off', 'low', 'high', 'xhigh']
    : isGlimmer
      ? ['low', 'medium', 'high', 'xhigh']
      : ['off', 'low', 'medium', 'xhigh'];
  const prev = reasonSel.value;
  reasonSel.innerHTML = '';
  for (const lvl of levels) {
    const opt = document.createElement('option');
    opt.value = lvl;
    opt.textContent = lvl;
    reasonSel.appendChild(opt);
  }
  if (levels.includes(prev)) {
    reasonSel.value = prev;
  } else {
    reasonSel.value = isQwen4 ? 'high' : 'medium';
  }
  if (typeof reasonDDControl !== 'undefined' && reasonDDControl) reasonDDControl.render();
}

async function loadModels() {
  try {
    const res = await fetch('/api/models');
    const data = await res.json();
    const prev = modelSel.value;
    modelSel.innerHTML = '';
    const modelPath = m => {
      const args = (m.status && m.status.args) || [];
      const i = args.indexOf('--model');
      return i >= 0 ? args[i + 1] : null;
    };
    const parseCtx = m => {
      const args = (m.status && m.status.args) || [];
      for (const flag of ['--ctx-size', '-c', '--ctx_size']) {
        const i = args.indexOf(flag);
        if (i >= 0 && args[i + 1]) {
          const n = parseInt(args[i + 1], 10);
          if (Number.isFinite(n) && n > 0) return n;
        }
      }
      return 0;
    };
    modelCtx.clear();
    modelMeta.clear();
    const argVal = (args, flags) => {
      for (const f of flags) {
        const i = args.indexOf(f);
        if (i >= 0 && args[i + 1]) return args[i + 1];
      }
      return null;
    };
    const covered = new Set(
      data.data.filter(m => m.source === 'preset').map(modelPath).filter(Boolean)
    );
    const preset = data.data.filter(m => m.source === 'preset');
    const raw = data.data.filter(m => m.source !== 'preset' && !covered.has(modelPath(m)));
    for (const m of [...preset, ...raw]) {
      const ctx = parseCtx(m);
      if (ctx) modelCtx.set(m.id, ctx);
      const args = (m.status && m.status.args) || [];
      const k = argVal(args, ['--cache-type-k', '-ctk']);
      const v = argVal(args, ['--cache-type-v', '-ctv']);
      const ncmoe = argVal(args, ['--n-cpu-moe', '-ncmoe']);
      const nglRaw = argVal(args, ['--n-gpu-layers', '-ngl']);
      const mpath = argVal(args, ['--model', '-m']) || '';
      const qmatch = mpath.match(/(UD-)?(I?Q\d+_[A-Z0-9_]+|Q\d+_[A-Z0-9_]+|F16|BF16|\d+bit)/i);
      const gm = m.meta || {};
      modelMeta.set(m.id, {
        status: (m.status && m.status.value) || 'ready',
        quant: qmatch ? qmatch[0].toUpperCase() : '--',
        kv: k && v ? `${k.toUpperCase()} / ${v.toUpperCase()}` : (k ? k.toUpperCase() : 'F16'),
        split: ncmoe && parseInt(ncmoe, 10) > 0 ? `CPU-MOE ${ncmoe}` : 'ALL GPU',
        cpuMoe: ncmoe ? parseInt(ncmoe, 10) || 0 : 0,
        ngl: nglRaw !== null && nglRaw !== undefined ? parseInt(nglRaw, 10) : null,
        nLayers: gm.n_layers || null,
        nExperts: gm.n_experts || null,
        nExpertsUsed: gm.n_experts_used || null,
      });
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.id;
      if (m.source !== 'preset') opt.className = 'nopreset';
      modelSel.appendChild(opt);
    }
    const hasOpt = id => !!id && [...modelSel.options].some(o => o.value === id);
    let savedModel = null;
    try { savedModel = localStorage.getItem('helm.lastModel:' + (nodeSel.value || '')); } catch {}
    if (hasOpt(prev)) {
      modelSel.value = prev;
    } else if (hasOpt(savedModel)) {
      modelSel.value = savedModel;
    } else {
      const q4 = [...modelSel.options].find(o => o.value.toLowerCase().includes('qwen4'));
      if (q4) modelSel.value = q4.value;
    }
    renderModelDropdown();
    syncReasoningOptions(modelSel.value);
    updateTelemetryPanel();
    updateCtxDisplay();
  } catch (e) {
    showError('could not reach engine: ' + e.message);
  }
}

function makeDropdown({ dd, sel, btn, list, placeholder, onSelect }) {
  function close() {
    list.hidden = true;
    btn.classList.remove('open');
  }
  function render() {
    const selOpt = sel.selectedOptions[0];
    btn.textContent = (selOpt && selOpt.textContent) || sel.value || placeholder;
    btn.classList.toggle('nopreset', !!selOpt && selOpt.classList.contains('nopreset'));
    list.innerHTML = '';
    for (const opt of sel.options) {
      const row = document.createElement('div');
      row.className = 'dd-row' + (opt.classList.contains('nopreset') ? ' nopreset' : '');
      if (opt.value === sel.value) row.classList.add('selected');
      row.textContent = opt.textContent || opt.value;
      row.addEventListener('click', () => {
        const changed = sel.value !== opt.value;
        sel.value = opt.value;
        render();
        close();
        if (onSelect) onSelect(opt.value, changed);
      });
      list.appendChild(row);
    }
  }
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (list.hidden) {
      list.hidden = false;
      btn.classList.add('open');
    } else {
      close();
    }
  });
  document.addEventListener('click', (e) => {
    if (!dd.contains(e.target)) close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
  return { render, close };
}

const reasonDDControl = document.getElementById('reasonDD')
  ? makeDropdown({
      dd: document.getElementById('reasonDD'),
      sel: reasonSel,
      btn: document.getElementById('reasonBtn'),
      list: document.getElementById('reasonList'),
      placeholder: 'effort',
    })
  : null;
if (reasonDDControl) reasonDDControl.render();

const modelDDControl = makeDropdown({
  dd: document.getElementById('modelDD'),
  sel: modelSel,
  btn: document.getElementById('modelBtn'),
  list: document.getElementById('modelList'),
  placeholder: 'model',
  onSelect: (val) => {
    try { localStorage.setItem('helm.lastModel:' + (nodeSel.value || ''), val); } catch {}
    syncReasoningOptions(val);
    updateTelemetryPanel();
    updateCtxDisplay();
  },
});

function renderModelDropdown() {
  modelDDControl.render();
}

function showError(msg) {
  errorBox.textContent = msg;
  errorBox.hidden = false;
}

function clearError() {
  errorBox.hidden = true;
}

function scrollDown() {
  if (attached) log.scrollTop = log.scrollHeight;
}

log.addEventListener('scroll', () => {
  attached = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
});

function addTurn(role, metaText) {
  const turn = document.createElement('article');
  turn.className = 'turn ' + role;
  const bar = document.createElement('div');
  bar.className = 'turn-bar';
  const roleEl = document.createElement('span');
  roleEl.className = 'turn-role';
  const isUser = role.split(' ').includes('user');
  if (isUser) {
    const n = log.querySelectorAll('.turn.user').length + 1;
    roleEl.textContent = `USER // CMD-${n}`;
  } else {
    roleEl.textContent = `${(modelSel && modelSel.value ? modelSel.value : 'MODEL').toUpperCase()} // OUT`;
  }
  const metaEl = document.createElement('span');
  metaEl.className = 'turn-meta';
  metaEl.textContent = metaText || new Date().toTimeString().slice(0, 8);
  bar.append(roleEl, metaEl);
  const body = document.createElement('div');
  body.className = 'turn-body';
  turn.append(bar, body);
  log.appendChild(turn);
  scrollDown();
  return turn;
}

function makeTraceBlock(effortText, statText) {
  const details = document.createElement('details');
  details.className = 'reasoning';
  details.open = true;
  const sum = document.createElement('summary');
  sum.className = 'sub-head';
  const left = document.createElement('span');
  const strong = document.createElement('strong');
  strong.textContent = 'TRACE // THINKING';
  left.append(strong, document.createTextNode(effortText ? ` · ${effortText}` : ''));
  const right = document.createElement('span');
  right.className = 'sub-stat';
  right.textContent = statText || '';
  sum.append(left, right);
  const body = document.createElement('div');
  body.className = 'sub-body';
  details.append(sum, body);
  return { details, body, stat: right };
}

function makeToolBlock(name, rawArgs, statText) {
  const card = document.createElement('details');
  card.className = 'tool-card';
  const sum = document.createElement('summary');
  sum.className = 'sub-head';
  const full = formatToolSummary(name, rawArgs);
  const argPart = full.startsWith(name) ? full.slice(name.length).trim() : full;
  const left = document.createElement('span');
  const strong = document.createElement('strong');
  strong.textContent = `EXEC // ${name}`;
  left.append(strong, document.createTextNode(argPart ? ` · ${argPart}` : ''));
  const right = document.createElement('span');
  right.className = 'sub-stat';
  right.textContent = statText || '';
  sum.append(left, right);
  const pre = document.createElement('pre');
  pre.className = 'sub-body';
  card.append(sum, pre);
  return { card, pre, stat: right };
}

function formatToolSummary(name, rawArgs) {
  let args = null;
  if (rawArgs && typeof rawArgs === 'string') {
    try { args = JSON.parse(rawArgs); } catch {}
  } else if (rawArgs && typeof rawArgs === 'object') {
    args = rawArgs;
  }
  if (!args || typeof args !== 'object') {
    return rawArgs ? `${name} ${rawArgs}` : name;
  }
  const p = args.path || args.file || args.dir || '';
  if (name === 'read_file' && p) {
    const range = (args.start_line || args.end_line)
      ? ` (L${args.start_line || 1}-${args.end_line || 'end'})`
      : '';
    return `${name} ${p}${range}`;
  }
  if ((name === 'edit_file' || name === 'write_file' || name === 'delete_file' ||
       name === 'list_directory' || name === 'file_info') && p) {
    return `${name} ${p}`;
  }
  if (name === 'run_command' && args.command) {
    return `${name}: ${args.command}`;
  }
  if ((name === 'grep_files' || name === 'glob_files') && args.pattern) {
    return `${name} "${args.pattern}"${p ? ' in ' + p : ''}`;
  }
  if (name.startsWith('memory_') && args.name) {
    return `${name} ${args.name}${args.description ? ' — ' + args.description : ''}`;
  }
  if (name === 'memory_search' && args.query) {
    return `${name} "${args.query}"`;
  }
  const parts = [];
  for (const [k, v] of Object.entries(args)) {
    if (v === null || v === undefined || v === '') continue;
    const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : JSON.stringify(v);
    parts.push(`${k}=${s.length > 60 ? s.slice(0, 57) + '...' : s}`);
  }
  return parts.length ? `${name} ${parts.join(' ')}` : name;
}

function setBusy(busy) {
  sendBtn.hidden = busy;
  stopBtn.hidden = !busy;
  if (compactBtn) compactBtn.disabled = busy || compacting;
}

function renderCompactionDivider(comp) {
  const card = document.createElement('details');
  card.className = 'compact-divider';
  const sum = document.createElement('summary');
  sum.textContent = `${comp.auto ? 'auto-' : ''}compacted ${comp.count} messages`;
  const pre = document.createElement('pre');
  pre.textContent = comp.summary || '';
  card.append(sum, pre);
  log.appendChild(card);
}

async function compactHistory(auto = false) {
  if (compacting || controller || history.length < 4) return;
  let splitIdx = Math.max(2, history.length - 4);
  while (splitIdx > 0 && history[splitIdx].role !== 'user') splitIdx--;
  if (splitIdx < 2) splitIdx = history.length - 2;
  if (splitIdx < 2) return;

  const toSummarize = history.slice(0, splitIdx);
  const kept = history.slice(splitIdx);

  clearError();
  compacting = true;
  if (compactBtn) {
    compactBtn.disabled = true;
    compactBtn.textContent = 'compacting...';
  }
  sendBtn.disabled = true;
  try {
    const res = await fetch('/api/compact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelSel.value, messages: toSummarize }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'compaction failed');

    history.length = 0;
    history.push(
      { role: 'user', content: '[Compacted conversation summary]\n' + data.summary },
      { role: 'assistant', content: 'Understood. Continuing from that summary.' },
      ...kept
    );
    const comp = { count: toSummarize.length, summary: data.summary, auto };
    sessionTurns.push({ compaction: comp });
    renderCompactionDivider(comp);
    scrollDown();
    lastCtxTokens = Math.ceil(JSON.stringify(history).length / 4);
    if (window.chatSessions) window.chatSessions.save(modelSel.value, history, sessionTurns, lastCtxTokens);
  } catch (e) {
    showError('compact failed: ' + e.message);
  } finally {
    compacting = false;
    sendBtn.disabled = false;
    if (compactBtn) {
      compactBtn.disabled = false;
      compactBtn.textContent = 'compact';
    }
    updateCtxDisplay();
  }
}

if (compactBtn) {
  compactBtn.addEventListener('click', () => compactHistory(false));
}

async function send() {
  const text = input.value.trim();
  if (!text || controller) return;
  clearError();
  input.value = '';
  input.style.height = '40px';

  history.push({ role: 'user', content: text });
  const userTurn = addTurn('user');
  userTurn.querySelector('.turn-body').textContent = text;

  const turn = addTurn('assistant pending', 'STREAMING...');
  const turnBody = turn.querySelector('.turn-body');
  const turnMeta = turn.querySelector('.turn-meta');
  const flowEl = document.createElement('div');
  const tpsEl = document.createElement('div');
  tpsEl.className = 'tps';
  tpsEl.hidden = true;
  turnBody.append(flowEl, tpsEl);
  const toolCards = new Map();

  controller = new AbortController();
  setBusy(true);

  let curReasonEl = null;
  let curReasonStep = null;
  let curAnswerEl = null;
  let curAnswerStep = null;
  const turnSteps = [];
  const toolSteps = new Map();
  let answer = '';
  let historyDelta = null;
  let tps = 0;
  let liveTps = 0;
  let promptTok = 0;
  let outTok = 0;
  let aborted = false;
  let turnSpokeViaTool = false;
  const viaVoice = Boolean(window.__helmNextTurnVoice);
  window.__helmNextTurnVoice = false;
  let streamStart = 0;
  let streamChars = 0;
  let lastHudUpdate = 0;
  const turnBaseCtx = lastCtxTokens + Math.ceil(text.length / 4);
  const updateLiveTelemetry = () => {
    const now = performance.now();
    if (now - lastHudUpdate < 150) return;
    lastHudUpdate = now;
    const elapsed = streamStart ? (now - streamStart) / 1000 : 0;
    const approxOutTok = Math.max(1, Math.round(streamChars / 4));
    liveTps = (elapsed > 0.25 && streamChars >= 16) ? (approxOutTok / elapsed) : 0;
    if (telRate && (tps || liveTps)) {
      telRate.textContent = tps ? `${tps.toFixed(1)} tok/s` : `~${liveTps.toFixed(1)} tok/s`;
    }
    if (!promptTok && !outTok) {
      lastCtxTokens = turnBaseCtx + approxOutTok;
      updateCtxDisplay();
    }
  };
  try {
    if (window.chatInspector) window.chatInspector.resetRun();
    const cfg = window.getChatSettings ? window.getChatSettings(modelSel.value) : { system_prompt: '', sampling: {} };
    const messages = cfg.system_prompt && cfg.system_prompt.trim()
      ? [{ role: 'system', content: cfg.system_prompt.trim() }, ...history]
      : history;
    const payload = {
      model: modelSel.value,
      messages,
      enable_tools: toolsToggle ? toolsToggle.checked : false,
      enabled_tools: cfg.enabled_tools || null,
      workspace: cfg.workspace || null,
      via_voice: viaVoice,
      stream_options: { include_usage: true },
      chat_template_kwargs: reasonSel.value === 'off'
        ? { enable_thinking: false, reasoning_effort: 'off' }
        : { enable_thinking: true, reasoning_effort: reasonSel.value },
    };
    const budget = EFFORT_BUDGETS[reasonSel.value];
    if (budget && budget > 0) {
      payload.reasoning_budget_tokens = budget;
      payload.reasoning_budget_message = BUDGET_MESSAGE;
    }
    if (modelSel.value.toLowerCase().includes('qwen4')) {
      const qwen4Sampling = reasonSel.value === 'off'
        ? { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0.0, presence_penalty: 1.5, repeat_penalty: 1.0 }
        : { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0.0, presence_penalty: 0.0, repeat_penalty: 1.0 };
      Object.assign(payload, qwen4Sampling);
    }
    for (const [k, v] of Object.entries(cfg.sampling || {})) {
      if (v !== null && v !== undefined) payload[k] = v;
    }

    const curMeta = modelMeta.get(modelSel.value);
    setLifeState(true, curMeta && curMeta.status === 'loaded' ? 'DISPATCH // PROMPT' : 'LOADING // MODEL -> VRAM');
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'engine returned ' + res.status);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        let evt;
        try { evt = JSON.parse(payload); } catch { continue; }
        if (evt.error) {
          showError(evt.error);
          continue;
        }
        if (evt.request_payload) {
          if (window.chatInspector) window.chatInspector.setPayload(evt.request_payload);
          continue;
        }
        if (evt.history_delta) {
          historyDelta = evt.history_delta;
          continue;
        }
        if (evt.compaction_status === 'compacting') {
          setLifeState(true, 'COMPACTING // CTX');
          continue;
        }
        if (evt.compaction) {
          const comp = evt.compaction;
          if (Array.isArray(comp.history)) {
            history.length = 0;
            history.push(...comp.history);
          }
          const card = document.createElement('details');
          card.className = 'compact-divider';
          const sum = document.createElement('summary');
          sum.textContent = `auto-compacted ${comp.count} messages (continuing)`;
          const pre = document.createElement('pre');
          pre.textContent = comp.summary || '';
          card.append(sum, pre);
          flowEl.appendChild(card);
          curReasonEl = null;
          curReasonStep = null;
          curAnswerEl = null;
          curAnswerStep = null;
          lastCtxTokens = Math.ceil(JSON.stringify(history).length / 4);
          updateCtxDisplay();
          setLifeState(true, 'COMPACTED // CONTINUING');
          scrollDown();
          continue;
        }
        if (evt.tool_event) {
          const te = evt.tool_event;
          if (te.phase === 'approval_needed') {
            setLifeState(true, `AWAIT // ${te.name}`);
            curReasonEl = null;
            curReasonStep = null;
            curAnswerEl = null;
            curAnswerStep = null;
            const card = document.createElement('div');
            card.className = 'approval-card';
            const head = document.createElement('div');
            head.className = 'approval-head';
            head.textContent = `approval required: ${te.name}`;
            const pre = document.createElement('pre');
            pre.className = 'approval-pre';
            pre.textContent = te.preview || te.arguments || '';
            const act = document.createElement('div');
            act.className = 'approval-actions';
            const reasonInp = document.createElement('input');
            reasonInp.type = 'text';
            reasonInp.placeholder = 'optional note if denying...';
            const appBtn = document.createElement('button');
            appBtn.className = 'approve-btn';
            appBtn.textContent = 'approve';
            const denBtn = document.createElement('button');
            denBtn.className = 'deny-btn';
            denBtn.textContent = 'deny';
            const decide = async (approved) => {
              appBtn.disabled = true;
              denBtn.disabled = true;
              reasonInp.disabled = true;
              card.classList.add(approved ? 'approved' : 'denied');
              head.textContent = `${approved ? 'approved' : 'denied'}: ${te.name}`;
              await fetch('/api/tool-approval', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  run_id: te.run_id,
                  id: te.id,
                  approved,
                  reason: reasonInp.value.trim(),
                }),
              });
            };
            appBtn.addEventListener('click', () => decide(true));
            denBtn.addEventListener('click', () => decide(false));
            act.append(reasonInp, appBtn, denBtn);
            card.append(head, pre, act);
            flowEl.appendChild(card);
            scrollDown();
          } else if (te.phase === 'call') {
            setLifeState(true, `TOOL // ${te.name}`);
            curReasonEl = null;
            curReasonStep = null;
            curAnswerEl = null;
            curAnswerStep = null;
            const step = { type: 'tool', id: te.id, name: te.name, arguments: te.arguments || '', output: '' };
            turnSteps.push(step);
            const tb = makeToolBlock(te.name, te.arguments, 'RUNNING');
            tb.pre.textContent = 'running...';
            flowEl.appendChild(tb.card);
            toolCards.set(te.id, tb);
            toolSteps.set(te.id, step);
            if (te.name === 'speak' && window.helmTTS) {
              try {
                const parsed = JSON.parse(te.arguments || '{}');
                if (parsed && typeof parsed.text === 'string' && parsed.text.trim()) {
                  turnSpokeViaTool = true;
                  const overrides = {};
                  if (parsed.voice) overrides.voice = parsed.voice;
                  if (parsed.instructions) overrides.instructions = parsed.instructions;
                  if (parsed.language) overrides.language = parsed.language;
                  window.helmTTS.speak(parsed.text.trim(), { raw: true, overrides });
                }
              } catch {}
            }
            scrollDown();
          } else if (te.phase === 'result') {
            setLifeState(true, `TOOL // ${te.name} OK`);
            let tb = toolCards.get(te.id);
            const out = te.output || '(empty)';
            if (!tb) {
              const step = { type: 'tool', id: te.id, name: te.name, arguments: te.arguments || '', output: out };
              turnSteps.push(step);
              tb = makeToolBlock(te.name, te.arguments, 'DONE');
              flowEl.appendChild(tb.card);
              toolCards.set(te.id, tb);
              toolSteps.set(te.id, step);
            }
            tb.pre.textContent = out;
            tb.stat.textContent = 'DONE';
            const step = toolSteps.get(te.id);
            if (step) step.output = out;
            scrollDown();
          }
          continue;
        }
        if (evt.timings || evt.usage) {
          if (window.chatInspector) {
            window.chatInspector.setTelemetry({ timings: evt.timings || null, usage: evt.usage || null });
          }
        }
        if (evt.timings) {
          if (evt.timings.predicted_per_second) tps = evt.timings.predicted_per_second;
          if (evt.timings.prompt_n) promptTok = evt.timings.prompt_n;
          if (evt.timings.predicted_n) outTok = evt.timings.predicted_n;
        }
        if (evt.usage) {
          if (evt.usage.prompt_tokens) promptTok = evt.usage.prompt_tokens;
          if (evt.usage.completion_tokens) outTok = evt.usage.completion_tokens;
        }
        if ((evt.timings || evt.usage) && (promptTok || outTok)) {
          lastCtxTokens = promptTok + outTok;
          updateCtxDisplay();
        }
        const choice0 = evt.choices && evt.choices[0];
        if (choice0 && choice0.logprobs && choice0.logprobs.content && window.chatInspector) {
          window.chatInspector.addLogprobs(choice0.logprobs.content);
        }
        const delta = choice0 && choice0.delta;
        if (!delta) continue;
        if (delta.reasoning_content || delta.content) {
          if (!streamStart) streamStart = performance.now();
          if (delta.reasoning_content) streamChars += delta.reasoning_content.length;
          if (delta.content) streamChars += delta.content.length;
          updateLiveTelemetry();
        }
        if (delta.reasoning_content) {
          if (!curReasonEl) {
            const effort = reasonSel ? `effort=${reasonSel.value}` : '';
            curReasonEl = makeTraceBlock(effort, '0 TOK');
            curReasonStep = { type: 'reasoning', text: '' };
            turnSteps.push(curReasonStep);
            flowEl.appendChild(curReasonEl.details);
          }
          const rBody = curReasonEl.body;
          const reasonPinned = rBody.scrollHeight - rBody.scrollTop - rBody.clientHeight < 40;
          curReasonStep.text += delta.reasoning_content;
          rBody.textContent = curReasonStep.text;
          if (reasonPinned) rBody.scrollTop = rBody.scrollHeight;
          const approxTok = Math.max(1, Math.round(curReasonStep.text.length / 4));
          curReasonEl.stat.textContent = `~${approxTok} TOK`;
          setLifeState(true, `THINKING // ~${approxTok} TOK`);
        }
        if (delta.content) {
          if (!curAnswerEl) {
            curAnswerEl = document.createElement('div');
            curAnswerEl.className = 'answer';
            curAnswerStep = { type: 'answer', text: '' };
            turnSteps.push(curAnswerStep);
            flowEl.appendChild(curAnswerEl);
          }
          curAnswerStep.text += delta.content;
          setLifeState(true, 'STREAMING // OUT');
          answer += delta.content;
          curAnswerEl.innerHTML = renderMarkdown(curAnswerStep.text);
        }
        scrollDown();
      }
    }
    if (Array.isArray(historyDelta) && historyDelta.length) {
      history.push(...historyDelta);
    } else if (answer) {
      history.push({ role: 'assistant', content: answer });
    }
  } catch (e) {
    if (e.name === 'AbortError') {
      aborted = true;
      if (Array.isArray(historyDelta) && historyDelta.length) {
      history.push(...historyDelta);
    } else if (answer) {
      history.push({ role: 'assistant', content: answer });
    }
    } else {
      showError(e.message);
    }
  } finally {
    turn.classList.remove('pending');
    const stats = [];
    if (promptTok || outTok) stats.push(`${promptTok} in`, `${outTok} out`);
    if (tps) stats.push(tps.toFixed(1) + ' tok/s');
    if (stats.length) {
      if (turnMeta) turnMeta.textContent = stats.join(' · ');
    } else if (turnMeta) {
      turnMeta.textContent = new Date().toTimeString().slice(0, 8);
    }
    if (promptTok || outTok) {
      lastCtxTokens = promptTok + outTok;
      updateCtxDisplay();
    }
    if (!flowEl.children.length) {
      turn.remove();
    } else {
      const finalAnswer = answer;
      if (finalAnswer && window.helmTTS) {
        const speakBtn = window.helmTTS.attachSpeakButton(turn, () => finalAnswer);
        if (!aborted && !turnSpokeViaTool && (viaVoice || window.helmTTS.isAutoRead())) {
          window.helmTTS.speak(finalAnswer, { btn: speakBtn });
        }
      }
      sessionTurns.push({ user: text, steps: turnSteps, stats: stats.join(' · ') });
      if (window.chatSessions) window.chatSessions.save(modelSel.value, history, sessionTurns, lastCtxTokens);
    }
    controller = null;
    if (tps) {
      lastTps = tps;
      tpsHistory.push(tps);
    }
    const mMeta = modelMeta.get(modelSel.value);
    if (mMeta && !aborted) mMeta.status = 'loaded';
    setLifeState(false, aborted ? 'ABORTED // READY' : 'IDLE // READY');
    setBusy(false);
    updateTelemetryPanel();
    updateCtxDisplay();
    scrollDown();
    const maxCtx = modelCtx.get(modelSel.value) || 0;
    if (!aborted && maxCtx > 0 && (lastCtxTokens / maxCtx) >= AUTO_COMPACT_THRESHOLD && history.length >= 6) {
      await compactHistory(true);
    }
  }
}

sendBtn.addEventListener('click', send);
stopBtn.addEventListener('click', () => controller && controller.abort());

input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});
input.addEventListener('input', () => {
  input.style.height = '40px';
  input.style.height = Math.max(40, Math.min(input.scrollHeight + 2, 160)) + 'px';
});

window.resetChatSession = () => {
  history.length = 0;
  sessionTurns.length = 0;
  log.innerHTML = `<div class="reg-mark"><span id="streamMark">${formatStreamMark()}</span><span>+</span></div>`;
  lastCtxTokens = 0;
  updateCtxDisplay();
  clearError();
};

window.restoreChatSession = (data) => {
  window.resetChatSession();
  if (data.model && [...modelSel.options].some(o => o.value === data.model)) {
    modelSel.value = data.model;
    renderModelDropdown();
    syncReasoningOptions(modelSel.value);
    updateTelemetryPanel();
    updateCtxDisplay();
  }
  for (const m of data.history || []) history.push(m);
  for (const t of data.turns || []) {
    sessionTurns.push(t);
    if (t.compaction) {
      renderCompactionDivider(t.compaction);
      continue;
    }
    const userTurn = addTurn('user', t.time || '');
    userTurn.querySelector('.turn-body').textContent = t.user || '';
    const turn = addTurn('assistant', t.stats || '');
    const turnBody = turn.querySelector('.turn-body');
    for (const s of t.steps || []) {
      if (s.type === 'reasoning') {
        const txt = s.text || '';
        const approxTok = txt ? Math.max(1, Math.round(txt.length / 4)) : 0;
        const tr = makeTraceBlock('', `~${approxTok} TOK`);
        tr.body.textContent = txt;
        turnBody.appendChild(tr.details);
      } else if (s.type === 'tool') {
        const tb = makeToolBlock(s.name, s.arguments, 'DONE');
        tb.pre.textContent = s.output || '(empty)';
        turnBody.appendChild(tb.card);
      } else if (s.type === 'answer') {
        const el = document.createElement('div');
        el.className = 'answer';
        el.innerHTML = renderMarkdown(s.text || '');
        turnBody.appendChild(el);
      }
    }
    const restoredAnswer = (t.steps || []).filter(s => s.type === 'answer').map(s => s.text || '').join('\n\n').trim();
    if (restoredAnswer && window.helmTTS) {
      window.helmTTS.attachSpeakButton(turn, () => restoredAnswer);
    }
  }
  const lastTurn = sessionTurns[sessionTurns.length - 1];
  if (Number.isFinite(data.ctx_tokens) && data.ctx_tokens > 0) {
    lastCtxTokens = data.ctx_tokens;
  } else if (lastTurn && lastTurn.stats) {
    const m = lastTurn.stats.match(/(\d+)\s+in\s*·\s*(\d+)\s+out/);
    if (m) lastCtxTokens = parseInt(m[1], 10) + parseInt(m[2], 10);
  } else if (history.length) {
    lastCtxTokens = Math.ceil(JSON.stringify(history).length / 4);
  }
  updateCtxDisplay();
  scrollDown();
};

const nodeDDControl = nodeSel && document.getElementById('nodeDD')
  ? makeDropdown({
      dd: document.getElementById('nodeDD'),
      sel: nodeSel,
      btn: document.getElementById('nodeBtn'),
      list: document.getElementById('nodeList'),
      placeholder: 'host',
      onSelect: (_, changed) => {
        if (changed) switchNode();
      },
    })
  : null;

async function switchNode() {
  clearError();
  try {
    const cfg = await (await fetch('/api/settings')).json();
    cfg.engine_url = nodeSel.value;
    await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cfg),
    });
    if (window.reloadChatSettings) await window.reloadChatSettings();
    if (window.resetPresetsView) window.resetPresetsView();
    await loadModels();
  } catch (e) {
    showError('host switch failed: ' + e.message);
  }
}

async function loadNodes() {
  if (!nodeSel) return;
  try {
    const cfg = await (await fetch('/api/settings')).json();
    const nodes = Array.isArray(cfg.nodes) ? cfg.nodes : [];
    const cur = (cfg.engine_url || '').replace(/\/+$/, '');
    nodeSel.innerHTML = '';
    for (const n of nodes) {
      let port = '';
      try { port = new URL(n.url).port; } catch {}
      const label = port ? `${n.name} // ${port}` : n.name;
      nodeSel.add(new Option(label, n.url));
    }
    if (cur && !nodes.some(n => n.url === cur)) {
      nodeSel.add(new Option(cur, cur));
    }
    if (cur) nodeSel.value = cur;
    if (nodeDDControl) nodeDDControl.render();
  } catch {}
}

window.refreshNodeDropdown = loadNodes;

loadNodes().then(loadModels);