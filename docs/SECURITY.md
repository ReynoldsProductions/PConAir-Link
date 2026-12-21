# Security

How the console is protected, who may do what, what gets written to the audit log, and how to upgrade the
live deployment. Part of the Phase 4 security gate ([RESTREAM_PLAN.md](RESTREAM_PLAN.md)).

## Threat model (summary)

| Asset | Threat | Control |
|---|---|---|
| Stream keys, SRT passphrases (YouTube/Facebook/camera) | Read by someone who should only run the show | Roles: only `admin` can change outputs/inputs. API responses never contain a stored key (hint only). Audit lines are redacted. |
| Show control (start/stop, cut, take) | Unauthenticated or CSRF'd request | Per-user scrypt passwords, `X-PCL-Request` header for browser Basic auth, failed-login lockout, per-caller rate limit on control routes. |
| Accountability | "Who cut to the placeholder?" | Audit log with the person's name; failover recorded from switcher status. |
| Credentials on the wire | LAN sniffing | HTTPS proxy in front of the console (see HTTPS section). |
| Lateral movement from a compromised container | Exfiltrating keys to the internet | Only `pcl-egress` has outbound internet (see Network section). |
| Keys on disk | Stolen disk/backup | `pipelines.json` mode 0600; optional AES-256-GCM encryption of secrets (see At rest). |

Out of scope: a hostile root user on the host, and a malicious admin (admins can see key hints and replace keys by design).

## Accounts and roles

Accounts live in `users.json` (in the console data volume, mode 0600). Passwords are hashed with `crypto.scrypt`
(N=16384, per-user random salt) and compared in constant time; unknown user names cost the same time as wrong passwords.
Minimum 12 characters. People sign in on the login page (`/login`) and get a cookie session (see "Sessions and the login page"
below); HTTP Basic is still accepted for scripts and for browsers over plain HTTP, and Companion keeps using the Bearer `PCL_API_KEY`.

| Role | Can |
|---|---|
| `operator` | See everything on the dashboards; start/stop pipelines and outputs; cut, preview, take, swap, lock, emergency; start/stop recording; input listener on/off, clip name, take number, shoot name, clear list; change own password |
| `admin` | Everything an operator can, plus: create/edit/delete pipelines, outputs and stream keys; add/edit/remove inputs and read camera passphrases; upload/delete media; manage users; read the audit log |
| API key (Companion) | An operator restricted to the Companion routes (marked `key` in `console/src/access.js`): status, start/stop, record, cut/take/etc. Never config, media, users or audit |
| Relay sync token | Exactly `GET /api/relay/inputs`, nothing else |

`console/src/access.js` is the single source of truth: every `/api` route has an entry (role, API-key access, audit action).
A request that matches no entry is refused, and `test/access.test.js` fails when a route exists without a table entry and
a test sample. The UI hides admin-only controls from operators (`body[data-role=operator] [data-admin]`), but the server enforces everything.

### User management (admin)

```
GET    /api/users
POST   /api/users          {"name":"jo","password":"at-least-12-chars","role":"operator"}
PUT    /api/users/jo       {"role":"admin"} and/or {"password":"..."}
DELETE /api/users/jo
POST   /api/me/password    {"currentPassword":"...","newPassword":"..."}   (any signed-in person)
GET    /api/me             {"user","role","kind"}
```

The last admin cannot be deleted or demoted; nobody can change their own role or delete themselves.
Browser requests need `X-PCL-Request: 1` on every non-GET.

### Migration of the live deploy

On first start with no `users.json`, the console creates one `admin` named `CONSOLE_USER` (default `engineer`) with
`CONSOLE_PASSWORD` (`PCL_CONSOLE_PASSWORD`). Nothing to do: the existing login keeps working, now as an admin.
After that, `users.json` is authoritative: changing `PCL_CONSOLE_PASSWORD` later no longer changes the password
(the console logs `CONSOLE_PASSWORD no longer matches...`). To recover a lost admin password, set `PCL_RESET_ADMIN=1`
and the new `PCL_CONSOLE_PASSWORD`, restart the console once, then unset `PCL_RESET_ADMIN`.

## Audit log

`/data/audit/audit.jsonl` (`AUDIT_FILE`), append-only, mode 0600, rotated at `AUDIT_MAX_BYTES` (5 MiB) keeping
`AUDIT_KEEP` (5) older files `audit.jsonl.1` ... Admins read it with `GET /api/audit`
(`limit` up to 2000, `since`/`until` ISO times, `actor`, `target`, `action` exact or prefix ending in `.`), newest first.

One JSON object per line:

```json
{"ts":"2026-12-06T19:02:11.412Z","actor":"jo","role":"operator","via":"basic","ip":"192.168.1.40",
 "action":"switcher.cut","target":"main","outcome":"ok","status":200,"detail":{"to":"backup"}}
```

| Field | Meaning |
|---|---|
| `actor` / `role` / `via` | Person (or `api-key`, or `switcher` for automatic events); `basic`, `bearer` or `system` |
| `action` | See below |
| `target` | Pipeline, input, user or media name |
| `outcome` / `status` | `ok`, `error` (the request failed) or `denied` (not allowed / bad login), with the HTTP status |
| `detail` | Small request summary (cut target, output slot, clip name) |
| `before` / `after` | Config actions only: the object before and after, with stream keys, passphrases, passwords and header values replaced by `<redacted>` |

Actions: `pipeline.start|stop|create|update|delete`, `output.start|stop` (`detail.slot`), `switcher.cut|preview|take|swap|lock|emergency`,
`record.start|stop|toggle` (`detail.kind` `pgm` or `input`), `record.start-all|stop-all`, `input.create|update|delete|regenerate-passphrase|listener|clip|take`,
`shoot.set`, `recordings.clear`, `media.upload|delete`, `user.create|update|delete|password`,
`login.failure`, `login.lockout`, `access.denied`, and from the switcher status poll (every 2 s): `failover.start`, `failover.end`, `onair.change`.

As-run source: filter `action=switcher.`, `failover.`, `onair.`, `record.`, `pipeline.` over a time range. `onair.change` is the switcher's own
view of what was on air, so it covers cuts made by Companion, failover and operators alike.

Redaction reuses `redact()` plus key-name masking, and secrets known from the stored pipeline are scrubbed by value. The log is append-only
by convention (the console never rewrites it); it is not tamper-evident against someone with write access to the volume.

## Client address and proxies

The address used for lockouts and the audit log is the TCP peer address. `X-Forwarded-For` (rightmost entry) and `X-Forwarded-Proto` are honoured **only when `TRUST_PROXY=1` and the TCP peer is listed
in `PCL_TRUSTED_PROXIES`** (comma list of IPs, IPv4/IPv6 CIDRs and/or host names, e.g. `pcl-proxy` in compose). Host names are resolved at start and every 30 s, so a recreated proxy container keeps working.
A client that connects to the console directly (for example Companion on the published plain-HTTP port) is an ordinary peer: its forwarded headers are ignored, so it cannot rotate its address to dodge the
login lockout or spoof the audit log. `TRUST_PROXY=1` with an empty list trusts nobody and the console logs an error at start.

## Rate limiting

Every non-GET API call counts against a per-caller limit (120 per minute per user or API key, then 20 s lockout with `Retry-After`),
implemented with `throttle.js`. Failed logins are limited per client address as before (8 failures in 10 minutes locks that address for 5).
Failed logins are also limited **per account name** (20 failures in 10 minutes locks that account for 5 minutes, even for the right password), so a guess spread over many addresses against one account is slowed; the cost is that someone can lock a known account out for 5 minutes, which is audited as `login.lockout`.
Uploads keep their own limiter (10 per minute, 2 at once) and are admin-only; the size limit is enforced while streaming.

## HTTPS

`deploy/docker-compose.yml` has a `pcl-proxy` service (the official `nginx` image plus `openssl`, pinned in `deploy/proxy/Dockerfile`).
It terminates TLS 1.2/1.3 on `PROXY_HTTPS_PORT` (default 8443) and forwards to the console over the internal network; port 8080 only
redirects to HTTPS (credentials are never accepted there). Set `PCL_TRUST_PROXY=1` so the console reads the client address and
`X-Forwarded-Proto` from the proxy. The compose file sets `PCL_TRUSTED_PROXIES=pcl-proxy`, so only that container is believed (see "Client address and proxies"); the proxy overwrites both headers.

- **Self-signed by default.** On first start `15-selfsigned.sh` writes `tls.crt`/`tls.key` (RSA 3072, 825 days) into `PCL_CERT_DIR`
  (`./data/certs`). Name it with `PROXY_CERT_CN` and `PROXY_CERT_SAN` (e.g. `DNS:console.example.lan,IP:192.168.1.10`). Browsers warn once;
  Companion's HTTP client will refuse a self-signed certificate, so give Companion a real one or keep it on plain HTTP (below).
- **Real certificate.** Put the full chain in `${PCL_CERT_DIR}/tls.crt` and the key in `tls.key` (both present = nothing is generated), then
  `docker compose restart pcl-proxy`. Renewal is the same: replace the files and restart.
- **Headers** (all responses): `Content-Security-Policy` (self only, no inline script/style, `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'none'`,
  `form-action 'self'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`.
  For requests that arrived over HTTPS the console adds `Strict-Transport-Security: max-age=31536000; includeSubDomains` and
  `upgrade-insecure-requests` (no mixed content). On plain HTTP neither is sent, so a LAN console without the proxy keeps working.
- **Cookies.** The login session cookie (`__Host-pcl_session`) and, only while a single sign-on is in progress, the OIDC transaction cookie
  (`__Host-pcl_oidc`, 10 minutes, deleted on the callback). Both are `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure`
  whenever the request is HTTPS via a trusted proxy (or TLS directly). See "Sessions and the login page" and "Single sign-on (OIDC)".
- The plain-HTTP console port stays published for Companion and old bookmarks (`CONSOLE_BIND=0.0.0.0`). Once everything uses HTTPS, set
  `CONSOLE_BIND=127.0.0.1` so Basic credentials can no longer be sent in clear over the LAN.

## Sessions and the login page

- **Login.** `POST /login` (JSON `{username, password}`) verifies against `users.json` with the same scrypt check, per-address and per-name
  lockout and audit trail as Basic; `POST /logout` ends the session; `GET /api/me` says who you are (`kind: "session"`). The login page is
  `/login`. Where login is possible, a browser without credentials is redirected there instead of getting the native Basic prompt.
- **HTTPS only.** Login is refused over plain HTTP (403) unless `PCL_ALLOW_INSECURE_LOGIN=1` (development only; the console logs a warning at start).
  "HTTPS" means a TLS socket, or `X-Forwarded-Proto: https` from a peer listed in `PCL_TRUSTED_PROXIES` with `TRUST_PROXY=1`. The header is ignored
  from every other peer, so a LAN client cannot talk the console into issuing or accepting a cookie over HTTP. A session cookie is also ignored on a
  request that is not HTTPS (unless the dev flag is set). Behind `tailscale serve` or another proxy, set `TRUST_PROXY=1` and `PCL_TRUSTED_PROXIES`
  to the address the proxy connects from, otherwise login stays refused. Plain-HTTP Basic and the Bearer API key (Companion on the LAN) are unchanged.
- **Session ids** are random 256-bit values; the console keeps only their SHA-256, so neither memory dumps of the session file nor the file itself
  reveal a usable cookie. Lifetimes: idle `SESSION_IDLE_MINUTES` (default 120, slides with use) and absolute `SESSION_ABSOLUTE_HOURS` (default 12, never extended).
- **Revocation.** Every request re-reads the user record: removing a user, changing their role, or changing their password ends that user's
  sessions at once (other users stay signed in). Changing your own password therefore signs you out; sign in again.
- **CSRF.** A cookie is sent by the browser on every request, so session requests get the same guard as Basic, plus an origin check: every
  non-GET request needs `X-PCL-Request: 1` and a same-origin signal (`Sec-Fetch-Site: same-origin`, or an `Origin` matching the request host; a
  forwarded host is believed only from a trusted proxy). This is enforced at all three guard sites (`gate()` in `app.js`, `routes/pipelines.js`,
  `routes/media.js`) by one function in `console/src/csrf.js`, which fails closed: any principal kind not explicitly listed as non-ambient
  (Bearer, sync token) is guarded. `test/csrf.test.js` fails if a new kind skips it. The login and logout endpoints are guarded the same way.
- **Basic clients over HTTPS.** Where login is possible the console no longer sends a `WWW-Authenticate` challenge, so a non-browser Basic client that waits for the challenge before sending credentials now fails over the HTTPS URL. Send credentials preemptively, or use Bearer. Bearer and plain-HTTP Basic are unaffected.
- **Audit.** Entries from a session have `via: "session"` (plus `login.success`, `login.failure`, `login.lockout`, `logout`).
- **Restart behavior.** Sessions are in memory by default: a console restart signs everyone out. Set `SESSIONS_FILE` (for example
  `/data/sessions.json`, mode 0600) to keep them across restarts. The file never holds a usable cookie (ids are stored as SHA-256 hashes),
  but it is not secret-free metadata: every record has the user, role and timestamps, and SSO records also hold the identity
  (provider, subject, email, emailVerified, name, hosted domain, groups) and the role-rule version they were created under. No access or refresh
  tokens are stored anywhere; the ID token is kept (as the logout hint) only when `OIDC_END_SESSION=1`. Keep it mode 0600 on the data volume. It is reloaded at start (expired and invalid entries are dropped, an unreadable
  file is logged and ignored). File-backed is not the default.
- **Limits.** At most 1000 live sessions and 10 per user (the least recently used of that user is evicted first). A new login destroys any session the browser presented. Changing your own password returns `sessionEnded: true`.

## Identity providers and SSO sessions

- **Provider order.** `authenticate(request)` (`console/src/auth.js`) tries bearer (API key), sync (relay token), session (cookie), then basic, and the first
  that claims the request decides. If an `Authorization` header is present at all, the session cookie is never consulted. The Basic digest cache lives
  inside the basic provider. The old `authenticate(headers, config)` helper was removed (it was unused outside tests).
- **Identity shape.** `{ provider, subject, email, emailVerified, name, groups, hd }` (`console/src/identity.js`). Text fields must not contain control, bidi, zero-width or line/paragraph-separator characters; email and hd must be ASCII; more than 200 groups are truncated to the first 200 (logged), not refused. **`subject` must be the provider's stable `sub` claim, never the email**, and **Stage 3 must fill `hd` and `emailVerified` only from verified ID-token claims**. It becomes a principal `{ kind, user, role, provider }`.
- **Namespacing.** An SSO principal's `user` is `provider:subject` (e.g. `google:112233445566778899001`) and is the value used for audit actors, throttle
  keys and the `x-pcl-actor` header. Local accounts keep their bare name (existing audit history stays valid). Local names are limited to
  letters, digits, `.`, `_`, `-` and so can never contain `:`; the provider name `local` is reserved. An SSO name therefore cannot equal a local name. `users.json` is checked at load: an entry whose name is not a valid local name (for example one containing `:`) is skipped with a logged warning and can never sign in. SSO principals are refused by `/api/me/password` (403); an SSO session record is also dropped if its stored user does not match its identity.
- **Role rules** (`console/src/role-rules.js`, env `OIDC_ROLE_RULES`, a JSON list, validated at startup). Rules are checked top to bottom; the first match wins:
  `{"email": "a@x.com", "role": "admin"}` (exact, case-insensitive, ASCII only, and only when the identity has `emailVerified: true`), `{"domain": "x.com", "role": "operator"}` (matches the `hd` claim only, never the
  email's domain), `{"group": "PCL-Admins", "role": "admin"}` (exact, case-sensitive). An identity no rule matches is denied; there is no default role.
  A malformed rule stops the console at start with a message naming the rule.
- **SSO session revalidation.** SSO users have no `users.json` record, so their sessions are checked against the rule set instead: each session stores the
  identity and a hash of the rules it was created under, and is dropped on the next request if the rules changed (any change, including reordering) or no
  longer give the same role. SSO sessions also have their own absolute lifetime, `SESSION_SSO_ABSOLUTE_HOURS` (default 8, never longer than
  `SESSION_ABSOLUTE_HOURS`). Local sessions keep the per-user check described above. `createForIdentity` is the entry point used by the OIDC callback (below).
- **Sync token.** Still limited to `GET /api/relay/inputs`; a session of any provider is refused there (403), and the sync token is refused everywhere else.

## Single sign-on (OIDC)

One OpenID Connect provider per deployment (Google Workspace or Okta; setup guides: `docs/OIDC_GOOGLE_SETUP.md`, `docs/OIDC_OKTA_SETUP.md`). Off unless `OIDC_ISSUER`,
`OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and `OIDC_REDIRECT_URI` are all set; any `OIDC_*` variable without the rest stops the console at start
with a message naming what is missing. OIDC on with no `OIDC_ROLE_RULES` also stops it (nobody could sign in). Google additionally needs
`OIDC_HOSTED_DOMAIN`. Optional: `OIDC_SCOPES` (default `openid email profile`, must include `openid`) and `OIDC_PROVIDER_NAME` (the identity
namespace and button label; default `google`, `okta` or `oidc` from the provider type), `OIDC_PROVIDER_TYPE` (`google`, `okta` or `generic`) and `OIDC_GROUPS_CLAIM` (Okta/generic, default `groups`). Error messages and logs name variables, never the secret.

- **Flow.** `GET /auth/oidc/login` -> provider -> `GET /auth/oidc/callback` (both in `access.js` `PUBLIC_ROUTES`, 404 when OIDC is off).
  Authorization Code with PKCE (S256) through `openid-client` (the protocol is not hand-written). Discovery from the issuer; the discovered
  `issuer` must equal `OIDC_ISSUER`. ID tokens are verified against the provider's published keys (`jwks_uri`), and only RS256 and ES256 are
  accepted, so `alg: none` and HS256 (a token "signed" with the client secret) are refused. State, nonce, issuer, audience, expiry and PKCE
  are checked by the library. The token exchange uses the configured `OIDC_REDIRECT_URI` exactly (never the request's Host header).
- **Transaction.** State, nonce, PKCE verifier and the post-login path are kept server side (in memory, at most 1000, 10 minutes); the
  browser holds only a random 256-bit id in the `pcl_oidc` cookie. The callback takes the record (single use, even when it then fails) and
  deletes the cookie, so a replayed or injected callback (login CSRF) has nothing to match. A restart abandons logins in progress.
- **HTTPS.** Both routes obey the password-login rule: refused (403) over plain HTTP unless `PCL_ALLOW_INSECURE_LOGIN=1`. `OIDC_REDIRECT_URI`
  must be `https://` (http only with the dev flag) and must end in `/auth/oidc/callback`.
- **Who gets in** (`console/src/oidc-claims.js`, shared with later providers). Google: `email_verified` must be the boolean `true`, and the
  `hd` (hosted domain) claim must be present and one of `OIDC_HOSTED_DOMAIN`. A personal Google account has no `hd` and is denied; an account
  of another Workspace is denied even if an email rule would match it. Other providers: an unverified email is dropped, so it cannot match
  an email rule, and `hd` is ignored. For those issuers an email rule therefore trusts that provider's own `email_verified` claim: only
  use email rules with a provider whose administrators control (or verify) the email addresses it asserts. **Okta (Stage 4):** the claim rules are chosen by `OIDC_PROVIDER_TYPE`. An explicit value always wins;
  otherwise the type is inferred from the issuer host (`*.okta.com`, `*.oktapreview.com`, `*.okta-emea.com`, or Google's issuer). The inference is a
  convenience, not a security control: it only selects which claim rules apply, and the role rules still decide who gets in (an unknown host is
  `generic`, which behaves like Okta). Google-only checks (`hd`, `OIDC_HOSTED_DOMAIN`, verified email required) apply only to type `google`;
  `OIDC_HOSTED_DOMAIN` on another type stops startup (hd is never trusted or required there), and Google rejects `OIDC_GROUPS_CLAIM`. For
  Okta/generic the configured top-level claim (default `groups`) must be absent or a JSON list of strings; any other type is denied
  (`groups_invalid`). Entries follow the identity rules (no control, bidi or zero-width characters, else `bad_claims`), more than 200 are truncated, and
  rules match group names exactly and case-sensitively. A missing groups claim means no groups, so a groups-only rule set denies the user (the
  usual cause is the claim not being added to the ID token on the Okta authorization server; see the setup guide). An email rule matches only
  with `email_verified: true`. Prefer group rules for Okta. Then the role rules decide; an identity no rule maps is denied. The subject is the provider's stable
  `sub`, so the console user is `google:<sub>`; `GET /api/me` also returns `provider`, `email` and `name`.
- **Session.** A successful login creates an SSO session and only then destroys any session the browser presented (a refused attempt
  leaves an existing session alone); the new session is a Stage 1 cookie (Max-Age =
  `SESSION_SSO_ABSOLUTE_HOURS`, default 8). Role changes for SSO users take effect when the rules change (every SSO session is then dropped)
  or at the next login. SSO sessions get the same CSRF and origin checks as password sessions. `POST /api/me/password` answers 403
  ("managed by Google") for them; they never resolve to a local account.
- **Revoking access now.** `POST /api/sessions/<provider:subject>/revoke` (admin only, audited as `sessions.revoke`) ends every session of
  that SSO identity at once, without waiting for `SESSION_SSO_ABSOLUTE_HOURS`. It does not stop a new sign-in: also remove or suspend the
  person at the provider, or change the role rules. Local accounts are revoked by deleting them or changing their role or password.
- **Redirects.** The only post-login destination is `returnTo` on the login URL, and only a same-origin relative path; anything else becomes `/`.
  It is checked before and after URL normalization (dot segments such as `/..//evil.example` normalize to `//evil.example`, a
  different host): no scheme or host, no leading `//`, no backslash, no encoded `/` or `\`, no control characters, not back into `/auth/` or `/login`.
- **Throttling and audit.** OIDC has its own per-address limiters, never consulted for password login, Basic, Bearer or `/api`:
  login starts (30 a minute) and failed callbacks (20 in 10 minutes locks the OIDC routes for 5 minutes; a successful OIDC login resets
  it). A cross-site page firing cookieless callbacks, or a provider outage, can therefore at worst pause single sign-on from that address,
  never lock out Companion or password users. Requests to the provider time out after 10 seconds (error page, no hang). Audit entries have `via: "oidc"`: `login.success` (actor `provider:subject`, role, email), `login.failure`
  and `login.lockout` (with a short reason such as `hd_missing`, `email_not_verified`, `unmapped`, `no_transaction` or the library's
  protocol error). Tokens are never logged or audited; protocol errors keep only the library's message and code.
- **Malformed URLs.** A path segment with malformed percent-encoding (e.g. `%E0%A4%A`) is a 400 on every route, and an audited route
  still writes its audit line (the raw segment is recorded as the target).
- **Dependency.** `openid-client` (and its two dependencies, `jose` and `oauth4webapi`, same author) is the console's only runtime npm
  dependency, pinned by `package-lock.json` and installed with `npm ci --omit=dev --ignore-scripts` in the image. It is loaded only when OIDC is on.

## Hardening (Stage 5)

Review: `docs/AUTH_SECURITY_REVIEW.md`. Rollout, topologies and recovery: `docs/AUTH_ROLLOUT.md`.

- **SSO only.** `PCL_DISABLE_PASSWORD_LOGIN=1` turns local password sign-in off once SSO is proven: `POST /login` answers 403 before
  any password check (counted per address, audited `login.failure` with reason `password_login_disabled`), HTTP Basic is refused
  without a challenge (such refusals do not count towards any lockout and are audited at most once a minute per address, so a
  stale tab cannot lock Companion's address), local-account cookie sessions stop resolving, and the login page shows only the SSO button. The API key and
  the relay sync token are not affected. The console refuses to start with this flag and no OIDC configured.
- **Break-glass.** `PCL_PASSWORD_LOGIN_UNTIL=<ISO time with zone>` (at most 24 hours ahead, else the console refuses to start)
  re-opens `POST /login` for local **admin** accounts only, over HTTPS only, until that time. Basic stays off. When the time passes
  the form disappears and break-glass sessions stop working. Each use is audited (`detail.breakGlass`) and logged at error level.
- **Provider logout.** `OIDC_END_SESSION=1` (off by default): signing out of an SSO session also returns the provider's
  `end_session_endpoint` URL (from discovery) with `id_token_hint`, `client_id` and `post_logout_redirect_uri`, and the UI follows it.
  `OIDC_POST_LOGOUT_REDIRECT_URI` defaults to `<origin of OIDC_REDIRECT_URI>/login` and must be that same origin, so it is never an
  open redirect; it is never taken from the request. A provider without the endpoint (Google), or one that cannot be reached, gives
  a local logout. The ID token is never returned by any route or audited.
- **Who is signed in.** `GET /api/sessions` (admin): user, provider, role, created, last seen, expiry. No ids, hashes or tokens.
  Use it to find the `provider:subject` for `POST /api/sessions/<name>/revoke`.
- **SSO switched off or changed.** An SSO session is valid only for the provider currently configured: unsetting `OIDC_*` (or
  switching provider) ends every SSO session at its next request, including sessions restored from `SESSIONS_FILE`.
- **Provider type.** The Google issuer requires `OIDC_PROVIDER_TYPE=google` (or unset) and type `google` requires the Google issuer;
  domain rules are refused for non-Google types (they match the Google `hd` claim only).
- **Client address.** The rightmost `X-Forwarded-For` entry from a trusted proxy is used only if it is an IP address; otherwise the
  TCP peer.
- **Start-up warnings.** The console logs an error when browser sign-in is on but `TRUST_PROXY` is unset (the listener is plain
  HTTP, so the login page would refuse everyone), when `TRUST_PROXY=1` has no `PCL_TRUSTED_PROXIES`, and for the break-glass state.
- **Internal listeners.** `console/test/compose-ports.test.js` fails if `deploy/docker-compose.yml` or `deploy/dmz/docker-compose.yml`
  publishes the switcher (8092), egress (8091) or relay status (8090) port.

## Secrets at rest

- `pipelines.json`, `users.json` and the audit files are written with mode 0600 (a looser pre-existing `pipelines.json`/`users.json` is tightened on start).
  They live on the data volume that only the console (rw), egress and switcher (read-only) mount.
- **Optional encryption:** set `PCL_SECRETS_KEY` (`openssl rand -base64 32`; 64 hex characters also work) on **both the console and pcl-egress**
  (the compose file passes it to both). Stream keys, SRT passphrases and HLS header values are then stored as `enc:v1:<base64(iv|tag|ciphertext)>`
  using AES-256-GCM with a fresh random IV per value; names, URLs and everything else stay readable. The switcher never reads output secrets.
- **Migration is transparent:** with the key set, the next start rewrites a plaintext file encrypted (log line `encrypted stored secrets`). Plain files are always
  readable. To go back, unset the key only after decrypting (there is no automatic downgrade: a keyless console refuses an encrypted file instead of
  losing keys). A wrong key or a modified value fails the load with `wrong PCL_SECRETS_KEY or the file was modified`; nothing secret is printed.
- Keep the key somewhere other than the backup of `data/` (for example the `.env` on the host, not copied with the data volume). Losing it loses the stored keys, not the pipelines.
- `inputs.json` (camera passphrases) is still plaintext mode 0600; the relay reads it. Extending the box to it is straightforward but the relay is a separate image (open question).

## Network

In `deploy/docker-compose.yml`:

| Network | Internet | Who |
|---|---|---|
| `default` (`internal: true`) | none | every service (service-to-service traffic) |
| `edge` (NAT disabled) | none | `pcl-console`, `pcl-proxy`, `pcl-relay` (and OME with the backhaul override): anything that publishes a host port |
| `egress-out` | yes | `pcl-egress` only |

Docker cannot publish ports from an `internal` network, so services with published ports also join `edge`, a normal bridge with
`com.docker.network.bridge.enable_ip_masquerade: "false"`. Inbound traffic to published ports works, but a container cannot open outbound
connections through it (no NAT). Verified on the build host: from `edge` containers `fetch('https://1.1.1.1')` and `wget` time out, from `pcl-egress` it succeeds.
`pcl-switcher` and OME are only on `default`.

### Proposed change for the live `~/stack/docker-compose.yml` (not applied; review first)

The live stack puts everything on the shared external `ai-network` (with Tailscale sidecars and other unrelated services), so the console, OME and relay can all reach the internet today.
Create three new networks and move only the PConAir Link services:

```diff
 networks:
   ai-network:
     external: true
+  pcl-internal:           # service-to-service only, no route out
+    internal: true
+  pcl-edge:               # published ports, NAT off => no route out
+    driver_opts:
+      com.docker.network.bridge.enable_ip_masquerade: "false"
+  pcl-egress-out:         # the single route to the internet
+    driver: bridge
@@ ovenmediaengine:
-    networks:
-      - ai-network
+    networks:
+      - pcl-internal
+      - pcl-edge            # only because 192.168.1.60:9999/udp is published for the DMZ relay
@@ pcl-console:
-    networks:
-      - ai-network
+    networks:
+      - pcl-internal
+      - pcl-edge            # 3020 stays published for Companion until it speaks HTTPS
@@ pcl-relay:
-    networks:
-      - ai-network
+    networks:
+      - pcl-internal
+      - pcl-edge
@@ pcl-egress:
-    networks:
-      - ai-network
+    networks:
+      - pcl-internal
+      - pcl-egress-out
+  pcl-proxy:                # new, see deploy/proxy (or reuse your existing reverse proxy)
+    build: /home/tom/dev/SRT_Recorder/deploy/proxy
+    networks: [pcl-internal, pcl-edge]
+    ports: ["8443:8443"]
+    environment: [PROXY_PUBLIC_HTTPS_PORT=8443, "PROXY_CERT_SAN=DNS:srt.pconair.com,IP:192.168.1.60"]
+    volumes: [/home/tom/stack/pcl-console/certs:/certs]
```

Things that need a decision before applying (found while reading the live file):

1. The live console polls the DMZ relay's status at `RELAY_STATUS_URL=http://100.126.8.2:8090` (tailnet address). From `pcl-internal`/`pcl-edge` that route no longer exists. Either give the
   console a fourth, firewalled network (`DOCKER-USER` rule allowing only `100.126.8.2:8090`), or run a tiny TCP forwarder on `pcl-egress-out` for that one address, or drop relay status for the remote relay.
2. Any Tailscale sidecar that fronts the console or OME (`ts-ovenmediaengine`, the Office/console serve) must also join `pcl-internal`; the sidecar keeps its own internet access through `ai-network`.
3. `pcl-switcher` (when deployed live) joins `pcl-internal` only.
4. Recreating containers on new networks restarts the console, relay and egress; do it between shows. Cameras reconnect on their own; pipelines marked enabled restart.

## Upgrading the live deployment

1. Merge, then `cd ~/dev/SRT_Recorder && git pull`. Rebuild: `cd ~/stack && docker compose build pcl-console pcl-egress && docker compose up -d pcl-console pcl-egress` (between shows).
2. First start creates `pcl-console/data/users.json` (admin `engineer`, the current `PCL_CONSOLE_PASSWORD`) and `audit/audit.jsonl`. Nothing else is required: the same login works.
   Companion keeps its API key and every route it uses. Check: `docker logs pcl-console | grep users`.
3. Sign in, create personal accounts (`POST /api/users`), give crew `operator`, then stop sharing the `engineer` password.
4. HTTPS: add the proxy (diff above), open `https://<host>:8443`, set `PCL_TRUST_PROXY=1` on `pcl-console`, install a real certificate when you have one.
5. Optional: generate `PCL_SECRETS_KEY`, add it to the console **and** egress environments, restart both; confirm `grep -c enc:v1 data/pipelines.json` > 0.
6. Network lockdown last, after the items above work, using the diff above and the decisions listed.
7. Rollback: the previous images still read `pipelines.json` as long as `PCL_SECRETS_KEY` was never set (an encrypted file is not readable by older versions: decrypt first by running the new console with the key and a one-off script, or restore the file from backup).
