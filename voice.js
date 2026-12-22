(() => {
  const voiceView = document.getElementById('voiceView');
  const voicePanel = document.getElementById('voicePanel');
  const voiceToggle = document.getElementById('voiceToggle');

  const FALLBACK_VOICES = [
    'vivian', 'serena', 'ryan', 'aiden', 'uncle_fu', 'ono_anna', 'sohee', 'eric', 'dylan',
  ];
  const LANGUAGES = [
    'English', 'Auto', 'Chinese', 'Japanese', 'Korean',
    'German', 'French', 'Russian', 'Portuguese', 'Spanish', 'Italian',
  ];

  let cfg = {
    url: 'http://127.0.0.1:8880',
    voice: 'vivian',
    language: 'English',
    instructions: '',
    auto_read: false,
    volume: 1.0,
    temperature: null,
    top_k: null,
    top_p: null,
    repetition_penalty: null,
    seed: null,
    presets: {},
  };
  let knownVoices = FALLBACK_VOICES.map(name => ({ name, kind: 'speaker' }));
  let activeRun = null;
  let activeBtn = null;
  let lastPadBlobUrl = null;
  let lastDesignBlob = null;
  let lastDesignBlobUrl = null;
  let lastDesignText = '';
  let lastDesignDesc = '';

  function clampVol(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 1.0;
    return Math.max(0, Math.min(1, n));
  }

  async function loadConfig() {
    try {
      const full = await (await fetch('/api/settings')).json();
      if (full && full.tts) cfg = { ...cfg, ...full.tts };
    } catch {}
    return cfg;
  }

  async function saveConfig(nextTts) {
    const full = await (await fetch('/api/settings')).json();
    full.tts = { ...cfg, ...nextTts };
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(full),
    });
    const saved = await res.json();
    if (!res.ok) throw new Error(saved.error || 'save failed');
    if (saved && saved.tts) cfg = { ...cfg, ...saved.tts };
    return cfg;
  }

  function cleanForSpeech(md) {
    return String(md || '')
      .replace(/```[\s\S]*?```/g, '\n')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '')
      .replace(/^\s*>\s?/gm, '')
      .replace(/[*_~]{1,3}/g, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function buildSpeechBody(text, overrides, format) {
    const mode = overrides && overrides.mode ? overrides.mode : '';
    const body = {
      input: text,
      response_format: format,
    };
    if (mode) body.mode = mode;
    if (mode !== 'voicedesign') {
      body.voice = (overrides && overrides.voice) || cfg.voice || 'vivian';
    }
    const lang = (overrides && overrides.language !== undefined) ? overrides.language : cfg.language;
    if (lang !== undefined) body.language = lang;
    const instr = (overrides && overrides.instructions !== undefined) ? overrides.instructions : cfg.instructions;
    if (instr !== undefined) body.instructions = instr;
    if (overrides && overrides.url) body.url = overrides.url;
    for (const k of ['temperature', 'top_k', 'top_p', 'repetition_penalty', 'seed']) {
      const v = (overrides && overrides[k] !== undefined) ? overrides[k] : cfg[k];
      if (v !== null && v !== undefined && v !== '') body[k] = v;
    }
    return body;
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(new Error('failed to encode wav'));
      reader.readAsDataURL(blob);
    });
  }

  async function fetchWav(text, overrides, signal) {
    const res = await fetch('/api/tts/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildSpeechBody(text, overrides, 'wav')),
      signal,
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const err = await res.json();
        if (err && err.error) msg = err.error;
      } catch {}
      throw new Error(msg);
    }
    return await res.blob();
  }

  function setBtnState(btn, state) {
    if (!btn) return;
    btn.classList.toggle('speaking', state === 'playing' || state === 'loading');
    if (state === 'loading') btn.textContent = 'synth...';
    else if (state === 'playing') btn.textContent = 'stop';
    else btn.textContent = 'speak';
  }

  function stop() {
    if (activeRun) {
      activeRun.cancelled = true;
      if (activeRun.abort) activeRun.abort.abort();
      if (activeRun.audio) {
        try { activeRun.audio.pause(); } catch {}
        activeRun.audio.src = '';
      }
      if (activeRun.ctx) {
        try { activeRun.ctx.close(); } catch {}
      }
      activeRun = null;
    }
    if (activeBtn) {
      setBtnState(activeBtn, 'idle');
      activeBtn = null;
    }
  }

  async function speak(text, opts = {}) {
    const btn = opts.btn || null;
    if (btn && activeBtn === btn && activeRun) {
      stop();
      return;
    }
    stop();
    const clean = opts.raw ? String(text || '').trim() : cleanForSpeech(text);
    if (!clean) return;

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    const gain = ctx.createGain();
    const vol = clampVol((opts.overrides && opts.overrides.volume !== undefined) ? opts.overrides.volume : cfg.volume);
    gain.gain.value = vol;
    gain.connect(ctx.destination);

    const run = { cancelled: false, abort: new AbortController(), ctx, gain };
    activeRun = run;
    activeBtn = btn;
    setBtnState(btn, 'loading');
    if (opts.onState) opts.onState('loading');

    const SAMPLE_RATE = 24000;
    try {
      if (ctx.state === 'suspended') await ctx.resume();
      const res = await fetch('/api/tts/speech', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildSpeechBody(clean, opts.overrides, 'pcm')),
        signal: run.abort.signal,
      });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const err = await res.json();
          if (err && err.error) msg = err.error;
        } catch {}
        throw new Error(msg);
      }

      const reader = res.body.getReader();
      let carry = null;
      let nextTime = 0;
      let started = false;
      let lastSrc = null;

      const schedulePcm = (u8) => {
        if (!u8 || u8.length < 2) return;
        const nSamples = u8.length >> 1;
        const view = new DataView(u8.buffer, u8.byteOffset, nSamples * 2);
        const buf = ctx.createBuffer(1, nSamples, SAMPLE_RATE);
        const ch = buf.getChannelData(0);
        for (let i = 0; i < nSamples; i++) {
          ch[i] = view.getInt16(i * 2, true) / 32768;
        }
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(gain);
        const now = ctx.currentTime;
        if (nextTime < now + 0.02) nextTime = now + 0.04;
        src.start(nextTime);
        nextTime += buf.duration;
        lastSrc = src;
        if (!started) {
          started = true;
          setBtnState(btn, 'playing');
          if (opts.onState) opts.onState('playing');
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (run.cancelled) break;
        if (done) break;
        if (!value || !value.length) continue;

        let combined = value;
        if (carry) {
          combined = new Uint8Array(1 + value.length);
          combined[0] = carry[0];
          combined.set(value, 1);
          carry = null;
        }
        if (combined.length & 1) {
          carry = combined.subarray(combined.length - 1);
          combined = combined.subarray(0, combined.length - 1);
        }
        schedulePcm(combined);
      }

      if (!run.cancelled && lastSrc) {
        await new Promise((resolve) => {
          const remaining = Math.max(0, nextTime - ctx.currentTime);
          if (remaining <= 0.01) {
            resolve();
            return;
          }
          lastSrc.onended = resolve;
          setTimeout(resolve, Math.ceil(remaining * 1000) + 150);
        });
      }
    } catch (e) {
      if (!run.cancelled && e.name !== 'AbortError') {
        if (opts.onError) opts.onError(e.message);
        else console.warn('TTS error:', e.message);
      }
    } finally {
      try { ctx.close(); } catch {}
      if (activeRun === run) {
        activeRun = null;
        if (activeBtn === btn) activeBtn = null;
      }
      setBtnState(btn, 'idle');
      if (opts.onState) opts.onState('idle');
    }
  }

  function attachSpeakButton(turnEl, getTextFn) {
    if (!turnEl) return null;
    const bar = turnEl.querySelector('.turn-bar');
    if (!bar || bar.querySelector('.turn-speak')) return null;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'turn-speak';
    btn.textContent = 'speak';
    btn.title = 'Read response aloud via Qwen3-TTS';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const txt = typeof getTextFn === 'function' ? getTextFn() : '';
      if (!txt.trim()) return;
      speak(txt, {
        btn,
        onError: (msg) => {
          const errEl = document.getElementById('error');
          if (errEl) {
            errEl.textContent = 'tts: ' + msg;
            errEl.hidden = false;
          }
        },
      });
    });
    const meta = bar.querySelector('.turn-meta');
    if (meta) bar.insertBefore(btn, meta);
    else bar.appendChild(btn);
    return btn;
  }

  function parseOptionalNum(val, isInt) {
    const s = String(val || '').trim();
    if (!s) return null;
    const n = isInt ? parseInt(s, 10) : parseFloat(s);
    return Number.isFinite(n) ? n : null;
  }

  async function renderVoiceView() {
    await loadConfig();
    voicePanel.innerHTML = '';

    const wrap = document.createElement('div');
    wrap.className = 'tts-wrap';

    // 1. Server + Status
    const srvCard = document.createElement('section');
    srvCard.className = 'tts-card';
    srvCard.innerHTML = '<h3>TTS // QWEN3-TTS SERVER (ON-DEMAND)</h3>';
    const srvRow = document.createElement('div');
    srvRow.className = 'node-row';
    const urlIn = document.createElement('input');
    urlIn.type = 'text';
    urlIn.className = 'wide-input';
    urlIn.value = cfg.url || '';
    urlIn.placeholder = 'http://127.0.0.1:8880';
    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.textContent = 'test';
    const unloadBtn = document.createElement('button');
    unloadBtn.type = 'button';
    unloadBtn.textContent = 'unload';
    unloadBtn.title = 'Free GPU VRAM immediately (also auto-unloads after 5m idle)';
    const statusEl = document.createElement('span');
    statusEl.className = 'node-status';
    statusEl.textContent = 'checking...';
    srvRow.append(urlIn, testBtn, unloadBtn, statusEl);
    srvCard.append(srvRow);

    // 2. Voice & Tuning
    const tuneCard = document.createElement('section');
    tuneCard.className = 'tts-card';
    tuneCard.innerHTML = '<h3>VOICE // SPEAKER &amp; TUNING</h3>';

    const grid = document.createElement('div');
    grid.className = 'tts-grid';

    const voiceSel = document.createElement('select');
    const delVoiceBtn = document.createElement('button');
    delVoiceBtn.type = 'button';
    delVoiceBtn.className = 'tts-del-voice';
    delVoiceBtn.textContent = 'delete';
    delVoiceBtn.title = 'Delete selected custom designed voice';
    delVoiceBtn.hidden = true;

    const syncVoiceDeleteBtn = () => {
      const found = knownVoices.find(v => v.name === voiceSel.value);
      delVoiceBtn.hidden = !(found && found.kind === 'custom');
    };

    const populateVoices = (list, selectName) => {
      const normalized = (Array.isArray(list) && list.length ? list : FALLBACK_VOICES).map(v => {
        if (typeof v === 'string') return { name: v, kind: 'speaker' };
        return { name: v.name || v.id || String(v), kind: v.kind || 'speaker', description: v.description || '' };
      });
      knownVoices = normalized;
      const cur = selectName || voiceSel.value || cfg.voice || 'vivian';
      voiceSel.innerHTML = '';
      const customs = normalized.filter(v => v.kind === 'custom');
      const builtins = normalized.filter(v => v.kind !== 'custom');
      if (customs.length) {
        const gCustom = document.createElement('optgroup');
        gCustom.label = 'My Designed Voices';
        for (const v of customs) gCustom.appendChild(new Option(v.name, v.name));
        voiceSel.appendChild(gCustom);
      }
      if (builtins.length) {
        const gBuilt = document.createElement('optgroup');
        gBuilt.label = 'Built-in (CustomVoice)';
        for (const v of builtins) gBuilt.appendChild(new Option(v.name, v.name));
        voiceSel.appendChild(gBuilt);
      }
      if (cur && !normalized.some(v => v.name === cur)) {
        voiceSel.add(new Option(cur, cur));
      }
      voiceSel.value = cur;
      syncVoiceDeleteBtn();
    };
    populateVoices(knownVoices);

    const langSel = document.createElement('select');
    for (const l of LANGUAGES) langSel.add(new Option(l, l));
    langSel.value = cfg.language || 'English';

    const makeField = (labelText, control) => {
      const f = document.createElement('label');
      f.className = 'sfield';
      const span = document.createElement('span');
      span.textContent = labelText;
      f.append(span, control);
      return f;
    };

    const voiceRow = document.createElement('div');
    voiceRow.className = 'tts-voice-row';
    voiceRow.append(voiceSel, delVoiceBtn);
    grid.append(makeField('speaker', voiceRow), makeField('language', langSel));

    const instrIn = document.createElement('input');
    instrIn.type = 'text';
    instrIn.className = 'wide-input';
    instrIn.value = cfg.instructions || '';
    instrIn.placeholder = 'style / emotion instruct (e.g. calm, warm, slightly upbeat, measured pace)';
    const instrField = makeField('style instruct', instrIn);
    instrField.classList.add('tts-full');

    const autoLbl = document.createElement('label');
    autoLbl.className = 'tts-check';
    const autoCb = document.createElement('input');
    autoCb.type = 'checkbox';
    autoCb.checked = !!cfg.auto_read;
    autoLbl.append(autoCb, document.createTextNode(' auto-read new assistant chat responses'));

    const volWrap = document.createElement('div');
    volWrap.className = 'tts-vol-row';
    const volLbl = document.createElement('span');
    volLbl.className = 'tts-vol-label';
    volLbl.textContent = 'volume';
    const volIn = document.createElement('input');
    volIn.type = 'range';
    volIn.min = '0';
    volIn.max = '100';
    volIn.step = '1';
    volIn.value = String(Math.round(clampVol(cfg.volume) * 100));
    const volVal = document.createElement('span');
    volVal.className = 'tts-vol-val';
    volVal.textContent = `${volIn.value}%`;
    volWrap.append(volLbl, volIn, volVal);

    // Sampling overrides
    const adv = document.createElement('details');
    adv.className = 'tts-adv';
    const advSum = document.createElement('summary');
    advSum.textContent = 'sampling overrides (optional — blank uses server defaults)';
    const advGrid = document.createElement('div');
    advGrid.className = 'tts-sampling-grid';

    const tempIn = document.createElement('input');
    tempIn.type = 'number'; tempIn.step = '0.05'; tempIn.min = '0'; tempIn.max = '2';
    tempIn.placeholder = 'default'; tempIn.value = cfg.temperature ?? '';

    const topKIn = document.createElement('input');
    topKIn.type = 'number'; topKIn.step = '1'; topKIn.min = '0';
    topKIn.placeholder = 'default'; topKIn.value = cfg.top_k ?? '';

    const topPIn = document.createElement('input');
    topPIn.type = 'number'; topPIn.step = '0.05'; topPIn.min = '0'; topPIn.max = '1';
    topPIn.placeholder = 'default'; topPIn.value = cfg.top_p ?? '';

    const repIn = document.createElement('input');
    repIn.type = 'number'; repIn.step = '0.05'; repIn.min = '0.5'; repIn.max = '2';
    repIn.placeholder = 'default'; repIn.value = cfg.repetition_penalty ?? '';

    const seedIn = document.createElement('input');
    seedIn.type = 'number'; seedIn.step = '1';
    seedIn.placeholder = 'random'; seedIn.value = cfg.seed ?? '';

    advGrid.append(
      makeField('temperature', tempIn),
      makeField('top_k', topKIn),
      makeField('top_p', topPIn),
      makeField('rep_penalty', repIn),
      makeField('seed', seedIn),
    );
    adv.append(advSum, advGrid);

    const saveRow = document.createElement('div');
    saveRow.className = 'tts-actions';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.textContent = 'save defaults';
    const saveStatus = document.createElement('span');
    saveStatus.className = 'mem-status';
    saveRow.append(saveBtn, saveStatus);

    const readForm = () => ({
      url: urlIn.value.trim().replace(/\/+$/, ''),
      voice: voiceSel.value,
      language: langSel.value,
      instructions: instrIn.value.trim(),
      auto_read: autoCb.checked,
      volume: clampVol(Number(volIn.value) / 100),
      temperature: parseOptionalNum(tempIn.value, false),
      top_k: parseOptionalNum(topKIn.value, true),
      top_p: parseOptionalNum(topPIn.value, false),
      repetition_penalty: parseOptionalNum(repIn.value, false),
      seed: parseOptionalNum(seedIn.value, true),
    });

    saveBtn.addEventListener('click', async () => {
      saveStatus.textContent = 'saving...';
      try {
        await saveConfig(readForm());
        saveStatus.textContent = 'saved';
      } catch (e) {
        saveStatus.textContent = e.message;
      }
    });

    // Style presets bar
    const presetBar = document.createElement('div');
    presetBar.className = 'preset-bar';
    const presetSel = document.createElement('select');
    const presetNameIn = document.createElement('input');
    presetNameIn.type = 'text';
    presetNameIn.className = 'wide-input';
    presetNameIn.style.flex = '1 1 140px';
    presetNameIn.placeholder = 'style preset name...';
    const savePresetBtn = document.createElement('button');
    savePresetBtn.type = 'button';
    savePresetBtn.textContent = 'save preset';
    const delPresetBtn = document.createElement('button');
    delPresetBtn.type = 'button';
    delPresetBtn.className = 'tts-del-voice';
    delPresetBtn.textContent = 'del';
    delPresetBtn.hidden = true;
    const presetMsg = document.createElement('span');

    const renderPresetSel = (selectName) => {
      const map = (cfg.presets && typeof cfg.presets === 'object') ? cfg.presets : {};
      const names = Object.keys(map).sort((a, b) => a.localeCompare(b));
      const cur = selectName !== undefined ? selectName : presetSel.value;
      presetSel.innerHTML = '';
      presetSel.add(new Option('-- style presets --', ''));
      for (const n of names) presetSel.add(new Option(n, n));
      presetSel.value = names.includes(cur) ? cur : '';
      delPresetBtn.hidden = !presetSel.value;
    };

    const applyPreset = (name) => {
      const p = cfg.presets && cfg.presets[name];
      if (!p) return;
      if (p.voice) {
        if (![...voiceSel.options].some(o => o.value === p.voice)) {
          voiceSel.add(new Option(p.voice, p.voice));
        }
        voiceSel.value = p.voice;
        syncVoiceDeleteBtn();
      }
      if (p.language) langSel.value = p.language;
      instrIn.value = p.instructions || '';
      tempIn.value = p.temperature ?? '';
      topKIn.value = p.top_k ?? '';
      topPIn.value = p.top_p ?? '';
      repIn.value = p.repetition_penalty ?? '';
      seedIn.value = p.seed ?? '';
      presetNameIn.value = name;
      cfg = { ...cfg, ...readForm() };
      presetMsg.textContent = `loaded "${name}"`;
    };

    presetSel.addEventListener('change', () => {
      delPresetBtn.hidden = !presetSel.value;
      if (presetSel.value) applyPreset(presetSel.value);
    });

    savePresetBtn.addEventListener('click', async () => {
      const name = presetNameIn.value.trim();
      if (!name) {
        presetMsg.textContent = 'enter a preset name';
        return;
      }
      const f = readForm();
      const nextPresets = { ...(cfg.presets || {}) };
      nextPresets[name] = {
        voice: f.voice,
        language: f.language,
        instructions: f.instructions,
        temperature: f.temperature,
        top_k: f.top_k,
        top_p: f.top_p,
        repetition_penalty: f.repetition_penalty,
        seed: f.seed,
      };
      presetMsg.textContent = 'saving...';
      try {
        await saveConfig({ ...f, presets: nextPresets });
        renderPresetSel(name);
        presetMsg.textContent = `saved "${name}"`;
      } catch (e) {
        presetMsg.textContent = e.message;
      }
    });

    delPresetBtn.addEventListener('click', async () => {
      const name = presetSel.value;
      if (!name || !cfg.presets || !cfg.presets[name]) return;
      const nextPresets = { ...cfg.presets };
      delete nextPresets[name];
      try {
        await saveConfig({ presets: nextPresets });
        presetNameIn.value = '';
        renderPresetSel('');
        presetMsg.textContent = `deleted "${name}"`;
      } catch (e) {
        presetMsg.textContent = e.message;
      }
    });

    renderPresetSel('');
    presetBar.append(presetSel, presetNameIn, savePresetBtn, delPresetBtn, presetMsg);

    tuneCard.append(presetBar, grid, instrField, volWrap, autoLbl, adv, saveRow);

    // 3. Speech Pad ("write things for it to say")
    const padCard = document.createElement('section');
    padCard.className = 'tts-card';
    padCard.innerHTML = '<h3>SYNTH // SPEECH PAD</h3>';
    const padTa = document.createElement('textarea');
    padTa.className = 'tts-ta';
    padTa.rows = 6;
    padTa.placeholder = 'Write anything for Qwen3-TTS to say...';

    const padActions = document.createElement('div');
    padActions.className = 'tts-actions';
    const genBtn = document.createElement('button');
    genBtn.type = 'button';
    genBtn.textContent = 'generate + play';
    const stopPadBtn = document.createElement('button');
    stopPadBtn.type = 'button';
    stopPadBtn.textContent = 'stop';
    const dlLink = document.createElement('a');
    dlLink.className = 'tts-dl';
    dlLink.textContent = 'download .wav';
    dlLink.hidden = true;
    const padStatus = document.createElement('span');
    padStatus.className = 'mem-status';

    const audioEl = document.createElement('audio');
    audioEl.className = 'tts-audio';
    audioEl.controls = true;
    audioEl.hidden = true;
    audioEl.volume = clampVol(cfg.volume);

    const syncLive = () => {
      cfg = { ...cfg, ...readForm() };
    };
    for (const el of [urlIn, voiceSel, langSel, instrIn, autoCb, tempIn, topKIn, topPIn, repIn, seedIn]) {
      el.addEventListener('change', syncLive);
      el.addEventListener('input', syncLive);
    }

    volIn.addEventListener('input', () => {
      const v = clampVol(Number(volIn.value) / 100);
      volVal.textContent = `${volIn.value}%`;
      cfg.volume = v;
      audioEl.volume = v;
      if (activeRun && activeRun.audio) activeRun.audio.volume = v;
      if (activeRun && activeRun.gain) activeRun.gain.gain.value = v;
    });

    let padAbort = null;
    genBtn.addEventListener('click', async () => {
      const txt = padTa.value.trim();
      if (!txt) return;
      stop();
      if (padAbort) padAbort.abort();
      padAbort = new AbortController();
      genBtn.disabled = true;
      padStatus.textContent = 'synthesizing...';
      const t0 = performance.now();
      try {
        const overrides = readForm();
        const blob = await fetchWav(txt, overrides, padAbort.signal);
        const dt = ((performance.now() - t0) / 1000).toFixed(2);
        if (lastPadBlobUrl) URL.revokeObjectURL(lastPadBlobUrl);
        lastPadBlobUrl = URL.createObjectURL(blob);
        audioEl.src = lastPadBlobUrl;
        audioEl.hidden = false;
        dlLink.href = lastPadBlobUrl;
        dlLink.download = `helm-tts-${overrides.voice || 'voice'}.wav`;
        dlLink.hidden = false;
        padStatus.textContent = `ready (${dt}s · ${(blob.size / 1024).toFixed(0)} KB)`;
        audioEl.play().catch(() => {});
      } catch (e) {
        if (e.name !== 'AbortError') padStatus.textContent = 'error: ' + e.message;
      } finally {
        genBtn.disabled = false;
        padAbort = null;
      }
    });

    stopPadBtn.addEventListener('click', () => {
      stop();
      if (padAbort) padAbort.abort();
      audioEl.pause();
      audioEl.currentTime = 0;
      padStatus.textContent = 'stopped';
    });

    padActions.append(genBtn, stopPadBtn, dlLink, padStatus);
    padCard.append(padTa, padActions, audioEl);

    // 4. Voice Designer (VoiceDesign 1.7B -> Save to Dropdown)
    const designCard = document.createElement('section');
    designCard.className = 'tts-card';
    designCard.innerHTML = '<h3>LAB // VOICE DESIGNER (CREATE CUSTOM VOICE)</h3>';

    const designDesc = document.createElement('textarea');
    designDesc.className = 'tts-ta';
    designDesc.rows = 3;
    designDesc.placeholder = 'Describe the voice you want to invent (e.g. "young woman in her mid 20s, warm slightly raspy alto, relaxed everyday pace, talking casually to a friend, subtle dry humor")';
    designDesc.value = lastDesignDesc || '';

    const designText = document.createElement('textarea');
    designText.className = 'tts-ta';
    designText.rows = 2;
    designText.placeholder = 'Test phrase to audition the voice (5-10 seconds works best for locking it in)...';
    designText.value = lastDesignText || 'Hey, so I was thinking about that idea earlier — honestly, it makes way more sense once you actually hear it out loud.';

    const designRow = document.createElement('div');
    designRow.className = 'tts-grid';
    const designLang = document.createElement('select');
    for (const l of LANGUAGES) designLang.add(new Option(l, l));
    designLang.value = cfg.language || 'English';
    const designSeed = document.createElement('input');
    designSeed.type = 'number';
    designSeed.step = '1';
    designSeed.placeholder = 'random (set to lock take)';
    designRow.append(makeField('language', designLang), makeField('seed', designSeed));

    const designActions = document.createElement('div');
    designActions.className = 'tts-actions';
    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.textContent = 'preview voice';
    const designStatus = document.createElement('span');
    designStatus.className = 'mem-status';
    designActions.append(previewBtn, designStatus);

    const designAudio = document.createElement('audio');
    designAudio.className = 'tts-audio';
    designAudio.controls = true;
    designAudio.hidden = !lastDesignBlobUrl;
    if (lastDesignBlobUrl) designAudio.src = lastDesignBlobUrl;
    designAudio.volume = clampVol(cfg.volume);

    const saveVoiceRow = document.createElement('div');
    saveVoiceRow.className = 'node-row';
    saveVoiceRow.hidden = !lastDesignBlob;
    const voiceNameIn = document.createElement('input');
    voiceNameIn.type = 'text';
    voiceNameIn.className = 'wide-input';
    voiceNameIn.placeholder = 'name this voice (e.g. chill-friend)';
    const saveVoiceBtn = document.createElement('button');
    saveVoiceBtn.type = 'button';
    saveVoiceBtn.textContent = 'save to dropdown';
    saveVoiceRow.append(voiceNameIn, saveVoiceBtn);

    let designAbort = null;
    previewBtn.addEventListener('click', async () => {
      const desc = designDesc.value.trim();
      const txt = designText.value.trim();
      if (!desc) {
        designStatus.textContent = 'enter a voice description first';
        return;
      }
      if (!txt) {
        designStatus.textContent = 'enter a test phrase';
        return;
      }
      stop();
      if (designAbort) designAbort.abort();
      designAbort = new AbortController();
      previewBtn.disabled = true;
      designStatus.textContent = 'loading VoiceDesign + synthesizing...';
      const t0 = performance.now();
      try {
        const overrides = {
          url: urlIn.value.trim().replace(/\/+$/, ''),
          mode: 'voicedesign',
          language: designLang.value,
          instructions: desc,
          seed: parseOptionalNum(designSeed.value, true),
          temperature: parseOptionalNum(tempIn.value, false),
          top_k: parseOptionalNum(topKIn.value, true),
          top_p: parseOptionalNum(topPIn.value, false),
          repetition_penalty: parseOptionalNum(repIn.value, false),
        };
        const blob = await fetchWav(txt, overrides, designAbort.signal);
        const dt = ((performance.now() - t0) / 1000).toFixed(2);
        if (lastDesignBlobUrl) URL.revokeObjectURL(lastDesignBlobUrl);
        lastDesignBlob = blob;
        lastDesignBlobUrl = URL.createObjectURL(blob);
        lastDesignText = txt;
        lastDesignDesc = desc;
        designAudio.src = lastDesignBlobUrl;
        designAudio.hidden = false;
        designAudio.volume = clampVol(cfg.volume);
        saveVoiceRow.hidden = false;
        designStatus.textContent = `preview ready (${dt}s · ${(blob.size / 1024).toFixed(0)} KB)`;
        designAudio.play().catch(() => {});
        checkHealth();
      } catch (e) {
        if (e.name !== 'AbortError') designStatus.textContent = 'error: ' + e.message;
      } finally {
        previewBtn.disabled = false;
        designAbort = null;
      }
    });

    saveVoiceBtn.addEventListener('click', async () => {
      const name = voiceNameIn.value.trim();
      if (!name) {
        designStatus.textContent = 'enter a name for this voice';
        return;
      }
      if (!lastDesignBlob) {
        designStatus.textContent = 'generate a preview first';
        return;
      }
      saveVoiceBtn.disabled = true;
      designStatus.textContent = 'saving voice...';
      try {
        const wav_b64 = await blobToBase64(lastDesignBlob);
        const res = await fetch('/api/tts/custom-voices', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: urlIn.value.trim().replace(/\/+$/, ''),
            name,
            wav_b64,
            ref_text: lastDesignText,
            description: lastDesignDesc,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'save failed');
        const savedName = data.name || name;
        voiceNameIn.value = '';
        designStatus.textContent = `saved "${savedName}" — now selectable in speaker dropdown`;
        await checkHealth(savedName);
        cfg = { ...cfg, voice: savedName };
        await saveConfig({ voice: savedName });
      } catch (e) {
        designStatus.textContent = 'error: ' + e.message;
      } finally {
        saveVoiceBtn.disabled = false;
      }
    });

    designCard.append(
      makeField('voice description', designDesc),
      makeField('audition phrase', designText),
      designRow,
      designActions,
      designAudio,
      saveVoiceRow,
    );

    wrap.append(srvCard, tuneCard, padCard, designCard);
    if (window.helmSTT && window.helmSTT.renderCard) {
      wrap.append(window.helmSTT.renderCard());
    }
    voicePanel.appendChild(wrap);

    voiceSel.addEventListener('change', syncVoiceDeleteBtn);
    delVoiceBtn.addEventListener('click', async () => {
      const target = voiceSel.value;
      if (!target) return;
      try {
        const res = await fetch('/api/tts/custom-voices/' + encodeURIComponent(target), { method: 'DELETE' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'delete failed');
        await checkHealth('vivian');
        cfg = { ...cfg, voice: voiceSel.value };
        await saveConfig({ voice: voiceSel.value });
      } catch (e) {
        saveStatus.textContent = e.message;
      }
    });

    async function checkHealth(selectVoiceAfter) {
      statusEl.textContent = 'checking...';
      statusEl.className = 'node-status';
      try {
        const target = urlIn.value.trim();
        const res = await fetch('/api/tts/health?url=' + encodeURIComponent(target));
        const data = await res.json();
        if (data.ok) {
          const voices = Array.isArray(data.voices) ? data.voices : [];
          if (voices.length) populateVoices(voices, selectVoiceAfter);
          const modeStr = data.loaded_mode
            ? (data.loaded_mode === 'unloaded' ? 'unloaded (0 VRAM)' : `loaded: ${data.loaded_mode}`)
            : 'online';
          statusEl.textContent = voices.length ? `${modeStr} · ${voices.length} voices` : modeStr;
          statusEl.className = 'node-status ok';
        } else {
          statusEl.textContent = 'offline: ' + (data.error || 'unreachable');
          statusEl.className = 'node-status error';
        }
      } catch (e) {
        statusEl.textContent = 'error: ' + e.message;
        statusEl.className = 'node-status error';
      }
    }

    unloadBtn.addEventListener('click', async () => {
      unloadBtn.disabled = true;
      try {
        await fetch('/api/tts/unload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: urlIn.value.trim().replace(/\/+$/, '') }),
        });
        await checkHealth();
      } catch (e) {
        statusEl.textContent = 'unload error: ' + e.message;
      } finally {
        unloadBtn.disabled = false;
      }
    });

    testBtn.addEventListener('click', () => checkHealth());
    checkHealth();
  }

  if (window.helmViews && voiceView && voiceToggle) {
    window.helmViews.bind({
      el: voiceView,
      btn: voiceToggle,
      label: 'voice',
      onOpen: renderVoiceView,
    });
  }

  window.helmTTS = {
    speak,
    stop,
    attachSpeakButton,
    isAutoRead: () => !!cfg.auto_read,
    isSpeaking: () => !!activeRun,
    reloadConfig: loadConfig,
  };

  loadConfig();
})();
