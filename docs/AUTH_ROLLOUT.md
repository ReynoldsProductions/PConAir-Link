# Console sign-in: rollout runbook and live deploy notes

How to land the console auth work (stages 1-5) and switch a deployment to the login page and single sign-on, without
breaking Companion. Background: `docs/SECURITY.md` (design), `docs/AUTH_SECURITY_REVIEW.md` (final review),
`docs/OIDC_GOOGLE_SETUP.md` and `docs/OIDC_OKTA_SETUP.md` (provider setup). All environment variables are listed in the
README ("Sign-in settings").

## 1. Merge order (stacked PRs)

Each stage's PR targets the previous stage's branch. Merge strictly in order, retargeting the next PR to `main` each time:

| Order | PR | Branch | After merging |
|---|---|---|---|
| 1 | #94 Stage 1 sessions | `auth/stage-1-sessions` | Retarget #95 to `main` (`gh pr edit 95 --base main`) |
| 2 | #95 Stage 2 provider seam | `auth/stage-2-provider-seam` | Retarget #96 to `main` |
| 3 | #96 Stage 3 OIDC (Google) | `auth/stage-3-oidc` | Retarget #97 to `main` |
| 4 | #97 Stage 4 Okta | `auth/stage-4-okta` | Retarget the Stage 5 PR to `main` |
| 5 | Stage 5 hardening (this) | `auth/stage-5-hardening` | Done |

- Prefer "Create a merge commit" or "Rebase and merge" over squash for the stacked PRs: a squash rewrites the base, so the next PR
  then shows the earlier stages' commits again and needs `git rebase --onto main <old-base> <branch>` first.
- After each retarget, wait for CI (`Console tests`) on the retargeted PR before merging it.
- The stack branched from a `main` that predates some Dependabot merges. Expect a trivial conflict-free merge; if GitHub
  reports a conflict, rebase the PR branch on `main` and push with `--force-with-lease`.
- `.github/dependabot.yml` on `main` already has an `npm` entry for `/console` (weekly, minor and patch grouped), so
  `openid-client` and its two dependencies get updates once Stage 3 is on `main`. Nothing to add. Check after the merge that the
  first Dependabot run lists `/console`.

## 2. Supported topologies

The console listener is always plain HTTP on :3020. Browser sign-in (password or SSO) is refused unless the request is
HTTPS: a TLS socket (never, today) or `X-Forwarded-Proto: https` from a peer that is in `PCL_TRUSTED_PROXIES` while
`TRUST_PROXY=1`. Forwarded headers from any other peer are ignored. The client address used for lockouts and audit is the
rightmost `X-Forwarded-For` entry from a trusted peer (only if it is an IP address), else the TCP peer.

**(a) `deploy/proxy` (pcl-proxy, nginx).** TLS on `PROXY_HTTPS_PORT` (default 8443); port 8080 only redirects. Set
`PCL_TRUST_PROXY=1`; the compose file already sets `PCL_TRUSTED_PROXIES=pcl-proxy` (re-resolved every 30 s). The proxy overwrites
both forwarded headers. `OIDC_REDIRECT_URI=https://<host>:8443/auth/oidc/callback`.

**(b) `tailscale serve` in front of the console on a Docker bridge (homelab).** `tailscale serve` terminates HTTPS on the
tailnet name (`https://skullai.tail4e3a9d.ts.net:8444`) and proxies to `http://127.0.0.1:3020`. That loopback connection goes
through Docker's userland proxy, so inside the container it arrives from the **bridge gateway**, not from 127.0.0.1. Settings:

```
TRUST_PROXY=1
PCL_TRUSTED_PROXIES=172.19.0.1      # the exact gateway of the console's network: docker network inspect <net> -f '{{(index .IPAM.Config 0).Gateway}}'
```

- Use the exact address, never a CIDR of the bridge: other containers on that network have their own addresses and must not be trusted.
- LAN clients that reach the published :3020 keep their own IP addresses (iptables DNAT), so they stay untrusted.
- What "trust the gateway" means: any process on the host, and any container that reaches the published port through the
  host (hairpin via docker-proxy), also arrives from the gateway and can set forwarded headers. The worst it can do is
  claim another client address (dodging the per-address lockout; the per-account lockout still applies) or make the
  console treat its own plain-HTTP request as HTTPS. It cannot read anyone else's cookie. The trust boundary is the host.
- Publish :3020 on IPv4 only (the default `${CONSOLE_BIND:-0.0.0.0}` does). If the port were also published on `[::]`,
  Docker's userland proxy would carry IPv6 LAN clients, and they too would appear as the gateway (trusted).
- Verify after deploy: `docker logs pcl-console` has no "need HTTPS" warning, the login page over the tailnet URL signs in,
  and the audit log's `ip` for that login is your tailnet address (100.x), not 172.19.0.1.

**(c) Direct LAN HTTP for Companion (Bearer only).** Companion keeps `http://<host>:3020` with its API key. Nothing changes for
it in any stage: Bearer is never cookie-based, never CSRF-checked and never affected by the password-login switch. Plain-HTTP
Basic for people still works until you turn password login off (section 6); the login page and SSO never work over this path.

At start the console logs an error if browser sign-in is on (password or SSO) but `TRUST_PROXY` is unset (`... need HTTPS,
but this listener is plain HTTP and TRUST_PROXY is unset`), and if `TRUST_PROXY=1` has an empty `PCL_TRUSTED_PROXIES`.

## 3. Build and deploy (homelab)

The live stack is `~/stack/docker-compose.yml` (builds from this repo). Do this between shows; it restarts the console
(in-memory sessions end; recordings and pipelines keep running in OME, switcher and egress).

```bash
cd ~/dev/SRT_Recorder && git switch main && git pull
cd ~/stack && docker compose build pcl-console && docker compose up -d pcl-console
docker logs --since 2m pcl-console | grep -E '\[(auth|config|sessions|users)\]'
```

Environment for `pcl-console` in the live compose (names as the console reads them; `deploy/docker-compose.yml` maps the
`PCL_`-prefixed `.env` names onto these):

| Step | Variables |
|---|---|
| HTTPS via tailscale serve | `TRUST_PROXY=1`, `PCL_TRUSTED_PROXIES=172.19.0.1` |
| Sessions (optional) | `SESSIONS_FILE=/data/sessions.json` to survive restarts; `SESSION_IDLE_MINUTES`, `SESSION_ABSOLUTE_HOURS` |
| SSO (Google) | `OIDC_ISSUER=https://accounts.google.com`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI=https://skullai.tail4e3a9d.ts.net:8444/auth/oidc/callback`, `OIDC_HOSTED_DOMAIN`, `OIDC_ROLE_RULES` |
| SSO (Okta) | as above with the Okta issuer, `OIDC_PROVIDER_TYPE=okta`, group rules, no `OIDC_HOSTED_DOMAIN`; optional `OIDC_END_SESSION=1` |
| SSO only (last) | `PCL_DISABLE_PASSWORD_LOGIN=1` |

## 4. Verify each login path

Run these after each step; stop and roll back if one fails.

1. **Companion (must never break):** a button press records; `curl -s -H "Authorization: Bearer $PCL_API_KEY" http://<lan-ip>:3020/api/status` returns 200.
2. **Relay sync token (DMZ):** the relay log shows a successful input sync; the token is still refused on any other route (`/api/status` returns 403).
3. **Basic over LAN HTTP** (until password login is off): `curl -u engineer:... http://<lan-ip>:3020/api/me` returns 200.
4. **Password login page** over `https://<tailnet-name>:8444/login`: sign in, the badge shows the user, Sign out returns to `/login`.
5. **Plain-HTTP login refused:** `http://<lan-ip>:3020/login` shows "Sign-in needs a secure (https://) connection".
6. **SSO:** the button appears ("Sign in with Google/Okta"); a mapped account gets its role; an unmapped one gets the "Sign-in failed" page and a `login.failure` audit entry.
7. **Admin views:** `GET /api/sessions` lists the signed-in people (no ids); `POST /api/sessions/<provider:sub>/revoke` ends one SSO person's sessions.
8. **Audit:** `docker exec pcl-console tail -n 20 /data/audit/audit.jsonl` shows `login.success` with your tailnet address as `ip`.

### Manual provider checks (need a person at the browser)

**Google Workspace** (`docs/OIDC_GOOGLE_SETUP.md`):

1. Workspace account matched by a rule: signs in, `GET /api/me` shows `provider: google`, the right role, and your email.
2. Personal `@gmail.com` account (private window): refused, audit reason `hd_missing`.
3. If available, another Workspace's account: refused, `hd_not_allowed`; a Workspace account no rule maps: refused, `unmapped`.
4. Change `OIDC_ROLE_RULES` and restart: existing SSO sessions end (sign in again).
5. Google has no end-session endpoint: with `OIDC_END_SESSION=1`, Sign out is still local only (expected).

**Okta** (free developer tenant, `docs/OIDC_OKTA_SETUP.md`):

1. Users in `PCL-Operators` and `PCL-Admins` get operator and admin; a user in neither group is refused (`unmapped`).
2. Remove the `groups` claim from the ID token: everyone is refused (the documented pitfall); put it back.
3. End-session: register `https://<console>/login` as the app's Sign-out redirect URI, set `OIDC_END_SESSION=1`, restart.
   Sign out: the browser goes to Okta, which ends the Okta session and returns to `/login`; signing in again asks for the Okta password.
4. Switch the deployment from Google to Okta by env only (section 3) and confirm `google:` sessions ended.

## 5. Rollback

- **Code:** redeploy the previous image (`docker compose build` from the previous commit, or keep the old image tag and
  `docker compose up -d pcl-console`). Data files stay compatible: `users.json` and the audit log are unchanged in format;
  `SESSIONS_FILE` records from these stages are ignored or dropped by older builds (sign in again).
- **Config:** unset the `OIDC_*` variables to turn SSO off (all SSO sessions end at the next request, even restored ones);
  unset `PCL_DISABLE_PASSWORD_LOGIN` to bring password login and Basic back; unset `TRUST_PROXY` to go back to plain HTTP
  (browser login stops; Basic and Bearer keep working).
- **Each PR on its own:** reverting Stage 5 alone is safe (it only adds options that default off); reverting Stage 3 or 4
  needs the later stages reverted first.

## 6. Turning password login off (SSO only) and break-glass recovery

Only after SSO has worked for every admin for a while:

1. Make sure at least two people have the admin role through a role rule, and that the local `engineer` admin's password
   is in the password manager (it is the break-glass account).
2. Set `PCL_DISABLE_PASSWORD_LOGIN=1` and recreate the console. The console refuses to start if OIDC is not configured.
3. Check: the login page shows only the SSO button; `POST /login` answers 403; Basic answers 401 (no browser prompt); Companion and
   the relay still work; local-account sessions ended.

What changes: no password sign-in for anyone (login page or HTTP Basic), local-account cookie sessions stop resolving, the
API key and sync token are unaffected. `users.json` stays as it is (break-glass accounts).

**Break-glass (IdP down or misconfigured).** Someone with shell access on the host:

1. Pick an end time no more than 24 hours ahead, with a zone, e.g. `PCL_PASSWORD_LOGIN_UNTIL=2026-05-01T18:00:00Z`.
   Add it to the console environment next to `PCL_DISABLE_PASSWORD_LOGIN=1` and recreate the console
   (`docker compose up -d pcl-console`). The log shows `BREAK-GLASS: password sign-in for local ADMIN accounts is open until ...`.
2. Sign in on the **HTTPS** login page with a local **admin** account (operators are refused; Basic stays off). Each
   such login is audited as `login.success` with `detail.breakGlass: true` and logged as `[auth] BREAK-GLASS password sign-in`.
3. Lost the admin password as well: also set `PCL_RESET_ADMIN=1` with a new `PCL_CONSOLE_PASSWORD` for that one restart
   (it re-applies the password to `CONSOLE_USER` and makes it admin), then remove `PCL_RESET_ADMIN`.
4. Fix SSO. At the end time the window closes on its own: the form disappears and break-glass sessions stop working.
   Remove `PCL_PASSWORD_LOGIN_UNTIL` at the next restart (the log reminds you).

If the HTTPS front end is down too (tailscale or pcl-proxy), the login page cannot work at all. Last resort: remove
`PCL_DISABLE_PASSWORD_LOGIN` and recreate the console; Basic over the LAN (`http://<lan-ip>:3020`) works again. Put it back
when HTTPS works. `PCL_ALLOW_INSECURE_LOGIN` is a development flag: do not use it for recovery on a deployment.

## 7. Companion unaffected checklist

- [ ] Companion connection still uses `http://<lan-ip>:3020` and the same API key (no change needed in any stage).
- [ ] `GET /api/status` with the key returns 200 after every deploy step; record start/stop works from a button.
- [ ] Turning on `TRUST_PROXY`, SSO, end-session or `PCL_DISABLE_PASSWORD_LOGIN` does not change the key's routes (the key
      is checked before cookies, needs no CSRF header, and is never a password login).
- [ ] The per-address lockout cannot lock Companion out because of browser sign-in failures from other addresses; SSO
      failures have their own limiter. A failed-key storm from Companion's own address can still lock that address (5 minutes).
- [ ] Do not bind :3020 to 127.0.0.1 while Companion uses the LAN address.

## 8. Live deploy notes

- The homelab runs without pcl-proxy: `tailscale serve` (HTTPS, tailnet only) -> `127.0.0.1:3020` -> Docker. Topology (b) above.
- The console is also published on `0.0.0.0:3020` (LAN, plain HTTP) for Companion. Later hardening: bind it to the LAN interface
  address only (`CONSOLE_BIND=192.168.1.60`) so it is not reachable on other host interfaces.
- `docs/SECURITY.md` "Proposed change for the live `~/stack/docker-compose.yml`" (network split) is still a proposal; it is
  independent of sign-in.
- The switcher (:8092) and egress (:8091) status listeners are not published in `deploy/docker-compose.yml` (enforced by
  `console/test/compose-ports.test.js`). Host :8091 on the homelab is qBittorrent (gluetun), unrelated. Re-check the live compose by
  hand when it changes: `docker ps --format '{{.Names}} {{.Ports}}' | grep -E 'pcl-(switcher|egress)'` must show no TCP ports.

## 9. Leftover items (LOW, not blocking)

From the stage reviews and the final review (`docs/AUTH_SECURITY_REVIEW.md`):

- Discovery metadata is cached for the life of the process: restart the console if the provider changes its endpoints (key rotation is handled).
- On Node 22 one unrelated test file (switcher client, "Promise resolution is still pending") fails; CI uses Node 24.
- Throttles track at most 1000 keys; with that many distinct live keys new ones are not tracked (needs many source addresses).
- Pending OIDC logins are capped at 1000; an attacker with many addresses can push out other people's in-progress logins (they start again).
- SSO sessions dropped by a rule change, a provider change or the window closing are not audited individually (the next request is a 401).
- Public `GET /login`, `/auth/providers` and the login assets have no rate limit (static, no secrets).
- With `OIDC_END_SESSION=1` and `SESSIONS_FILE`, the ID token (the logout hint) is stored in the sessions file (mode 0600).
- Plain-HTTP Basic on the LAN sends passwords in clear until password login is turned off or :3020 is bound to loopback.
- Nested group claims (e.g. `realm_access.roles`) are not supported; top-level claim names only.
