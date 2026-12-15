/**
 * The approval layer, offline: fingerprints, requests, signed tokens, expiry, session binding, tamper
 * resistance and the "a write approval also covers the matching dry-run" rule. No database, no network.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPublicKey } from 'node:crypto';

// Set the request location BEFORE the module is imported. No shortened TTLs on purpose: every test file shares
// one process under `npm run test:sandbox`, and tokens minted by the helpers must keep the production TTL.
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbcli-approval-state-'));
process.env.DBCLI_STATE_DIR = stateDir;
const PASSPHRASE = 'test-passphrase-123';

after(() => {
  delete process.env.DBCLI_STATE_DIR;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const {
  approvalHome,
  consumeApproval,
  decryptPrivateKey,
  fingerprintOf,
  generateApproverKey,
  issueRequest,
  keyFingerprint,
  listRequests,
  peekRequest,
  publicKeyFile,
  requestFile,
  signApproval,
  signToken,
  verificationKey,
  verifyToken,
  voidRequest,
} = await import('../lib/approval.mjs');
const { buildCard } = await import('../lib/hosts.mjs');

const SESSION = 'session-a';
const PLAN = {
  verb: 'update',
  mode: 'write',
  engine: 'mysql',
  connection: 'erp',
  target: 'mysql://app@10.0.0.5:3306/erp',
  statement: "update orders set status='X' where id = 1",
};

const key = generateApproverKey(PASSPHRASE);

const privateKey = () => decryptPrivateKey(key.blob, PASSPHRASE);
const publicKey = () => createPublicKey(key.publicKeyPem);

test('fingerprint: stable for the same plan, different for any changed part', () => {
  assert.equal(fingerprintOf(PLAN), fingerprintOf({ ...PLAN, statement: `  ${PLAN.statement}  ` }));
  assert.notEqual(fingerprintOf(PLAN), fingerprintOf({ ...PLAN, statement: 'update orders set status=1' }));
  assert.notEqual(fingerprintOf(PLAN), fingerprintOf({ ...PLAN, mode: 'dry-run' }));
  assert.notEqual(fingerprintOf(PLAN), fingerprintOf({ ...PLAN, connection: 'log' }));
  assert.notEqual(fingerprintOf(PLAN), fingerprintOf({ ...PLAN, target: 'mysql://app@10.0.0.6:3306/erp' }));
  assert.notEqual(fingerprintOf(PLAN), fingerprintOf({ ...PLAN, verb: 'delete' }));
});

test('a request carries the plan for the user to read and no credential at all', () => {
  const request = issueRequest(PLAN, { session: SESSION, host: 'dsh' });
  assert.equal(request.requestId, fingerprintOf(PLAN));
  assert.equal(request.code, undefined, 'there is no code to lift from a request');
  assert.equal(peekRequest(request.requestId).plan.statement, PLAN.statement);

  const raw = fs.readFileSync(requestFile(), 'utf8');
  assert.ok(!raw.includes('dbcli1.'), 'no token is stored before the user approves');
  assert.ok(!/BEGIN PRIVATE KEY/.test(raw));
});

test('request → signed token → single use', () => {
  const request = issueRequest(PLAN, { session: SESSION, host: 'dsh' });
  const { token, payload } = signApproval(request, privateKey());
  assert.match(token, /^dbcli1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(payload.fingerprint, request.fingerprint);
  assert.equal(payload.session, SESSION);
  assert.equal(verifyToken(token, publicKey()).ok, true);

  const first = consumeApproval({ plan: PLAN, token, session: SESSION, publicKey: publicKey() });
  assert.equal(first.ok, true);
  assert.equal(first.consumed, true);

  const second = consumeApproval({ plan: PLAN, token, session: SESSION, publicKey: publicKey() });
  assert.equal(second.ok, false);
  assert.match(second.reason, /already used/);
});

test('a token is bound to the exact statement, connection and host session', () => {
  const request = issueRequest(PLAN, { session: SESSION });
  const { token } = signApproval(request, privateKey());
  const changed = [
    { ...PLAN, statement: "update orders set status='Y' where id = 1" },
    { ...PLAN, connection: 'log' },
    { ...PLAN, target: 'mysql://app@10.0.0.6:3306/erp' },
    { ...PLAN, verb: 'delete' },
  ];
  for (const plan of changed) {
    const wrong = consumeApproval({ plan, token, session: SESSION, publicKey: publicKey() });
    assert.equal(wrong.ok, false);
    assert.match(wrong.reason, /different statement, connection or mode/);
  }
  const foreign = consumeApproval({ plan: PLAN, token, session: 'session-b', publicKey: publicKey() });
  assert.equal(foreign.ok, false);
  assert.match(foreign.reason, /another host session/);
  assert.equal(consumeApproval({ plan: PLAN, token, session: SESSION, publicKey: publicKey() }).ok, true);
});

test('a write token covers the matching dry-run and is not spent by it; a dry-run token never covers the write', () => {
  const writePlan = { ...PLAN, statement: 'update orders set status=2 where id = 9' };
  const writeToken = signApproval(issueRequest(writePlan, { session: SESSION }), privateKey()).token;

  const trial = consumeApproval({ plan: { ...writePlan, mode: 'dry-run' }, token: writeToken, session: SESSION, publicKey: publicKey() });
  assert.equal(trial.ok, true);
  assert.equal(trial.consumed, false, 'the dry-run must keep the write approval');

  const real = consumeApproval({ plan: writePlan, token: writeToken, session: SESSION, publicKey: publicKey() });
  assert.equal(real.ok, true);
  assert.equal(real.consumed, true);

  const trialPlan = { ...PLAN, statement: 'update orders set status=3 where id = 9', mode: 'dry-run' };
  const trialToken = signApproval(issueRequest(trialPlan, { session: SESSION }), privateKey()).token;
  const refused = consumeApproval({ plan: { ...trialPlan, mode: 'write' }, token: trialToken, session: SESSION, publicKey: publicKey() });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /dry-run approval never covers/);
  assert.equal(consumeApproval({ plan: trialPlan, token: trialToken, session: SESSION, publicKey: publicKey() }).ok, true);
});

test('an expired token is refused even when the signature is valid', () => {
  const request = issueRequest(PLAN, { session: SESSION });
  const expired = signToken(
    { v: 1, jti: 'a'.repeat(24), requestId: request.requestId, fingerprint: request.fingerprint, mode: 'write', session: SESSION, expiresAt: Date.now() - 1000 },
    privateKey(),
  );
  const result = consumeApproval({ plan: PLAN, token: expired, session: SESSION, publicKey: publicKey() });
  assert.equal(result.ok, false);
  assert.match(result.reason, /expired/);
});

test('a tampered token, a token from another key, or a guessed code never authorizes anything', () => {
  const request = issueRequest(PLAN, { session: SESSION });
  const { token } = signApproval(request, privateKey());
  const [prefix, payloadPart, signature] = token.split('.');
  const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  const tampered = `${prefix}.${Buffer.from(JSON.stringify({ ...payload, fingerprint: 'deadbeefdeadbeef' })).toString('base64url')}.${signature}`;
  assert.equal(verifyToken(tampered, publicKey()).ok, false);
  assert.match(consumeApproval({ plan: PLAN, token: tampered, session: SESSION, publicKey: publicKey() }).reason, /not signed by the pinned approver key/);

  const other = generateApproverKey('another passphrase');
  const foreignToken = signApproval(request, decryptPrivateKey(other.blob, 'another passphrase')).token;
  const foreign = consumeApproval({ plan: PLAN, token: foreignToken, session: SESSION, publicKey: publicKey() });
  assert.equal(foreign.ok, false);
  assert.match(foreign.reason, /not signed by the pinned approver key/);

  const guessed = consumeApproval({ plan: PLAN, token: 'VP54ST', session: SESSION, publicKey: publicKey() });
  assert.equal(guessed.ok, false);
  assert.match(guessed.reason, /not an approval token/);
});

test('an expired request cannot be approved, and declining voids it', () => {
  const request = issueRequest(PLAN, { session: SESSION });
  // Age the stored record instead of sleeping: the production TTL is 15 minutes.
  const store = JSON.parse(fs.readFileSync(requestFile(), 'utf8'));
  store.requests[request.requestId].expiresAt = Date.now() - 1;
  fs.writeFileSync(requestFile(), JSON.stringify(store, null, 2));
  assert.equal(peekRequest(request.requestId), null);
  assert.equal(listRequests().some((item) => item.requestId === request.requestId), false);

  const next = issueRequest({ ...PLAN, statement: 'update orders set status=4 where id = 9' }, { session: SESSION });
  assert.equal(voidRequest(next.requestId), true);
  assert.equal(peekRequest(next.requestId), null, 'no second chance with the same card');
});

test('the stored request keeps the statement (capped) and never a credential', () => {
  const longSql = `update orders set note='${'x'.repeat(6000)}' where id = 1`;
  const request = issueRequest({ ...PLAN, statement: longSql }, { session: 'store-check', host: 'dsh' });
  assert.ok(request.plan.statement.length < longSql.length);
  assert.match(request.plan.statement, /truncated/);
  assert.equal(request.plan.statementTruncated, true);
  assert.ok(request.plan.statementPreview.length <= 241);

  const raw = fs.readFileSync(requestFile(), 'utf8');
  assert.ok(!/password/i.test(raw));
  assert.ok(!raw.includes('x'.repeat(4100)), 'the record must not keep an unbounded statement');
  assert.ok(!raw.includes('dbcli1.'));
});

test('the approver private key is never stored in clear text and needs the passphrase', () => {
  const { blob, publicKeyPem, fingerprint } = generateApproverKey(PASSPHRASE);
  assert.ok(!/BEGIN PRIVATE KEY/.test(blob));
  assert.match(publicKeyPem, /BEGIN PUBLIC KEY/);
  assert.match(fingerprint, /^[0-9a-f]{16}$/);
  assert.equal(keyFingerprint(publicKeyPem), fingerprint);
  assert.equal(decryptPrivateKey(blob, PASSPHRASE).type, 'private');
  assert.throws(() => decryptPrivateKey(blob, 'wrong passphrase'), /Wrong passphrase/);
  assert.throws(() => generateApproverKey('short'), /at least 8/);
});

test('verificationKey reads the pin from the fixed per-user path, which no environment variable can move', () => {
  const pinned = verificationKey();
  assert.equal(pinned.file, publicKeyFile());
  assert.equal(publicKeyFile(), path.join(approvalHome(), 'approver.pub'));
  assert.ok(!/DBCLI_APPROVAL_HOME/.test(fs.readFileSync(new URL('../lib/approval.mjs', import.meta.url), 'utf8')), 'the pin must not be relocatable by an agent');
  if (pinned.ok) {
    assert.match(pinned.fingerprint, /^[0-9a-f]{16}$/);
    const request = issueRequest(PLAN, { session: SESSION });
    const foreign = signApproval(request, privateKey()).token;
    assert.equal(verifyToken(foreign, pinned.key).ok, false, 'the test key never verifies against the user pin');
  } else {
    assert.match(pinned.reason, /approve-keygen/);
  }
});

test('the card states what is being approved, shows the whole statement and offers exactly two options', () => {
  const long = `update orders set note='${'y'.repeat(600)}' where id = 1`;
  const card = buildCard({ ...PLAN, statement: long, risks: ['没有 WHERE 条件，可能影响整表所有行'] });
  assert.equal(card.header, '数据库写操作授权');
  assert.match(card.question, /UPDATE/);
  assert.match(card.question, /erp/);
  assert.match(card.question, /没有 WHERE/);
  assert.match(card.question, /指纹：/);
  assert.ok(card.question.includes(long), 'the approver must see every character, not a truncated preview');
  assert.match(card.question, /是否允许执行/);
  assert.deepEqual(card.options.map((option) => option.label), ['同意执行', '取消']);
  assert.equal(card.multi_select, false);
});
