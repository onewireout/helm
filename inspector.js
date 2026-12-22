(() => {
  const inspectView = document.getElementById('inspectView');
  const inspectPanel = document.getElementById('inspectPanel');
  const inspectToggle = document.getElementById('inspectToggle');
  const chatLog = document.getElementById('log');
  const chatFooter = document.querySelector('footer');

  let lastPayload = null;
  let lastTelemetry = null;
  let logprobs = [];

  function render() {
    if (!inspectPanel) return;
    inspectPanel.innerHTML = '';

    const telCard = document.createElement('div');
    telCard.className = 'scard';
    const telTitle = document.createElement('h3');
    telTitle.textContent = 'last response telemetry (timings & usage)';
    const telPre = document.createElement('pre');
    telPre.className = 'node-pre';
    telPre.textContent = lastTelemetry ? JSON.stringify(lastTelemetry, null, 2) : '(no response yet)';
    telCard.append(telTitle, telPre);

    const payCard = document.createElement('div');
    payCard.className = 'scard';
    const payTitle = document.createElement('h3');
    payTitle.textContent = 'last request payload sent to engine';
    const payPre = document.createElement('pre');
    payPre.className = 'node-pre';
    payPre.textContent = lastPayload ? JSON.stringify(lastPayload, null, 2) : '(no request yet)';
    payCard.append(payTitle, payPre);

    inspectPanel.append(telCard, payCard);

    if (logprobs.length) {
      const lpCard = document.createElement('div');
      lpCard.className = 'scard';
      const lpTitle = document.createElement('h3');
      lpTitle.textContent = `token logprobs (${logprobs.length} tokens)`;
      const lpPre = document.createElement('pre');
      lpPre.className = 'node-pre';
      lpPre.textContent = logprobs.slice(-120).map(item => {
        const alts = (item.top_logprobs || [])
          .map(t => `${JSON.stringify(t.token)}:${t.logprob.toFixed(2)}`)
          .join('  ');
        return `${JSON.stringify(item.token)} (${item.logprob.toFixed(2)})  |  ${alts}`;
      }).join('\n');
      lpCard.append(lpTitle, lpPre);
      inspectPanel.appendChild(lpCard);
    }
  }

  window.helmViews.bind({
    el: inspectView,
    btn: inspectToggle,
    label: 'inspect',
    onOpen: render,
  });

  window.chatInspector = {
    resetRun() {
      logprobs = [];
      lastTelemetry = null;
    },
    setPayload(obj) {
      lastPayload = obj;
      if (!inspectView.hidden) render();
    },
    setTelemetry(obj) {
      lastTelemetry = obj;
      if (!inspectView.hidden) render();
    },
    addLogprobs(contentList) {
      if (Array.isArray(contentList)) {
        logprobs.push(...contentList);
        if (!inspectView.hidden) render();
      }
    },
  };
})();
