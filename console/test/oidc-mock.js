// In-process mock OpenID Provider for tests: discovery, JWKS and a token endpoint, ID tokens signed with generated keys.
// No authorize page: a test reads state/nonce/code_challenge from the console's redirect and calls issueCode() itself.
//
// Knobs (set on the returned object before the callback request):
//   groups       array (or any value) emitted as the `groups` claim; undefined: no groups claim (Okta-style)
//   claims       extra/overriding ID token claims (merged over the defaults)
//   alg          'RS256' (default) | 'ES256' | 'none' | 'HS256' (HS256 is signed with the client secret: a downgrade attempt)
//   tamper       true: flip a byte of the signature after signing
//   signWithKey  'rogue': sign with a key that is not in the JWKS (same kid)
//   endSession   true: discovery advertises end_session_endpoint (<issuer>/logout); read at discovery time
import { createServer } from 'node:http';
import { createHash, createHmac, generateKeyPairSync, sign, randomBytes } from 'node:crypto';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

export async function startMockIdp({ clientId = 'pcl-test-client', clientSecret = 'test-client-secret-value' } = {}) {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const rogue = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = { keys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: 'rs1', use: 'sig', alg: 'RS256' }, { ...ec.publicKey.export({ format: 'jwk' }), kid: 'ec1', use: 'sig', alg: 'ES256' }] };
  const codes = new Map();
  const idp = { issuer: '', clientId, clientSecret, claims: {}, groups: undefined, alg: 'RS256', tamper: false, signWithKey: null, tokenRequests: [], discoveryHits: 0, issuerInDiscovery: null, endSession: false, lastIdToken: null };

  function signJwt(payload) {
    const header = { alg: idp.alg, typ: 'JWT', ...(idp.alg === 'ES256' ? { kid: 'ec1' } : idp.alg === 'RS256' ? { kid: 'rs1' } : {}) };
    const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
    let sig = '';
    if (idp.alg === 'RS256') sig = b64u(sign('sha256', Buffer.from(input), idp.signWithKey === 'rogue' ? rogue.privateKey : rsa.privateKey));
    else if (idp.alg === 'ES256') sig = b64u(sign('sha256', Buffer.from(input), { key: ec.privateKey, dsaEncoding: 'ieee-p1363' }));
    else if (idp.alg === 'HS256') sig = b64u(createHmac('sha256', clientSecret).update(input).digest());
    if (idp.tamper && sig) sig = `${sig.slice(0, 10)}${sig[10] === 'A' ? 'B' : 'A'}${sig.slice(11)}`;
    return `${input}.${sig}`;
  }

  idp.issueCode = ({ nonce, codeChallenge, redirectUri }) => {
    const code = b64u(randomBytes(16));
    codes.set(code, { nonce, codeChallenge, redirectUri });
    return code;
  };

  async function token(req, res) {
    const params = new URLSearchParams(await readBody(req));
    idp.tokenRequests = [...idp.tokenRequests, Object.fromEntries(params)];
    if (params.get('client_id') !== clientId || params.get('client_secret') !== clientSecret) return json(res, 401, { error: 'invalid_client' });
    const grant = codes.get(params.get('code'));
    codes.delete(params.get('code'));
    if (!grant) return json(res, 400, { error: 'invalid_grant' });
    const challenge = b64u(createHash('sha256').update(params.get('code_verifier') ?? '').digest());
    if (challenge !== grant.codeChallenge) return json(res, 400, { error: 'invalid_grant', error_description: 'PKCE' });
    if (params.get('redirect_uri') !== grant.redirectUri) return json(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri' });
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: idp.issuer, aud: clientId, sub: '1098765', iat: now, exp: now + 300, nonce: grant.nonce, email: 'alice@example.com', email_verified: true, hd: 'example.com', name: 'Alice Example', ...(idp.groups === undefined ? {} : { groups: idp.groups }), ...idp.claims };
    const clean = Object.fromEntries(Object.entries(claims).filter(([, v]) => v !== undefined));
    idp.lastIdToken = signJwt(clean);
    return json(res, 200, { access_token: 'mock-access-token-SECRET', token_type: 'Bearer', expires_in: 300, id_token: idp.lastIdToken });
  }

  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname === '/.well-known/openid-configuration') {
      idp.discoveryHits += 1;
      return json(res, 200, {
        issuer: idp.issuerInDiscovery ?? idp.issuer,
        authorization_endpoint: `${idp.issuer}/authorize`,
        token_endpoint: `${idp.issuer}/token`,
        jwks_uri: `${idp.issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256', 'ES256', 'HS256', 'none'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        code_challenge_methods_supported: ['S256'],
        ...(idp.endSession ? { end_session_endpoint: `${idp.issuer}/logout` } : {}),
      });
    }
    if (pathname === '/jwks') return json(res, 200, jwks);
    if (pathname === '/token' && req.method === 'POST') return token(req, res);
    return json(res, 404, { error: 'not found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  idp.issuer = `http://127.0.0.1:${server.address().port}`;
  idp.close = () => new Promise((r) => server.close(r));
  return idp;
}
