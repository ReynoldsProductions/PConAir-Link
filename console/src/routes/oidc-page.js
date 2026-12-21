// Minimal HTML pages for the OIDC redirects (they are top-level navigations, so JSON would be useless to a person).
// Static text only, escaped; styled by the login page's style.css; no script, so the console CSP is unchanged.

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

export function page(status, title, message, headers = {}) {
  const body = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} - PConAir Link</title><link rel="stylesheet" href="/style.css"></head>
<body class="login-page"><main class="login-card"><h1>${esc(title)}</h1><p class="banner error" role="alert">${esc(message)}</p><p><a href="/login">Back to sign-in</a></p></main></body>
</html>`;
  return { status, body, headers: { 'Content-Type': 'text/html; charset=utf-8', ...headers } };
}

export const redirect = (location, headers = {}) => ({ status: 302, body: '', headers: { Location: location, ...headers } });
