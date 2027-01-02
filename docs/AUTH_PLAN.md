# Web UI login: sessions, then OIDC (Google Workspace now, Okta later)

> **Status (2027-01-02):** Stages 1-5 are built and merged to main (#94, #95, #98, #99). What is left is rollout, not code: see docs/AUTH_ROLLOUT.md for the runbook, docs/OIDC_GOOGLE_SETUP.md and docs/OIDC_OKTA_SETUP.md for the provider setup, and docs/AUTH_SECURITY_REVIEW.md for the final review. The text below is the original plan, kept as design history.

## Starting point
- The console already has auth: HTTP Basic in the browser, Bearer API key for Companion.
- Per-user accounts in users.json, scrypt hashes, admin/operator roles, audit log, lockout, CSRF header.
- Details are in docs/SECURITY.md and console/src/access.js (the route table).
- The gap is the experience (no login page, no logout) and single sign-on.

## Design decisions
- One generic OIDC client, configured per provider. Google and Okta are config, not separate code paths.
- Sessions are provider-agnostic: after any login the console issues its own cookie session.
- Role mapping is a config rule list, because the providers differ:
  - Google ID tokens carry no groups, so map by exact email, or by domain (hd claim) to a default role.
  - Okta carries a groups claim, so map group names to roles.
- Unmapped identities are denied, never defaulted to a role.
- Local password login stays as break-glass, with a flag to disable it later.
- Basic and Bearer keep working throughout, so Companion and scripts are never broken.
- The relay sync token stays limited to GET /api/relay/inputs in every stage. A session or OIDC login must not be able to use the sync route, and the token must still be refused everywhere else. Each stage keeps (or adds) tests for both, and the relay's lockout on bad tokens must keep working.
- Use a vetted library (openid-client), not hand-rolled OIDC. It is a new dependency: add it to console/package.json with the lockfile, Node >=22.
- Every cookie session is ambient credentials, so it gets the same CSRF protection Basic has today (see Stage 1).
- SSO identities are namespaced (provider:subject, e.g. google:alice@example.com) so they never collide with local usernames in users.json, throttle keys, audit or the x-pcl-actor header.
- Sessions are revoked per user, not globally: every request re-reads the user record, so removal, role change or password change ends that user's sessions at once (as built in Stage 1, PR #94). Other users stay signed in.

## Before Stage 1 starts
- Open question 1 is answered (see below): deploy topology is tailscale serve -> console, not the pcl-proxy in deploy/.
- Cookies: set Secure whenever the request is HTTPS via a trusted proxy; the Secure flag must never depend on an untrusted X-Forwarded-Proto.
- Homelab: set TRUST_PROXY=1 and PCL_TRUSTED_PROXIES to the address tailscale serve arrives from (verify it, since Docker NAT may show the bridge gateway), so Secure cookies and client IPs work.
- Companion stays on the LAN over plain HTTP :3020 with its Bearer key, so do NOT rebind to 127.0.0.1. Instead the cookie login (POST /login, OIDC) must refuse to run over non-HTTPS unless a dev flag is set, so browser sessions only work via the tailnet HTTPS URL. Bearer on the LAN is unchanged. Consider binding :3020 to the LAN interface IP only (not all interfaces) as a later hardening.
- DONE: origin/feat/console-auth-hardening is already merged into main; no overlap.
- DONE: switcher (8092) and egress (8091) status listeners are not published on the host; only the egress UDP output range is. (Host :8091 is qBittorrent, unrelated.)
- DONE: open question 2 answered (one deployment per client); OIDC config stays a single provider per deployment.

## Models per stage (orchestrator: Claude in the main session)
- Stage 1 Session core: sonnet (well-specified; the orchestrator reviews the CSRF and revocation tests closely).
- Stage 2 Provider seam: sonnet (refactor plus a pure mapping module).
- Stage 3 Generic OIDC: opus (security-critical protocol work).
- Stage 4 Okta: sonnet (config and docs on top of Stage 3).
- Stage 5 Hardening and rollout: opus (the security review pass).
- Stages run in order, one at a time, since each depends on the last. After each, the orchestrator reviews the PR diff with an opus reviewer before asking you to merge.

## How agents work this plan
- Each stage gets one agent and one branch (auth/stage-N-name) and one PR.
- Stages depend on earlier ones; the user merges PRs, not the agents.
- Stacked PRs: so work can continue while merges wait, Stage N branches from the Stage N-1 branch, and its PR targets the Stage N-1 branch. The user merges in order (1, 2, 3...) and retargets or rebases the next PR onto main as each lands.
- Test-first: write failing tests, then implement. Keep 80%+ coverage on new code.
- Each agent updates docs/SECURITY.md for its own stage only, to avoid merge conflicts.
- Every route change must update console/src/access.js; test/access.test.js enforces this.

## Stage 1: Session core (password login)
- Add a session store: random 256-bit ids, idle and absolute timeouts, in-memory with a file-backed option.
- Add POST /login, POST /logout, GET /api/me, and a login page in console/public.
- Cookie: HttpOnly, SameSite=Lax, Secure whenever HTTPS is established via a trusted proxy. Login refuses to run over plain HTTP unless an explicit dev flag is set (Companion's Bearer path on the LAN is unaffected).
- Reuse users.verify, throttle and audit.
- CSRF: the guard is currently `principal.kind === 'basic'` in console/src/app.js (gate), console/src/routes/pipelines.js and console/src/routes/media.js. Extend all three to kind 'session', and add a test that fails if a new principal kind skips it.
- For session requests also validate Origin (or Sec-Fetch-Site) on non-GET; SameSite=Lax alone is not enough.
- Revocation: per user. Each request re-reads the user record; removal, role change and password change end that user's sessions immediately.
- Basic and Bearer still accepted. Audit entries record via: session.
- Rewrite the "no sessions or cookies" statements in docs/SECURITY.md (around lines 23 and 122).
- State the restart behavior: in-memory sessions end on restart; say whether file-backed is the default.
- Done when: login, logout, expiry, lockout, CSRF (all three guard sites, plus Origin check) and user-removal revocation tests pass; UI works without the Basic prompt.

## Stage 2: Identity provider seam
- Refactor auth so authenticate(request) tries providers in order: bearer, sync, session, basic.
- The signature changes: createAuthenticator currently takes only headers, and sessions need cookies, so it takes the request. Decide what happens to the Basic digest cache and to the legacy authenticate(headers, config) helper (migrate or remove it).
- Define the identity shape: provider, subject, email, name, groups.
- Define how an identity becomes a principal { kind, user, role }: user is namespaced (provider:subject) and used consistently for audit, throttle keys and x-pcl-actor. Test that an SSO name cannot collide with a local username.
- Add the role-mapping module with the rule list above, fully unit tested.
- Make session revalidation provider-aware (found in the Stage 1 review): sessions.js resolve() calls users.view(rec.user), which only works for local users. A namespaced SSO identity such as google:alice@x has no users.json record, so every OIDC session would be dropped on first use. Give each session record a provider. Local sessions keep the per-user stamp check. SSO sessions revalidate against the role-rule set (version or hash) plus a shorter absolute lifetime. Test both paths.
- No new login method yet. Pure refactor plus the mapping engine.
- Done when: existing tests pass (changes limited to the authenticator signature) and mapping tests cover allow, deny, and precedence.

## Stage 3: Generic OIDC login (Google Workspace first)
- Authorization Code + PKCE via openid-client. Validate state, nonce, issuer, audience, expiry; use discovery for signing keys and pin the allowed algorithms.
- Keep state, nonce and the PKCE verifier in a short-lived signed cookie (or the server-side store) across the redirect; delete it on callback. Note SameSite=Lax is fine for the top-level redirect back.
- Role changes for OIDC users apply at next login; set a session absolute timeout short enough that this is acceptable, or re-evaluate rules on a refresh interval.
- Routes: GET /auth/oidc/login and /auth/oidc/callback. Successful login creates a Stage 1 session.
- Config via env: OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_REDIRECT_URI, OIDC_ROLE_RULES.
- Google specifics: issuer https://accounts.google.com, require email_verified, enforce the hd claim.
- Write a short setup guide for creating the Google Cloud OAuth client (internal user type).
- Test against a mock OIDC server in CI; do a manual run against the real Workspace account.
- Done when: a Workspace user signs in, gets the mapped role, and an outside Google account is denied.

## Stage 4: Okta support
- No new code path expected: Okta is the same OIDC client with a different issuer and group rules.
- Add the groups claim handling and group-to-role rules (PCL-Admins, PCL-Operators).
- Add an Okta setup guide: app integration, groups claim on the authorization server, redirect URI.
- Add provider-labelled login buttons so a deployment can offer one or several providers.
- Test with a mock issuer that emits groups; verify against a free Okta developer tenant.
- Done when: switching a deployment from Google to Okta is env changes only.

## Stage 5: Hardening and rollout
- Optional OIDC end-session logout; session revocation on role change or user removal.
- Option to disable local password login once SSO is proven; keep a documented recovery path.
- Confirm HTTPS proxy settings so Secure cookies work; review trust-proxy and client IP handling.
- Re-verify the switcher and egress status listeners are internal-only (first checked before Stage 1).
- Final pass: security review, update README env table and docs/OPERATIONS.md, live deploy notes.
- Done when: a security-reviewer pass has no CRITICAL or HIGH findings.

## Open questions
- ANSWERED: Is the console reached directly or only through the HTTPS proxy in deploy/?
  - Homelab today: no pcl-proxy. Tailscale serve terminates HTTPS at https://skullai.tail4e3a9d.ts.net:8444 and proxies to 127.0.0.1:3020; access is tailnet-only.
  - But the console is also published on 0.0.0.0:3020 (plain HTTP, LAN-wide), and TRUST_PROXY is unset.
  - Consequences: isHttps() is false behind tailscale serve (no Secure cookie), and client IP/throttle/audit see the proxy address, not the user.
- ANSWERED: one deployment per client. Each client provides dedicated compute, with its own env and config.
  - Stage 3 uses a single OIDC provider config per deployment (OIDC_* env vars); no provider list, no tenant IDs.
  - Stage 4's provider-labelled login buttons are still useful when one client offers more than one provider, but multi-tenancy is out of scope.
- Should Companion keep the single shared API key, or get per-client keys later?
- ANSWERED: the DMZ relay has no UI (headless; /status on an unpublished port), so it needs no login. It reads the console via the sync token, a machine credential like Companion's key.
- ANSWERED: Companion keeps a single shared API key.
