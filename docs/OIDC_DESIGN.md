# Design: OIDC single sign-on (Okta first, any OIDC provider second)

Status: **proposal, nothing built.** Written 2026-12-08. Part of [DEPLOYMENT_AWS.md](DEPLOYMENT_AWS.md) workstream 1.
Everything here is built and tested **without AWS**: SSO is useful on the lab/LAN deployment today, because Okta only ever
talks to the user's browser, never to the console.

## 1. Goals and non-goals

Goals
- People sign in with Okta (OIDC authorization-code flow + PKCE). No shared password, no `users.json` entry per person.
- Okta groups decide the role (`operator` / `admin`), re-evaluated at every login.
- Every audit line names the real person (email) plus the IdP subject.
- Works for any standards-compliant OIDC provider (Keycloak, Entra ID, Google, Auth0), proven by a second IdP in tests. Okta is the
  one we certify by hand.
- **Built as a small reusable module with zero npm dependencies**, because OIDC has come up on other projects (section 6).
- A control-room screen must never be signed out of a live show by surprise, and an IdP outage must never lock us out.

Non-goals (v1)
- SAML (add later behind the same role mapper), SCIM provisioning, per-pipeline permissions.
- Replacing the machine credentials: Companion keeps the Bearer API key and the relay keeps the sync token.
- Putting the media path behind the IdP. The console is control plane only: if Okta or the console is down, OME, the switcher, the
  relay and egress keep running, and Companion keeps working.

## 2. Where it plugs into today's code

The console already has a clean seam; this is an addition, not a rewrite.

| Today | Change |
|---|---|
| `auth.js` `createAuthenticator` maps request headers to a principal `{kind, user, role}` (`bearer`, `sync`, `basic`) | Add `kind: 'oidc'`, resolved from a session cookie. Order: Bearer, sync, session cookie, Basic |
| `app.js` `route()` answers an unauthenticated request with `401 + WWW-Authenticate: Basic` | With OIDC on: browser navigations get `302 /auth/login`; `/api/*` gets a plain JSON `401` (no Basic challenge, so no browser password prompt) |
| `access.js` `authorize()` compares `RANK[role]` and handles `bearer` specially | Unchanged. `oidc` principals carry `role` like `basic` ones. The route table stays the single source of truth |
| `gate()` requires `X-C2C-Request: 1` on non-GET for `kind === 'basic'` | Same rule for `kind === 'oidc'` (cookie is ambient credential, same CSRF exposure as Basic) |
| `users.json` holds people | Untouched. OIDC users are **not** stored there (no just-in-time local accounts), so there is nothing to deprovision locally. `users.json` becomes break-glass only |
| `throttle` keys on client IP and the Basic user name | `/auth/*` gets its own per-IP limiter. A request with no credentials is still not a "failure" |
| Audit `actor/role/via/ip` | `via: 'oidc'`, actor = email, plus `sub` and `sid` in `detail`; new actions in section 9 |
| `/healthz` and `/auth/*` | Handled before authentication, like `/healthz` is today |

Related existing behaviour that helps: cookies are not used today, so there is no legacy cookie to migrate; `isHttps()` and
`C2C_TRUSTED_PROXIES` already decide whether a request is HTTPS, which decides the cookie `Secure` flag and `__Host-` prefix.

## 3. Configuration

All optional. OIDC is off unless `C2C_OIDC_ISSUER` is set, so existing deployments are unchanged.

| Variable | Meaning |
|---|---|
| `C2C_OIDC_ISSUER` | Okta: `https://<org>.okta.com` (org authorization server) or `https://<org>.okta.com/oauth2/default` (custom). Discovery is read from `<issuer>/.well-known/openid-configuration` |
| `C2C_OIDC_CLIENT_ID`, `C2C_OIDC_CLIENT_SECRET` | From the Okta app. Secret comes from the secrets provider (workstream 4), never from the image |
| `C2C_PUBLIC_URL` | `https://console.example.com`. Used to build `redirect_uri`. **Never derived from the Host header** (host-header injection) |
| `C2C_OIDC_SCOPES` | Default `openid profile email groups` |
| `C2C_OIDC_GROUPS_CLAIM` | Default `groups` |
| `C2C_OIDC_ADMIN_GROUPS`, `C2C_OIDC_OPERATOR_GROUPS` | Comma lists. Highest matching role wins. No match: login refused with a clear page and an audit line |
| `C2C_OIDC_ALLOWED_DOMAINS` | Optional email-domain allowlist |
| `C2C_SESSION_ABSOLUTE_HOURS` | Default 12. Hard limit; role changes in Okta take effect by then |
| `C2C_SESSION_IDLE_MINUTES` | Default 0 (off) for control rooms; set e.g. 30 for office use. See section 5 |
| `C2C_LOCAL_LOGIN` | `on` (default while migrating), `breakglass` (only `/auth/break-glass`), `off` |
| `C2C_BREAKGLASS_ALLOWED_IPS` | CIDR list for the break-glass route |

## 4. Login flow

```
Browser                        Console                                 Okta
  │ GET /#/mc/main               │                                       │
  │─────────────────────────────▶│ no session                            │
  │◀── 302 /auth/login ──────────│                                       │
  │ GET /auth/login?returnTo=/   │ new state, nonce, PKCE verifier;      │
  │─────────────────────────────▶│ keep them server-side (10 min TTL);   │
  │                              │ set c2c_login cookie (HttpOnly, Lax)  │
  │◀── 302 /authorize?client_id&redirect_uri&scope&state&nonce&code_challenge(S256) ──▶
  │ ... Okta login + MFA ...                                             │
  │ GET /auth/callback?code&state│                                       │
  │─────────────────────────────▶│ match state + c2c_login cookie        │
  │                              │ POST /token (code, verifier, secret) ─▶│
  │                              │◀─ id_token ───────────────────────────│
  │                              │ verify id_token, map groups → role    │
  │                              │ create session, audit login.success   │
  │◀── 302 returnTo + Set-Cookie ─│                                       │
```

Rules that matter:

- **PKCE S256 and `state` and `nonce` always**, even though there is a client secret. `state` is bound to the browser by the
  `c2c_login` cookie, so an attacker cannot make a victim finish the attacker's login (login CSRF).
- The `c2c_login` cookie must be **`SameSite=Lax`**, not Strict: the callback is a cross-site top-level navigation from Okta, and Strict
  cookies are not sent on it. The session cookie is also Lax (a link clicked in Slack should not bounce through a login), which is safe
  because every non-GET API call already requires the custom `X-C2C-Request` header that a cross-site form cannot set.
- `returnTo` must be a same-origin path starting with a single `/` (no `//`, no scheme), or it is dropped. The SPA uses `#/mc/<pipeline>`
  routes and a fragment never reaches the server, so the front end stashes `location.hash` in `sessionStorage` before redirecting and restores it after.
- A used or expired `state` is rejected; the code exchange happens once.
- We only need the **ID token**. The access token is discarded unless `C2C_OIDC_USERINFO=1` (fallback for providers that omit `groups` from the ID token).

### ID token validation (what the module must enforce)

- Algorithm allowlist `RS256` and `ES256`; reject `none`, `HS*`, and any `alg` that does not match the JWK. Header `kid` selects the key.
- Signature via `node:crypto` (`createPublicKey({ key: jwk, format: 'jwk' })`, `crypto.verify`; ES256 with `dsaEncoding: 'ieee-p1363'`). No JWT library.
- `iss` equals the discovered issuer exactly; `aud` contains `client_id` (and `azp` equals it when there are several audiences).
- `exp`, `nbf`, `iat` with 60 s skew; `nonce` equals the stored nonce; `sub` present. Optional `max_age`/`auth_time` check (step-up, section 5).
- Discovery cached 1 h; JWKS cached and re-fetched on an unknown `kid` at most once per minute (handles key rotation without a restart).
  `jwks_uri` and `token_endpoint` must be `https` and on the issuer's host unless a test flag allows `http://localhost`.
- All outbound IdP calls have a timeout and a response size cap.

## 5. Sessions

- Opaque 256-bit session id in an `HttpOnly; SameSite=Lax; Path=/` cookie. `Secure` and the `__Host-` name prefix whenever the request is
  HTTPS (`isHttps()`); OIDC mode requires HTTPS or `localhost` (Okta requires it for redirect URIs anyway).
- The server stores **only `sha256(id)`**. Records: `sub`, email, name, role, groups hash, created/last-seen, IP and user agent at login, and the
  `id_token` needed for logout (encrypted with `C2C_SECRETS_KEY` when set).
- **Persisted** to `/data/sessions.json` (mode 0600, written throttled) so a console restart during an upgrade does not sign out a control room.
- **Idle timeout is off by default, absolute lifetime is on.** The UI polls every 2 s, so "idle" would otherwise never fire on an open
  screen, and a hard idle logout in the middle of a show is worse than the risk. Customers who want it can set it, and the UI then must degrade gracefully:
  on `401` it shows a "session ended, sign in" banner and keeps the page state, instead of redirecting and losing the master-control view.
- **Step-up for sensitive actions (optional, phase 2):** routes that reveal or change secrets (`config.*`, stream keys, users) can require `auth_time`
  within N minutes, otherwise bounce to `/auth/login?stepup=1` with `max_age=N`.
- **Revocation:** admin routes `GET /api/sessions` and `DELETE /api/sessions/<id>`, plus "revoke all for this user". Okta does not push
  deprovisioning to us, so a removed user keeps a live session until revoked or the absolute limit; the short default (12 h) and the revoke route are the compensating controls.
  (Check Okta's current support for logout propagation before promising more.)
- **Logout:** `POST /auth/logout` (needs `X-C2C-Request`), deletes the session, then sends the browser to Okta's `end_session_endpoint` with `id_token_hint`
  and `post_logout_redirect_uri=<public>/auth/logged-out`. That URI must be registered in Okta.

## 6. The reusable module

Layout, with **no imports from the rest of the console** so it can be lifted into its own package or repo and reused by the other projects that need OIDC:

```
console/src/oidc/
  discovery.js   fetch + cache provider metadata, https/host checks
  jwks.js        key cache, rotation-safe lookup
  jwt.js         parse + verify (RS256/ES256), claim checks
  pkce.js        verifier/challenge, state/nonce generation
  client.js      beginLogin(), completeLogin(), endSessionUrl()
  roles.js       group/claim → role mapper (pure)
  sessions.js    hashed, persisted, expiring session store
  cookies.js     parse/serialize, SameSite/Secure/__Host- rules
console/src/auth-oidc.js     ~150 lines of console glue: routes, principal, audit calls
console/test/support/mock-idp.js   in-process IdP used by tests (reusable too)
```

```js
const oidc = await createOidcClient({ issuer, clientId, clientSecret, redirectUri, scopes, fetchImpl, clock });
const { url, pending } = oidc.beginLogin({ returnTo });            // store `pending` server-side, redirect to `url`
const { claims, idToken } = await oidc.completeLogin({ params, pending });
const role = roles.map(claims);                                     // { role } or { denied: 'no matching group' }
const logoutUrl = oidc.endSessionUrl({ idTokenHint, postLogoutRedirectUri, state });
```

A second export, **resource-server mode** (`verifyAccessToken(jwt, { audience, scopes })`), is the natural next step for machine callers using
Okta client-credentials (future option for per-integration identities that are not the shared API key). Not part of v1.

Other projects would copy `oidc/` as is (Node 22+, built-ins only), supply their own session/cookie glue, and reuse `mock-idp.js` for tests.

## 7. Roles

`roles.js` is pure and table-tested: input is the verified claims; output is `operator`, `admin` or a denial reason.
Okta can also restrict who may use the app **at all** (assign only the `srt-*` groups to the app); that is the first gate and the claim mapping is the second.
Unmapped users see a plain page "You are signed in as x@y but have no access to this console. Ask your administrator to add you to srt-operators", and the
attempt is audited as `login.denied`. `POST /api/me/password` answers `400 managed by your identity provider` for `oidc` principals.

## 8. Break-glass and local login

- `C2C_LOCAL_LOGIN=on`: today's behaviour (Basic against `users.json`) still works for anyone who sends credentials. Used during migration.
- `breakglass`: Basic is accepted **only** after visiting `/auth/break-glass`, which issues the Basic challenge (the browser then replays the credentials, no new
  code), restricted by `C2C_BREAKGLASS_ALLOWED_IPS`, and every use is audited as `login.breakglass` and logged at error level so it alerts.
- `off`: no local people-login at all. Companion's Bearer key and the sync token are unaffected in every mode.
- Okta unreachable at login time: the login page says so and links to break-glass if enabled. Existing sessions keep working (we never call Okta mid-session).

## 9. Audit and UI changes

New audit actions: `login.success`, `login.denied` (with reason: `no-group`, `domain`, `state`, `nonce`, `signature`, `expired`, `idp-error`),
`login.breakglass`, `logout`, `session.revoke`. Each carries `sub`, `sid` (hash prefix), the issuer, and the matched groups (names only). Tokens, codes and
secrets are never logged; the existing `redact()` is extended with `code`, `id_token`, `state` keys and a test asserts it.

UI: header shows the signed-in person and role plus a Sign out button; `public/app.js` `api()` handles `401` (redirect or banner as above); an admin
Sessions panel lists and revokes. `GET /api/me` returns `{ user, email, role, kind, expiresAt }`. The unauthenticated error page needs `/style.css`,
so that one asset becomes public (CSP forbids inline styles); nothing else is served without a session.

## 10. Okta setup checklist (confirm each step against Okta's current docs during implementation)

1. Use a free Okta developer tenant for testing (check the current sign-up path). Create **App integration, OIDC, Web application**; grant type **Authorization Code** only
   (no implicit, no device).
2. Sign-in redirect URI `https://<console-host>/auth/callback`; sign-out redirect URI `https://<console-host>/auth/logged-out`. Okta allows `http://localhost`
   for development. The console host can be a private LAN name: Okta redirects the **browser**, it never calls the console.
3. Assignments: assign `srt-admins` and `srt-operators` groups to the app (unassigned users cannot obtain a token).
4. Groups claim: on the org authorization server, app **Sign On, OpenID Connect ID Token, Groups claim filter** named `groups`, regex `srt-.*` so the token stays small;
   on a custom authorization server, add a `groups` claim and the `groups` scope. Okta limits how many groups it will put in a token, so keep the filter narrow (verify the current limit).
5. Client authentication: client secret first; switch to `private_key_jwt` (key in the secrets provider) later if a customer requires it.
6. Authentication policy: MFA is enforced in Okta for this app; the console can additionally request `max_age` for step-up.
7. Smoke test: `curl <issuer>/.well-known/openid-configuration` returns `authorization_endpoint`, `token_endpoint`, `jwks_uri`, `end_session_endpoint`.

## 11. Test plan (all offline except the last row)

| Layer | What |
|---|---|
| Unit | `jwt.js`: good token, wrong signature, `alg: none`, `HS256` confusion with the public key, wrong `iss`/`aud`/`azp`, expired, not-yet-valid, bad nonce, unknown `kid`, rotated `kid`. `pkce.js`, `roles.js` tables, `cookies.js` flags, `returnTo` sanitiser (`//evil`, `https://evil`, `/\evil`), session store (hashing, expiry, persistence, revoke) |
| Integration, mock IdP | `mock-idp.js` serves discovery, JWKS (with rotation), authorize (auto-approves a configurable user and groups), token, logout. Covers: happy path, replayed code, mismatched `state`, missing login cookie, IdP `error=access_denied`, no matching group, domain denied, IdP down at login, IdP down mid-session (must not matter), restart keeps sessions, absolute expiry, revoke, CSRF header required for cookie writes, Companion Bearer unaffected, `access.test.js` still fails on any route missing from the table |
| Second IdP | Keycloak (or Dex) container in `test/integration/oidc/compose.yml`, realm exported to the repo (fake users only): proves it is generic OIDC and not tuned to Okta. A third-party image, so it needs the owner's exception to the image policy ([LAB_SERVICES.md](LAB_SERVICES.md) L2). Runs on SkullAi on demand, not in GitHub CI unless the image is pulled there |
| Browser | Playwright (`e2e/`) drives login against the mock IdP, deep-links `#/mc/main`, sign-out, expiry banner |
| Security | The checklist in section 4/5 as tests, plus a header scan (no tokens in logs, no `Set-Cookie` without flags) |
| **Real Okta (manual, once)** | Dev tenant, both authorization-server types, groups claim, MFA, logout, rotated signing key, deprovisioned user. Result recorded in `docs/findings/` like the Sony FX2 tests |

## 12. Work breakdown (one engineer, rough)

| # | Task | Days | Done when |
|---|---|---|---|
| 1 | `oidc/` core (discovery, jwks, jwt, pkce, client) + `mock-idp.js` + unit tests | 4 | All negative-token tests pass; no dependencies added |
| 2 | Sessions, cookies, roles + tests | 2 | Persist/restart/expiry/revoke tested |
| 3 | Console glue: routes, principal, gate/CSRF, audit, config, `me`, break-glass | 3 | Existing 62+ tests still pass; mock-IdP integration suite green |
| 4 | UI: login redirect, hash restore, banner, sign-out, sessions panel | 2 | Playwright flow green |
| 5 | Keycloak interop job in CI | 1 | Same suite passes against a second IdP |
| 6 | Real Okta validation + SECURITY.md/OPERATIONS.md updates + migration notes | 2 | Findings recorded, LAN deployment signed in via Okta |

About 14 working days, i.e. 2 to 3 weeks with review. Tasks 1-2 are the reusable core and could be handed to the other projects as soon as they are tested.

## 13. Open questions

1. Is a single IdP per deployment enough (assumed), or do customers need several issuers?
2. Do operators and admins ever need to be signed in on the **same** shared control-room workstation under different identities (fast user switching)? That changes the idle-timeout answer.
3. Which Okta authorization server will the first customer use (org or custom)? Both are in the test plan; the claim setup differs.
4. Do we need SAML for a specific customer, or is OIDC enough for the foreseeable list?
