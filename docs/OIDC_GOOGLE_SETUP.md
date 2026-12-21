# Google Workspace sign-in for the PConAir Link console

This guide is for the IT admin of the organization that runs the console. When you finish, people in your Google
Workspace can sign in with their work Google account. Personal Google accounts, and accounts from other organizations,
are refused. Password sign-in keeps working alongside it.

You need:
- A Google Workspace (not a personal Gmail account) and a Google Cloud project you can administer.
- The console reachable over **HTTPS** at a fixed address, for example `https://console.example.com`. Single sign-on is
  refused over plain HTTP. Behind a proxy (pcl-proxy, `tailscale serve` and similar), set `PCL_TRUST_PROXY=1` and
  `PCL_TRUSTED_PROXIES` (see docs/SECURITY.md, "Sessions and the login page").

## 1. Create the OAuth client in Google Cloud

1. Open https://console.cloud.google.com/ and select (or create) a project for the console.
2. **APIs & Services -> OAuth consent screen** (also called **Google Auth Platform -> Branding / Audience**):
   - User type: **Internal**. Only accounts in your Workspace can then use the app, and Google needs no app review.
   - App name: `PConAir Link`. Support email: your IT address.
   - Scopes: add `openid`, `.../auth/userinfo.email` and `.../auth/userinfo.profile`. Nothing else.
3. **APIs & Services -> Credentials -> Create credentials -> OAuth client ID**:
   - Application type: **Web application**. Name: `PConAir Link console`.
   - Authorized JavaScript origins: leave empty.
   - Authorized redirect URIs: exactly `https://<console address>/auth/oidc/callback`, for example
     `https://console.example.com/auth/oidc/callback`. It must match `OIDC_REDIRECT_URI` character for character
     (scheme, host, port, path; no trailing slash).
4. Copy the **Client ID** and **Client secret**. Treat the secret like a password: keep it in the deployment's `.env`
   only (mode 0600), never in a ticket, chat or repository.

## 2. Configure the console

In `deploy/.env` (the compose file passes these to the console as `OIDC_*`):

```bash
PCL_OIDC_ISSUER=https://accounts.google.com
PCL_OIDC_CLIENT_ID=1234567890-abcdef.apps.googleusercontent.com
PCL_OIDC_CLIENT_SECRET=GOCSPX-...
PCL_OIDC_REDIRECT_URI=https://console.example.com/auth/oidc/callback
# Your Workspace domain(s): the hd claim must be one of these. Comma separated.
PCL_OIDC_HOSTED_DOMAIN=example.com
# Who gets which role (first match wins; no match = refused). Single quotes keep the JSON intact.
PCL_OIDC_ROLE_RULES='[{"email":"it-admin@example.com","role":"admin"},{"domain":"example.com","role":"operator"}]'
```

Optional: `PCL_OIDC_SCOPES` (default `openid email profile`), `PCL_OIDC_PROVIDER_NAME` (default `google`; it prefixes
user names in the audit log, e.g. `google:1098...`), `PCL_SESSION_SSO_ABSOLUTE_HOURS` (default 8).

Then `docker compose up -d pcl-console`. The console log says `[auth] OIDC sign-in on: google (...)`. If a setting is
wrong or missing the console does not start and the log names the variable.

### Role rules

Rules are checked top to bottom and the first match wins. There is no default role: an account no rule matches is refused.

| Rule | Matches |
|---|---|
| `{"email": "alice@example.com", "role": "admin"}` | that address exactly (case does not matter) |
| `{"domain": "example.com", "role": "operator"}` | everyone whose Workspace (`hd` claim) is `example.com`; never decided from the email text |
| `{"group": "PCL-Admins", "role": "admin"}` | a group claim (Google does not send groups in sign-in tokens; used with Okta) |

Examples:
- Everyone in the Workspace is an operator, two named admins:
  `[{"email":"a@example.com","role":"admin"},{"email":"b@example.com","role":"admin"},{"domain":"example.com","role":"operator"}]`
- Only named people may sign in: list only `email` rules.

Changing the rules (and restarting the console) signs out every single sign-on session, so new roles apply at once.

## 3. Test it

1. Open `https://<console address>/login`. A **Sign in with Google** button appears above the password form.
2. Sign in with a Workspace account a rule maps. You land on the console; the badge at the top shows your email and role.
3. In a private window, try a personal `@gmail.com` account: it must be refused with "personal accounts cannot sign in".
4. Try a Workspace account that no rule maps (if your rules allow only named people): it must be refused with
   "not allowed to use this console".
5. As an admin, check the audit log (`GET /api/audit?action=login.failure`, or the audit file on the data volume): each attempt has
   `via: "oidc"` and a reason.

## Troubleshooting

| Symptom | Cause |
|---|---|
| Google shows `redirect_uri_mismatch` | The redirect URI in Google Cloud and `PCL_OIDC_REDIRECT_URI` differ (check http/https, port, trailing slash). |
| "Sign-in needs a secure (https://) connection" | The console does not see the request as HTTPS: set `PCL_TRUST_PROXY=1` and `PCL_TRUSTED_PROXIES` for your proxy. |
| "This account belongs to another organization" | The account's Workspace is not in `PCL_OIDC_HOSTED_DOMAIN`. |
| "Sign-in unavailable" | The console cannot reach `accounts.google.com` (outbound HTTPS blocked, DNS). |
| "This sign-in expired or was already used" | The login took longer than 10 minutes, was restarted in another tab, or the console restarted meanwhile. Start again. |
| Google says the app is blocked / `org_internal` | The account is outside the Workspace that owns the Cloud project (Internal user type). Expected for outsiders. |

Security details (what is checked and logged): docs/SECURITY.md, "Single sign-on (OIDC)".

Notes: Google publishes no end-session endpoint, so `PCL_OIDC_END_SESSION=1` changes nothing for Google (Sign out is local). `OIDC_PROVIDER_TYPE`, if set,
must be `google` for this issuer. To make the console SSO-only later, see `docs/AUTH_ROLLOUT.md` section 6.
