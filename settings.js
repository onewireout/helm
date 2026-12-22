(() => {
  const settingsView = document.getElementById('settingsView');
  const settingsPanel = document.getElementById('settingsPanel');
  const settingsToggle = document.getElementById('settingsToggle');
  const modelSel = document.getElementById('model');
  const chatLog = document.getElementById('log');
  const chatFooter = document.querySelector('footer');

  const GROUPS = [
    {
      tab: 'samplers',
      title: 'core samplers',
      fields: [
        { key: 'temperature', label: 'temperature', type: 'number', step: '0.05', min: '0' },
        { key: 'top_p', label: 'top_p', type: 'number', step: '0.05', min: '0', max: '1' },
        { key: 'min_p', label: 'min_p', type: 'number', step: '0.05', min: '0', max: '1' },
        { key: 'top_k', label: 'top_k', type: 'int', step: '1', min: '0' },
        { key: 'typical_p', label: 'typical_p', type: 'number', step: '0.05', min: '0', max: '1' },
        { key: 'tfs_z', label: 'tfs_z', type: 'number', step: '0.05', min: '0' },
      ],
    },
    {
      tab: 'samplers',
      title: 'penalties',
      fields: [
        { key: 'repeat_penalty', label: 'repeat_penalty', type: 'number', step: '0.05', min: '0' },
        { key: 'repeat_last_n', label: 'repeat_last_n', type: 'int', step: '1', min: '-1' },
        { key: 'presence_penalty', label: 'presence_penalty', type: 'number', step: '0.05', min: '-2', max: '2' },
        { key: 'frequency_penalty', label: 'frequency_penalty', type: 'number', step: '0.05', min: '-2', max: '2' },
        { key: 'penalize_nl', label: 'penalize_nl', type: 'bool' },
      ],
    },
    {
      tab: 'advanced',
      title: 'dynatemp & mirostat',
      fields: [
        { key: 'dynatemp_range', label: 'dynatemp_range', type: 'number', step: '0.05', min: '0' },
        { key: 'dynatemp_exponent', label: 'dynatemp_exponent', type: 'number', step: '0.05', min: '0' },
        { key: 'mirostat', label: 'mirostat', type: 'select', options: [['', 'default'], ['0', '0 (off)'], ['1', '1 (v1)'], ['2', '2 (v2)']], int: true },
        { key: 'mirostat_tau', label: 'mirostat_tau', type: 'number', step: '0.1', min: '0' },
        { key: 'mirostat_eta', label: 'mirostat_eta', type: 'number', step: '0.01', min: '0' },
      ],
    },
    {
      tab: 'advanced',
      title: 'dry, xtc & top-n-sigma',
      fields: [
        { key: 'dry_multiplier', label: 'dry_multiplier', type: 'number', step: '0.1', min: '0' },
        { key: 'dry_base', label: 'dry_base', type: 'number', step: '0.05', min: '1' },
        { key: 'dry_allowed_length', label: 'dry_allowed_length', type: 'int', step: '1', min: '0' },
        { key: 'dry_penalty_last_n', label: 'dry_penalty_last_n', type: 'int', step: '1', min: '-1' },
        { key: 'dry_sequence_breakers', label: 'dry_sequence_breakers (csv)', type: 'csv' },
        { key: 'xtc_probability', label: 'xtc_probability', type: 'number', step: '0.05', min: '0', max: '1' },
        { key: 'xtc_threshold', label: 'xtc_threshold', type: 'number', step: '0.05', min: '0', max: '0.5' },
        { key: 'top_n_sigma', label: 'top_n_sigma', type: 'number', step: '0.1', min: '-1' },
      ],
    },
    {
      tab: 'advanced',
      title: 'generation & telemetry',
      fields: [
        { key: 'max_tokens', label: 'max_tokens', type: 'int', step: '1', min: '1' },
        { key: 'seed', label: 'seed (-1 = random)', type: 'int', step: '1', min: '-1' },
        { key: 'n_probs', label: 'n_probs (top logprobs)', type: 'int', step: '1', min: '0', max: '20' },
        { key: 'ignore_eos', label: 'ignore_eos', type: 'bool' },
        { key: 'cache_prompt', label: 'cache_prompt', type: 'bool' },
        { key: 'stop', label: 'stop sequences (csv)', type: 'csv' },
        { key: 'samplers', label: 'samplers order (csv)', type: 'csv' },
      ],
    },
  ];

  const TEXT_FIELDS = [
    { key: 'grammar', label: 'GBNF grammar', placeholder: 'optional GBNF grammar...' },
    { key: 'json_schema', label: 'json_schema (JSON object)', placeholder: '{"type": "object", "properties": {...}}' },
    { key: 'extra_params', label: 'extra_params (raw JSON merged into payload)', placeholder: '{"reasoning_format": "deepseek", "custom_flag": true}' },
  ];

  let current = { engine_url: 'http://127.0.0.1:9931', workspace: '', default: { system_prompt: '', tools: null, sampling: {} }, models: {} };
  let tuningPresets = {};
  let availableTools = [];
  let activeTarget = '';
  let activeTab = 'samplers';

  let targetSel = null;
  let presetSel = null;
  let promptEl = null;
  let engineEl = null;
  let workspaceEl = null;
  let statusEl = null;
  let nodeInfoEl = null;
  const inputs = {};
  const toolChecks = {};
  let inheritToolsCheck = null;

  function setStatus(msg, kind) {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.className = kind || '';
  }

  function getProfile(target) {
    if (!target) return current.default || { system_prompt: '', tools: null, sampling: {} };
    return (current.models && current.models[target]) || { system_prompt: '', tools: null, sampling: {} };
  }

  function setProfile(target, prof) {
    if (!target) {
      current.default = prof;
    } else {
      if (!current.models) current.models = {};
      current.models[target] = prof;
    }
  }

  function readFieldValue(f, el) {
    const raw = el.value.trim();
    if (raw === '') return null;
    if (f.type === 'int' || f.int) {
      const n = parseInt(raw, 10);
      return Number.isFinite(n) ? n : null;
    }
    if (f.type === 'number') {
      const n = parseFloat(raw);
      return Number.isFinite(n) ? n : null;
    }
    if (f.type === 'bool') {
      return raw === 'true';
    }
    if (f.type === 'csv') {
      return raw.split(',').map(s => s.trim()).filter(Boolean);
    }
    return raw;
  }

  function writeFieldValue(f, el, val) {
    if (val === null || val === undefined) {
      el.value = '';
      return;
    }
    if (f.type === 'csv' && Array.isArray(val)) {
      el.value = val.join(', ');
    } else if (f.type === 'bool') {
      el.value = val ? 'true' : 'false';
    } else {
      el.value = String(val);
    }
  }

  function readForm() {
    if (engineEl) current.engine_url = engineEl.value.trim();
    if (workspaceEl) current.workspace = workspaceEl.value.trim();

    const sampling = {};
    for (const g of GROUPS) {
      for (const f of g.fields) {
        sampling[f.key] = readFieldValue(f, inputs[f.key]);
      }
    }
    for (const tf of TEXT_FIELDS) {
      const raw = inputs[tf.key] ? inputs[tf.key].value.trim() : '';
      if (!raw) {
        sampling[tf.key] = null;
      } else if (tf.key === 'json_schema' || tf.key === 'extra_params') {
        try {
          sampling[tf.key] = JSON.parse(raw);
        } catch {
          sampling[tf.key] = raw;
        }
      } else {
        sampling[tf.key] = raw;
      }
    }

    let toolsVal = null;
    if (!activeTarget || (inheritToolsCheck && !inheritToolsCheck.checked)) {
      toolsVal = Object.entries(toolChecks)
        .filter(([, cb]) => cb.checked)
        .map(([name]) => name);
    }

    return {
      system_prompt: promptEl ? promptEl.value : '',
      tools: toolsVal,
      sampling,
    };
  }

  function applyToForm(prof) {
    if (engineEl) engineEl.value = current.engine_url || '';
    if (workspaceEl) workspaceEl.value = current.workspace || '';
    if (promptEl) promptEl.value = prof.system_prompt || '';

    const sampling = prof.sampling || {};
    for (const g of GROUPS) {
      for (const f of g.fields) {
        if (inputs[f.key]) writeFieldValue(f, inputs[f.key], sampling[f.key]);
      }
    }
    for (const tf of TEXT_FIELDS) {
      const v = sampling[tf.key];
      if (!inputs[tf.key]) continue;
      if (v === null || v === undefined) inputs[tf.key].value = '';
      else if (typeof v === 'object') inputs[tf.key].value = JSON.stringify(v, null, 2);
      else inputs[tf.key].value = String(v);
    }

    const inherit = Boolean(activeTarget && (prof.tools === null || prof.tools === undefined));
    if (inheritToolsCheck) {
      inheritToolsCheck.parentElement.hidden = !activeTarget;
      inheritToolsCheck.checked = inherit;
    }
    const effectiveTools = inherit
      ? (current.default && current.default.tools)
      : prof.tools;
    const enabledSet = Array.isArray(effectiveTools)
      ? new Set(effectiveTools)
      : new Set(availableTools.map(t => t.name));

    for (const [name, cb] of Object.entries(toolChecks)) {
      cb.checked = enabledSet.has(name);
      cb.disabled = inherit;
    }
  }

  function populateTargets(preferred) {
    if (!targetSel) return;
    const ids = new Set([...modelSel.options].map(o => o.value).filter(Boolean));
    for (const k of Object.keys(current.models || {})) ids.add(k);

    targetSel.innerHTML = '';
    targetSel.add(new Option('(default — all models)', ''));
    for (const id of ids) targetSel.add(new Option(id, id));

    const choice = preferred !== undefined ? preferred : activeTarget;
    targetSel.value = ids.has(choice) ? choice : '';
    activeTarget = targetSel.value;
  }

  function populatePresetDropdown() {
    if (!presetSel) return;
    const prev = presetSel.value;
    presetSel.innerHTML = '';
    presetSel.add(new Option('(tuning preset...)', ''));
    for (const name of Object.keys(tuningPresets).sort()) {
      presetSel.add(new Option(name, name));
    }
    if (prev && tuningPresets[prev]) presetSel.value = prev;
  }

  function makeFieldInput(f) {
    if (f.type === 'bool') {
      const sel = document.createElement('select');
      sel.add(new Option('default', ''));
      sel.add(new Option('true', 'true'));
      sel.add(new Option('false', 'false'));
      return sel;
    }
    if (f.type === 'select') {
      const sel = document.createElement('select');
      for (const [val, text] of f.options) sel.add(new Option(text, val));
      return sel;
    }
    const inp = document.createElement('input');
    if (f.type === 'int' || f.type === 'number') {
      inp.type = 'number';
      inp.step = f.step;
      if (f.min !== undefined) inp.min = f.min;
      if (f.max !== undefined) inp.max = f.max;
    } else {
      inp.type = 'text';
    }
    inp.placeholder = 'default';
    return inp;
  }

  function render() {
    settingsPanel.innerHTML = '';

    // Top bar: Target + Named Tuning Presets
    const tCard = document.createElement('div');
    tCard.className = 'scard starget';

    const tLabel = document.createElement('label');
    tLabel.textContent = 'target ';
    targetSel = document.createElement('select');
    targetSel.addEventListener('change', () => {
      setProfile(activeTarget, readForm());
      activeTarget = targetSel.value;
      applyToForm(getProfile(activeTarget));
      setStatus('', '');
    });
    tLabel.appendChild(targetSel);

    const pWrap = document.createElement('div');
    pWrap.className = 'preset-bar';
    presetSel = document.createElement('select');
    const applyPBtn = document.createElement('button');
    applyPBtn.textContent = 'apply preset';
    applyPBtn.addEventListener('click', () => {
      const name = presetSel.value;
      if (!name || !tuningPresets[name]) return;
      applyToForm(JSON.parse(JSON.stringify(tuningPresets[name])));
      setStatus(`applied "${name}" (unsaved)`, '');
    });
    const savePBtn = document.createElement('button');
    savePBtn.textContent = 'save as preset';
    savePBtn.addEventListener('click', async () => {
      const name = window.prompt('Tuning preset name:', presetSel.value || '');
      if (!name || !name.trim()) return;
      const prof = readForm();
      tuningPresets[name.trim()] = prof;
      try {
        const res = await fetch('/api/tuning-presets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(tuningPresets),
        });
        tuningPresets = await res.json();
        populatePresetDropdown();
        presetSel.value = name.trim();
        setStatus(`saved preset "${name.trim()}"`, 'ok');
      } catch (e) {
        setStatus('preset save failed: ' + e.message, 'error');
      }
    });
    const delPBtn = document.createElement('button');
    delPBtn.textContent = 'del preset';
    delPBtn.addEventListener('click', async () => {
      const name = presetSel.value;
      if (!name || !tuningPresets[name]) return;
      delete tuningPresets[name];
      const res = await fetch('/api/tuning-presets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(tuningPresets),
      });
      tuningPresets = await res.json();
      populatePresetDropdown();
      setStatus(`deleted preset "${name}"`, '');
    });
    pWrap.append(presetSel, applyPBtn, savePBtn, delPBtn);
    tCard.append(tLabel, pWrap);

    // Sub-tabs
    const tabBar = document.createElement('div');
    tabBar.className = 'stabs';
    const tabNames = [
      ['samplers', 'prompt & samplers'],
      ['advanced', 'advanced llama.cpp'],
      ['tools', 'tools & workspace'],
      ['node', 'node / server'],
    ];
    const tabPages = {};
    for (const [id, label] of tabNames) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.className = 'stab' + (activeTab === id ? ' active' : '');
      btn.addEventListener('click', () => {
        activeTab = id;
        for (const [pid, page] of Object.entries(tabPages)) page.hidden = pid !== id;
        for (const b of tabBar.children) b.classList.toggle('active', b === btn);
      });
      tabBar.appendChild(btn);

      const page = document.createElement('div');
      page.className = 'stab-page';
      page.hidden = activeTab !== id;
      tabPages[id] = page;
    }

    // Tab 1: Prompt & Samplers
    const pCard = document.createElement('div');
    pCard.className = 'scard';
    const pTitle = document.createElement('h3');
    pTitle.textContent = 'system prompt';
    promptEl = document.createElement('textarea');
    promptEl.placeholder = 'optional system instructions (blank = inherit default)...';
    pCard.append(pTitle, promptEl);
    tabPages.samplers.appendChild(pCard);

    for (const g of GROUPS) {
      const card = document.createElement('div');
      card.className = 'scard';
      const title = document.createElement('h3');
      title.textContent = g.title;
      const grid = document.createElement('div');
      grid.className = 'sgrid';
      for (const f of g.fields) {
        const label = document.createElement('label');
        label.className = 'sfield';
        label.textContent = f.label;
        const inp = makeFieldInput(f);
        inputs[f.key] = inp;
        label.appendChild(inp);
        grid.appendChild(label);
      }
      card.append(title, grid);
      tabPages[g.tab].appendChild(card);
    }

    // Tab 2 extras: Grammar / JSON Schema / Extra Params
    const extCard = document.createElement('div');
    extCard.className = 'scard';
    const extTitle = document.createElement('h3');
    extTitle.textContent = 'grammar, schema & extra JSON';
    extCard.appendChild(extTitle);
    for (const tf of TEXT_FIELDS) {
      const wrap = document.createElement('div');
      wrap.className = 'tfield';
      const lbl = document.createElement('div');
      lbl.className = 'tlabel';
      lbl.textContent = tf.label;
      const ta = document.createElement('textarea');
      ta.className = 'code-ta';
      ta.placeholder = tf.placeholder;
      inputs[tf.key] = ta;
      wrap.append(lbl, ta);
      extCard.appendChild(wrap);
    }
    tabPages.advanced.appendChild(extCard);

    // Tab 3: Tools & Workspace
    const wsCard = document.createElement('div');
    wsCard.className = 'scard';
    const wsTitle = document.createElement('h3');
    wsTitle.textContent = 'workspace root (global)';
    workspaceEl = document.createElement('input');
    workspaceEl.type = 'text';
    workspaceEl.className = 'wide-input';
    workspaceEl.placeholder = '/path/to/your/workspace';
    wsCard.append(wsTitle, workspaceEl);

    const toolsCard = document.createElement('div');
    toolsCard.className = 'scard';
    const toolsHead = document.createElement('div');
    toolsHead.className = 'tools-head';
    const toolsTitle = document.createElement('h3');
    toolsTitle.textContent = 'enabled tools for this profile';

    const inheritLbl = document.createElement('label');
    inheritLbl.className = 'inline-check';
    inheritToolsCheck = document.createElement('input');
    inheritToolsCheck.type = 'checkbox';
    inheritToolsCheck.addEventListener('change', () => {
      for (const cb of Object.values(toolChecks)) cb.disabled = inheritToolsCheck.checked;
    });
    inheritLbl.append(inheritToolsCheck, ' inherit default');

    const quickBtns = document.createElement('div');
    quickBtns.className = 'quick-btns';
    const setGroup = (mode) => {
      if (inheritToolsCheck && !inheritToolsCheck.parentElement.hidden) {
        inheritToolsCheck.checked = false;
      }
      for (const t of availableTools) {
        const cb = toolChecks[t.name];
        if (!cb) continue;
        cb.disabled = false;
        cb.checked = mode === 'all' ? true : mode === 'ro' ? !t.destructive : false;
      }
    };
    for (const [lbl, mode] of [['all', 'all'], ['read-only', 'ro'], ['none', 'none']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = lbl;
      b.addEventListener('click', () => setGroup(mode));
      quickBtns.appendChild(b);
    }
    toolsHead.append(toolsTitle, inheritLbl, quickBtns);

    const toolEditorCard = document.createElement('div');
    toolEditorCard.className = 'scard';
    toolEditorCard.hidden = true;
    const teHead = document.createElement('div');
    teHead.className = 'tools-head';
    const teTitle = document.createElement('h3');
    const teClose = document.createElement('button');
    teClose.type = 'button';
    teClose.textContent = 'close';
    teClose.style.marginLeft = 'auto';
    teClose.addEventListener('click', () => { toolEditorCard.hidden = true; });
    teHead.append(teTitle, teClose);

    const teDestrLbl = document.createElement('label');
    teDestrLbl.className = 'inline-check';
    teDestrLbl.style.marginBottom = '10px';
    const teDestr = document.createElement('input');
    teDestr.type = 'checkbox';
    teDestrLbl.append(teDestr, ' requires user approval (destructive / command)');

    const teDescLbl = document.createElement('div');
    teDescLbl.className = 'tlabel';
    teDescLbl.textContent = 'tool description (sent to model)';
    const teDesc = document.createElement('textarea');
    teDesc.className = 'code-ta';

    const teParamsLbl = document.createElement('div');
    teParamsLbl.className = 'tlabel';
    teParamsLbl.style.marginTop = '10px';
    teParamsLbl.textContent = 'parameters JSON schema';
    const teParams = document.createElement('textarea');
    teParams.className = 'code-ta';
    teParams.style.minHeight = '160px';

    const teActions = document.createElement('div');
    teActions.className = 'sactions';
    const teSave = document.createElement('button');
    teSave.type = 'button';
    teSave.textContent = 'save tool';
    const teReset = document.createElement('button');
    teReset.type = 'button';
    teReset.textContent = 'reset default';
    const teStatus = document.createElement('span');
    teStatus.className = 'node-status';
    teActions.append(teSave, teReset, teStatus);
    toolEditorCard.append(teHead, teDestrLbl, teDescLbl, teDesc, teParamsLbl, teParams, teActions);

    let editingTool = null;
    const openToolEditor = (t) => {
      editingTool = t;
      teTitle.textContent = `edit tool: ${t.name}` + (t.overridden ? ' (edited)' : '');
      teDestr.checked = Boolean(t.destructive);
      teDesc.value = t.summary || '';
      teParams.value = JSON.stringify(t.parameters || {}, null, 2);
      teStatus.textContent = '';
      teStatus.className = 'node-status';
      toolEditorCard.hidden = false;
      toolEditorCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    };

    const toolsGrid = document.createElement('div');
    toolsGrid.className = 'tools-grid';
    const toolBadges = {};
    for (const t of availableTools) {
      const item = document.createElement('div');
      item.className = 'tool-item';
      item.title = t.summary;
      const lbl = document.createElement('label');
      lbl.className = 'tool-check';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      toolChecks[t.name] = cb;
      const nameSpan = document.createElement('span');
      nameSpan.textContent = t.name;
      lbl.append(cb, nameSpan);

      const badge = document.createElement('span');
      badge.className = 'tbadge ' + (t.destructive ? 'gated' : 'auto');
      badge.textContent = t.destructive ? 'approval' : 'auto';
      toolBadges[t.name] = badge;

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'tool-edit-btn';
      editBtn.textContent = 'edit';
      editBtn.addEventListener('click', () => openToolEditor(t));

      item.append(lbl, badge, editBtn);
      toolsGrid.appendChild(item);
    }

    teSave.addEventListener('click', async () => {
      if (!editingTool) return;
      let parsedParams;
      try {
        parsedParams = JSON.parse(teParams.value);
        if (!parsedParams || typeof parsedParams !== 'object' || Array.isArray(parsedParams)) {
          throw new Error('parameters must be a JSON object');
        }
      } catch (e) {
        teStatus.textContent = e.message;
        teStatus.className = 'node-status error';
        return;
      }
      teStatus.textContent = 'saving...';
      try {
        const res = await fetch('/api/tools/' + encodeURIComponent(editingTool.name), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            summary: teDesc.value,
            destructive: teDestr.checked,
            parameters: parsedParams,
          }),
        });
        const updated = await res.json();
        if (!res.ok) throw new Error(updated.error || 'HTTP ' + res.status);
        Object.assign(editingTool, updated);
        const b = toolBadges[updated.name];
        if (b) {
          b.className = 'tbadge ' + (updated.destructive ? 'gated' : 'auto');
          b.textContent = updated.destructive ? 'approval' : 'auto';
        }
        teTitle.textContent = `edit tool: ${updated.name} (edited)`;
        teStatus.textContent = 'saved';
        teStatus.className = 'node-status ok';
      } catch (e) {
        teStatus.textContent = e.message;
        teStatus.className = 'node-status error';
      }
    });

    teReset.addEventListener('click', async () => {
      if (!editingTool) return;
      const res = await fetch('/api/tools/' + encodeURIComponent(editingTool.name), { method: 'DELETE' });
      const updated = await res.json();
      if (!res.ok) return;
      Object.assign(editingTool, updated);
      const b = toolBadges[updated.name];
      if (b) {
        b.className = 'tbadge ' + (updated.destructive ? 'gated' : 'auto');
        b.textContent = updated.destructive ? 'approval' : 'auto';
      }
      openToolEditor(editingTool);
      teStatus.textContent = 'reset to default';
      teStatus.className = 'node-status ok';
    });

    toolsCard.append(toolsHead, toolsGrid);
    tabPages.tools.append(wsCard, toolsCard, toolEditorCard);

    // Tab 4: Node / Server
    const nodeCard = document.createElement('div');
    nodeCard.className = 'scard';
    const nodeTitle = document.createElement('h3');
    nodeTitle.textContent = 'inference node (global)';
    const nodeRow = document.createElement('div');
    nodeRow.className = 'node-row';
    engineEl = document.createElement('input');
    engineEl.type = 'text';
    engineEl.className = 'wide-input';
    engineEl.placeholder = 'http://127.0.0.1:9931';
    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.textContent = 'test connection';
    const testOut = document.createElement('span');
    testOut.className = 'node-status';
    testBtn.addEventListener('click', async () => {
      testOut.textContent = 'testing...';
      try {
        const res = await fetch('/api/test-engine?url=' + encodeURIComponent(engineEl.value.trim()));
        const d = await res.json();
        testOut.textContent = d.ok ? `ok (${d.models} models)` : `failed: ${d.error}`;
        testOut.className = 'node-status ' + (d.ok ? 'ok' : 'error');
      } catch (e) {
        testOut.textContent = 'failed: ' + e.message;
        testOut.className = 'node-status error';
      }
    });
    nodeRow.append(engineEl, testBtn, testOut);
    nodeCard.append(nodeTitle, nodeRow);

    const infoCard = document.createElement('div');
    infoCard.className = 'scard';
    const infoHead = document.createElement('div');
    infoHead.className = 'tools-head';
    const infoTitle = document.createElement('h3');
    infoTitle.textContent = 'live server telemetry (/props & /slots)';
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.textContent = 'refresh';
    nodeInfoEl = document.createElement('pre');
    nodeInfoEl.className = 'node-pre';
    nodeInfoEl.textContent = 'click refresh to inspect /props and /slots';
    refreshBtn.addEventListener('click', async () => {
      nodeInfoEl.textContent = 'loading...';
      const [pr, sl] = await Promise.all([
        fetch('/api/props').then(r => r.json()).catch(e => ({ error: e.message })),
        fetch('/api/slots').then(r => r.json()).catch(e => ({ error: e.message })),
      ]);
      nodeInfoEl.textContent = JSON.stringify({ props: pr, slots: sl }, null, 2);
    });
    infoHead.append(infoTitle, refreshBtn);
    infoCard.append(infoHead, nodeInfoEl);
    tabPages.node.append(nodeCard, infoCard);

    // Footer actions
    const actions = document.createElement('div');
    actions.className = 'sactions';
    const saveBtn = document.createElement('button');
    saveBtn.textContent = 'save';
    saveBtn.addEventListener('click', saveSettings);
    const clearBtn = document.createElement('button');
    clearBtn.textContent = 'clear profile';
    clearBtn.addEventListener('click', () => {
      applyToForm({ system_prompt: '', tools: null, sampling: {} });
      setStatus('unsaved (cleared)', '');
    });
    statusEl = document.createElement('span');
    statusEl.id = 'settingsStatus';
    actions.append(saveBtn, clearBtn, statusEl);

    settingsPanel.append(tCard, tabBar, ...Object.values(tabPages), actions);
    populateTargets(modelSel.value || '');
    populatePresetDropdown();
    applyToForm(getProfile(activeTarget));
  }

  async function loadAll() {
    try {
      const [sRes, tRes, pRes] = await Promise.all([
        fetch('/api/settings'),
        fetch('/api/tools'),
        fetch('/api/tuning-presets'),
      ]);
      if (sRes.ok) current = await sRes.json();
      if (tRes.ok) availableTools = await tRes.json();
      if (pRes.ok) tuningPresets = await pRes.json();
      if (promptEl) {
        populateTargets();
        populatePresetDropdown();
        applyToForm(getProfile(activeTarget));
      }
    } catch (e) {
      setStatus('load failed: ' + e.message, 'error');
    }
  }

  async function saveSettings() {
    setProfile(activeTarget, readForm());
    setStatus('saving...', '');
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(current),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
      current = data;
      populateTargets();
      applyToForm(getProfile(activeTarget));
      setStatus('saved', 'ok');
      if (typeof loadModels === 'function') loadModels();
      if (typeof window.refreshNodeDropdown === 'function') window.refreshNodeDropdown();
    } catch (e) {
      setStatus('save failed: ' + e.message, 'error');
    }
  }

  window.helmViews.bind({
    el: settingsView,
    btn: settingsToggle,
    label: 'settings',
    async onOpen() {
      if (!availableTools.length) await loadAll();
      if (!promptEl) {
        render();
      } else {
        populateTargets(modelSel.value || '');
        populatePresetDropdown();
        applyToForm(getProfile(activeTarget));
        setStatus('', '');
      }
    },
  });

  window.reloadChatSettings = loadAll;

  window.getChatSettings = (modelId) => {
    if (promptEl) setProfile(activeTarget, readForm());
    const base = current.default || { system_prompt: '', tools: null, sampling: {} };
    const over = (modelId && current.models && current.models[modelId]) || {};
    const sampling = {};

    for (const [k, v] of Object.entries(base.sampling || {})) {
      if (v !== null && v !== undefined) sampling[k] = v;
    }
    for (const [k, v] of Object.entries(over.sampling || {})) {
      if (v !== null && v !== undefined) sampling[k] = v;
    }

    const extra = sampling.extra_params;
    delete sampling.extra_params;
    if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
      Object.assign(sampling, extra);
    }

    const enabled_tools = Array.isArray(over.tools)
      ? over.tools
      : Array.isArray(base.tools)
        ? base.tools
        : null;

    return {
      system_prompt: over.system_prompt || base.system_prompt || '',
      sampling,
      enabled_tools,
      workspace: current.workspace || '',
      engine_url: current.engine_url || '',
    };
  };

  loadAll();
})();
