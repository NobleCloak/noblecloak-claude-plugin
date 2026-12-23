/**
 * DPoP (RFC 9449) client helpers: an ES256 key pair, its JWK thumbprint, and
 * proof JWTs. node:crypto only.
 *
 * The device-code sign-in (scripts/lib/device-flow.mjs) generates ONE key per
 * sign-in and stores its private JWK in auth.json (mode 0600) under `dpop`, so
 * the separate hook processes that read auth.json sign proofs with the same key.
 * In a Cowork task the state directory is discarded with the task, and so is the
 * key; the token it binds goes with it.
 */

import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

/** The only algorithm this client uses. Core advertises ES256 and EdDSA. */
export const DPOP_ALG = 'ES256';

/** A fresh P-256 key pair as `{ privateJwk, publicJwk }` (public members only in `publicJwk`). */
export function generateDpopKey() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const privateJwk = privateKey.export({ format: 'jwk' });
  return { privateJwk, publicJwk: publicJwkOf(privateJwk) };
}

/** The public members of an EC JWK, in the fixed order RFC 7638 hashes. */
export function publicJwkOf(jwk) {
  return { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
}

/** RFC 7638 SHA-256 thumbprint (base64url) of an EC public JWK: what a token's `cnf.jkt` carries. */
export function jwkThumbprint(jwk) {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return createHash('sha256').update(canonical).digest('base64url');
}

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** RFC 9449 §4.2: the request URI without query and fragment. */
export function htuOf(url) {
  const u = new URL(url);
  return `${u.origin}${u.pathname}`;
}

/**
 * A DPoP proof JWT for one request.
 *
 * @param {object} key            the stored `{ privateJwk }`
 * @param {object} req
 * @param {string} req.method     HTTP method
 * @param {string} req.url        request URL (query and fragment are dropped for `htu`)
 * @param {string} [req.accessToken]  the access token the proof accompanies; its SHA-256 becomes `ath`.
 *                                    Omit it on the token endpoint, where there is no token yet.
 * @param {string} [req.nonce]    a `DPoP-Nonce` the server handed out
 * @param {number} [req.now]      epoch ms (tests)
 */
export function createDpopProof(key, { method, url, accessToken, nonce, now = Date.now() }) {
  const header = { typ: 'dpop+jwt', alg: DPOP_ALG, jwk: publicJwkOf(key.privateJwk) };
  const payload = {
    jti: randomBytes(16).toString('base64url'),
    htm: method.toUpperCase(),
    htu: htuOf(url),
    iat: Math.floor(now / 1000),
    ...(accessToken ? { ath: createHash('sha256').update(accessToken).digest('base64url') } : {}),
    ...(nonce ? { nonce } : {}),
  };
  const signingInput = `${b64url(header)}.${b64url(payload)}`;
  const signature = sign('sha256', Buffer.from(signingInput), {
    key: createPrivateKey({ key: key.privateJwk, format: 'jwk' }),
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${signature.toString('base64url')}`;
}

/**
 * The headers that authenticate one request to COO or the gateway.
 *
 * A DPoP-bound sign-in (`dpop` key present and token type DPoP) sends
 * `Authorization: DPoP <token>` plus a fresh proof; anything else sends
 * `Authorization: Bearer <token>`. A bound token sent as Bearer is refused by
 * COO, and an unbound one needs no proof, so the key decides.
 */
export function authHeaders(accessToken, { dpop, tokenType } = {}, { method, url }) {
  if (dpop?.privateJwk && String(tokenType ?? '').toLowerCase() === 'dpop') {
    return {
      Authorization: `DPoP ${accessToken}`,
      DPoP: createDpopProof(dpop, { method, url, accessToken }),
    };
  }
  return { Authorization: `Bearer ${accessToken}` };
}
