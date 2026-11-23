#!/usr/bin/env node
'use strict';
// Re-encrypt every stored secret with the CURRENT key (the first entry in
// PORTAL_TOKEN_KEYS): the calendar token caches and the BZB AI keys. Steps
// (docs/09-portal.md, "Rotating the encryption key"):
//   1. PORTAL_TOKEN_KEYS="new:<b64>,old:<b64>", restart the portal
//   2. run this:  docker compose exec sarah-portal node bin/rotate-keys.js
//   3. drop the old key from PORTAL_TOKEN_KEYS, restart again
// Uses the same env as the portal. Prints counts only, never secret data.
const { Pool } = require('pg');
const { createKeyRing, tokenAad, bzbaiAad } = require('../src/crypto');
const { createDb } = require('../src/db');

async function rotateSet({ ids, get, put, aad, keyRing, extra = () => ({}) }) {
  let rotated = 0;
  let current = 0;
  const failed = [];
  for (const id of ids) {
    const row = await get(id);
    if (!row) continue;
    if (row.key_id === keyRing.currentKeyId) { current += 1; continue; }
    try {
      const plain = keyRing.decrypt(row, aad(id));
      await put(id, { ...extra(row), ...keyRing.encrypt(plain, aad(id)) });
      rotated += 1;
    } catch (_) {
      failed.push(id);
    }
  }
  return { rotated, already_current: current, failed };
}

async function rotate({ db, keyRing }) {
  const tokens = await rotateSet({ ids: await db.tokenIds(), get: db.tokenGet, put: db.tokenPut, aad: tokenAad, keyRing,
                                   extra: (row) => ({ home_account_id: row.home_account_id }) });
  // No hint passed: the put keeps the stored "ends …1234" and any error note.
  const bzbai = db.bzbaiKeyIds
    ? await rotateSet({ ids: await db.bzbaiKeyIds(), get: db.bzbaiKeyGet, put: db.bzbaiKeyPut, aad: bzbaiAad, keyRing })
    : { rotated: 0, already_current: 0, failed: [] };
  return { ...tokens, bzbai_keys: bzbai };
}

if (require.main === module) {
  const pool = new Pool(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {});
  rotate({ db: createDb(pool), keyRing: createKeyRing(process.env.PORTAL_TOKEN_KEYS) })
    .then((r) => {
      process.stdout.write(`${JSON.stringify(r)}\n`);
      const bad = r.failed.length + r.bzbai_keys.failed.length;
      if (r.failed.length) process.stdout.write('Some calendar caches could not be decrypted with any listed key; those employees must reconnect.\n');
      if (r.bzbai_keys.failed.length) process.stdout.write('Some BZB AI keys could not be decrypted; those employees must save their key again.\n');
      return pool.end().then(() => process.exit(bad ? 2 : 0));
    })
    .catch((e) => { process.stderr.write(`rotation failed: ${e.message}\n`); process.exit(1); });
}

module.exports = { rotate };
