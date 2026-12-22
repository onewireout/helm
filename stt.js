(() => {
  const micBtn = document.getElementById('micBtn');
  const inputEl = document.getElementById('input');
  const sendBtn = document.getElementById('send');
  const stopBtn = document.getElementById('stop');

  const STT_LANGS = [
    ['English', 'en'],
    ['Auto', 'auto'],
    ['Chinese', 'zh'],
    ['Japanese', 'ja'],
    ['Korean', 'ko'],
    ['Spanish', 'es'],
    ['French', 'fr'],
    ['German', 'de'],
  ];

  let cfg = {
    url: 'http://127.0.0.1:8881',
    mode: 'handsfree',
    auto_send: true,
    language: 'en',
    silence_ms: 1800,
    threshold: 0.012,
    device_id: '',
    device_label: '',
  };

  let active = false;
  let transcribing = false;
  let stream = null;
  let audioCtx = null;
  let sourceNode = null;
  let procNode = null;
  let liveMeterFill = null;
  let liveMeterVal = null;

  // VAD / recording state
  let speaking = false;
  let speechStartAt = 0;
  let lastLoudAt = 0;
  let preRoll = [];
  let preRollSamples = 0;
  let recorded = [];
  let recordedSamples = 0;

  async function loadConfig() {
    try {
      const full = await (await fetch('/api/settings')).json();
      if (full && full.stt) cfg = { ...cfg, ...full.stt };
    } catch {}
    return cfg;
  }

  async function saveConfig(nextStt) {
    const full = await (await fetch('/api/settings')).json();
    full.stt = { ...cfg, ...nextStt };
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(full),
    });
    const saved = await res.json();
    if (!res.ok) throw new Error(saved.error || 'save failed');
    if (saved && saved.stt) cfg = { ...cfg, ...saved.stt };
    return cfg;
  }

  function showErr(msg) {
    const errEl = document.getElementById('error');
    if (errEl) {
      errEl.textContent = 'stt: ' + msg;
      errEl.hidden = false;
    }
  }

  function setMicUI(state) {
    if (!micBtn) return;
    micBtn.classList.remove('listening', 'hearing', 'busy');
    if (state === 'off') {
      micBtn.textContent = 'mic';
    } else if (state === 'listening') {
      micBtn.textContent = 'mic on';
      micBtn.classList.add('listening');
    } else if (state === 'hearing') {
      micBtn.textContent = 'rec...';
      micBtn.classList.add('hearing');
    } else if (state === 'busy') {
      micBtn.textContent = 'stt...';
      micBtn.classList.add('busy');
    }
  }

  function isOutputBusy() {
    if (stopBtn && !stopBtn.hidden) return true;
    if (window.helmTTS && window.helmTTS.isSpeaking && window.helmTTS.isSpeaking()) return true;
    return false;
  }

  function encodeWav16k(chunks, totalSamples, srcRate) {
    const merged = new Float32Array(totalSamples);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.length;
    }
    const targetRate = 16000;
    let mono = merged;
    if (srcRate !== targetRate) {
      const ratio = srcRate / targetRate;
      const newLen = Math.max(1, Math.floor(merged.length / ratio));
      mono = new Float32Array(newLen);
      for (let i = 0; i < newLen; i++) {
        const idx = i * ratio;
        const i0 = Math.floor(idx);
        const i1 = Math.min(i0 + 1, merged.length - 1);
        const frac = idx - i0;
        mono[i] = merged[i0] + (merged[i1] - merged[i0]) * frac;
      }
    }
    const dataBytes = mono.length * 2;
    const buf = new ArrayBuffer(44 + dataBytes);
    const v = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    v.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, targetRate, true);
    v.setUint32(28, targetRate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    writeStr(36, 'data');
    v.setUint32(40, dataBytes, true);
    let p = 44;
    for (let i = 0; i < mono.length; i++) {
      const s = Math.max(-1, Math.min(1, mono[i]));
      v.setInt16(p, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      p += 2;
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  function resetCaptureBuffers() {
    speaking = false;
    recorded = [];
    recordedSamples = 0;
    preRoll = [];
    preRollSamples = 0;
  }

  async function transcribeAndDispatch(chunks, totalSamples, sampleRate) {
    if (!totalSamples || transcribing) return;
    transcribing = true;
    setMicUI('busy');
    try {
      const wav = encodeWav16k(chunks, totalSamples, sampleRate);
      const qs = new URLSearchParams({
        url: cfg.url || 'http://127.0.0.1:8881',
        language: cfg.language || 'en',
      });
      const res = await fetch('/api/stt/transcribe?' + qs.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: wav,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      const text = String(data.text || '').trim();
      // Filter common Whisper silence hallucinations like [BLANK_AUDIO] or (music)
      const cleaned = text.replace(/^\[.*\]$/g, '').replace(/^\(.*\)$/g, '').trim();
      if (cleaned && inputEl) {
        const prev = inputEl.value.trim();
        inputEl.value = prev ? `${prev} ${cleaned}` : cleaned;
        inputEl.dispatchEvent(new Event('input'));
        window.__helmNextTurnVoice = true;
        if (cfg.auto_send && sendBtn && !sendBtn.disabled) {
          sendBtn.click();
        } else {
          inputEl.focus();
        }
      }
    } catch (e) {
      showErr(e.message);
    } finally {
      transcribing = false;
      if (active) setMicUI('listening');
      else setMicUI('off');
    }
  }

  function teardownAudio() {
    if (procNode) { try { procNode.disconnect(); } catch {} procNode = null; }
    if (sourceNode) { try { sourceNode.disconnect(); } catch {} sourceNode = null; }
    if (audioCtx) { try { audioCtx.close(); } catch {} audioCtx = null; }
    if (stream) {
      for (const t of stream.getTracks()) { try { t.stop(); } catch {} }
      stream = null;
    }
    resetCaptureBuffers();
  }

  async function resolveAudioConstraints() {
    // Raw studio capture: disable all browser headset DSP so condenser mic stays consistent
    const base = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    };
    let targetId = cfg.device_id || '';
    if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
      try {
        const inputs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
        if (targetId && !inputs.some(d => d.deviceId === targetId) && cfg.device_label) {
          const byLabel = inputs.find(d => d.label === cfg.device_label);
          if (byLabel) targetId = byLabel.deviceId;
        } else if (!targetId && cfg.device_label) {
          const byLabel = inputs.find(d => d.label === cfg.device_label);
          if (byLabel) targetId = byLabel.deviceId;
        }
      } catch {}
    }
    if (targetId) base.deviceId = { ideal: targetId };
    return base;
  }

  async function startMic() {
    if (active) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showErr('microphone API unavailable (HTTPS required)');
      return;
    }
    try {
      const audioConstraints = await resolveAudioConstraints();
      stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
    } catch (e) {
      showErr('mic permission denied: ' + e.message);
      return;
    }

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    sourceNode = audioCtx.createMediaStreamSource(stream);
    procNode = audioCtx.createScriptProcessor(4096, 1, 1);

    const sampleRate = audioCtx.sampleRate;
    const maxPreRoll = Math.floor(sampleRate * 0.7);
    const minSpeechMs = 120;
    const maxUtteranceSamples = sampleRate * 60;

    active = true;
    resetCaptureBuffers();
    if (cfg.mode === 'manual') {
      speaking = true;
      speechStartAt = performance.now();
      setMicUI('hearing');
    } else {
      setMicUI('listening');
    }

    procNode.onaudioprocess = (ev) => {
      if (!active) return;
      const data = ev.inputBuffer.getChannelData(0);
      const copy = new Float32Array(data.length);
      copy.set(data);

      let sumSq = 0;
      for (let i = 0; i < copy.length; i++) sumSq += copy[i] * copy[i];
      const rms = Math.sqrt(sumSq / copy.length);

      const startThresh = Number(cfg.threshold) || 0.012;
      const holdThresh = startThresh * 0.55;

      if (liveMeterFill && liveMeterVal) {
        const pct = Math.min(100, Math.round((rms / Math.max(0.05, startThresh * 4)) * 100));
        liveMeterFill.style.width = `${pct}%`;
        liveMeterFill.classList.toggle('hot', rms >= startThresh);
        liveMeterVal.textContent = rms.toFixed(4);
      }

      if (cfg.mode === 'manual') {
        if (recordedSamples < maxUtteranceSamples) {
          recorded.push(copy);
          recordedSamples += copy.length;
        }
        return;
      }

      // Hands-free VAD: pause listening while LLM is generating, TTS is playing, or STT is transcribing
      if (transcribing || isOutputBusy()) {
        if (speaking) {
          resetCaptureBuffers();
          setMicUI('listening');
        }
        return;
      }

      const now = performance.now();

      if (!speaking) {
        if (micBtn) micBtn.title = `Mic ON (level ${rms.toFixed(4)} / thresh ${startThresh.toFixed(4)}) — click to turn off`;
        preRoll.push(copy);
        preRollSamples += copy.length;
        while (preRollSamples > maxPreRoll && preRoll.length > 1) {
          preRollSamples -= preRoll.shift().length;
        }
        if (rms >= startThresh) {
          speaking = true;
          speechStartAt = now;
          lastLoudAt = now;
          recorded = preRoll.slice();
          recordedSamples = preRollSamples;
          preRoll = [];
          preRollSamples = 0;
          setMicUI('hearing');
        }
      } else {
        recorded.push(copy);
        recordedSamples += copy.length;
        if (rms >= holdThresh) {
          lastLoudAt = now;
        }
        const silenceMs = Number(cfg.silence_ms) || 1800;
        const doneBySilence = (now - lastLoudAt) >= silenceMs;
        const doneByMax = recordedSamples >= maxUtteranceSamples;
        if (doneBySilence || doneByMax) {
          const speechDur = (lastLoudAt - speechStartAt) + 100;
          const outChunks = recorded;
          const outSamples = recordedSamples;
          resetCaptureBuffers();
          if (speechDur >= minSpeechMs) {
            transcribeAndDispatch(outChunks, outSamples, sampleRate);
          } else {
            setMicUI('listening');
          }
        }
      }
    };

    sourceNode.connect(procNode);
    procNode.connect(audioCtx.destination);
  }

  function stopMic() {
    if (!active) return;
    const wasManual = cfg.mode === 'manual';
    const outChunks = recorded;
    const outSamples = recordedSamples;
    const rate = audioCtx ? audioCtx.sampleRate : 16000;
    active = false;
    teardownAudio();
    if (wasManual && outSamples > 0) {
      transcribeAndDispatch(outChunks, outSamples, rate);
    } else {
      setMicUI('off');
    }
  }

  if (micBtn) {
    micBtn.addEventListener('click', () => {
      if (active) stopMic();
      else startMic();
    });
  }

  function renderCard() {
    const card = document.createElement('section');
    card.className = 'tts-card';
    card.innerHTML = '<h3>STT // VOICE INPUT (WHISPER ON GRID)</h3>';

    const srvRow = document.createElement('div');
    srvRow.className = 'node-row';
    const urlIn = document.createElement('input');
    urlIn.type = 'text';
    urlIn.className = 'wide-input';
    urlIn.value = cfg.url || '';
    urlIn.placeholder = 'http://127.0.0.1:8881';
    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.textContent = 'test';
    const unloadBtn = document.createElement('button');
    unloadBtn.type = 'button';
    unloadBtn.textContent = 'unload';
    const statusEl = document.createElement('span');
    statusEl.className = 'node-status';
    statusEl.textContent = 'checking...';
    srvRow.append(urlIn, testBtn, unloadBtn, statusEl);

    const makeField = (labelText, control) => {
      const f = document.createElement('label');
      f.className = 'sfield';
      const span = document.createElement('span');
      span.textContent = labelText;
      f.append(span, control);
      return f;
    };

    const grid = document.createElement('div');
    grid.className = 'tts-grid';
    const modeSel = document.createElement('select');
    modeSel.add(new Option('hands-free (auto-detect speech)', 'handsfree'));
    modeSel.add(new Option('click-to-talk (manual stop)', 'manual'));
    modeSel.value = cfg.mode || 'handsfree';

    const langSel = document.createElement('select');
    for (const [label, val] of STT_LANGS) langSel.add(new Option(label, val));
    langSel.value = cfg.language || 'en';
    grid.append(makeField('mic mode', modeSel), makeField('language', langSel));

    // Input device selector (lock to a specific microphone)
    const devRow = document.createElement('div');
    devRow.className = 'tts-voice-row';
    const devSel = document.createElement('select');
    const devRefresh = document.createElement('button');
    devRefresh.type = 'button';
    devRefresh.textContent = 'refresh';
    devRefresh.title = 'List available microphones (grants mic permission if needed)';
    devRow.append(devSel, devRefresh);
    const devField = makeField('input mic', devRow);
    devField.classList.add('tts-full');

    const populateDevices = async (requestPerm = false) => {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        devSel.innerHTML = '';
        devSel.add(new Option('system default', ''));
        return;
      }
      if (requestPerm && navigator.mediaDevices.getUserMedia) {
        try {
          const tmp = await navigator.mediaDevices.getUserMedia({ audio: true });
          for (const t of tmp.getTracks()) t.stop();
        } catch {}
      }
      const inputs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
      devSel.innerHTML = '';
      devSel.add(new Option('system default', ''));
      let matchedId = '';
      for (let i = 0; i < inputs.length; i++) {
        const d = inputs[i];
        if (!d.deviceId || d.deviceId === 'default') continue;
        const label = d.label || `microphone ${i + 1} (click refresh to show names)`;
        const opt = new Option(label, d.deviceId);
        opt.dataset.label = d.label || '';
        devSel.add(opt);
        if (d.deviceId === cfg.device_id || (cfg.device_label && d.label === cfg.device_label)) {
          matchedId = d.deviceId;
        }
      }
      if (!matchedId && cfg.device_id) {
        const opt = new Option(cfg.device_label || cfg.device_id, cfg.device_id);
        opt.dataset.label = cfg.device_label || '';
        devSel.add(opt);
        matchedId = cfg.device_id;
      }
      devSel.value = matchedId;
    };
    devRefresh.addEventListener('click', () => populateDevices(true));
    populateDevices(false);

    const grid2 = document.createElement('div');
    grid2.className = 'tts-grid';
    const silIn = document.createElement('input');
    silIn.type = 'number';
    silIn.min = '400';
    silIn.max = '6000';
    silIn.step = '100';
    silIn.value = String(cfg.silence_ms || 1800);

    const threshIn = document.createElement('input');
    threshIn.type = 'number';
    threshIn.min = '0.001';
    threshIn.max = '0.2';
    threshIn.step = '0.001';
    threshIn.value = String(cfg.threshold || 0.012);
    grid2.append(makeField('silence pause (ms)', silIn), makeField('mic threshold', threshIn));

    // Live raw RMS meter so you can dial in your exact condenser threshold once
    const meterRow = document.createElement('div');
    meterRow.className = 'stt-meter-row';
    const meterLbl = document.createElement('span');
    meterLbl.className = 'tts-vol-label';
    meterLbl.textContent = 'mic lvl';
    const meterTrack = document.createElement('div');
    meterTrack.className = 'stt-meter-track';
    const meterFill = document.createElement('div');
    meterFill.className = 'stt-meter-fill';
    meterTrack.appendChild(meterFill);
    const meterVal = document.createElement('span');
    meterVal.className = 'stt-meter-val';
    meterVal.textContent = active ? '0.0000' : 'mic off';
    meterRow.append(meterLbl, meterTrack, meterVal);
    liveMeterFill = meterFill;
    liveMeterVal = meterVal;

    const autoLbl = document.createElement('label');
    autoLbl.className = 'tts-check';
    const autoCb = document.createElement('input');
    autoCb.type = 'checkbox';
    autoCb.checked = !!cfg.auto_send;
    autoLbl.append(autoCb, document.createTextNode(' auto-send transcribed speech to model'));

    const actions = document.createElement('div');
    actions.className = 'tts-actions';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.textContent = 'save stt';
    const saveStatus = document.createElement('span');
    saveStatus.className = 'mem-status';
    actions.append(saveBtn, saveStatus);

    const readForm = () => {
      const selOpt = devSel.selectedOptions && devSel.selectedOptions[0];
      return {
        url: urlIn.value.trim().replace(/\/+$/, ''),
        mode: modeSel.value,
        language: langSel.value,
        silence_ms: parseInt(silIn.value, 10) || 1200,
        threshold: parseFloat(threshIn.value) || 0.025,
        auto_send: autoCb.checked,
        device_id: devSel.value || '',
        device_label: (selOpt && selOpt.dataset.label) || '',
      };
    };

    const syncLive = () => { cfg = { ...cfg, ...readForm() }; };
    for (const el of [urlIn, modeSel, langSel, devSel, silIn, threshIn, autoCb]) {
      el.addEventListener('change', syncLive);
      el.addEventListener('input', syncLive);
    }

    saveBtn.addEventListener('click', async () => {
      saveStatus.textContent = 'saving...';
      try {
        await saveConfig(readForm());
        saveStatus.textContent = 'saved';
      } catch (e) {
        saveStatus.textContent = e.message;
      }
    });

    async function checkHealth() {
      statusEl.textContent = 'checking...';
      statusEl.className = 'node-status';
      try {
        const res = await fetch('/api/stt/health?url=' + encodeURIComponent(urlIn.value.trim()));
        const data = await res.json();
        if (data.ok) {
          statusEl.textContent = data.loaded ? 'loaded (whisper)' : 'unloaded (0 VRAM)';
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
        await fetch('/api/stt/unload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: urlIn.value.trim().replace(/\/+$/, '') }),
        });
        await checkHealth();
      } finally {
        unloadBtn.disabled = false;
      }
    });

    testBtn.addEventListener('click', checkHealth);
    checkHealth();

    card.append(srvRow, devField, grid, grid2, meterRow, autoLbl, actions);
    return card;
  }

  window.helmSTT = {
    startMic,
    stopMic,
    renderCard,
    isActive: () => active,
    reloadConfig: loadConfig,
  };

  loadConfig();
})();
