# Console auth: final security review (stages 1-5)

Scope: the whole sign-in stack on `auth/stage-5-hardening` (stacked on #94 sessions, #95 provider seam, #96 OIDC, #97 Okta):
`console/src/auth.js`, `sessions.js`, `identity.js`, `role-rules.js`, `csrf.js`, `cookies.js`, `throttle.js`, `proxy-trust.js`,
`oidc-*.js`, `password-policy.js`, `auth-startup.js`, `routes/session.js`, `routes/oidc.js`, `routes/admin.js`, the auth parts of
`app.js`, `access.js`, `config.js`, `users.js`, `server.js`, the login page, `deploy/docker-compose.yml` and the docs. Stage 4 (#97)
had no separate review and was read line by line here.

Method: the plan's checklist (`docs/AUTH_PLAN.md` design decisions and stage "done when"), the project security rules (no
hardcoded secrets, validation at boundaries, CSRF, rate limiting, non-leaking errors, audit coverage), plus a walk of each
trust boundary: browser -> proxy -> console, console -> IdP, IdP -> console, admin -> session store, env -> config.

**Result: no CRITICAL or HIGH finding is open.** One HIGH was found and fixed earlier (Stage 3 open redirect, 5e5b78e).
The MEDIUM findings below are fixed in this PR except two that are accepted with documentation.

## Checklist

| Area | Status | Evidence |
|---|---|---|
| No hardcoded secrets | OK | Secrets come only from env (`CONSOLE_PASSWORD`, `API_KEY`, `SYNC_TOKEN`, `OIDC_CLIENT_SECRET`, `PCL_SECRETS_KEY`). Test fixtures only. Config errors name variables, never values (`oidc-config.test.js`). Client secret redacted from OIDC log lines. |
| Input validation at boundaries | OK | Login body types and sizes (4 KiB), user names (`NAME_RE`), identities (`identity.js`: control/bidi/zero-width refused, ASCII email/hd, 200-group cap), role rules (fail fast at start), OIDC env (URLs, scopes, claim names, domains), `returnTo` (checked before and after normalization), malformed percent-encoding (400), break-glass time (zoned ISO, <= 24 h). |
| Credentials in transit | OK | Cookie login and SSO refused unless HTTPS (TLS or trusted proxy). `X-Forwarded-Proto` believed only from `PCL_TRUSTED_PROXIES` with `TRUST_PROXY=1`. HSTS on HTTPS responses. Plain-HTTP Basic on the LAN remains (documented; can be turned off). |
| Session ids | OK | 256-bit random, only SHA-256 stored, `__Host-` + Secure + HttpOnly + SameSite=Lax over HTTPS, rotated on every login (no fixation), idle + absolute + shorter SSO lifetime, per-user and global caps. |
| Revocation | OK | Local: every request re-reads the user (role, password, removal) - tested through the store and through the admin API (`sessions-admin.test.js`). SSO: rule-set version + role per request, admin revoke route, and (new) provider check so turning SSO off or switching provider ends SSO sessions even from `SESSIONS_FILE`. |
| CSRF | OK | One fail-closed guard (`csrf.js`) at all three sites; session requests also need a same-origin signal. Login and logout guarded. OIDC GET routes bound by the single-use transaction cookie + state. Registry and source-scan tests. |
| Authorization | OK | Default-deny route table (`access.js`), every route sampled by `access.test.js` for anonymous, operator, admin, API key and session callers. New `GET /api/sessions` is admin only. API key can never reach an admin route. Sync token limited to `GET /api/relay/inputs`. |
| OIDC protocol | OK | openid-client: code + PKCE S256, state, nonce, iss, aud, exp, iat, signature against discovered JWKS, RS256/ES256 only (none and HS256 refused, tested), exact discovered issuer, configured redirect URI never the Host header, 10 s provider timeout. |
| Claims and role mapping | OK | `sub` as subject; Google requires verified email and allowed `hd`; Okta/generic drop unverified email, ignore hd; groups list of strings or denied; unmapped denied, no default role; first-match precedence tested. |
| Rate limiting | OK | Per address and per account name for password/Basic; separate OIDC start and callback limiters; per-caller limit on every mutating API call; password-off refusals (POST /login and Basic) count towards no lockout and are audited at most once a minute per address. |
| Error messages | OK | Generic login failure; OIDC pages show fixed text; protocol errors keep only library code/message (no tokens or bodies); 5xx bodies say "see console logs". |
| Audit coverage | OK | `login.success/failure/lockout` for password, Basic and OIDC (with reasons), `logout` (with `endSession`), break-glass logins (`detail.breakGlass`), password-off refusals (`password_login_disabled`), `access.denied`, `sessions.revoke`, all mutating routes with before/after. Tokens never audited (tested). |
| Internal listeners | OK | Switcher :8092, egress :8091 and relay :8090 not published (`compose-ports.test.js` for `deploy/` and `deploy/dmz/`). |

## Findings and disposition

### HIGH

- **H1 (Stage 3, fixed in 5e5b78e): open redirect through `returnTo`.** Dot segments normalized to a protocol-relative URL.
  `safeReturnTo` now checks before and after normalization; tests cover `/..//evil`, encoded and backslash forms.

### MEDIUM

- **M1 (Stage 2/3, fixed here): turning SSO off did not end SSO sessions restored from `SESSIONS_FILE`.** SSO sessions were
  revalidated only against the role rules, which are parsed independently of `OIDC_*`. An admin cutting off a compromised IdP by
  unsetting `OIDC_*` (but leaving `OIDC_ROLE_RULES`) would have kept every restored SSO session alive until expiry; the same for a
  provider switch with unchanged rules. Fix: the session store gets the configured provider name (`ssoProvider`); an SSO session
  of any other provider, or any SSO session while OIDC is off, is dropped. Test: `sessions-admin.test.js`.
- **M2 (Stage 4, fixed here): Google issuer could run with Okta/generic claim rules.** `OIDC_PROVIDER_TYPE=okta` with
  `https://accounts.google.com` skipped the `hd` and verified-email checks for Google tokens, so an email rule could match a
  consumer Google account that verified an outside address. Fix: the Google issuer requires type `google` and type `google`
  requires the Google issuer (hd is trusted only from Google). Test: `oidc-config.test.js`.
- **M3 (Stage 4, fixed here): domain rules silently never matched for Okta/generic.** Fails closed, but a config that looks
  right and denies everyone invites "temporary" broad rules. Fix: domain rules are refused at start for non-Google types.
- **M4 (Stage 1, fixed here): client address taken from `X-Forwarded-For` without checking it is an address.** A trusted proxy
  that passes a client header through (or a misconfigured one) let any string become the throttle key and audit `ip`. Fix:
  `clientAddress()` uses the rightmost entry only if it is an IP; otherwise the socket peer. Test: `sessions-admin.test.js`.
- **M5 (topology, accepted and documented): trusting the Docker bridge gateway trusts every host process.** Behind
  `tailscale serve` the console must trust the gateway (`PCL_TRUSTED_PROXIES=172.19.0.1`), and any host process or
  hairpinned container also arrives from it. Impact is limited to forging the client address (per-address lockout bypass; the
  per-account lockout still applies) or marking its own request HTTPS; no cookie theft. Documented in `docs/AUTH_ROLLOUT.md`
  section 2 with the exact-IP rule and the IPv6 publishing caveat.
- **M6 (Stage 1, accepted and documented): plain-HTTP Basic on the LAN.** Needed for the transition and for Companion's
  network path; passwords cross the LAN in clear. Mitigations available now: `PCL_DISABLE_PASSWORD_LOGIN=1` (this PR, refuses
  Basic) or `CONSOLE_BIND=127.0.0.1` once Companion uses HTTPS.

### LOW (fixed here)

- **L1:** no way to see who is signed in before revoking. Added admin `GET /api/sessions` (user, provider, role, created, last
  seen, expiry; no ids, hashes or tokens; tested).
- **L2:** no start-up warning when browser sign-in is on but the console cannot see HTTPS. Added (`auth-startup.js`).
- **L3:** no OIDC end-session logout. Added, off by default; the redirect target is fixed in config to the console's own origin
  (not an open redirect), the provider URL comes from discovery, and failures fall back to local logout (tested with the mock provider).
- **L4:** compose ports for internal listeners were checked only by hand. Added `compose-ports.test.js`.

### LOW (open, listed in `docs/AUTH_ROLLOUT.md` section 9)

Discovery cached per process; throttle key cap (1000); pending-login cap (1000) eviction; silent SSO session drops not audited
individually; no rate limit on the public static login assets and `/auth/providers`; ID token stored in the sessions file when
end-session and `SESSIONS_FILE` are both on; nested group claims unsupported.

## Independent follow-up review (second reviewer) and fixes

- **M7 (Stage 5, fixed): SSO-only mode let a stale tab lock out Companion.** With `PCL_DISABLE_PASSWORD_LOGIN=1` every Basic
  header was a counted failure, so a LAN tab polling with cached Basic locked its address (8 in 10 minutes) and a valid Bearer
  request from that address then got 429. Fix: Basic refused only because password login is off counts towards neither the
  address nor the account lockout and is audited at most once a minute per address (`sampled: true`). Also, a valid API key or
  sync token no longer *clears* the address lockout counter (Companion polling could otherwise reset a password guesser on the
  same address). A locked address still waits for every credential, keys included, so tokens cannot be guessed during a lockout
  (the relay lockout requirement). Tests: `password-off.test.js`, `sync.test.js`.
- **M9 (Stage 5, fixed): stray `POST /login` locked out Companion in SSO-only mode.** The refusal counted against the address
  lockout like a wrong password, so 9 requests (an old cached login page, a script) put the address in lockout and a valid Bearer
  request from it got 429. Same rule as Basic now: no lockout count, audited at most once a minute per address (`sampled: true`).
  An address already locked by real failed guesses is still refused first. Tests: `password-off.test.js`.
- **L (accepted): break-glass state is observable without signing in.** `/api/auth/providers` reports `password: true` while a
  break-glass window is open, and `POST /login` answers 403 (password login off) versus 401/429 (open) either way. Hiding it on one
  endpoint would not hide it, and lying to the operator on the other would break the login page, so both are left as is. Impact:
  someone who can already reach the console learns that the operator opened a time-boxed admin-only window.
- **M8 (docs, fixed): rollout runbook.** Merge order corrected (#98 then #99; #96/#97 reach `main` only through #98), with git
  commands to check what is on `main`. Env names checked against `config.js` and both compose files (`RESET_ADMIN`, not
  `PCL_RESET_ADMIN`, inside the container; the live compose lists `environment:` lines directly). Live steps use
  `docker compose up -d --no-deps pcl-console`. Added the IPv6 publishing risk of the live `"3020:3020"` mapping and the
  `docker port pcl-console` check.
- **L5 (fixed):** compose test also fails on one-line port lists and on `network_mode: host` for switcher, egress and relay.
- **L6 (fixed):** tests that the ID token is not kept when `OIDC_END_SESSION` is off and that an expired session yields none.
- **L7 (fixed):** a port on the rightmost `X-Forwarded-For` entry (`1.2.3.4:5678`, `[v6]:443`) is stripped before the IP check.

## Stage 4 (#97) notes

Read in full: `oidc-config.js` (type, groups claim, scopes, hosted-domain rules), `oidc-claims.js` (groups handling),
`test/oidc-okta.test.js`, `docs/OIDC_OKTA_SETUP.md`, compose and `.env.example` pass-through.

- Groups claim: top-level name only, reserved claims refused, value must be a list of strings, entries validated by the
  identity rules, capped at 200, matched exactly. Correct and tested.
- Issuer-host inference is anchored (`(^|\.)okta\.com$` etc.) and only selects claim rules; `generic` behaves like Okta. Correct.
- Email for Okta counts only with `email_verified === true`. Correct.
- Fixed here: M2, M3. The Okta guide's "Sign-out redirect URI: leave empty" is updated for the new end-session option.

## Stage 5 additions reviewed

- **Password login off** (`password-policy.js`): refuses to start without OIDC; refuses POST /login before any password check
  (per-address throttle, audited); refuses Basic without scrypt and without a challenge; local sessions stop resolving; the
  login page hides the form. Bearer and sync token untouched (tested).
- **Break-glass** (`PCL_PASSWORD_LOGIN_UNTIL`): zoned ISO time at most 24 h ahead (else the console refuses to start); admins
  only (a correct operator password gets the generic failure); HTTPS only; Basic stays off; closes by itself and also ends the
  sessions it created; every use audited and logged at error level; start-up log says whether it is open, closed or pointless.
- **End-session logout**: off by default; only for SSO sessions; ID token kept only when the feature is on, never returned by
  `/api/me` or `/api/sessions`, never audited; `post_logout_redirect_uri` must be the `OIDC_REDIRECT_URI` origin; the client
  only follows an `http(s)` URL returned by the same-origin logout call.
