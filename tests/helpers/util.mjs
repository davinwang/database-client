/** Test helpers: temp directories, CLI subprocess runs, mock servers. */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { main } from '../../lib/cli.mjs';
import { decryptPrivateKey, generateApproverKey, peekRequest, signApproval } from '../../lib/approval.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BIN = path.join(ROOT, 'bin', 'dbcli.mjs');

export function tempDir(prefix = 'dbcli-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeFile(dir, name, content) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

/** Run the CLI and return {code, stdout, stderr}; env is merged over process.env (inherited DB_* vars are stripped by default).
 *  1) Async: mock servers run in the same process, so a synchronous spawn would block the event loop;
 *  2) Output goes to files instead of pipes: some sandboxes (DSH) forbid named pipes for child processes (spawn EPERM). */
export function runCli(args, { cwd = ROOT, env = {}, stripDbEnv = true } = {}) {
  const baseEnv = { ...process.env };
  if (stripDbEnv) {
    for (const key of Object.keys(baseEnv)) {
      if (/^(DB_|DATABASE_|MYSQL_|PG|POSTGRES_|ORACLE_|REDIS_|MONGO|MONGODB_|CLICKHOUSE_|ELASTIC|ES_|SQLSERVER|MSSQL_|SQLITE_|SPRING_DATASOURCE|SPRING_DATA_|JDBC_)/i.test(key)) delete baseEnv[key];
    }
  }
  // Short TTLs and state locations set by the approval unit tests must not leak into subprocess runs
  // (all test files share one process under `npm run test:sandbox`)
  delete baseEnv.DBCLI_APPROVE_TTL_MS;
  delete baseEnv.DBCLI_GRANT_TTL_MS;
  delete baseEnv.DBCLI_STATE_DIR;
  delete baseEnv.DBCLI_REQUEST_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbcli-run-'));
  const outFile = path.join(dir, 'stdout.txt');
  const errFile = path.join(dir, 'stderr.txt');
  const outFd = fs.openSync(outFile, 'w');
  const errFd = fs.openSync(errFile, 'w');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd,
      env: { ...baseEnv, ...env },
      stdio: ['ignore', outFd, errFd],
    });
    const timer = setTimeout(() => child.kill(), 30000);
    child.on('error', () => {
      clearTimeout(timer);
      fs.closeSync(outFd);
      fs.closeSync(errFd);
      resolve({ code: -1, stdout: '', stderr: 'spawn failed' });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      fs.closeSync(outFd);
      fs.closeSync(errFd);
      const stdout = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
      const stderr = fs.existsSync(errFile) ? fs.readFileSync(errFile, 'utf8') : '';
      fs.rmSync(dir, { recursive: true, force: true });
      resolve({ code: code ?? -1, stdout, stderr, signal });
    });
  });
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Passphrase of every test approver key */
export const APPROVER_PASSPHRASE = 'test-passphrase-123';

/** request directory → generated key pair, so the helpers can sign what a real terminal would sign */
const approverKeys = new Map();

/**
 * Per-test approval hand-off directory, an approver key pair and a fixed host session (so tokens cannot leak
 * between tests). The key pair is never pinned on disk: the pin lives at a fixed per-user path the agent
 * cannot move, so the write side is exercised with the public key injected into `main()` instead.
 */
export function approvalEnv({ session = 'test-session' } = {}) {
  const dir = tempDir('dbcli-approval-state-');
  const key = generateApproverKey(APPROVER_PASSPHRASE);
  approverKeys.set(dir, key);
  return { DBCLI_STATE_DIR: dir, DSH_SESSION_ID: session, _dir: dir, _key: key };
}

/** The public key of the approver that `approvalEnv()` created for this env */
export function approverPublicKey(env = {}) {
  const key = approverKeys.get(env.DBCLI_STATE_DIR);
  if (!key) throw new Error(`no test approver key for ${env.DBCLI_STATE_DIR}`);
  return createPublicKey(key.publicKeyPem);
}

/** The private key of the approver that `approvalEnv()` created for this env (what the user's terminal holds) */
export function approverPrivateKey(env = {}) {
  const key = approverKeys.get(env.DBCLI_STATE_DIR);
  if (!key) throw new Error(`no test approver key for ${env.DBCLI_STATE_DIR}`);
  return decryptPrivateKey(key.blob, APPROVER_PASSPHRASE);
}

/**
 * Sign a pending request the way `dbcli approve` does in the user's terminal (the CLI command itself needs a
 * real TTY, which a test runner does not have): read the request, sign it with the test approver key.
 */
export function mintToken(requestId, env = {}) {
  const key = approverKeys.get(env.DBCLI_STATE_DIR);
  if (!key) throw new Error(`no test approver key for ${env.DBCLI_STATE_DIR}`);
  const request = peekRequest(requestId, env.DBCLI_STATE_DIR);
  if (!request) return null;
  return signApproval(request, decryptPrivateKey(key.blob, APPROVER_PASSPHRASE)).token;
}

/** Run the CLI in-process (mock servers live in this process) and capture its output */
export async function runMain(args, options = {}) {
  const out = [];
  const err = [];
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  // The approval module and the host detection read the real environment, not main()'s processEnv
  const saved = { stateDir: process.env.DBCLI_STATE_DIR, session: process.env.DSH_SESSION_ID };
  if (options.processEnv?.DBCLI_STATE_DIR !== undefined) process.env.DBCLI_STATE_DIR = options.processEnv.DBCLI_STATE_DIR;
  if (options.processEnv && 'DSH_SESSION_ID' in options.processEnv) {
    if (options.processEnv.DSH_SESSION_ID === undefined) delete process.env.DSH_SESSION_ID;
    else process.env.DSH_SESSION_ID = options.processEnv.DSH_SESSION_ID;
  }
  process.stdout.write = (chunk) => {
    out.push(String(chunk));
    return true;
  };
  process.stderr.write = (chunk) => {
    err.push(String(chunk));
    return true;
  };
  try {
    const code = await main(args, { isTty: false, ...options });
    return { code, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    if (saved.stateDir === undefined) delete process.env.DBCLI_STATE_DIR;
    else process.env.DBCLI_STATE_DIR = saved.stateDir;
    if (saved.session === undefined) delete process.env.DSH_SESSION_ID;
    else process.env.DSH_SESSION_ID = saved.session;
  }
}

/**
 * Run a write through the full approval flow:
 * request (no --approve) → the user's terminal signs a token → rerun with --approve <token> --agent.
 * Returns every step so a test can assert on the intermediate payload too.
 */
export async function approveWrite(args, { env = {}, cwd = ROOT } = {}) {
  const publicKey = approverPublicKey(env);
  const requested = await runMain(args, { processEnv: env, cwd, publicKey });
  const payload = parseJson(requested.stdout);
  if (!payload || payload.status !== 'approval_required') return { requested, payload, token: null, executed: null };
  const token = mintToken(payload.requestId, env);
  const executed = await runMain([...args, '--approve', token, '--agent'], { processEnv: env, cwd, publicKey });
  return { requested, payload, token, executed };
}
