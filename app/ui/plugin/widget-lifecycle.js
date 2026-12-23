(() => {
  // Installed by the host before package scripts. Only persistent canvas cards
  // opt in; plugin panels, details and editors retain their own lifecycles.
  const fragment = new URLSearchParams(location.hash.slice(1));
  const token = fragment.get('flowhubWidgetToken');
  if (parent === window) return;
  // Only call after checking the parent and, for widgets, the bound token.
  function syncTransparency({enabled, transparency}) {
    const style = document.documentElement.style;
    if (enabled && Number.isInteger(transparency) && transparency >= 0 && transparency <= 90)
      style.setProperty('--fh-card-transparency', transparency + '%');
    else style?.removeProperty('--fh-card-transparency');
  }
  if (!token) {
    // Workspace frames get only the host's presentation flag. Never opt
    // them into the canvas lifecycle or replace an in-progress settings form.
    if (new URLSearchParams(location.search).get('embedded') === '1') {
      window.addEventListener('message', event => {
        if (event.source !== parent || event.data?.type !== 'flowhub:panel-glass' ||
            typeof event.data.enabled !== 'boolean') return;
        syncTransparency(event.data);
        document.documentElement.toggleAttribute('data-fh-glass-panel', event.data.enabled);
      });
    }
    return;
  }
  let glassStyle;
  function cardStyle(enabled) {
    if (enabled && !glassStyle) {
      glassStyle = document.createElement('link');
      glassStyle.rel = 'stylesheet';
      glassStyle.href = '/__flowhub_widget_glass.css';
      // The parent already applies the system preference. WebKit can treat
      // both an unsupported media feature and its negation as non-matching.
      document.head.append(glassStyle);
    } else if (!enabled) {
      glassStyle?.remove();
      glassStyle = undefined;
    }
  }
  const detail = fragment.get('flowhubWidgetDetail') === '1';
  const editor = fragment.get('flowhubWidgetEditor') === '1';
  if (detail || editor) {
    const root = document.documentElement;
    const surface = detail ? 'detail' : 'editor';
    root.toggleAttribute('data-fh-' + surface, true);
    // Only unhandled Escape leaves the editor. Local menus and IME own it first.
    if (editor) window.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing ||
          event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const layers = document.querySelectorAll('dialog[open], [aria-modal="true"], [aria-expanded="true"][aria-haspopup]');
      if (Array.from(layers).some(layer => layer.getClientRects().length)) return;
      parent.postMessage({ type: 'flowhub:widget-editor-close', token }, '*');
    });
    // Material changes must never reinitialize drafts or pause editor timers.
    window.addEventListener('message', event => {
      const message = event.data;
      if (event.source !== parent || message?.token !== token ||
          message.type !== 'flowhub:widget-glass' || typeof message.enabled !== 'boolean') return;
      root.toggleAttribute('data-fh-glass-' + surface, message.enabled);
      syncTransparency(message);
      if (editor) cardStyle(message.enabled);
    });
    return;
  }
  if (fragment.get('flowhubWidgetLifecycle') !== '1') return;
  const schedule = window.setTimeout.bind(window), cancel = window.clearTimeout.bind(window);
  const timers = new Map();
  let active = fragment.get('flowhubWidgetActive') !== '0', sequence = 0;
  // A sandboxed iframe's contextmenu cannot bubble to its canvas card.
  // Forward coordinates only; the parent owns the identity and available actions.
  window.addEventListener('contextmenu', event => {
    if (!active || !event.isTrusted || event.defaultPrevented) return;
    if (event.target?.closest?.('input, textarea, [contenteditable=true]')) return;
    event.preventDefault();
    parent.postMessage({type:'flowhub:widget-context', token, x:event.clientX, y:event.clientY}, '*');
  }, true);
  const now = () => performance.now();
  function arm(timer) {
    timer.due = now() + timer.remaining;
    timer.native = schedule(() => {
      timer.native = null;
      if (!active || !timers.has(timer.id)) return;
      if (!timer.repeat) timers.delete(timer.id);
      try { Reflect.apply(timer.callback, window, timer.args); }
      finally {
        if (timer.repeat && timers.has(timer.id)) {
          timer.remaining = timer.delay;
          if (active) arm(timer);
        }
      }
    }, timer.remaining);
  }
  function add(callback, delay, repeat, args) {
    // String evaluation stays subject to the package's existing CSP.
    if (typeof callback !== 'function') return schedule(callback, delay, ...args);
    const numeric = Number(delay) || 0;
    const milliseconds = numeric < 0 || numeric > 2147483647 ? 0 : numeric;
    const timer = { id: --sequence, callback, args, repeat, delay: milliseconds, remaining: milliseconds, native: null, due: 0 };
    timers.set(timer.id, timer);
    if (active) arm(timer);
    return timer.id;
  }
  window.setTimeout = (callback, delay, ...args) => add(callback, delay, false, args);
  window.setInterval = (callback, delay, ...args) => add(callback, delay, true, args);
  window.clearTimeout = window.clearInterval = id => {
    const timer = timers.get(Number(id));
    if (timer) { cancel(timer.native); timers.delete(timer.id); }
    else cancel(id);
  };
  // Only the outer surfaces of persistent cards share the host's material.
  // Blend the large secondary panels too, keeping selection and hover states.
  window.addEventListener('message', event => {
    const message = event.data;
    if (event.source !== parent || message?.token !== token) return;
    if (message.type === 'flowhub:widget-glass' && typeof message.enabled === 'boolean') {
      syncTransparency(message);
      const root = document.documentElement;
      if (message.appearance === 'dark' || message.appearance === 'light-silver') {
        if (root.dataset.fhHostTheme === undefined && root.dataset.theme) {
          root.dataset.fhHostTheme = root.dataset.theme;
        }
        root.dataset.theme = message.appearance === 'dark' ? 'dark' : 'light';
        root.dataset.fhWidgetAppearance = message.appearance;
      } else {
        if (root.dataset.fhHostTheme) {
          root.dataset.theme = root.dataset.fhHostTheme;
          delete root.dataset.fhHostTheme;
        }
        delete root.dataset.fhWidgetAppearance;
      }
      if (message.enabled) root.dataset.fhGlassCard = 'true';
      else delete root.dataset.fhGlassCard;
      cardStyle(message.enabled);
      return;
    }
    if (message.type !== 'flowhub:widget-lifecycle' || typeof message.active !== 'boolean' || message.active === active) return;
    active = message.active;
    for (const timer of timers.values()) {
      if (active) arm(timer);
      else {
        // Resume intervals at their normal cadence instead of replaying missed
        // ticks. One-shot work, including RPC deadlines, keeps its time budget.
        timer.remaining = timer.repeat ? timer.delay : Math.max(0, timer.due - now());
        cancel(timer.native); timer.native = null;
      }
    }
    window.dispatchEvent(new CustomEvent('flowhub:widget-activity', { detail: { active } }));
  });
})();
