// Pending OIDC logins: single use, expiry, bounded size.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOidcTransactions } from '../src/oidc-transactions.js';

const tx = { state: 's', nonce: 'n', verifier: 'v', returnTo: '/' };

test('a transaction is returned once, then forgotten', () => {
  const store = createOidcTransactions();
  const id = store.begin(tx);
  assert.match(id, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(store.take(id).state, 's');
  assert.equal(store.take(id), null);
  assert.equal(store.size(), 0);
  for (const bad of [undefined, '', 42, 'unknown']) assert.equal(store.take(bad), null);
});

test('an expired transaction is refused and pruned', () => {
  let now = 1000;
  const store = createOidcTransactions({ ttlMs: 100, clock: () => now });
  const id = store.begin(tx);
  now += 100;
  assert.equal(store.take(id), null);
  const a = store.begin(tx);
  now += 150;
  store.begin(tx); // prunes `a`
  assert.equal(store.size(), 1);
  assert.equal(store.take(a), null);
});

test('the store is bounded: the oldest pending login is dropped first', () => {
  const store = createOidcTransactions({ max: 3 });
  const ids = [1, 2, 3, 4].map((i) => store.begin({ ...tx, state: `s${i}` }));
  assert.equal(store.size(), 3);
  assert.equal(store.take(ids[0]), null);
  assert.equal(store.take(ids[3]).state, 's4');
});
