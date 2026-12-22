(() => {
  const views = [];
  const header = document.querySelector('header');

  function syncHeaderHeight() {
    if (header) {
      document.documentElement.style.setProperty(
        '--header-h',
        `${Math.ceil(header.getBoundingClientRect().height)}px`
      );
    }
  }

  if (header) {
    if (window.ResizeObserver) {
      new ResizeObserver(syncHeaderHeight).observe(header);
    }
    window.addEventListener('resize', syncHeaderHeight);
    syncHeaderHeight();
  }

  function closeAll() {
    for (const v of views) {
      v.el.hidden = true;
      v.btn.textContent = v.label;
      v.btn.classList.remove('active-nav');
      if (v.onClose) v.onClose();
    }
    document.body.classList.remove('overlay-open');
  }

  function toggle(spec) {
    const showing = spec.el.hidden;
    closeAll();
    if (showing) {
      spec.el.hidden = false;
      spec.btn.textContent = 'chat';
      spec.btn.classList.add('active-nav');
      document.body.classList.add('overlay-open');
      if (spec.onOpen) spec.onOpen();
      syncHeaderHeight();
    }
    return showing;
  }

  window.helmViews = {
    bind(spec) {
      views.push(spec);
      spec.btn.addEventListener('click', () => toggle(spec));
    },
    closeAll,
  };
})();
