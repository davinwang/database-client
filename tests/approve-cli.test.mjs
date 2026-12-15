/**
 * End-to-end write approval over SQLite: nothing changes without a token signed by the approver key,
 * `approve` refuses to run in an agent shell, and a token is single-use, bound to the exact statement,
 * and survives a dry-run.
 *
 * The pin (`approver.pub`) lives at a fixed per-user path that no flag or environment variable can move, so
 * the write side is exercised in-process with the public key injected into `main()`; the command line itself
 * is exercised without a pin, where every token must be refused.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  APPROVER_PASSPHRASE,
  approvalEnv,
  approverPrivateKey,
  approverPublicKey,
  mintToken,
  parseJson,
  runCli,
  runMain,
  tempDir,
} from './helpers/util.mjs';
import { decryptPrivateKey, generateApproverKey, peekRequest, signToken } from '../lib/approval.mjs';

function makeDatabase() {
  const dir = tempDir('dbcli-approve-');
  const file = path.join(dir, 'demo.db');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, balance REAL DEFAULT 0);
  `);
  const insert = db.prepare('INSERT INTO users(id, name, balance) VALUES(?, ?, ?)');
  for (let index = 1; index <= 5; index += 1) insert.run(index, `用户${index}`, index * 10);
  db.close();
  return file;
}

function scalar(file, sql) {
  const db = new DatabaseSync(file);
  const row = db.prepare(sql).get();
  db.close();
  return row;
}

function context() {
  const file = makeDatabase();
  const state = approvalEnv();
  const keyFile = path.join(state._dir, 'approver.key');
  fs.writeFileSync(keyFile, state._key.blob);
  const env = { DB_URL: `sqlite:${file}`, DBCLI_STATE_DIR: state._dir, DSH_SESSION_ID: state.DSH_SESSION_ID };
  return { file, state, env, keyFile, publicKey: approverPublicKey(env) };
}

const UPDATE_ONE = 'update users set balance = 0 where id = 1';
/** Without a pin, or with a pin that did not sign the token: either way the write must not run */
const REFUSED = /not authorized|no approver public key|not signed by the pinned approver key/i;

/** `approve` as the user's terminal runs it: no agent markers, a TTY, and scripted answers */
async function approveInTerminal(state, args, { confirm = true, passphrase = APPROVER_PASSPHRASE } = {}) {
  const saved = { ...process.env };
  delete process.env.DSH_SESSION_ID;
  process.env.DBCLI_STATE_DIR = state._dir;
  try {
    return await runMain(['approve', ...args, '--format', 'json'], {
      isTty: true,
      stdinIsTty: true,
      prompts: { confirm: () => confirm, passphrase: () => passphrase },
    });
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

test('a write without approval prints the card, changes nothing, and exits 7', async () => {
  const { file, env } = context();
  const result = await runCli(['query', UPDATE_ONE, '--allow-write', '--format', 'json'], { env });

  assert.equal(result.code, 7, result.stderr);
  const payload = parseJson(result.stdout);
  assert.equal(payload.status, 'approval_required');
  assert.equal(payload.channel, 'agent');
  assert.match(payload.requestId, /^[0-9a-f]{16}$/);
  assert.equal(payload.approvalCode, undefined, 'there is no code an agent could lift');
  assert.equal(payload.plan.mode, 'write');
  assert.equal(payload.plan.verb, 'update');
  assert.equal(payload.next.tool, 'ask_user_question');
  assert.deepEqual(payload.next.params.questions[0].options.map((option) => option.label), ['同意执行', '取消']);
  assert.equal(payload.next.onApproveBy, 'user');
  assert.deepEqual(payload.next.onApproveArgs.slice(0, 2), ['approve', '--id']);
  assert.ok(payload.next.onApproveArgs.includes('--request-dir'));
  assert.deepEqual(payload.next.thenRunArgs.slice(-3), ['--approve', '<APPROVAL_TOKEN>', '--agent']);

  // The card is a real confirmation, not a log line: it names the statement, the target and the fingerprint
  assert.match(payload.card.question, /UPDATE/);
  assert.match(payload.card.question, /update users set balance = 0 where id = 1/);
  assert.match(payload.card.question, /指纹：/);
  assert.match(payload.card.question, /是否允许执行/);

  assert.equal(scalar(file, 'select balance from users where id = 1').balance, 10, 'nothing may have changed');
});

test('approve and approve-keygen refuse to run inside an agent shell or without a terminal', async () => {
  const { state, env } = context();
  const requested = await runCli(['query', UPDATE_ONE, '--allow-write', '--format', 'json'], { env });
  const payload = parseJson(requested.stdout);

  const inAgent = await runCli(['approve', '--id', payload.requestId, '--request-dir', state._dir], { env });
  assert.equal(inAgent.code, 7, inAgent.stderr);
  assert.match(inAgent.stdout, /Refusing to approve from inside an agent shell/);
  assert.match(inAgent.stdout, /DSH_SESSION_ID/);

  const noTty = await runCli(['approve', '--id', payload.requestId, '--request-dir', state._dir], { env: { ...env, DSH_SESSION_ID: '' } });
  assert.equal(noTty.code, 7, noTty.stderr);
  assert.match(noTty.stdout, /Refusing to approve without a terminal/);

  const keygen = await runCli(['approve-keygen'], { env });
  assert.equal(keygen.code, 7, keygen.stderr);
  assert.match(keygen.stdout, /Refusing to approve from inside an agent shell/);

  assert.ok(peekRequest(payload.requestId, state._dir), 'the request is still waiting for the user');
});

test('on the command line no token authorizes a write: unknown code, foreign key, tampered token, dry-run token', async () => {
  const { file, state, env } = context();
  const requested = await runCli(['query', UPDATE_ONE, '--allow-write', '--format', 'json'], { env });
  const payload = parseJson(requested.stdout);
  const request = peekRequest(payload.requestId, state._dir);

  const unknown = await runCli(['query', UPDATE_ONE, '--allow-write', '--approve', 'ABCDEF', '--agent'], { env });
  assert.equal(unknown.code, 7);
  assert.match(unknown.stderr, REFUSED);

  const foreign = generateApproverKey('foreign passphrase');
  const foreignToken = signToken(
    { v: 1, jti: 'b'.repeat(24), requestId: request.requestId, fingerprint: request.fingerprint, mode: 'write', session: request.session, expiresAt: Date.now() + 60000 },
    decryptPrivateKey(foreign.blob, 'foreign passphrase'),
  );
  const foreignRun = await runCli(['query', UPDATE_ONE, '--allow-write', '--approve', foreignToken, '--agent'], { env });
  assert.equal(foreignRun.code, 7);
  assert.match(foreignRun.stderr, REFUSED);

  const [prefix, payloadPart, signature] = mintToken(payload.requestId, env).split('.');
  const decoded = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  const tampered = `${prefix}.${Buffer.from(JSON.stringify({ ...decoded, fingerprint: 'deadbeefdeadbeef' })).toString('base64url')}.${signature}`;
  const tamperedRun = await runCli(['query', UPDATE_ONE, '--allow-write', '--approve', tampered, '--agent'], { env });
  assert.equal(tamperedRun.code, 7);
  assert.match(tamperedRun.stderr, REFUSED);

  const trial = await runCli(['query', 'delete from users where id = 2', '--allow-write', '--dry-run', '--format', 'json'], { env });
  const trialToken = mintToken(parseJson(trial.stdout).requestId, env);
  const real = await runCli(['query', 'delete from users where id = 2', '--allow-write', '--approve', trialToken, '--agent'], { env });
  assert.equal(real.code, 7);
  assert.match(real.stderr, REFUSED);

  assert.equal(scalar(file, 'select balance from users where id = 1').balance, 10);
  assert.equal(scalar(file, 'select count(*) as c from users').c, 5);
});

test('token → dry-run (not spent) → write (spent): one approval, verified blast radius', async () => {
  const { file, env, publicKey } = context();
  const requested = await runMain(['query', UPDATE_ONE, '--allow-write', '--format', 'json'], { processEnv: env, publicKey });
  const payload = parseJson(requested.stdout);
  const token = mintToken(payload.requestId, env);
  assert.equal(scalar(file, 'select balance from users where id = 1').balance, 10, 'signing alone must not write');

  const trial = await runMain(['query', UPDATE_ONE, '--allow-write', '--dry-run', '--approve', token, '--agent', '--format', 'json'], { processEnv: env, publicKey });
  assert.equal(trial.code, 0, trial.stderr);
  const trialPayload = parseJson(trial.stdout);
  assert.equal(trialPayload.mode, 'dry-run');
  assert.equal(trialPayload.affectedRows, 1);
  assert.equal(trialPayload.rolledBack, true);
  assert.equal(trialPayload.authorizedBy, 'token');
  assert.equal(scalar(file, 'select balance from users where id = 1').balance, 10, 'the dry run rolled back');

  const written = await runMain(['query', UPDATE_ONE, '--allow-write', '--approve', token, '--agent', '--format', 'json'], { processEnv: env, publicKey });
  assert.equal(written.code, 0, written.stderr);
  const writtenPayload = parseJson(written.stdout);
  assert.equal(writtenPayload.mode, 'write');
  assert.equal(writtenPayload.affectedRows, 1);
  assert.equal(writtenPayload.authorizedBy, 'token');
  assert.equal(scalar(file, 'select balance from users where id = 1').balance, 0, 'the approved write must be committed');

  const reused = await runMain(['query', UPDATE_ONE, '--allow-write', '--approve', token, '--agent', '--format', 'json'], { processEnv: env, publicKey });
  assert.equal(reused.code, 7, 'the token is single-use');
  assert.match(reused.stderr, /already used/i, JSON.stringify(reused));
  assert.match(reused.stderr, /dbcli approve --id/);
});

test('a valid token is bound to the exact statement, connection and session', async () => {
  const { file, env, publicKey } = context();
  const requested = await runMain(['query', UPDATE_ONE, '--allow-write', '--format', 'json'], { processEnv: env, publicKey });
  const payload = parseJson(requested.stdout);
  const token = mintToken(payload.requestId, env);

  const other = await runMain(['query', 'update users set balance = 99 where id = 3', '--allow-write', '--approve', token, '--agent'], { processEnv: env, publicKey });
  assert.equal(other.code, 7);
  assert.match(other.stderr, /different statement, connection or mode/i);
  assert.equal(scalar(file, 'select balance from users where id = 3').balance, 30);

  const request = peekRequest(payload.requestId, env.DBCLI_STATE_DIR);
  const otherSession = signToken(
    { v: 1, jti: 'c'.repeat(24), requestId: request.requestId, fingerprint: request.fingerprint, mode: 'write', session: 'another-session', expiresAt: Date.now() + 60000 },
    approverPrivateKey(env),
  );
  const foreign = await runMain(['query', UPDATE_ONE, '--allow-write', '--approve', otherSession, '--agent'], { processEnv: env, publicKey });
  assert.equal(foreign.code, 7);
  assert.match(foreign.stderr, /another host session/i);

  const ok = await runMain(['query', UPDATE_ONE, '--allow-write', '--approve', token, '--agent', '--format', 'json'], { processEnv: env, publicKey });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(scalar(file, 'select balance from users where id = 1').balance, 0);
});

test('a dry-run token never covers the real write, and a write token covers the matching dry-run', async () => {
  const { file, env, publicKey } = context();
  const requested = await runMain(['query', 'delete from users where id = 2', '--allow-write', '--dry-run', '--format', 'json'], { processEnv: env, publicKey });
  assert.equal(requested.code, 7);
  const token = mintToken(parseJson(requested.stdout).requestId, env);

  const real = await runMain(['query', 'delete from users where id = 2', '--allow-write', '--approve', token, '--agent'], { processEnv: env, publicKey });
  assert.equal(real.code, 7);
  assert.match(real.stderr, /dry-run approval never covers/i);
  assert.equal(scalar(file, 'select count(*) as c from users').c, 5);

  const trial = await runMain(['query', 'delete from users where id = 2', '--allow-write', '--dry-run', '--approve', token, '--agent', '--format', 'json'], { processEnv: env, publicKey });
  assert.equal(trial.code, 0, trial.stderr);
  assert.equal(parseJson(trial.stdout).rolledBack, true);
});

test('--dry-run still requires --allow-write', async () => {
  const { env } = context();
  const alone = await runCli(['query', UPDATE_ONE, '--dry-run'], { env });
  assert.equal(alone.code, 3);
  assert.match(alone.stderr, /--allow-write/);
});

test('the request record keeps the statement (capped) and no credential', async () => {
  const { state, env } = context();
  const longText = 'update users set name = \'' + 'y'.repeat(5000) + '\' where id = 2';
  const requested = await runCli(['query', longText, '--allow-write', '--format', 'json'], { env });
  assert.equal(requested.code, 7);
  const payload = parseJson(requested.stdout);
  assert.ok(payload.plan.statementPreview.length <= 241);
  assert.ok(payload.card.question.includes('y'.repeat(5000)), 'the card shows the whole statement');

  const raw = fs.readFileSync(path.join(state._dir, 'requests.json'), 'utf8');
  assert.ok(!/password/i.test(raw));
  assert.ok(!raw.includes('y'.repeat(4100)), 'the record must not keep an unbounded statement');
  assert.ok(!raw.includes('dbcli1.'), 'no token before the user approves');
});

test('approve in the user terminal: full statement, passphrase, token; a wrong passphrase or a decline signs nothing', async () => {
  const { file, state, env, keyFile, publicKey } = context();
  const requested = await runCli(['query', UPDATE_ONE, '--allow-write', '--format', 'json'], { env });
  const payload = parseJson(requested.stdout);
  const args = ['--id', payload.requestId, '--request-dir', state._dir, '--key', keyFile];

  const wrongPass = await approveInTerminal(state, args, { passphrase: 'not-the-passphrase' });
  assert.equal(wrongPass.code, 7, wrongPass.stderr);
  assert.match(wrongPass.stderr, /Wrong passphrase/);
  assert.ok(peekRequest(payload.requestId, state._dir), 'a typo must not burn the request');

  const approved = await approveInTerminal(state, args);
  assert.equal(approved.code, 0, approved.stderr);
  const approval = parseJson(approved.stdout);
  assert.equal(approval.status, 'approved');
  assert.equal(approval.channel, 'user-terminal');
  assert.equal(approval.fingerprint, payload.requestId);
  assert.match(approved.stderr, /update users set balance = 0 where id = 1/, 'the terminal shows the statement');
  assert.ok(approved.stderr.includes(payload.requestId), 'and the fingerprint to compare with the card');

  const written = await runMain(['query', UPDATE_ONE, '--allow-write', '--approve', approval.token, '--agent', '--format', 'json'], { processEnv: env, publicKey });
  assert.equal(written.code, 0, written.stderr);
  assert.equal(scalar(file, 'select balance from users where id = 1').balance, 0);

  // Declining voids the request: no second chance with the same card
  const second = await runCli(['query', 'delete from users where id = 2', '--allow-write', '--format', 'json'], { env });
  const secondPayload = parseJson(second.stdout);
  const declined = await approveInTerminal(state, ['--id', secondPayload.requestId, '--request-dir', state._dir, '--key', keyFile], { confirm: false });
  assert.equal(declined.code, 7);
  assert.match(declined.stdout, /Cancelled/);
  assert.equal(peekRequest(secondPayload.requestId, state._dir), null);

  const third = await runCli(['query', 'delete from users where id = 3', '--allow-write', '--format', 'json'], { env });
  const thirdPayload = parseJson(third.stdout);
  const missingKey = await approveInTerminal(state, ['--id', thirdPayload.requestId, '--request-dir', state._dir, '--key', path.join(state._dir, 'nope.key')]);
  assert.equal(missingKey.code, 7);
  assert.match(missingKey.stderr, /approve-keygen/);
  assert.ok(peekRequest(thirdPayload.requestId, state._dir), 'a missing key must not burn the request');
});

test('a human at a terminal runs the write with a y prompt and no token; inside an agent shell the same call only prints the card', async () => {
  const { file, env } = context();
  const humanEnv = { ...env, DSH_SESSION_ID: undefined };

  const direct = await runMain(['query', UPDATE_ONE, '--allow-write', '--format', 'json'], {
    processEnv: humanEnv,
    isTty: true,
    stdinIsTty: true,
    prompts: { confirm: () => true },
  });
  assert.equal(direct.code, 0, direct.stderr);
  assert.equal(parseJson(direct.stdout).authorizedBy, 'prompt');
  assert.equal(scalar(file, 'select balance from users where id = 1').balance, 0);

  const cancelled = await runMain(['query', 'delete from users where id = 2', '--allow-write'], {
    processEnv: humanEnv,
    isTty: true,
    stdinIsTty: true,
    prompts: { confirm: () => false },
  });
  assert.equal(cancelled.code, 7);
  assert.match(cancelled.stdout, /Cancelled/);
  assert.equal(scalar(file, 'select count(*) as c from users').c, 5);

  const inAgent = await runMain(['query', 'delete from users where id = 2', '--allow-write', '--format', 'json'], {
    processEnv: env,
    isTty: true,
    stdinIsTty: true,
    prompts: { confirm: () => true },
  });
  assert.equal(inAgent.code, 7, 'an agent shell never gets the y prompt');
  assert.equal(parseJson(inAgent.stdout).status, 'approval_required');
  assert.equal(scalar(file, 'select count(*) as c from users').c, 5);
});

test('doctor reports the detected approval host, the request file and the approver key', async () => {
  const { env } = context();
  const doctor = await runCli(['doctor'], { env });
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.match(doctor.stdout, /Write approval/);
  assert.match(doctor.stdout, /ask_user_question/);
  assert.match(doctor.stdout, /requests\.json/);
  assert.match(doctor.stdout, /Approver key/);
  assert.match(doctor.stdout, /pinned [0-9a-f]{16}|MISSING/);
});
