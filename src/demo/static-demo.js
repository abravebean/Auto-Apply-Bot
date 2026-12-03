// Read-only demo on a static host (see src/demo/static-export.ts): answers the dashboard's /api requests from
// files saved next to this page. Anything that would change data gets a friendly "read-only" error instead.
// Loaded before app.js; app.js itself is the real dashboard, unchanged.
(() => {
  const BASE = new URL('./', document.baseURI);
  const READ_ONLY = 'This is a read-only demo. Clone the repo and run `npm run demo` to try approvals and the rest.';
  const realFetch = window.fetch.bind(window);
  let defaultProfile = 'example';
  const ready = realFetch(new URL('api/people.json', BASE))
    .then((r) => r.json())
    .then((people) => (defaultProfile = people[0]?.id ?? defaultProfile))
    .catch(() => defaultProfile);

  // Keep in step with staticPath() in static-export.ts.
  function staticPath(path, profile) {
    const rest = path.replace(/^\/api\//, '');
    if (rest === 'people') return 'api/people.json';
    const ext = rest.endsWith('/resume') ? '.pdf' : rest.endsWith('/screenshot') ? '.png' : rest.endsWith('.xlsx') ? '' : '.json';
    return `api/p/${profile}/${rest}${ext}`;
  }

  /** "/api/jobs/14?profile=x" → the saved file's URL, or null for anything that isn't an API path. */
  function toStatic(url) {
    const u = new URL(url, location.href);
    const at = u.pathname.indexOf('/api/');
    if (at === -1) return null;
    return new URL(staticPath(u.pathname.slice(at), u.searchParams.get('profile') || defaultProfile), BASE).href;
  }

  window.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!toStatic(url)) return realFetch(input, init);
    if ((init.method || 'GET').toUpperCase() !== 'GET') {
      return new Response(JSON.stringify({ error: READ_ONLY }), { status: 403, headers: { 'Content-Type': 'application/json' } });
    }
    await ready;
    return realFetch(toStatic(url));
  };

  // Links and images the dashboard renders (resume PDF, form screenshot, Excel download) point at /api too.
  const fix = (el) => {
    for (const attr of ['href', 'src']) {
      const v = el.getAttribute?.(attr);
      if (v && v.startsWith('/api/')) el.setAttribute(attr, toStatic(v));
    }
  };
  const sweep = (root) => {
    if (root.nodeType !== 1) return;
    // The dashboard shows failed requests as red error toasts; "read-only" is a notice, not an error.
    if (root.classList.contains('toast') && root.textContent.includes('read-only demo')) root.classList.remove('toast-bad');
    fix(root);
    root.querySelectorAll('[href^="/api/"], [src^="/api/"]').forEach(fix);
  };
  new MutationObserver((changes) => {
    for (const c of changes) {
      if (c.type === 'attributes') fix(c.target);
      else c.addedNodes.forEach(sweep);
    }
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['href', 'src'] });
})();
