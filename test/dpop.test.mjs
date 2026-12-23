/**
 * scripts/lib/dpop.mjs: proofs verify against the public key they carry and
 * carry the RFC 9449 claims; authHeaders picks DPoP or Bearer from the stored key.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';

import { authHeaders, createDpopProof, generateDpopKey, htuOf, jwkThumbprint } from '../scripts/lib/dpop.mjs';

const part = (jwt, i) => JSON.parse(Buffer.from(jwt.split('.')[i], 'base64url').toString('utf-8'));

function verifies(jwt) {
  const [h, p, s] = jwt.split('.');
  const header = part(jwt, 0);
  return verify(
    'sha256',
    Buffer.from(`${h}.${p}`),
    { key: createPublicKey({ key: header.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
    Buffer.from(s, 'base64url')
  );
}

test('a proof is a dpop+jwt whose signature verifies against the embedded public key only', () => {
  const key = generateDpopKey();
  const proof = createDpopProof(key, { method: 'post', url: 'https://api.example/v1/coo/local/resolve?x=1#f', accessToken: 'tok' });
  const header = part(proof, 0);
  assert.equal(header.typ, 'dpop+jwt');
  assert.equal(header.alg, 'ES256');
  assert.equal(header.jwk.d, undefined, 'the private member never leaves');
  assert.equal(verifies(proof), true);
  const [h, , s] = proof.split('.');
  const tampered = `${h}.${Buffer.from(JSON.stringify({ htm: 'GET' })).toString('base64url')}.${s}`;
  assert.equal(verifies(tampered), false);
});

test('proof claims: htm upper-case, htu without query or fragment, ath = SHA-256 of the token, fresh jti, iat in seconds', () => {
  const key = generateDpopKey();
  const a = createDpopProof(key, { method: 'post', url: 'https://api.example/v1/coo/local/resolve?x=1#f', accessToken: 'tok', now: 1_700_000_000_500 });
  const b = createDpopProof(key, { method: 'post', url: 'https://api.example/v1/coo/local/resolve', accessToken: 'tok' });
  const claims = part(a, 1);
  assert.equal(claims.htm, 'POST');
  assert.equal(claims.htu, 'https://api.example/v1/coo/local/resolve');
  assert.equal(claims.ath, createHash('sha256').update('tok').digest('base64url'));
  assert.equal(claims.iat, 1_700_000_000);
  assert.notEqual(claims.jti, part(b, 1).jti, 'every proof has its own jti (COO refuses a replayed one)');
});

test('token-endpoint proofs carry no ath, and a server nonce rides along when given', () => {
  const key = generateDpopKey();
  const claims = part(createDpopProof(key, { method: 'POST', url: 'https://as.example/token', nonce: 'n-1' }), 1);
  assert.equal('ath' in claims, false);
  assert.equal(claims.nonce, 'n-1');
});

test('the thumbprint is the RFC 7638 value for the key (cnf.jkt)', () => {
  // RFC 7638 §3.1 uses an RSA key; for EC the canonical form is crv, kty, x, y.
  const key = generateDpopKey();
  const canonical = JSON.stringify({ crv: 'P-256', kty: 'EC', x: key.publicJwk.x, y: key.publicJwk.y });
  assert.equal(jwkThumbprint(key.publicJwk), createHash('sha256').update(canonical).digest('base64url'));
  assert.equal(jwkThumbprint(key.privateJwk), jwkThumbprint(key.publicJwk), 'private members are ignored');
});

test('htuOf drops query and fragment', () => {
  assert.equal(htuOf('https://a.example:8443/p/q?z=1#h'), 'https://a.example:8443/p/q');
});

test('authHeaders: DPoP scheme plus a proof for a bound sign-in; Bearer when there is no key or the token is not DPoP', () => {
  const key = generateDpopKey();
  const req = { method: 'POST', url: 'https://api.example/v1/coo/local/events' };
  const bound = authHeaders('tok', { dpop: key, tokenType: 'DPoP' }, req);
  assert.equal(bound.Authorization, 'DPoP tok');
  assert.equal(part(bound.DPoP, 1).htu, 'https://api.example/v1/coo/local/events');
  assert.equal(verifies(bound.DPoP), true);
  assert.deepEqual(authHeaders('tok', { tokenType: 'DPoP' }, req), { Authorization: 'Bearer tok' }, 'no key: nothing to sign with');
  assert.deepEqual(authHeaders('tok', { dpop: key, tokenType: 'Bearer' }, req), { Authorization: 'Bearer tok' }, 'the AS did not bind it');
  assert.deepEqual(authHeaders('tok', {}, req), { Authorization: 'Bearer tok' });
});
