/**
 * The write-approval gate.
 *
 * Every statement that changes data or structure passes through `authorizeWrite` before it reaches a driver,
 * and there are exactly two ways through:
 *
 *   1. A signed token: the command without `--approve` only **describes** the write and prints a confirmation
 *      card plus a request id (nothing runs). The user approves in their own terminal
 *      (`dbcli approve --id <requestId>`), which shows the full statement and mints an Ed25519 token with the
 *      approver key. The user hands the token back, and the same command runs again with
 *      `--approve <token> --agent`. An agent cannot mint a token: it has neither the terminal nor the
 *      passphrase, and `approve` refuses to run inside an agent shell.
 *   2. A human at a terminal running the write themselves: the card is printed and readline asks for `y`.
 *
 * There is no env var, no config key and no flag that approves on the user's behalf. The plan (verb + mode +
 * engine + connection + target + statement) is fingerprinted, so changing any of them invalidates every
 * earlier token. `--dry-run` needs approval too: on MySQL/Oracle-style engines DDL commits implicitly and a
 * rollback cannot undo it.
 */

import { consumeApproval, issueRequest, requestDir, verificationKey } from './approval.mjs';
import { ApprovalError } from './errors.mjs';
import { buildCard, detectHost, hostName, hostSession, isAgentHost } from './hosts.mjs';
import { targetText } from './connections.mjs';
import { truncate } from './output.mjs';

/** Placeholder in `next.thenRunArgs`: the agent replaces it with the token the user pasted back */
export const TOKEN_PLACEHOLDER = '<APPROVAL_TOKEN>';

/**
 * Describe one write in a way that can be fingerprinted and shown to a human.
 * The statement is the exact text that will run (statement previews are for compact listings only).
 */
export function buildPlan({ conn, mode, statement, verb, risks = [] }) {
  const text = String(statement ?? '');
  return {
    verb: String(verb || 'write').toLowerCase(),
    mode: mode === 'dry-run' ? 'dry-run' : 'write',
    engine: conn?.type ?? 'unknown',
    connection: conn?.name ?? '(unnamed)',
    target: conn ? targetText(conn) : '(unknown target)',
    statement: text.trim(),
    statementPreview: truncate(text.replace(/\s+/g, ' ').trim(), 240),
    risks: Array.isArray(risks) ? risks : [],
  };
}

/** Quote one argument for the copy-paste commands printed in the payload (thenRunArgs stays exact) */
function quoteArg(value) {
  const text = String(value ?? '');
  if (!text) return '""';
  if (/^[A-Za-z0-9_./:=@%+,-]+$/.test(text)) return text;
  return `"${text.replace(/"/g, '\\"')}"`;
}

/** `<node> "<skill>/bin/dbcli.mjs"` — the same interpreter that is running now, so the hint always works */
function cliPrefix() {
  const script = process.argv[1];
  if (!script) return 'dbcli';
  const executable = /^node(\.exe)?$/i.test(process.execPath.match(/[^\\/]+$/)?.[0] ?? '') ? 'node' : process.execPath;
  return `${quoteArg(executable)} ${quoteArg(script)}`;
}

export function commandText(args = []) {
  return `${cliPrefix()} ${args.map(quoteArg).join(' ')}`;
}

function buildApprovalPayload({ plan, card, request, argv }) {
  const host = detectHost();
  // This one is for the **user**, in a terminal the agent does not control; the request lives where the agent ran.
  const onApproveArgs = ['approve', '--id', request.requestId, '--request-dir', requestDir()];
  const thenRunArgs = [...argv, '--approve', TOKEN_PLACEHOLDER, '--agent'];
  return {
    status: 'approval_required',
    channel: 'agent',
    host: host.key,
    requestId: request.requestId,
    expiresAt: new Date(request.expiresAt).toISOString(),
    plan,
    card,
    next: {
      tool: host.tool,
      params: {
        questions: [{ id: 'dbcli-approval', header: card.header, question: card.question, options: card.options, multi_select: false }],
      },
      onApprove: commandText(onApproveArgs),
      onApproveArgs,
      onApproveBy: 'user',
      thenRun: commandText(thenRunArgs),
      thenRunArgs,
    },
    note:
      'Nothing has been executed. Show the card to the user first. The approval token can only be minted by the user, ' +
      'in their own terminal (`onApprove`), or by an external signer holding the approver key — an agent cannot sign it, ' +
      `and \`dbcli approve\` refuses to run inside an agent shell. After the user pastes the token back, replace ${TOKEN_PLACEHOLDER} ` +
      'in next.thenRunArgs and rerun. A write token also covers the matching --dry-run (the trial run does not spend it).',
  };
}

/** Terminal confirmation for a write the user runs themselves: the only path that needs no token */
async function confirmInTerminal(card) {
  process.stderr.write(`\n${card.header}\n${card.question}\n\n`);
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question('  同意执行请输入 y，其它任意输入取消 [y/N] ');
    return /^(y|yes|同意执行)$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/**
 * Decide whether this write may run.
 *
 * @returns {Promise<
 *   | {ok:true, authorizedBy:'token'|'prompt', grant?:object, consumed?:boolean}
 *   | {ok:false, approvalRequired:true, result:{approval:object}}
 *   | {ok:false, declined:true, result:{text:string, exitCode:number}}
 * >}
 */
export async function authorizeWrite({ plan, options = {}, isTty = false, stdinIsTty, argv = [], prompts = {}, publicKey }) {
  const session = hostSession();
  const token = options.approve;

  if (token) {
    // `publicKey` is a programmatic seam (tests, embedders); the command line always uses the pinned key.
    const key = publicKey ? { ok: true, key: publicKey } : verificationKey();
    if (!key.ok) throw new ApprovalError(`Write not authorized: ${key.reason}.`);
    const result = consumeApproval({ plan, token, session, publicKey: key.key });
    if (!result.ok) throw new ApprovalError(`Write not authorized: ${result.reason}.`);
    return { ok: true, authorizedBy: 'token', grant: result.grant, consumed: result.consumed };
  }

  const card = buildCard(plan);

  // A person at a real terminal, not an agent shell: the prompt is the approval and no token is needed.
  const interactive = isTty && (stdinIsTty ?? Boolean(process.stdin.isTTY)) && !isAgentHost();
  if (interactive) {
    const approved = prompts.confirm ? await prompts.confirm(card) : await confirmInTerminal(card);
    if (approved) return { ok: true, authorizedBy: 'prompt' };
    return {
      ok: false,
      declined: true,
      result: { text: 'Cancelled: nothing was executed.\n', exitCode: 7 },
    };
  }

  const request = issueRequest(plan, { session, host: hostName() });
  return { ok: false, approvalRequired: true, result: { approval: buildApprovalPayload({ plan, card, request, argv }) } };
}

/** Human-readable form of an approval request (the JSON form is what agents and pipes receive) */
export function approvalText(approval) {
  const lines = [
    'This operation changes the database and needs your confirmation before anything runs.',
    '',
    approval.card.header,
    approval.card.question,
    '',
    `  request : ${approval.requestId}   (valid until ${approval.expiresAt})`,
    '  approve : run this in YOUR OWN terminal (an agent cannot run it), then paste the token back',
    `            ${approval.next.onApprove}`,
    `  then    : ${approval.next.thenRun}`,
  ];
  return `${lines.join('\n')}\n`;
}

export function renderApproval(approval, { format = 'auto', isTty = false } = {}) {
  const mode = format === 'auto' ? (isTty ? 'table' : 'json') : format;
  if (mode === 'json') return `${JSON.stringify(approval, null, 2)}\n`;
  return approvalText(approval);
}
