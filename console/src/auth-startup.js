// Start-up messages about the sign-in setup (server.js prints them). Pure: config in, [{ level, message }] out.
// The console listener is always plain HTTP; HTTPS comes from a proxy in front (deploy/proxy, tailscale serve), which is
// believed only with TRUST_PROXY=1 and PCL_TRUSTED_PROXIES. See docs/AUTH_ROLLOUT.md "Supported topologies".

const iso = (ms) => new Date(ms).toISOString();

export function authStartupMessages(config, { now = Date.now() } = {}) {
  const out = [];
  const add = (level, message) => out.push(Object.freeze({ level, message }));
  const pw = config.passwordLogin ?? { disabled: false, breakGlassUntil: null };
  const browserLogin = Boolean(config.oidc) || !pw.disabled;

  if (config.trustProxy && !config.trustedProxies?.length) {
    add('error', '[config] TRUST_PROXY is on but PCL_TRUSTED_PROXIES is empty: forwarded headers are ignored from every peer. Set PCL_TRUSTED_PROXIES (e.g. pcl-proxy).');
  }
  if (browserLogin && !config.trustProxy && !config.allowInsecureLogin) {
    add('error', `[auth] ${config.oidc ? 'single sign-on and ' : ''}${pw.disabled ? '' : 'password '}sign-in need HTTPS, but this listener is plain HTTP and TRUST_PROXY is unset: the login page will refuse to sign anyone in. Put an HTTPS proxy in front and set TRUST_PROXY=1 and PCL_TRUSTED_PROXIES (docs/AUTH_ROLLOUT.md). Bearer (Companion)${pw.disabled ? '' : ' and Basic'} still work.`);
  }
  if (config.allowInsecureLogin) add('error', '[config] PCL_ALLOW_INSECURE_LOGIN is on: password login works over plain HTTP. Development only.');
  if (pw.disabled) add('info', '[auth] password sign-in is OFF (PCL_DISABLE_PASSWORD_LOGIN): single sign-on only; HTTP Basic refused; the API key and sync token are unaffected.');
  if (pw.breakGlassUntil !== null && pw.breakGlassUntil !== undefined) {
    if (!pw.disabled) add('error', '[auth] PCL_PASSWORD_LOGIN_UNTIL is set but password sign-in is on anyway: it has no effect. Remove it.');
    else if (now < pw.breakGlassUntil) add('error', `[auth] BREAK-GLASS: password sign-in for local ADMIN accounts is open until ${iso(pw.breakGlassUntil)}. Remove PCL_PASSWORD_LOGIN_UNTIL once SSO works again.`);
    else add('error', `[auth] PCL_PASSWORD_LOGIN_UNTIL (${iso(pw.breakGlassUntil)}) has passed: the break-glass window is closed. Remove it.`);
  }
  if (config.oidc?.endSession) add('info', `[auth] SSO logout also signs out at the provider when it supports it (post-logout redirect ${config.oidc.postLogoutRedirectUri}).`);
  return Object.freeze(out);
}
