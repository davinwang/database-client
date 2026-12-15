/**
 * Write-approval hand-off: request → human approval → signed token.
 *
 * The gate answers one question: *did a human, somewhere the agent does not control, approve exactly this
 * statement?* The agent and the CLI share one shell, so anything the CLI can read or write there is also
 * available to the agent. What is therefore never put in the hand-off record is a usable credential:
 *
 *   - a **request** holds the plan (so the user's own terminal can show the statement) and nothing secret;
 *   - an **approval** is an Ed25519-signed token, minted only from the user's terminal, with a private key
 *     that is encrypted with a passphrase the CLI never stores. Verification needs only the public key.
 *
 * A token is bound to the fingerprint of the plan (verb + mode + engine + connection + target + the exact
 * statement), to the host session that asked, and to an expiry. It is recorded as used after the run, in a
 * file the agent can edit: replay protection is therefore advisory, and what a replay can do is run the same
 * approved statement again.
 *
 * Honest boundary: with one OS user there is no cryptographic wall between an agent and this CLI. This design
 * makes the casual bypass impossible (no code to lift from disk, `approve` refuses to run in an agent shell),
 * and makes a deliberate forgery require replacing the pinned public key, which a file sandbox such as DSH's
 * workspace-write policy turns into an approval prompt for the user. For a hard boundary keep the approver key
 * off the machine, or use a read-only database account.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { truncate } from './output.mjs';

/** Confirmation option labels; the card is read by the person who approves */
export const ACCEPT_LABEL = '同意执行';
export const DECLINE_LABEL = '取消';
export const DECLINE_LABELS = [DECLINE_LABEL];

const numberEnv = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/** How long a pending request stays valid: long enough to switch to a terminal and type a passphrase */
export const APPROVE_TTL_MS = numberEnv('DBCLI_APPROVE_TTL_MS', 15 * 60 * 1000);
/** How long a signed token can be used, and only once (a dry-run does not spend a write approval) */
export const GRANT_TTL_MS = numberEnv('DBCLI_GRANT_TTL_MS', 10 * 60 * 1000);

/** How much of the statement is kept for compact listings (the fingerprint and the token use the full text) */
const PREVIEW_LIMIT = 240;
/** How much of the statement a request keeps so the user's terminal can show it (longer text is flagged) */
const STATEMENT_LIMIT = 4000;

const TOKEN_PREFIX = 'dbcli1.';
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------------ locations */

/**
 * Where requests live: the OS temp directory, writable in agent sandboxes, wiped by the OS, and separate
 * from any project file. `DBCLI_STATE_DIR` / `DBCLI_REQUEST_DIR` override it. Nothing secret is stored here.
 */
export function requestDir() {
  const override = process.env.DBCLI_STATE_DIR || process.env.DBCLI_REQUEST_DIR;
  return override ? path.resolve(override) : path.join(os.tmpdir(), 'dbcli-requests');
}

export function requestFile(dir = requestDir()) {
  return path.join(dir, 'requests.json');
}

export function usedTokenFile(dir = requestDir()) {
  return path.join(dir, 'used-tokens.json');
}

/**
 * Where the approver key pair lives: a per-user directory, deliberately **not** the temp directory and not the
 * project, because the public key is the trust anchor for every token. It is fixed on purpose: an environment
 * variable or a flag could be set by the agent, which would let it point the pin at a key it generated itself.
 * `dbcli approve --key <file>` can still read a private key from anywhere; only the pin cannot be moved.
 */
export function approvalHome() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'dbcli');
  }
  return path.join(os.homedir(), '.local', 'state', 'dbcli');
}

export function publicKeyFile() {
  return path.join(approvalHome(), 'approver.pub');
}

export function privateKeyFile() {
  return path.join(approvalHome(), 'approver.key');
}

/** True when the pinned public key sits in a directory the agent normally can write (project dir / skill dir) */
export function pinIsAgentWritable() {
  const file = path.resolve(publicKeyFile());
  const roots = [path.resolve(process.cwd()), SKILL_DIR];
  return roots.some((root) => file === root || file.startsWith(`${root}${path.sep}`));
}

/* ------------------------------------------------------------------ storage */

function emptyRequests() {
  return { version: 2, requests: {} };
}

function readJson(file, fallback) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : fallback();
  } catch {
    return fallback();
  }
}

function storeError(file, error) {
  // Fail closed: without a place to record the request there is nothing the user can approve, so no write either.
  return new Error(
    [
      `Cannot record the approval hand-off in ${file} (${error?.code || error?.message}).`,
      'Approval bookkeeping must live somewhere writable; while it cannot be written, no write is executed.',
      'Let the execution environment write that directory, or point DBCLI_STATE_DIR at a writable one.',
    ].join('\n'),
  );
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeJson(file, data) {
  const body = JSON.stringify(data, null, 2);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch (error) {
    throw storeError(file, error);
  }

  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    try {
      // Write-then-rename so a concurrent reader never sees a half-written file
      fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
      return;
    } catch (error) {
      lastError = error;
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore: the temp file may not exist */
      }
      // Windows: an antivirus/indexer scan can briefly lock the file (EPERM/EBUSY).
      // Fall back to an in-place write, which is still atomic enough for a single short record.
      try {
        fs.writeFileSync(file, body, { encoding: 'utf8', mode: 0o600 });
        return;
      } catch (inner) {
        lastError = inner;
      }
      sleepSync(20);
    }
  }
  throw storeError(file, lastError);
}

function pruneRequests(store, now = Date.now()) {
  for (const [key, value] of Object.entries(store.requests)) {
    if (!value || !Number.isFinite(value.expiresAt) || value.expiresAt <= now) delete store.requests[key];
  }
  return store;
}

function readRequests(dir = requestDir()) {
  const raw = readJson(requestFile(dir), emptyRequests);
  const store = { version: 2, requests: raw.requests ?? {} };
  return pruneRequests(store);
}

/* ------------------------------------------------------------------ plan fingerprint */

/**
 * A write plan. Everything that changes what the database does must be part of the fingerprint, so a changed
 * statement/connection/mode silently invalidates every earlier token.
 * @param {{verb?:string, mode?:string, engine?:string, connection?:string, target?:string, statement?:string}} plan
 */
export function fingerprintOf(plan = {}) {
  const canonical = JSON.stringify([
    String(plan.verb ?? '').toLowerCase(),
    String(plan.mode ?? ''),
    String(plan.engine ?? ''),
    String(plan.connection ?? ''),
    String(plan.target ?? ''),
    String(plan.statement ?? '').trim(),
  ]);
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function preview(statement) {
  return truncate(String(statement ?? '').replace(/\s+/g, ' ').trim(), PREVIEW_LIMIT);
}

function cappedStatement(statement) {
  const text = String(statement ?? '');
  if (text.length <= STATEMENT_LIMIT) return { statement: text, truncated: false };
  return { statement: `${text.slice(0, STATEMENT_LIMIT)}\n…(truncated, ${text.length} chars in total)`, truncated: true };
}

/* ------------------------------------------------------------------ requests */

/**
 * Register a confirmation request (nothing has executed at this point). It carries no credential: the token
 * is minted later, by the user, from a terminal the agent does not control.
 * @returns {{requestId:string, fingerprint:string, plan:object, session:string, host:string, issuedAt:string, expiresAt:number, accept:string, declines:string[]}}
 */
export function issueRequest(plan, { session = '', host = '', dir = requestDir() } = {}) {
  const store = readRequests(dir);
  const fingerprint = fingerprintOf(plan);
  const now = Date.now();
  const kept = cappedStatement(plan.statement);
  const request = {
    requestId: fingerprint,
    fingerprint,
    plan: {
      ...plan,
      statement: kept.statement,
      statementPreview: plan.statementPreview ?? preview(plan.statement),
      statementTruncated: kept.truncated,
    },
    session,
    host,
    accept: ACCEPT_LABEL,
    declines: DECLINE_LABELS,
    issuedAt: new Date(now).toISOString(),
    expiresAt: now + APPROVE_TTL_MS,
  };
  store.requests[fingerprint] = request;
  writeJson(requestFile(dir), store);
  return request;
}

/** Pending (unexpired) requests, oldest first */
export function listRequests(dir = requestDir()) {
  return Object.values(readRequests(dir).requests).sort((a, b) => a.expiresAt - b.expiresAt);
}

/** @returns {object|null} an unexpired request */
export function peekRequest(requestId, dir = requestDir()) {
  const request = readRequests(dir).requests[String(requestId ?? '').trim()] ?? null;
  if (!request) return null;
  return request.expiresAt > Date.now() ? request : null;
}

/** Drop a request without approving it (the user declined in their terminal) */
export function voidRequest(requestId, dir = requestDir()) {
  const store = readRequests(dir);
  const id = String(requestId ?? '').trim();
  if (!store.requests[id]) return false;
  delete store.requests[id];
  writeJson(requestFile(dir), store);
  return true;
}

/* ------------------------------------------------------------------ approver keys */

const b64 = (buffer) => Buffer.from(buffer).toString('base64');
const unb64 = (text) => Buffer.from(String(text), 'base64');
const b64url = (buffer) => Buffer.from(buffer).toString('base64url');

/** Short, stable identifier of a public key (first 16 hex of its DER sha256) */
export function keyFingerprint(publicKeyPem) {
  const der = crypto.createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex').slice(0, 16);
}

/**
 * Create an approver key pair. The private key never touches the disk in clear text: it is encrypted with a
 * key derived from the passphrase (scrypt) and AES-256-GCM.
 * @returns {{blob:string, publicKeyPem:string, fingerprint:string}}
 */
export function generateApproverKey(passphrase) {
  if (String(passphrase ?? '').length < 8) throw new Error('The approver passphrase must be at least 8 characters.');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(String(passphrase), salt, 32, SCRYPT);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(privateKey, 'utf8'), cipher.final()]);
  const blob = {
    v: 1,
    kdf: 'scrypt',
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    salt: b64(salt),
    iv: b64(iv),
    tag: b64(cipher.getAuthTag()),
    data: b64(data),
  };
  return { blob: `${JSON.stringify(blob, null, 2)}\n`, publicKeyPem: publicKey, fingerprint: keyFingerprint(publicKey) };
}

/** Decrypt an approver private key. Throws with a plain message when the passphrase is wrong. */
export function decryptPrivateKey(blobText, passphrase) {
  let blob;
  try {
    blob = JSON.parse(String(blobText));
  } catch {
    throw new Error('The approver key file is not readable (expected the JSON written by `dbcli approve-keygen`).');
  }
  if (blob?.v !== 1 || blob.kdf !== 'scrypt') throw new Error('Unsupported approver key format.');
  const key = crypto.scryptSync(String(passphrase ?? ''), unb64(blob.salt), 32, {
    N: blob.N,
    r: blob.r,
    p: blob.p,
    maxmem: SCRYPT.maxmem,
  });
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, unb64(blob.iv));
  decipher.setAuthTag(unb64(blob.tag));
  let pem;
  try {
    pem = Buffer.concat([decipher.update(unb64(blob.data)), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('Wrong passphrase for the approver key.');
  }
  return crypto.createPrivateKey(pem);
}

/** The pinned public key every token is verified against. */
export function verificationKey() {
  const file = publicKeyFile();
  if (!fs.existsSync(file)) {
    return {
      ok: false,
      file,
      reason: `there is no approver public key at ${file}; the user creates one once in their own terminal with \`dbcli approve-keygen\``,
    };
  }
  try {
    const pem = fs.readFileSync(file, 'utf8');
    return { ok: true, file, key: crypto.createPublicKey(pem), fingerprint: keyFingerprint(pem) };
  } catch (error) {
    return { ok: false, file, reason: `cannot read the approver public key ${file} (${error?.message})` };
  }
}

/** What `doctor` reports about the approval setup (no secrets) */
export function approvalStatus({ session = '', host = '' } = {}) {
  const key = verificationKey();
  return {
    host,
    session,
    requestFile: requestFile(),
    publicKeyFile: key.file,
    publicKeyPresent: key.ok,
    publicKeyFingerprint: key.ok ? key.fingerprint : null,
    privateKeyPresent: fs.existsSync(privateKeyFile()),
    pinAgentWritable: pinIsAgentWritable(),
    requestTtlMs: APPROVE_TTL_MS,
    tokenTtlMs: GRANT_TTL_MS,
  };
}

/* ------------------------------------------------------------------ tokens */

function canonical(payload) {
  return JSON.stringify([1, payload.jti, payload.requestId, payload.fingerprint, payload.mode, payload.session, payload.expiresAt]);
}

/**
 * Sign an arbitrary token payload with an approver private key. Only a holder of that key can do this.
 * @returns {string} `dbcli1.<base64url payload>.<base64url signature>`
 */
export function signToken(payload, privateKey) {
  const signature = crypto.sign(null, Buffer.from(canonical(payload), 'utf8'), privateKey);
  return `${TOKEN_PREFIX}${b64url(JSON.stringify(payload))}.${b64url(signature)}`;
}

/**
 * Mint the approval token for a request. Only a holder of the approver private key can do this.
 * @returns {{token:string, payload:object}}
 */
export function signApproval(request, privateKey) {
  const payload = {
    v: 1,
    jti: crypto.randomBytes(12).toString('hex'),
    requestId: request.requestId,
    fingerprint: request.fingerprint,
    mode: request.plan?.mode === 'dry-run' ? 'dry-run' : 'write',
    session: request.session ?? '',
    expiresAt: Date.now() + GRANT_TTL_MS,
  };
  return { token: signToken(payload, privateKey), payload };
}

/** @returns {{ok:true, payload:object}|{ok:false, reason:string}} */
export function verifyToken(token, publicKey) {
  const text = String(token ?? '').trim();
  if (!text.startsWith(TOKEN_PREFIX)) return { ok: false, reason: 'this is not an approval token (expected dbcli1.…); a guessed or remembered code never works' };
  const parts = text.slice(TOKEN_PREFIX.length).split('.');
  if (parts.length !== 2) return { ok: false, reason: 'malformed approval token' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed approval token' };
  }
  if (payload?.v !== 1 || !payload.jti || !payload.fingerprint) return { ok: false, reason: 'unsupported approval token' };
  let valid = false;
  try {
    valid = crypto.verify(null, Buffer.from(canonical(payload), 'utf8'), publicKey, Buffer.from(parts[1], 'base64url'));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: 'the approval token is not signed by the pinned approver key' };
  return { ok: true, payload };
}

function readUsed(dir) {
  const raw = readJson(usedTokenFile(dir), () => ({ used: {} }));
  const used = raw.used ?? {};
  const now = Date.now();
  for (const [key, expiresAt] of Object.entries(used)) {
    if (!Number.isFinite(expiresAt) || expiresAt <= now) delete used[key];
  }
  return used;
}

/**
 * Spend an approval token for this exact plan.
 *
 * A **write** approval also covers the matching `--dry-run` of the same statement (verifying the blast radius
 * is strictly weaker), and that trial run does not spend it: approve once, dry-run, then write. A dry-run
 * approval never covers a write.
 *
 * @returns {{ok:boolean, grant?:object, consumed?:boolean, reason?:string}}
 */
export function consumeApproval({ plan, token, session = '', publicKey, dir = requestDir() } = {}) {
  const verified = verifyToken(token, publicKey);
  if (!verified.ok) return { ok: false, reason: verified.reason };
  const payload = verified.payload;

  if (plan?.mode === 'write' && payload.mode !== 'write') {
    return { ok: false, reason: 'a dry-run approval never covers the real write' };
  }
  const candidates = [fingerprintOf(plan)];
  if (plan?.mode === 'dry-run') candidates.push(fingerprintOf({ ...plan, mode: 'write' }));
  if (!candidates.includes(payload.fingerprint)) {
    return { ok: false, reason: 'the approval was issued for a different statement, connection or mode' };
  }
  if (payload.expiresAt <= Date.now()) return { ok: false, reason: 'the approval expired; ask the user for a new one' };
  if (session && payload.session && payload.session !== session) {
    return { ok: false, reason: 'the approval belongs to another host session; ask the user again in this session' };
  }

  const used = readUsed(dir);
  if (used[payload.jti]) return { ok: false, reason: 'this approval was already used' };
  const keep = plan?.mode === 'dry-run' && payload.mode === 'write';
  if (!keep) {
    used[payload.jti] = payload.expiresAt;
    try {
      writeJson(usedTokenFile(dir), { used });
    } catch {
      /* best effort: single-use bookkeeping must never block an approved write */
    }
  }
  return { ok: true, grant: payload, consumed: !keep };
}
