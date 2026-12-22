const presetsView = document.getElementById('presetsView');
const presetCards = document.getElementById('presetCards');
const presetStatus = document.getElementById('presetStatus');
const viewToggle = document.getElementById('viewToggle');
const presetActions = document.getElementById('presetActions');
const chatLog = document.getElementById('log');
const chatFooter = document.querySelector('footer');

let state = null;
let modelFiles = [];

async function loadModelFiles() {
  try {
    modelFiles = await (await fetch('/api/model-files')).json();
  } catch (e) {
    modelFiles = [];
  }
}

function modelSelect(current) {
  const cur = current === null ? '' : current;
  const sel = document.createElement('select');
  sel.add(new Option('(choose a model)', ''));
  for (const p of modelFiles) sel.add(new Option(p.split('/').pop(), p));
  if (cur && !modelFiles.includes(cur)) sel.add(new Option(cur.split('/').pop() + ' (current)', cur));
  sel.value = cur;
  return sel;
}

function valueInput(current) {
  const inp = document.createElement('input');
  inp.value = current === null ? '' : current;
  inp.placeholder = 'value (empty = flag)';
  return inp;
}

function setStatus(msg, kind) {
  presetStatus.textContent = msg;
  presetStatus.className = kind || '';
}

window.helmViews.bind({
  el: presetsView,
  btn: viewToggle,
  label: 'presets',
  onOpen() {
    presetActions.hidden = false;
    if (!state) loadModelFiles().then(loadPresets);
  },
  onClose() {
    presetActions.hidden = true;
  },
});

async function loadPresets() {
  setStatus('loading', '');
  try {
    const res = await fetch('/api/presets');
    state = await res.json();
    render();
    setStatus('', '');
  } catch (e) {
    setStatus('could not read presets: ' + e.message, 'error');
  }
}

function render() {
  presetCards.innerHTML = '';
  state.sections.forEach((section, si) => {
    const card = document.createElement('div');
    card.className = 'pcard';

    const head = document.createElement('div');
    head.className = 'phead';
    const name = document.createElement('input');
    name.value = section.name;
    name.dataset.si = si;
    name.dataset.field = 'name';
    const del = document.createElement('button');
    del.textContent = 'delete';
    del.className = 'danger';
    del.addEventListener('click', () => {
      collect();
      state.sections.splice(si, 1);
      render();
    });
    head.append(name, del);
    card.appendChild(head);

    let dragFrom = null;
    section.entries.forEach((entry, ei) => {
      const row = document.createElement('div');
      row.className = 'prow';
      const handle = document.createElement('span');
      handle.className = 'pdrag';
      handle.textContent = '⋮⋮';
      handle.title = 'Drag to reorder';
      handle.addEventListener('pointerdown', () => { row.draggable = true; });
      row.addEventListener('dragstart', (e) => {
        if (!row.draggable) { e.preventDefault(); return; }
        dragFrom = ei;
        row.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(ei));
      });
      row.addEventListener('dragend', () => {
        row.draggable = false;
        dragFrom = null;
        card.querySelectorAll('.prow').forEach((r) => r.classList.remove('dragging', 'drag-over'));
      });
      row.addEventListener('dragover', (e) => {
        if (dragFrom === null || dragFrom === ei) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        card.querySelectorAll('.prow.drag-over').forEach((r) => r.classList.remove('drag-over'));
        row.classList.add('drag-over');
      });
      row.addEventListener('drop', (e) => {
        if (dragFrom === null || dragFrom === ei) return;
        e.preventDefault();
        collect();
        const [moved] = section.entries.splice(dragFrom, 1);
        section.entries.splice(ei, 0, moved);
        render();
      });

      const key = document.createElement('input');
      key.value = entry[0];
      key.placeholder = 'option';
      key.dataset.si = si;
      key.dataset.ei = ei;
      key.dataset.field = 'key';
      const isModelKey = entry[0] === 'model' || entry[0] === 'spec-draft-model' || entry[0] === 'model-draft';
      const val = isModelKey ? modelSelect(entry[1]) : valueInput(entry[1]);
      val.dataset.si = si;
      val.dataset.ei = ei;
      val.dataset.field = 'value';
      const rm = document.createElement('button');
      rm.textContent = 'x';
      rm.addEventListener('click', () => {
        collect();
        section.entries.splice(ei, 1);
        render();
      });
      row.append(handle, key, val, rm);
      card.appendChild(row);
    });

    const addRow = document.createElement('button');
    addRow.textContent = 'add option';
    addRow.addEventListener('click', () => {
      collect();
      section.entries.push(['', '']);
      render();
    });
    card.appendChild(addRow);
    presetCards.appendChild(card);
  });
}

function collect() {
  for (const input of presetCards.querySelectorAll('input, select')) {
    const si = Number(input.dataset.si);
    const field = input.dataset.field;
    if (field === 'name') {
      state.sections[si].name = input.value.trim();
    } else {
      const ei = Number(input.dataset.ei);
      const entry = state.sections[si].entries[ei];
      if (field === 'key') entry[0] = input.value.trim();
      else entry[1] = input.value.trim() === '' ? null : input.value.trim();
    }
  }
}

window.resetPresetsView = () => {
  state = null;
  modelFiles = [];
  if (!presetsView.hidden) {
    loadModelFiles().then(loadPresets);
  }
};

document.getElementById('addPreset').addEventListener('click', () => {
  state.sections.push({ name: 'new-preset', entries: [['model', '']] });
  render();
});

document.getElementById('savePresets').addEventListener('click', async () => {
  collect();
  setStatus('checking preset, then restarting router', '');
  try {
    const res = await fetch('/api/presets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state),
    });
    const result = await res.json();
    if (result.ok) {
      setStatus('saved, ' + result.detail, 'ok');
      loadPresets();
      if (typeof loadModels === 'function') loadModels();
    } else if (result.preflight) {
      setStatus("Save blocked: the router can't read this preset. Your edits are still here, fix the row and save again. " + result.detail, 'error');
    } else {
      setStatus('Save failed: the router rejected the preset and the previous file was restored. Your edits are still here. ' + result.detail, 'error');
    }
  } catch (e) {
    setStatus('save failed: ' + e.message + ' (your edits are still here)', 'error');
  }
});