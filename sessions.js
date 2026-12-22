(() => {
  const sessionsView = document.getElementById('sessionsView');
  const sessionsList = document.getElementById('sessionsList');
  const sessionsToggle = document.getElementById('sessionsToggle');
  const newChatBtn = document.getElementById('newChat');
  const chatLog = document.getElementById('log');
  const chatFooter = document.querySelector('footer');

  function makeId() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const rand = Math.random().toString(16).slice(2, 6);
    return `${stamp}-${rand}`;
  }

  let currentId = makeId();

  async function renderList() {
    sessionsList.textContent = 'loading...';
    try {
      const res = await fetch('/api/sessions');
      const items = await res.json();
      sessionsList.innerHTML = '';
      if (!items.length) {
        sessionsList.textContent = 'no saved sessions yet';
        return;
      }
      for (const item of items) {
        const row = document.createElement('div');
        row.className = 'sess-row' + (item.id === currentId ? ' active' : '');
        const title = document.createElement('div');
        title.className = 'sess-title';
        title.textContent = item.title || 'untitled';
        const meta = document.createElement('div');
        meta.className = 'sess-meta';
        meta.textContent = `${item.model || '?'} · ${item.turns}t · ${item.id}`;
        const del = document.createElement('button');
        del.className = 'sess-del';
        del.textContent = 'x';
        del.addEventListener('click', async (e) => {
          e.stopPropagation();
          await fetch('/api/sessions/' + encodeURIComponent(item.id), { method: 'DELETE' });
          renderList();
        });
        row.append(title, meta, del);
        row.addEventListener('click', () => loadSession(item.id));
        sessionsList.appendChild(row);
      }
    } catch (e) {
      sessionsList.textContent = 'failed to load: ' + e.message;
    }
  }

  async function loadSession(id) {
    try {
      const res = await fetch('/api/sessions/' + encodeURIComponent(id));
      if (!res.ok) return;
      const data = await res.json();
      currentId = data.id || id;
      if (window.restoreChatSession) window.restoreChatSession(data);
      window.helmViews.closeAll();
    } catch (e) {
      sessionsList.textContent = 'failed to open: ' + e.message;
    }
  }

  window.helmViews.bind({
    el: sessionsView,
    btn: sessionsToggle,
    label: 'sessions',
    onOpen: renderList,
  });

  newChatBtn.addEventListener('click', () => {
    currentId = makeId();
    window.helmViews.closeAll();
    if (window.resetChatSession) window.resetChatSession();
  });

  window.chatSessions = {
    getId: () => currentId,
    save: async (model, history, turns, ctxTokens) => {
      if (!turns || !turns.length) return;
      const firstUser = turns[0] && turns[0].user ? turns[0].user : 'untitled';
      const title = firstUser.replace(/\s+/g, ' ').trim().slice(0, 80) || 'untitled';
      const ctx_tokens = Number.isFinite(ctxTokens) && ctxTokens > 0 ? Math.round(ctxTokens) : 0;
      try {
        await fetch('/api/sessions/' + encodeURIComponent(currentId), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, model, history, turns, ctx_tokens }),
        });
      } catch (e) {}
    },
  };
})();
