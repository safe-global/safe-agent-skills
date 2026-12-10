import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { getAddress, isAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  checkDelegateSignature, deadlineOf, delegateTypedData, normaliseV, totpAt,
} from './delegate.ts';
import { CliError } from './errors.ts';
import { call, failure } from './http.ts';
import { readKeychain, readOnePassword, writeKeychain, writeOnePassword } from './key-vault.ts';
import type { ExecRunner } from './key-vault.ts';
import { chainIdOf } from './propose.ts';
import { isObject } from './rpc.ts';

type ProposerKeyBackend = 'keychain' | 'onepassword' | 'existing-keychain' | 'existing-onepassword';

export type ProposerSetupResult = {
  registered: true;
  mode: 'registered' | 'exists';
  chain: string;
  chainId: number;
  safe: Address;
  delegate: Address;
  delegator: Address;
  label: string;
  storage: ProposerKeyBackend;
  target: string;
  nextStep: string;
};

export type ProposerSetupOptions = {
  chain: string;
  safe: Address;
  allChains?: boolean;
  noOpen?: boolean;
  defaultLabel?: string;
  timeoutMs?: number;
  exec?: ExecRunner;
  platform?: string;
  onUrl?: (url: string) => void;
  ioErr?: (text: string) => void;
  fetchOwners?: (chain: string, safe: Address) => Promise<string[]>;
  resolveChainId?: (chain: string) => Promise<number>;
  submitDelegate?: (
    chain: string, body: Record<string, unknown>,
  ) => Promise<{ status: number; body: unknown }>;
};

const PROPOSER_SETUP_TIMEOUT_MS = 300_000;
const MAX_POST_BYTES = 16_384;
const DELEGATES_PATH = '/queue/api/v1/delegates';
const SIGNATURE_RE = /^0x[0-9a-fA-F]{130}$/;
const LABEL_UNSAFE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const LABEL_MAX_CHARS = 50;
const BACKENDS = new Set<ProposerKeyBackend>([
  'keychain', 'onepassword', 'existing-keychain', 'existing-onepassword',
]);
const CSP = 'default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; ' +
  'connect-src \'self\'; form-action \'self\'';

const usage = (msg: string) => new CliError('usage', msg);
const refused = (msg: string) => new CliError('refused', msg);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const owns = (owners: string[], addr: string) => owners.some((o) => same(o, addr));
const strField = (raw: Record<string, unknown>, key: string) =>
  (typeof raw[key] === 'string' ? raw[key].trim() : '');

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', CSP);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  setSecurityHeaders(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buf.length;
    if (size > MAX_POST_BYTES) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function hasValidCsrf(parsed: unknown, expected: string): parsed is Record<string, unknown> {
  return isObject(parsed) && typeof parsed.csrf === 'string' && safeEqual(parsed.csrf, expected);
}

async function parsePost(
  req: IncomingMessage, port: number, csrfToken: string,
): Promise<{ ok: true; data: Record<string, unknown> }
  | { ok: false; status: number; error: string }> {
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://127.0.0.1:${port}`) {
    return { ok: false, status: 403, error: 'forbidden origin' };
  }
  const text = await readBody(req);
  if (text === null) return { ok: false, status: 413, error: 'payload too large' };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    return { ok: false, status: 400, error: 'invalid JSON body' };
  }
  if (!hasValidCsrf(parsed, csrfToken)) {
    return { ok: false, status: 403, error: 'invalid CSRF token' };
  }
  return { ok: true, data: parsed };
}

async function defaultFetchOwners(chain: string, safe: Address): Promise<string[]> {
  const reply = await call(chain, 'GET', `/api/v1/safes/${safe}/`);
  if (reply.status === 404) {
    throw new CliError('rejected', `the Safe ${safe} is not known on ${chain}`);
  }
  const err = failure(reply);
  if (err !== null) throw err;
  const body = reply.body as { owners?: unknown };
  if (!Array.isArray(body.owners) || !body.owners.every((x) => typeof x === 'string')) {
    throw new CliError('server_error', 'Safe info response did not include owners');
  }
  return body.owners;
}

async function defaultSubmitDelegate(chain: string, body: Record<string, unknown>) {
  const reply = await call(chain, 'POST', DELEGATES_PATH, body);
  return { status: reply.status, body: reply.body };
}

function provisionProposerKey(
  storage: ProposerKeyBackend, target: string, exec?: ExecRunner, platform?: string,
): { delegate: Address; target: string } {
  if (storage === 'keychain') {
    const key = generatePrivateKey();
    const { address } = privateKeyToAccount(key);
    writeKeychain(target, key, exec, platform);
    return { delegate: address, target: `safe-cli-proposer/${target}` };
  }
  if (storage === 'onepassword') {
    const key = generatePrivateKey();
    const { address } = privateKeyToAccount(key);
    const ref = writeOnePassword(target, key, address, exec);
    return { delegate: address, target: ref };
  }
  if (storage === 'existing-keychain') {
    const key = readKeychain(target, exec, platform);
    return { delegate: privateKeyToAccount(key).address, target: `safe-cli-proposer/${target}` };
  }
  const key = readOnePassword(target, exec);
  return { delegate: privateKeyToAccount(key).address, target };
}

function validateLabel(raw: string): string | null {
  const label = raw === '' ? 'safe-cli' : raw;
  if (LABEL_UNSAFE_RE.test(label)) return null;
  // eslint-disable-next-line @typescript-eslint/no-misused-spread -- counts code points
  if ([...label].length > LABEL_MAX_CHARS) return null;
  return label;
}

function renderScriptPart1(csrf: string, owners: string[], signedChainId: number): string {
  return [
    `const CSRF = ${JSON.stringify(csrf)};`,
    `const OWNERS = ${JSON.stringify(owners.map((o) => o.toLowerCase()))};`,
    `const SIGNED_CHAIN_ID = ${signedChainId};`,
    'let prepared = null;',
    'const s1 = document.getElementById("s1Msg"), s2 = document.getElementById("s2Msg");',
    'const step2 = document.getElementById("step2");',
    'const prepBtn = document.getElementById("prepBtn");',
    'const walletBtn = document.getElementById("walletBtn");',
    'const manualBtn = document.getElementById("manualBtn");',
    'function setMsg(el, cls, txt) { el.className = "msg " + cls; el.textContent = txt; }',
    'prepBtn.addEventListener("click", async () => {',
    '  prepBtn.disabled = true; setMsg(s1, "", "Generating/loading key in local vault...");',
    '  const storage = document.querySelector("input[name=storage]:checked").value;',
    '  const target = document.getElementById("targetInput").value.trim();',
    '  try {',
    '    const r = await fetch("/prepare", { method: "POST",',
    '      headers: { "Content-Type": "application/json" },',
    '      body: JSON.stringify({ csrf: CSRF, storage, target }) });',
    '    const d = await r.json();',
    '    if (!d.ok) {',
    '      setMsg(s1, "err", d.error || "Key setup failed."); prepBtn.disabled = false; return;',
    '    }',
    '    prepared = d;',
    '    setMsg(s1, "ok", "Proposer key ready: " + d.delegate + " (" + d.target + ")");',
    '    document.getElementById("delegateAddr").textContent = d.delegate;',
    '    document.getElementById("typedJson").textContent = JSON.stringify(d.typedData, null, 2);',
    '    step2.style.display = "block";',
    '  } catch { setMsg(s1, "err", "Local server unreachable."); prepBtn.disabled = false; }',
    '});',
  ].join('\n');
}

function renderScriptPart2(): string {
  return [
    'async function submitSig(delegator, signature) {',
    '  const label = document.getElementById("labelInput").value.trim() || "safe-cli";',
    '  setMsg(s2, "", "Verifying signature & registering proposer...");',
    '  const r = await fetch("/register", { method: "POST",',
    '    headers: { "Content-Type": "application/json" },',
    '    body: JSON.stringify({ csrf: CSRF, delegator, signature, label }) });',
    '  const d = await r.json();',
    '  if (d.ok) {',
    '    setMsg(s2, "ok", d.message + " You can close this tab and return to your agent.");',
    '    walletBtn.disabled = true; manualBtn.disabled = true;',
    '  } else { setMsg(s2, "err", d.error || "Registration failed."); }',
    '}',
    'walletBtn.addEventListener("click", async () => {',
    '  if (!prepared) return;',
    '  if (!window.ethereum) {',
    '    setMsg(s2, "err", "No browser wallet found. Use manual fallback."); return;',
    '  }',
    '  try {',
    '    const accs = await window.ethereum.request({ method: "eth_requestAccounts" });',
    '    const acct = accs && accs[0];',
    '    if (!acct) { setMsg(s2, "err", "No wallet account selected."); return; }',
    '    if (!OWNERS.includes(acct.toLowerCase())) {',
    '      setMsg(s2, "err", "Connected wallet " + acct + " is not an owner."); return;',
    '    }',
    '    if (SIGNED_CHAIN_ID > 0) {',
    '      const hexId = "0x" + SIGNED_CHAIN_ID.toString(16);',
    '      await window.ethereum.request({ method: "wallet_switchEthereumChain",',
    '        params: [{ chainId: hexId }] }).catch(() => {});',
    '    }',
    '    const sig = await window.ethereum.request({ method: "eth_signTypedData_v4",',
    '      params: [acct, JSON.stringify(prepared.typedData)] });',
    '    await submitSig(acct, sig);',
    '  } catch (e) { setMsg(s2, "err", (e && e.message) || "Wallet signing cancelled."); }',
    '});',
    'manualBtn.addEventListener("click", async () => {',
    '  const delegator = document.getElementById("manualOwner").value.trim();',
    '  const sig = document.getElementById("manualSig").value.trim();',
    '  await submitSig(delegator, sig);',
    '});',
  ].join('\n');
}

function renderSetupHtml(opts: {
  csrf: string; chain: string; signedChainId: number; safe: Address;
  owners: string[]; defaultLabel: string; isDarwin: boolean;
}): string {
  const kcChk = opts.isDarwin ? ' checked' : ' disabled';
  const opChk = opts.isDarwin ? '' : ' checked';
  const defTarget = opts.isDarwin
    ? `safe-proposer-${opts.chain}` : `Private/Safe Proposer ${opts.chain}`;
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<title>Safe CLI — Proposer Setup</title><style>',
    'body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;',
    '  margin:0;padding:2rem;display:flex;justify-content:center}',
    '.card{background:#1e293b;border:1px solid #334155;border-radius:12px;max-width:560px;',
    '  width:100%;padding:1.5rem}h1{margin:0 0 .4rem;font-size:1.25rem}',
    'h2{margin:1.2rem 0 .4rem;font-size:1rem}p{color:#94a3b8;font-size:.88rem;line-height:1.4}',
    'label{display:block;margin:.6rem 0 .25rem;font-size:.84rem;font-weight:600}',
    '.radio{display:flex;gap:.5rem;align-items:center;font-weight:400;margin:.3rem 0}',
    'input[type=text]{width:100%;box-sizing:border-box;padding:.55rem;border-radius:8px;',
    '  border:1px solid #475569;background:#0f172a;color:#f8fafc;font-family:monospace}',
    'button{margin-top:.8rem;width:100%;padding:.68rem;border:0;border-radius:8px;',
    '  background:#12ff80;color:#0f172a;font-weight:700;cursor:pointer}',
    'button.sec{background:#334155;color:#f8fafc}button:disabled{opacity:.5;cursor:not-allowed}',
    'pre{background:#0f172a;padding:.75rem;border-radius:8px;overflow:auto;max-height:180px;',
    '  font-size:.75rem;border:1px solid #334155}.msg{margin-top:.6rem;font-size:.86rem}',
    '.ok{color:#4ade80}.err{color:#f87171}details{margin-top:.8rem}',
    '</style></head><body><div class="card"><h1>Safe CLI — Guided Proposer Setup</h1>',
    `<p>Safe: <code>${escapeHtml(opts.safe)}</code> · ` +
      `Chain: <code>${escapeHtml(opts.chain)}</code>`,
    ` (chainId ${opts.signedChainId})<br>Owner(s): ` +
      `<code>${escapeHtml(opts.owners.join(', '))}</code></p>`,
    '<h2>Step 1 — Create or Load Proposer Key (Local Vault Only)</h2>',
    '<p>Private key stays in your local vault and never enters the browser or AI.</p>',
    `<label class="radio"><input type="radio" name="storage" value="keychain"${kcChk}>`,
    `New macOS Keychain key${opts.isDarwin ? '' : ' (macOS only)'}</label>`,
    `<label class="radio"><input type="radio" name="storage" value="onepassword"${opChk}>`,
    'New 1Password item (op CLI)</label>',
    '<label class="radio"><input type="radio" name="storage" value="existing-keychain"' +
      `${opts.isDarwin ? '' : ' disabled'}>`,
    'Use existing macOS Keychain key</label>',
    '<label class="radio"><input type="radio" name="storage" value="existing-onepassword">',
    'Use existing 1Password op:// reference</label>',
    '<label for="targetInput">Vault name / target</label>',
    `<input id="targetInput" type="text" value="${escapeHtml(defTarget)}">`,
    '<button id="prepBtn" type="button">1. Generate / Load Key &amp; Prepare Signature</button>',
    '<div id="s1Msg" class="msg"></div>',
    '<div id="step2" style="display:none">',
    '<h2>Step 2 — Authorize Proposer with Safe Owner Wallet</h2>',
    '<p>Proposer: <code id="delegateAddr"></code> (queues proposals only; never executes).</p>',
    '<label for="labelInput">Registration label</label>',
    `<input id="labelInput" type="text" value="${escapeHtml(opts.defaultLabel)}">`,
    '<button id="walletBtn" type="button">2. Connect Owner Wallet &amp; Sign (EIP-712)</button>',
    '<details><summary>Manual fallback (Ledger CLI / cast / external wallet)</summary>',
    '<pre id="typedJson"></pre>',
    '<label for="manualOwner">Owner address (delegator)</label>',
    `<input id="manualOwner" type="text" value="${escapeHtml(opts.owners[0] ?? '')}">`,
    '<label for="manualSig">Owner EIP-712 signature (65-byte 0x hex)</label>',
    '<input id="manualSig" type="text" placeholder="0x...">',
    '<button id="manualBtn" class="sec" type="button">Register with Manual Signature</button>',
    '</details><div id="s2Msg" class="msg"></div></div></div>',
    '<script>',
    renderScriptPart1(opts.csrf, opts.owners, opts.signedChainId),
    renderScriptPart2(),
    '</script></body></html>',
  ].join('\n');
}

function openBrowser(url: string, platform: string): void {
  const cmd = platform === 'darwin' ? 'open' : platform === 'linux' ? 'xdg-open' : undefined;
  if (cmd === undefined) return;
  const child = execFile(cmd, [url], () => { /* non-fatal: URL is already printed */ });
  child.unref();
}

function closeServer(server: Server): void {
  server.close();
  server.closeAllConnections();
}

type PreparedSession = {
  delegate: Address;
  storage: ProposerKeyBackend;
  target: string;
};

type SetupServerCtx = {
  port: number;
  pathToken: string;
  csrfToken: string;
  chain: string;
  signedChainId: number;
  safe: Address;
  owners: string[];
  platform: string;
  exec?: ExecRunner;
  submitDelegate: (
    c: string, body: Record<string, unknown>,
  ) => Promise<{ status: number; body: unknown }>;
  html: string;
  prepared: PreparedSession | null;
  busy: boolean;
  completed: boolean;
  onSuccess: (res: ProposerSetupResult) => void;
};

function handlePrepare(parsed: Record<string, unknown>, res: ServerResponse, ctx: SetupServerCtx) {
  const storage = parsed.storage;
  if (typeof storage !== 'string' || !BACKENDS.has(storage as ProposerKeyBackend)) {
    sendJson(res, 400, { ok: false, error: 'select a valid proposer key storage backend' });
    return;
  }
  const target = strField(parsed, 'target');
  if (target === '') {
    sendJson(res, 400, { ok: false, error: 'enter a vault name or op:// target' });
    return;
  }
  try {
    const prov = provisionProposerKey(
      storage as ProposerKeyBackend, target, ctx.exec, ctx.platform,
    );
    if (owns(ctx.owners, prov.delegate)) {
      sendJson(res, 400, { ok: false, error: 'proposer key must not be an owner of the Safe' });
      return;
    }
    const totp = totpAt(Date.now() / 1000);
    const d = delegateTypedData(prov.delegate, totp, ctx.signedChainId, ctx.safe);
    const typedData = {
      ...d,
      domain: { ...d.domain, chainId: ctx.signedChainId },
      message: { ...d.message, totp },
    };
    ctx.prepared = {
      delegate: prov.delegate,
      storage: storage as ProposerKeyBackend,
      target: prov.target,
    };
    sendJson(res, 200, {
      ok: true, delegate: prov.delegate, storage, target: prov.target,
      typedData, deadline: deadlineOf(totp), signedChainId: ctx.signedChainId, owners: ctx.owners,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    sendJson(res, 400, { ok: false, error: msg });
  }
}

async function validateRegisterInput(
  parsed: Record<string, unknown>, ctx: SetupServerCtx,
): Promise<{ delegator: Address; signature: Hex; label: string } | string> {
  if (ctx.prepared === null) return 'complete Step 1 (generate/load proposer key) first';
  const rawDelegator = strField(parsed, 'delegator');
  if (!isAddress(rawDelegator, { strict: false })) return 'invalid owner (delegator) address';
  const delegator = getAddress(rawDelegator);
  if (!owns(ctx.owners, delegator)) {
    return `${delegator} is not an owner of ${ctx.safe} on ${ctx.chain}`;
  }
  const rawSig = strField(parsed, 'signature');
  if (!SIGNATURE_RE.test(rawSig)) return 'signature must be 65-byte 0x-prefixed hex';
  const signature = normaliseV(rawSig as Hex);
  const label = validateLabel(strField(parsed, 'label'));
  if (label === null) return `label must be plain text <= ${LABEL_MAX_CHARS} characters`;
  const check = await checkDelegateSignature(
    signature, ctx.prepared.delegate, delegator,
    { chainId: ctx.signedChainId, safe: ctx.safe }, Date.now() / 1000,
  );
  if (check.status !== 'valid') {
    return `signature check failed (${check.status}): sign typed data with ${delegator}`;
  }
  return { delegator, signature, label };
}

const isAcceptedStatus = (s: number) => s === 409 || (s >= 200 && s < 300);

async function handleRegister(
  parsed: Record<string, unknown>, res: ServerResponse, ctx: SetupServerCtx,
) {
  const checked = await validateRegisterInput(parsed, ctx);
  const prep = ctx.prepared;
  if (typeof checked === 'string' || prep === null) {
    const err = typeof checked === 'string' ? checked : 'step 1 first';
    sendJson(res, 400, { ok: false, error: err });
    return;
  }
  ctx.busy = true;
  try {
    const reply = await ctx.submitDelegate(ctx.chain, {
      delegate: prep.delegate, delegator: checked.delegator, signature: checked.signature,
      label: checked.label, chainId: ctx.signedChainId, safe: ctx.safe,
    });
    if (!isAcceptedStatus(reply.status)) {
      sendJson(res, 400, {
        ok: false, error: `Safe Transaction Service rejected registration (HTTP ${reply.status})`,
      });
      return;
    }
    ctx.completed = true;
    const mode = reply.status === 409 ? 'exists' : 'registered';
    const result: ProposerSetupResult = {
      registered: true, mode, chain: ctx.chain, chainId: ctx.signedChainId,
      safe: ctx.safe, delegate: prep.delegate, delegator: checked.delegator,
      label: checked.label, storage: prep.storage, target: prep.target,
      nextStep: 'Ready to draft & propose transactions with safe tx propose --dry-run.',
    };
    res.on('finish', () => { ctx.onSuccess(result); });
    sendJson(res, 200, { ok: true, message: formatProposerSetupLine(result), ...result });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    sendJson(res, 400, { ok: false, error: msg });
  } finally {
    ctx.busy = false;
  }
}

async function handlePostRoute(
  req: IncomingMessage, res: ServerResponse, ctx: SetupServerCtx, route: '/prepare' | '/register',
) {
  if (ctx.completed) { sendJson(res, 410, { ok: false, error: 'setup completed' }); return; }
  if (ctx.busy) { sendJson(res, 409, { ok: false, error: 'request in progress' }); return; }
  const post = await parsePost(req, ctx.port, ctx.csrfToken);
  if (!post.ok) { sendJson(res, post.status, { ok: false, error: post.error }); return; }
  if (route === '/prepare') handlePrepare(post.data, res, ctx);
  else await handleRegister(post.data, res, ctx);
}

function handleRequest(req: IncomingMessage, res: ServerResponse, ctx: SetupServerCtx): void {
  if (req.headers.host !== `127.0.0.1:${ctx.port}`) {
    sendJson(res, 403, { ok: false, error: 'forbidden host' });
    return;
  }
  if (req.method === 'GET' && req.url === `/setup/${ctx.pathToken}`) {
    if (ctx.completed) { sendJson(res, 410, { ok: false, error: 'setup completed' }); return; }
    setSecurityHeaders(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(ctx.html);
    return;
  }
  if (req.method === 'POST' && (req.url === '/prepare' || req.url === '/register')) {
    void handlePostRoute(req, res, ctx, req.url);
    return;
  }
  sendJson(res, 404, { ok: false, error: 'not found' });
}

/** Formats a safe, secret-free summary line after guided proposer setup completes. */
export function formatProposerSetupLine(res: ProposerSetupResult): string {
  const verb = res.mode === 'exists' ? 'Already registered' : 'Registered';
  return `${verb} proposer ${res.delegate} on ${res.chain} for Safe ${res.safe} ` +
    `(vault: ${res.target}).`;
}

/** Runs a one-shot localhost browser wizard to create a vault proposer key and register it. */
export async function runProposerSetup(opts: ProposerSetupOptions): Promise<ProposerSetupResult> {
  const chainId = opts.allChains === true
    ? 0 : await (opts.resolveChainId ?? chainIdOf)(opts.chain);
  const owners = await (opts.fetchOwners ?? defaultFetchOwners)(opts.chain, opts.safe);
  const pathToken = randomBytes(16).toString('hex');
  const csrfToken = randomBytes(32).toString('hex');
  const platform = opts.platform ?? process.platform;
  const timeoutMs = opts.timeoutMs ?? PROPOSER_SETUP_TIMEOUT_MS;
  const html = renderSetupHtml({
    csrf: csrfToken, chain: opts.chain, signedChainId: chainId, safe: opts.safe,
    owners, defaultLabel: opts.defaultLabel ?? 'safe-cli', isDarwin: platform === 'darwin',
  });
  return new Promise<ProposerSetupResult>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      closeServer(server);
      fn();
    };
    const ctx: SetupServerCtx = {
      port: 0, pathToken, csrfToken, chain: opts.chain, signedChainId: chainId, safe: opts.safe,
      owners, platform, exec: opts.exec,
      submitDelegate: opts.submitDelegate ?? defaultSubmitDelegate,
      html, prepared: null, busy: false, completed: false,
      onSuccess: (r) => { finish(() => { resolve(r); }); },
    };
    const server = createServer((req, res) => { handleRequest(req, res, ctx); });
    server.on('error', (err) => {
      finish(() => { reject(usage(`local proposer setup server failed: ${err.message}`)); });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        finish(() => { reject(usage('could not determine local proposer setup port')); });
        return;
      }
      ctx.port = addr.port;
      const url = `http://127.0.0.1:${addr.port}/setup/${pathToken}`;
      timer = setTimeout(() => {
        finish(() => {
          reject(refused('proposer setup timed out before registration completed.'));
        });
      }, timeoutMs);
      timer.unref();
      opts.onUrl?.(url);
      opts.ioErr?.(`Open in your browser to set up a Safe proposer:\n  ${url}\n`);
      if (opts.noOpen !== true) openBrowser(url, platform);
    });
  });
}
