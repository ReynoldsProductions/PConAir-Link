// Thin wrapper over openid-client (Authorization Code + PKCE). The library does the protocol checks; this file pins
// the choices that matter for us:
//   - Discovery from the issuer (the discovered `issuer` must equal OIDC_ISSUER exactly), cached after the first
//     success, retried on the next login after a failure. Signing keys come from the discovered jwks_uri.
//   - ID token signature is verified against those keys (enableNonRepudiationChecks), and only RS256 / ES256 are
//     accepted (id_token_signed_response_alg), so "none" and HS256 (signed with the client secret) are refused.
//   - state, nonce and the PKCE verifier are checked on the callback; issuer, audience, expiry and iat by the library.
//   - client_secret_post client authentication.
// openid-client is imported lazily, so a console without OIDC never loads it.
// Errors are rethrown as OidcProtocolError carrying only the library's code and message (no tokens, no response body).

export const ALLOWED_ALGS = Object.freeze(['RS256', 'ES256']);
// Every request to the provider (discovery, JWKS, token) gives up after this long, so a hung provider cannot hang a login.
export const DEFAULT_TIMEOUT_SECONDS = 10;
// ID tokens longer than this are not kept for logout (a session record must stay small).
export const MAX_ID_TOKEN = 16 * 1024;

export class OidcProtocolError extends Error {
  constructor(message, { code = 'OIDC_ERROR', stage = 'callback' } = {}) {
    super(message);
    this.code = code;
    this.stage = stage;
  }
}

// The library's top-level message is generic ("invalid response encountered"); the first cause says what failed
// (e.g. 'unexpected JWT "alg" header parameter'). Only messages and codes are kept: causes' payloads hold claims/bodies.
const describe = (err) => [err?.message ?? String(err), err?.cause?.message].filter((m) => typeof m === 'string' && m).join(': ');
const wrap = (stage) => (err) => {
  throw new OidcProtocolError(describe(err).slice(0, 300), { code: err?.code ?? err?.error ?? 'OIDC_ERROR', stage });
};

// cfg: the parseOidcConfig() result. allowInsecureRequests: tests only (mock provider on http://127.0.0.1).
export function createOidcClient(cfg, { allowInsecureRequests = false, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS, importLibrary = () => import('openid-client') } = {}) {
  let ready = null;

  function configuration() {
    if (!ready) {
      ready = (async () => {
        const lib = await importLibrary();
        const metadata = { id_token_signed_response_alg: [...ALLOWED_ALGS] };
        const options = { execute: allowInsecureRequests ? [lib.allowInsecureRequests] : [], timeout: timeoutSeconds };
        const config = await lib.discovery(new URL(cfg.issuer), cfg.clientId, metadata, lib.ClientSecretPost(cfg.clientSecret), options);
        lib.enableNonRepudiationChecks(config);
        return { lib, config };
      })().catch((err) => {
        ready = null;
        return wrap('discovery')(err);
      });
    }
    return ready;
  }

  // Fresh random state, nonce and PKCE verifier for one login, plus the provider URL to send the browser to.
  async function begin() {
    const { lib, config } = await configuration();
    const state = lib.randomState();
    const nonce = lib.randomNonce();
    const verifier = lib.randomPKCECodeVerifier();
    const challenge = await lib.calculatePKCECodeChallenge(verifier);
    const params = {
      redirect_uri: cfg.redirectUri, scope: cfg.scopes, state, nonce, code_challenge: challenge, code_challenge_method: 'S256',
      // Google: pre-selects the Workspace account (a hint only; the hd claim is still enforced on the way back).
      ...(cfg.google && cfg.hostedDomains.length === 1 ? { hd: cfg.hostedDomains[0] } : {}),
    };
    return { state, nonce, verifier, url: lib.buildAuthorizationUrl(config, params).href };
  }

  // query: the callback's query string. Returns { claims, idToken }: the verified ID token claims, plus the raw ID token
  // only when RP-initiated logout is on (it is the id_token_hint at logout). Access and refresh tokens are dropped here.
  async function finish(query, { state, nonce, verifier }) {
    const { lib, config } = await configuration();
    const current = new URL(cfg.redirectUri); // the configured redirect URI, exactly: never the Host header
    current.search = query;
    const tokens = await lib.authorizationCodeGrant(config, current, { pkceCodeVerifier: verifier, expectedState: state, expectedNonce: nonce, idTokenExpected: true }).catch(wrap('callback'));
    const idToken = cfg.endSession && typeof tokens.id_token === 'string' && tokens.id_token.length <= MAX_ID_TOKEN ? tokens.id_token : null;
    return { claims: { ...tokens.claims() }, idToken };
  }

  // RP-initiated logout: the provider's end_session_endpoint with id_token_hint (when known), client_id and the configured
  // post_logout_redirect_uri (never taken from the request). null when the feature is off or the provider has no endpoint.
  async function endSessionUrl({ idToken = null } = {}) {
    if (!cfg.endSession) return null;
    const { lib, config } = await configuration();
    if (!config.serverMetadata().end_session_endpoint) return null;
    const params = { post_logout_redirect_uri: cfg.postLogoutRedirectUri, ...(idToken ? { id_token_hint: idToken } : {}) };
    return lib.buildEndSessionUrl(config, params).href;
  }

  return Object.freeze({ begin, finish, endSessionUrl });
}
