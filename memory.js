(() => {
  const memoryView = document.getElementById('memoryView');
  const memoryPanel = document.getElementById('memoryPanel');
  const memoryToggle = document.getElementById('memoryToggle');

  function renderEditor(mem) {
    const isNew = !mem;
    const item = mem || { name: '', description: '', pinned: false, content: '' };
    memoryPanel.innerHTML = '';

    const wrap = document.createElement('div');
    wrap.className = 'mem-editor';

    const bar = document.createElement('div');
    bar.className = 'mem-bar';
    const back = document.createElement('button');
    back.textContent = 'back';
    back.addEventListener('click', renderList);
    const title = document.createElement('span');
    title.className = 'mem-bar-title';
    title.textContent = isNew ? 'new memory' : item.name;
    const status = document.createElement('span');
    status.className = 'mem-status';
    bar.append(back, title, status);

    const nameIn = document.createElement('input');
    nameIn.type = 'text';
    nameIn.placeholder = 'slug-name (e.g. user-preferences)';
    nameIn.value = item.name;
    if (!isNew) nameIn.readOnly = true;

    const descIn = document.createElement('input');
    descIn.type = 'text';
    descIn.maxLength = 120;
    descIn.placeholder = 'short 1-line description for the index (<= 120 chars)';
    descIn.value = item.description;

    const pinLbl = document.createElement('label');
    pinLbl.className = 'mem-pin';
    const pinCb = document.createElement('input');
    pinCb.type = 'checkbox';
    pinCb.checked = !!item.pinned;
    pinLbl.append(pinCb, document.createTextNode(' pin full content in system prompt'));

    const bodyIn = document.createElement('textarea');
    bodyIn.rows = 12;
    bodyIn.placeholder = 'memory content (markdown)...';
    bodyIn.value = item.content;

    const actions = document.createElement('div');
    actions.className = 'mem-actions';
    const saveBtn = document.createElement('button');
    saveBtn.textContent = 'save';
    saveBtn.addEventListener('click', async () => {
      status.textContent = 'saving...';
      try {
        const res = await fetch('/api/memories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: nameIn.value,
            description: descIn.value,
            content: bodyIn.value,
            pinned: pinCb.checked,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'save failed');
        renderList();
      } catch (e) {
        status.textContent = e.message;
      }
    });
    actions.append(saveBtn);

    wrap.append(bar, nameIn, descIn, pinLbl, bodyIn, actions);
    memoryPanel.appendChild(wrap);
  }

  async function openMemory(name) {
    try {
      const res = await fetch('/api/memories/' + encodeURIComponent(name));
      if (!res.ok) return;
      renderEditor(await res.json());
    } catch (e) {
      memoryPanel.textContent = 'failed to load: ' + e.message;
    }
  }

  async function renderList() {
    memoryPanel.innerHTML = '';
    const bar = document.createElement('div');
    bar.className = 'mem-bar';
    const newBtn = document.createElement('button');
    newBtn.textContent = '+ new memory';
    newBtn.addEventListener('click', () => renderEditor(null));
    const countEl = document.createElement('span');
    countEl.className = 'mem-status';
    countEl.textContent = 'loading...';
    bar.append(newBtn, countEl);
    memoryPanel.appendChild(bar);

    try {
      const res = await fetch('/api/memories');
      const items = await res.json();
      countEl.textContent = `${items.length} ${items.length === 1 ? 'memory' : 'memories'}`;
      if (!items.length) {
        const empty = document.createElement('div');
        empty.className = 'mem-empty';
        empty.textContent = 'no memories yet — the model can create them with memory_save, or click "+ new memory".';
        memoryPanel.appendChild(empty);
        return;
      }
      for (const item of items) {
        const row = document.createElement('div');
        row.className = 'sess-row';
        const title = document.createElement('div');
        title.className = 'sess-title';
        title.textContent = (item.pinned ? '[pinned] ' : '') + item.name;
        const desc = document.createElement('div');
        desc.className = 'mem-desc';
        desc.textContent = item.description || '';
        const meta = document.createElement('div');
        meta.className = 'sess-meta';
        meta.textContent = item.updated || '';
        const del = document.createElement('button');
        del.className = 'sess-del';
        del.textContent = 'x';
        del.addEventListener('click', async (e) => {
          e.stopPropagation();
          await fetch('/api/memories/' + encodeURIComponent(item.name), { method: 'DELETE' });
          renderList();
        });
        row.append(title, desc, meta, del);
        row.addEventListener('click', () => openMemory(item.name));
        memoryPanel.appendChild(row);
      }
    } catch (e) {
      countEl.textContent = 'failed to load: ' + e.message;
    }
  }

  window.helmViews.bind({
    el: memoryView,
    btn: memoryToggle,
    label: 'memory',
    onOpen: renderList,
  });
})();
