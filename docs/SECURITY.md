# Security

How the console is protected, who may do what, what gets written to the audit log, and how to upgrade the
live deployment. Part of the Phase 4 security gate ([RESTREAM_PLAN.md](RESTREAM_PLAN.md)).

## Threat model (summary)

| Asset | Threat | Control |
|---|---|---|
| Stream keys, SRT passphrases (YouTube/Facebook/camera) | Read by someone who should only run the show | Roles: only `admin` can change outputs/inputs. API responses never contain a stored key (hint only). Audit lines are redacted. |
| Show control (start/stop, cut, take) | Unauthenticated or CSRF'd request | Per-user scrypt passwords, `X-C2C-Request` header for browser Basic auth, failed-login lockout, per-caller rate limit on control routes. |
| Accountability | "Who cut to the placeholder?" | Audit log with the person's name; failover recorded from switcher status. |
| Credentials on the wire | LAN sniffing | HTTPS proxy in front of the console (see HTTPS section). |
| Lateral movement from a compromised container | Exfiltrating keys to the internet | Only `c2c-egress` has outbound internet (see Network section). |
| Keys on disk | Stolen disk/backup | `pipelines.json` mode 0600; optional AES-256-GCM encryption of secrets (see At rest). |

Out of scope: a hostile root user on the host, and a malicious admin (admins can see key hints and replace keys by design).

## Accounts and roles

Accounts live in `users.json` (in the console data volume, mode 0600). Passwords are hashed with `crypto.scrypt`
(N=16384, per-user random salt) and compared in constant time; unknown user names cost the same time as wrong passwords.
Minimum 12 characters. Browsers keep using HTTP Basic, so there is no session or cookie to steal; Companion keeps using
the Bearer `C2C_API_KEY`.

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
Browser requests need `X-C2C-Request: 1` on every non-GET.

### Migration of the live deploy

On first start with no `users.json`, the console creates one `admin` named `CONSOLE_USER` (default `engineer`) with
`CONSOLE_PASSWORD` (`C2C_CONSOLE_PASSWORD`). Nothing to do: the existing login keeps working, now as an admin.
After that, `users.json` is authoritative: changing `C2C_CONSOLE_PASSWORD` later no longer changes the password
(the console logs `CONSOLE_PASSWORD no longer matches...`). To recover a lost admin password, set `C2C_RESET_ADMIN=1`
and the new `C2C_CONSOLE_PASSWORD`, restart the console once, then unset `C2C_RESET_ADMIN`.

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
in `C2C_TRUSTED_PROXIES`** (comma list of IPs, IPv4/IPv6 CIDRs and/or host names, e.g. `c2c-proxy` in compose). Host names are resolved at start and every 30 s, so a recreated proxy container keeps working.
A client that connects to the console directly (for example Companion on the published plain-HTTP port) is an ordinary peer: its forwarded headers are ignored, so it cannot rotate its address to dodge the
login lockout or spoof the audit log. `TRUST_PROXY=1` with an empty list trusts nobody and the console logs an error at start.

## Rate limiting

Every non-GET API call counts against a per-caller limit (120 per minute per user or API key, then 20 s lockout with `Retry-After`),
implemented with `throttle.js`. Failed logins are limited per client address as before (8 failures in 10 minutes locks that address for 5).
Failed logins are also limited **per account name** (20 failures in 10 minutes locks that account for 5 minutes, even for the right password), so a guess spread over many addresses against one account is slowed; the cost is that someone can lock a known account out for 5 minutes, which is audited as `login.lockout`.
Uploads keep their own limiter (10 per minute, 2 at once) and are admin-only; the size limit is enforced while streaming.
