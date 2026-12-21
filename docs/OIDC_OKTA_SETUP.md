# Okta single sign-on setup

For the client's Okta administrator. PConAir Link uses the same OpenID Connect login for Okta as for Google: only the issuer, a provider
type and group rules differ. One Okta org per console deployment. The console must be reached over HTTPS.

## 1. Create the app integration

1. Okta Admin Console > Applications > Create App Integration.
2. Sign-in method: **OIDC - OpenID Connect**. Application type: **Web Application**.
3. Grant type: **Authorization Code** only (leave Refresh Token and Implicit off).
4. Sign-in redirect URI: `https://<console-host>/auth/oidc/callback` (exactly; the console never builds it from the request).
5. Sign-out redirect URI: `https://<console-host>/login` if you turn on provider logout (`PCL_OIDC_END_SESSION=1`, see below); otherwise
   leave it empty. Controlled access: assign the groups in step 3, not "Everyone".
6. Save, then copy the **Client ID** and **Client secret**.
7. On the app's General tab, make sure "Require PKCE as additional verification" is on if shown (the console always sends PKCE S256).

## 2. Choose the authorization server and add a groups claim

The issuer is the authorization server that signs the ID token:

- Custom `default` server (typical): `https://<org>.okta.com/oauth2/default`
- Org authorization server: `https://<org>.okta.com` (the org server cannot add custom claims on every plan; prefer a custom server)

On the authorization server (Security > API > Authorization Servers > default):

1. Claims > Add Claim. Name `groups`. Include in token type: **ID Token**, Always. Value type: **Groups**.
2. Filter: **Starts with** `PCL-` (or Matches regex `PCL-.*`). Include in: Any scope (or the `groups` scope).
3. If you scope the claim to a `groups` scope, add that scope to the server (Scopes > Add Scope > `groups`), and keep it in `OIDC_SCOPES` below.
4. Access Policies: a policy and rule must allow this client (the default policy allows "All clients").

## 3. Create and assign groups

Create the groups `PCL-Admins` and `PCL-Operators` (Directory > Groups), add people, and assign the groups to the app integration
(Assignments). Anyone not in a group that matches a console rule is refused.

## 4. Console settings

```
PCL_OIDC_ISSUER=https://acme.okta.com/oauth2/default
PCL_OIDC_CLIENT_ID=0oa1abcdEXAMPLE
PCL_OIDC_CLIENT_SECRET=<client secret>
PCL_OIDC_REDIRECT_URI=https://console.example.com/auth/oidc/callback
PCL_OIDC_PROVIDER_TYPE=okta
PCL_OIDC_ROLE_RULES='[{"group":"PCL-Admins","role":"admin"},{"group":"PCL-Operators","role":"operator"}]'
```

(In `deploy/.env`; the console reads them as `OIDC_*`.) Optional: `PCL_OIDC_GROUPS_CLAIM` (default `groups`; use it if your claim has another
name), `PCL_OIDC_SCOPES` (default for Okta is `openid profile email groups`), `PCL_OIDC_PROVIDER_NAME` (identity namespace and the button
label, default `okta`; for example `acme-sso`). **No `OIDC_HOSTED_DOMAIN`**: that setting is Google-only and the console refuses it for Okta.
`OIDC_PROVIDER_TYPE` is inferred from `*.okta.com` hosts, but set it explicitly, and always for a custom Okta domain. Inference is a
convenience, not a security control.

Optional provider logout: `PCL_OIDC_END_SESSION=1` makes the console's Sign out also end the Okta session (the browser goes to Okta's
logout page with an `id_token_hint` and comes back to `PCL_OIDC_POST_LOGOUT_REDIRECT_URI`, default `https://<console-host>/login`,
which must be the console's own origin and must be registered as the Sign-out redirect URI). Off by default.

Role rules for Okta should be groups. Domain rules are refused for Okta at start (they match Google's `hd` claim only). Group names match exactly (case-sensitive). The first matching rule wins, so list `PCL-Admins` before
`PCL-Operators`; with both groups the person is an admin. A user in no listed group is denied. Email rules still work but only for a verified
email (`email_verified: true`); `hd` and `domain` rules never match Okta users.

Switching a deployment from Google to Okta is an env-only change: set the Okta values above, remove `PCL_OIDC_HOSTED_DOMAIN`, replace the
role rules and restart. People get new identities (`okta:<sub>`), so earlier `google:` sessions end.

## 5. Test

1. Open the console login page: the button reads "Sign in with Okta".
2. Sign in as a user in `PCL-Operators`; `GET /api/me` shows role `operator`, provider `okta`.
3. Sign in as a `PCL-Admins` user: role `admin`.
4. Sign in as a user in neither group (or not assigned to the app): a "Sign-in failed" page, and a `login.failure` audit entry.

## Common pitfalls

- **Everyone is denied**: the groups claim is not in the ID token. Check the claim is on the authorization server named in the issuer, included
  in **ID Token**, with a filter that matches your group names. Okta's Token Preview (Authorization Server > Token Preview) shows the claim.
- Claim name differs from `groups`: set `PCL_OIDC_GROUPS_CLAIM`.
- Claim is attached to a `groups` scope but the scope is missing from `PCL_OIDC_SCOPES` or the server.
- "Invalid issuer"/discovery errors: the issuer must be the exact URL, including `/oauth2/default`, no trailing slash.
- Redirect URI mismatch: it must equal `PCL_OIDC_REDIRECT_URI` character for character.
- More than 200 groups are cut to the first 200; narrow the claim filter.
- Group changes apply at the person's next sign-in (sessions last `SESSION_SSO_ABSOLUTE_HOURS`, default 8). To end a session now, revoke it in the console admin and remove the person in Okta.
