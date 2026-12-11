import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getAddress, isAddress } from 'viem';
import { currentAuthStatus } from './auth.ts';
import { configForInit, configPath } from './config.ts';
import { SAFE_LABS_TOKENS_CSS, SAFE_SYMBOL_SVG } from './ui-theme.ts';
import { VERSION } from './version.ts';

export type McpRunner = (
  argv: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;

export type McpResource = {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  _meta?: Record<string, unknown>;
};

export type McpResourceTemplate = {
  uriTemplate: string;
  name: string;
  description: string;
  mimeType: string;
};

export type McpPrompt = {
  name: string;
  description: string;
  arguments: { name: string; description: string; required?: boolean }[];
};

export const REVIEW_APP_URI = 'ui://safe/tx-review';
const LEGACY_APP_URI = 'ui://safe-cli/review-app.html';
const REVIEW_APP_MIME = 'text/html;profile=mcp-app';
export const UI_TOOLS = new Set([
  'safe_queue', 'safe_tx_verify', 'safe_tx_propose', 'safe_tx_swap', 'safe_brief', 'safe_prepare',
]);

const CHAIN_RE = /^[a-z0-9_-]{1,24}$/;
const SAFE_URI_RE = /^safe:\/\/([a-z0-9_-]+)\/(0x[0-9a-fA-F]{40})\/(brief|queue|balances)$/;
const POLICY_MAX_BYTES = 64 * 1024;

export const MCP_RESOURCES: McpResource[] = [
  {
    uri: REVIEW_APP_URI,
    name: 'Safe Interactive Review UI',
    description: 'Trust-partitioned review card for Safe queue, verify, brief, prepare, dry-run.',
    mimeType: REVIEW_APP_MIME,
    _meta: { ui: { prefersBorder: false } },
  },
  {
    uri: 'safe://status',
    name: 'Safe CLI Status',
    description: 'Safe CLI version, API key configuration source, and default Safe (no secrets).',
    mimeType: 'application/json',
  },
  {
    uri: 'safe://auth',
    name: 'Safe Auth Status',
    description: 'API key storage source metadata (env, config, keychain, 1Password; no secret).',
    mimeType: 'application/json',
  },
  {
    uri: 'safe://profiles',
    name: 'Safe Profiles',
    description: 'Named local Safe profiles and active profile selection.',
    mimeType: 'application/json',
  },
  {
    uri: 'safe://labels',
    name: 'Safe Trusted Labels',
    description: 'Local trusted address book labels.',
    mimeType: 'application/json',
  },
  {
    uri: 'safe://policy',
    name: 'Safe Policy Configuration',
    description: 'Local Safe transaction policy YAML/JSON file or schema hints.',
    mimeType: 'application/json',
  },
  {
    uri: 'safe://fleet',
    name: 'Safe Fleet & Labels',
    description: 'Aggregated local Safe profiles, trusted labels, and default Safe (no secrets).',
    mimeType: 'application/json',
  },
];

export const MCP_RESOURCE_TEMPLATES: McpResourceTemplate[] = [
  {
    uriTemplate: 'safe://{chain}/{safe}/brief',
    name: 'Safe Single-Turn Brief',
    description: 'Trust-partitioned snapshot of balances, pending queue, proposers, and signals.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'safe://{chain}/{safe}/queue',
    name: 'Safe Pending Queue',
    description: 'Pending multisig transactions for a Safe on a specific chain.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'safe://{chain}/{safe}/balances',
    name: 'Safe Token Balances',
    description: 'Native and ERC-20 token balances for a Safe on a specific chain.',
    mimeType: 'application/json',
  },
];

export const MCP_PROMPTS: McpPrompt[] = [
  {
    name: 'onboard',
    description: 'Drive end-to-end zero-leak Safe onboarding: API key setup, Safe discovery ' +
      '& brief, and optional vault-backed proposer setup.',
    arguments: [
      { name: 'safe', description: 'Optional Safe address if already known.', required: false },
      { name: 'chain', description: 'Optional chain slug (e.g. sep, eth).', required: false },
    ],
  },
  {
    name: 'review-queue',
    description: 'Inspect pending Safe queue transactions with simulation, guard checks, ' +
      'injection scanning, and EIP-712 hardware-wallet hash verification.',
    arguments: [
      { name: 'chain', description: 'Chain slug (e.g. eth, arb1, base, sep).', required: true },
      { name: 'safe', description: 'Checksummed Safe address.', required: true },
    ],
  },
  {
    name: 'prepare-transfer',
    description: 'Build a declarative transfer intent, check policy & guard, and output an ' +
      'approval-ready dry-run plan.',
    arguments: [
      { name: 'chain', description: 'Chain slug (e.g. eth, base, sep).', required: true },
      { name: 'safe', description: 'Checksummed Safe address.', required: true },
      { name: 'to', description: 'Recipient address.', required: true },
      { name: 'amount', description: 'Amount in wei.', required: true },
    ],
  },
  {
    name: 'audit-governance',
    description: 'Audit Safe owners, threshold, modules, guards, fallback handlers, and ' +
      'registered proposers across chains.',
    arguments: [
      { name: 'safe', description: 'Checksummed Safe address.', required: true },
      { name: 'chains', description: 'Optional comma-separated chain slugs.', required: false },
    ],
  },
  {
    name: 'verify-hardware-tx',
    description: 'Cross-check a Safe{Wallet} transaction URL against locally recomputed ' +
      'EIP-712 domainHash, messageHash, and safeTxHash for Ledger/Trezor signing.',
    arguments: [
      { name: 'url', description: 'Safe{Wallet} transaction URL.', required: true },
    ],
  },
  {
    name: 'incident-pause',
    description: 'Prepare an emergency nonce-replacement (tx reject) dry run to cancel a ' +
      'suspicious pending Safe transaction.',
    arguments: [
      { name: 'chain', description: 'Chain slug (e.g. eth, base).', required: true },
      { name: 'safe', description: 'Checksummed Safe address.', required: true },
      { name: 'nonce', description: 'Pending nonce to replace.', required: true },
    ],
  },
];

function renderAppScriptHelpers(): string {
  return [
    `const MARK = ${JSON.stringify(SAFE_SYMBOL_SVG)};`,
    'const post = (m) => window.parent.postMessage(m, "*");',
    'let rpcId = 1, lastInput = {}, lastRows = [], activeRow = 0, pendingCalls = new Map();',
    'let editAuth = false, discoveredSafes = [], genProposer = null, statusBanner = null;',
    'function callRpc(method, params) {',
    '  const id = rpcId++; post({ jsonrpc: "2.0", id, method, params });',
    '  return new Promise((res) => pendingCalls.set(id, res));',
    '}',
    'const notify = (method, params) => post({ jsonrpc: "2.0", method, params });',
    'const esc = (s) => String(s ?? "").replaceAll("&","&amp;").replaceAll("<","&lt;")',
    '  .replaceAll(">","&gt;").replaceAll("\\"","&quot;");',
    'function applyTheme(ctx) {',
    '  if (ctx && (ctx.theme === "dark" || ctx.theme === "light")) {',
    '    document.documentElement.setAttribute("data-theme", ctx.theme);',
    '  }',
    '}',
    'function applyVars(vars) {',
    '  if (!vars) return;',
    '  for (const [k, v] of Object.entries(vars)) {',
    '    document.documentElement.style.setProperty(k, v);',
    '  }',
    '}',
    'function copyVal(val, btn) {',
    '  if (navigator.clipboard) navigator.clipboard.writeText(val).catch(() => {});',
    '  btn.textContent = "Copied"; setTimeout(() => { btn.textContent = "Copy"; }, 1200);',
    '}',
    'function walletUrl(prefix, safe, txHash, view) {',
    '  if (prefix && safe && txHash) {',
    '    return "https://app.safe.global/transactions/tx?safe=" +',
    '      encodeURIComponent(prefix + ":" + safe) + "&id=multisig_" + safe + "_" + txHash;',
    '  }',
    '  if (prefix && safe && view === "queue") {',
    '    return "https://app.safe.global/transactions/queue?safe=" +',
    '      encodeURIComponent(prefix + ":" + safe);',
    '  }',
    '  if (prefix && safe) {',
    '    return "https://app.safe.global/home?safe=" + encodeURIComponent(prefix + ":" + safe);',
    '  }',
    '  return "https://app.safe.global";',
    '}',
    'function riskOf(d) {',
    '  const t = (d && d.trusted) || d || {};',
    '  const sigs = (d && d.securitySignals) || [];',
    '  const bad = d.error || t.verified === false || sigs.length > 0 ||',
    '    (t.safeChanges && t.safeChanges.length);',
    '  if (bad) return ["danger", sigs.length ? "INJECTION ALERT" : "HIGH RISK"];',
    '  if ((t.warnings && t.warnings.length) || (t.risks && t.risks.length))',
    '    return ["warning", "WARNINGS"];',
    '  return ["success", "VERIFIED"];',
    '}',
  ].join('\n');
}

function renderAppScriptBrief(): string {
  return [
    'function renderBrief(d) {',
    '  const t = d.trusted || {}, u = d.untrusted || {};',
    '  const safe = t.safe || "";',
    '  const [tone, lbl] = riskOf(d);',
    '  const qTxt = t.quotaRemaining != null ? t.quotaRemaining + " left" : "quota n/a";',
    '  const cards = (t.chains || []).map((c) => {',
    '    const pfx = c.shortName || c.chain;',
    '    const bals = ((u.balancesByChain && u.balancesByChain[c.chain]) || [])',
    '      .map((b) => esc(b.symbol) + ": " + esc(b.balance)).join(", ") || "0";',
    '    const url = walletUrl(pfx, safe, null, "home");',
    '    return `<div class="ccard"><div class="hdr"><strong>${esc(c.chain)} (${c.chainId})` +',
    '      `</strong><span class="meta">v${esc(c.version||"?")} · ${esc(c.threshold)}/` +',
    '      `${c.ownerCount} owners · nonce ${esc(c.nonce)}</span></div>` +',
    '      `<div class="meta">Guard: ${esc(c.guard||"none")} · Modules: ${c.moduleCount}` +',
    '      ` · Pending: ${c.pendingCount} · Proposers: ${c.proposerCount}</div>` +',
    '      `<div class="meta">Balances (untrusted): ${bals}</div>` +',
    '      `<div class="acts">` +',
    '      `<button data-qchain="${esc(c.chain)}" data-qsafe="${esc(safe)}">Queue</button>` +',
    '      `<button data-pchain="${esc(c.chain)}" data-psafe="${esc(safe)}">Proposer</button>` +',
    '      `<button data-open="${esc(url)}">Open in Safe{Wallet}</button></div></div>`;',
    '  }).join("");',
    '  return `<div class="hdr"><div class="title"><span class="brand-mark">${MARK}</span>` +',
    '    `<strong>Safe Brief</strong></div>` +',
    '    `<span class="badge ${tone}">${lbl}</span></div>` + signalBanner(d) +',
    '    `<div class="hrow"><span>Safe</span><code>${esc(safe)}</code>` +',
    '    `<button data-copy="${esc(safe)}">Copy</button></div>` +',
    '    `<div class="meta">Auth: ${esc(t.authSource||"none")} · API quota: ${qTxt}</div>` +',
    '    (cards || `<div class="meta">Not deployed on scanned chains.</div>`) +',
    '    `<div class="acts"><button id="backFleet">← Onboarding &amp; Fleet</button></div>`;',
    '}',
  ].join('\n');
}

function renderAppScriptOnboard(): string {
  return [
    'function renderStep1(d) {',
    '  const a = (d && d.auth) || {}; const isMac = !d || d.platform === "darwin";',
    '  if (a.configured && !editAuth) {',
    '    return `<div class="scard"><div class="hdr"><div class="title">` +',
    '      `<span class="step-tag">Step 01</span><strong>Safe API Key</strong></div>` +',
    '      `<span class="badge success">CONNECTED</span></div>` +',
    '      `<div class="meta">Source: ${esc(a.source)} (${esc(a.target||"stored")})</div>` +',
    '      `<div class="acts"><button id="obEditAuth">Change Key</button>` +',
    '      `<button id="authBtn">Browser Handoff</button></div></div>`;',
    '  }',
    '  const opts = (isMac ? `<option value="keychain">macOS Keychain</option>` : "") +',
    '    `<option value="onepassword">1Password (op CLI)</option>` +',
    '    `<option value="config">0600 config</option>`;',
    '  return `<div class="scard"><div class="hdr"><div class="title">` +',
    '    `<span class="step-tag">Step 01</span><strong>Safe API Key</strong></div>` +',
    '    `<span class="badge warning">REQUIRED</span></div>` +',
    '    `<div class="bar"><input id="obKey" type="password" autocomplete="off" ` +',
    '    `placeholder="Paste Safe API key (developer.safe.global)" /></div>` +',
    '    `<div class="bar"><select id="obBackend">${opts}</select>` +',
    '    `<input id="obTarget" value="default" placeholder="account or Vault/Title" /></div>` +',
    '    `<div class="acts"><button id="obSaveAuth" class="pri">Verify &amp; Save Key</button>` +',
    '    `<button id="obClip">From Clipboard</button>` +',
    '    `<button id="authBtn">Browser Handoff</button>` +',
    '    `<button data-open="https://developer.safe.global">Get Key ↗</button></div></div>`;',
    '}',
    'function renderStep2(d) {',
    '  const defSafe = (d && d.defaultSafe) || "";',
    '  const profs = (d && d.profiles && d.profiles.data && d.profiles.data.profiles) || {};',
    '  const chips = Object.entries(profs).map(([n, p]) =>',
    '    `<button class="chip" data-pick="${esc(p.safe)}">${esc(n)}: ` +',
    '    `${esc(p.safe.slice(0,10))}…</button>`).join("");',
    '  const disc = discoveredSafes.map((s) => `<button class="chip" ` +',
    '    `data-pick="${esc(s)}">Found: ${esc(s.slice(0,10))}…</button>`).join("");',
    '  const st = defSafe ? `<span class="badge success">LOADED</span>` :',
    '    `<span class="badge warning">SELECT SAFE</span>`;',
    '  return `<div class="scard"><div class="hdr"><div class="title">` +',
    '    `<span class="step-tag">Step 02</span><strong>Connect Safe</strong></div>${st}</div>` +',
    '    `<div class="bar"><input id="qChain" value="base" placeholder="chain" />` +',
    '    `<input id="qSafe" value="${esc(defSafe)}" placeholder="0x Safe or owner address" />` +',
    '    `</div>` + (chips || disc ? `<div class="chips">${chips}${disc}</div>` : "") +',
    '    `<div class="acts"><button id="obSaveSafe" class="pri">Save &amp; Load Brief</button>` +',
    '    `<button id="obDiscover">Discover by Owner</button>` +',
    '    `<button id="qLoad">Inspect Queue</button></div></div>`;',
    '}',
    'function renderStep3(d) {',
    '  const isMac = !d || d.platform === "darwin";',
    '  const vOpts = (isMac ? `<option value="keychain">macOS Keychain</option>` : "") +',
    '    `<option value="onepassword">1Password (op CLI)</option>`;',
    '  const gp = genProposer ? `<div class="hrow"><span>proposer</span>` +',
    '    `<code>${esc(genProposer.delegate)}</code>` +',
    '    `<button data-copy="${esc(genProposer.delegate)}">Copy</button></div>` +',
    '    `<div class="acts"><button class="pri" ` +',
    '    `data-open="${esc(genProposer.walletSettingsUrl)}">Open Safe{Wallet} → Add Proposer ↗` +',
    '    `</button><button id="obVerifyProp">Verify Proposer</button></div>` : "";',
    '  return `<div class="scard"><div class="hdr"><div class="title">` +',
    '    `<span class="step-tag">Step 03</span><strong>Vault Proposer (Optional)</strong></div>` +',
    '    `<span class="badge">VAULT ONLY</span></div>` +',
    '    `<div class="bar"><select id="obPVault">${vOpts}</select>` +',
    '    `<input id="obPTarget" value="safe-proposer-base" placeholder="vault target" /></div>` +',
    '    `<div class="acts"><button id="obNewProp">Generate Key in Vault</button>` +',
    '    `<button id="propSetupBtn">Browser Wallet Signer</button></div>` + gp + `</div>`;',
    '}',
    'function renderFleet(d) {',
    '  const ob = (d && d.onboarding) || { step: 1 };',
    '  const lbl = ob.step >= 3 ? "READY" : ("STEP " + ob.step + " / 3");',
    '  const tone = ob.step >= 3 ? "success" : "warning";',
    '  const msg = statusBanner ? `<div class="${statusBanner.ok?"okmsg":"alert"}">` +',
    '    `${esc(statusBanner.text)}</div>` : "";',
    '  return `<div class="hdr"><div class="title"><span class="brand-mark">${MARK}</span>` +',
    '    `<strong>Safe{Labs} · Onboarding</strong></div>` +',
    '    `<span class="badge ${tone}">${lbl}</span></div>` + msg +',
    '    renderStep1(d) + renderStep2(d) + renderStep3(d) +',
    '    `<div id="qStatus" class="meta">All secrets stay in your local vault.</div>`;',
    '}',
  ].join('\n');
}

function renderAppScriptOnboardWire(): string {
  return [
    'function setStatus(ok, text) { statusBanner = { ok, text };',
    '  const st = document.getElementById("qStatus"); if (st) st.textContent = text; }',
    'function unpackTool(r) { const sc = r && r.result && r.result.structuredContent;',
    '  return sc || (r && r.error ? { ok: false, error: r.error.message } : { ok: false }); }',
    'function wireOnboardDom(d) {',
    '  const editBtn = document.getElementById("obEditAuth");',
    '  if (editBtn) editBtn.addEventListener("click", () => { editAuth = true; render(d); });',
    '  const saveAuth = document.getElementById("obSaveAuth");',
    '  if (saveAuth) saveAuth.addEventListener("click", async () => {',
    '    setStatus(true, "Verifying Safe API key...");',
    '    const apiKey = (document.getElementById("obKey") || {}).value || "";',
    '    const storage = (document.getElementById("obBackend") || {}).value || "config";',
    '    const target = (document.getElementById("obTarget") || {}).value || "";',
    '    const res = unpackTool(await callRpc("tools/call", {',
    '      name: "safe_onboard_action",',
    '      arguments: { action: "save_auth", apiKey, storage, target },',
    '    }));',
    '    if (res.ok && res.fleet) {',
    '      editAuth = false; setStatus(true, res.message || "API key verified and saved.");',
    '      render(res.fleet);',
    '    } else { setStatus(false, res.error || "API key verification failed."); render(d); }',
    '  });',
    '  const clipBtn = document.getElementById("obClip");',
    '  if (clipBtn) clipBtn.addEventListener("click", async () => {',
    '    setStatus(true, "Importing API key from clipboard...");',
    '    const res = unpackTool(await callRpc("tools/call", {',
    '      name: "safe_onboard_action", arguments: { action: "import_clipboard" },',
    '    }));',
    '    if (res.ok && res.fleet) {',
    '      editAuth = false; setStatus(true, "API key imported from clipboard and cleared.");',
    '      render(res.fleet);',
    '    } else { setStatus(false, res.error || "Clipboard import failed."); render(d); }',
    '  });',
    '  const discBtn = document.getElementById("obDiscover");',
    '  if (discBtn) discBtn.addEventListener("click", async () => {',
    '    const chain = (document.getElementById("qChain") || {}).value.trim();',
    '    const owner = (document.getElementById("qSafe") || {}).value.trim();',
    '    setStatus(true, "Discovering Safes for owner on " + chain + "...");',
    '    const res = unpackTool(await callRpc("tools/call", {',
    '      name: "safe_owner_safes", arguments: { chain, owner },',
    '    }));',
    '    const chains = (res && res.data && res.data.chains) || [];',
    '    discoveredSafes = chains.flatMap((c) => c.safes || []);',
    '    setStatus(discoveredSafes.length > 0, discoveredSafes.length',
    '      ? ("Found " + discoveredSafes.length + " Safe(s). Click one to select.")',
    '      : "No Safes found for that address on " + chain + ".");',
    '    render(d);',
    '  });',
    '  const saveSafe = document.getElementById("obSaveSafe");',
    '  if (saveSafe) saveSafe.addEventListener("click", async () => {',
    '    const chain = (document.getElementById("qChain") || {}).value.trim();',
    '    const safe = (document.getElementById("qSafe") || {}).value.trim();',
    '    setStatus(true, "Saving Safe & loading brief...");',
    '    const saved = unpackTool(await callRpc("tools/call", {',
    '      name: "safe_onboard_action", arguments: { action: "save_safe", safe, chain },',
    '    }));',
    '    if (!saved.ok) {',
    '      setStatus(false, saved.error || "Invalid Safe address."); render(d); return;',
    '    }',
    '    const br = unpackTool(await callRpc("tools/call", {',
    '      name: "safe_brief", arguments: chain ? { chain, safe } : { safe },',
    '    }));',
    '    render(br && br.data ? br.data : saved.fleet);',
    '  });',
    '  const newProp = document.getElementById("obNewProp");',
    '  if (newProp) newProp.addEventListener("click", async () => {',
    '    const storage = (document.getElementById("obPVault") || {}).value || "keychain";',
    '    const target = (document.getElementById("obPTarget") || {}).value.trim();',
    '    const chain = (document.getElementById("qChain") || {}).value.trim();',
    '    const safe = (document.getElementById("qSafe") || {}).value.trim();',
    '    setStatus(true, "Generating proposer key in local vault...");',
    '    const res = unpackTool(await callRpc("tools/call", {',
    '      name: "safe_onboard_action",',
    '      arguments: { action: "new_proposer", storage, target, chain, safe },',
    '    }));',
    '    if (res.ok) {',
    '      genProposer = res;',
    '      setStatus(true, "Key stored in " + storage + ". Add proposer in Safe{Wallet}.");',
    '    } else { setStatus(false, res.error || "Proposer key creation failed."); }',
    '    render(d);',
    '  });',
    '  const verProp = document.getElementById("obVerifyProp");',
    '  if (verProp) verProp.addEventListener("click", async () => {',
    '    if (!genProposer) return;',
    '    const br = unpackTool(await callRpc("tools/call", {',
    '      name: "safe_brief", arguments: { chain: genProposer.chain, safe: genProposer.safe },',
    '    }));',
    '    render(br && br.data ? br.data : d);',
    '  });',
    '  const back = document.getElementById("backFleet");',
    '  if (back) back.addEventListener("click", async () => {',
    '    render(unpackTool(await callRpc("tools/call",',
    '      { name: "safe_onboard", arguments: {} })));',
    '  });',
    '}',
  ].join('\n');
}

function renderAppScriptViews(): string {
  return [
    'function hashBoxes(d) {',
    '  return ["domainHash", "messageHash", "safeTxHash", "planDigest"]',
    '    .filter((k) => d && typeof d[k] === "string")',
    '    .map((k) => `<div class="hrow"><span>${k}</span><code>${esc(d[k])}</code>` +',
    '      `<button data-copy="${esc(d[k])}">Copy</button></div>`).join("");',
    '}',
    'function signalBanner(d) {',
    '  const sigs = (d && d.securitySignals) || [];',
    '  if (!sigs.length) return "";',
    '  return `<div class="alert"><strong>Prompt-Injection Alert:</strong> ` +',
    '    sigs.map((s) => esc(s.field + " (" + s.rules.join(", ") + ")")).join("; ") + `</div>`;',
    '}',
    'function renderQueue(rows, d) {',
    '  lastRows = rows; const cur = rows[activeRow] || rows[0];',
    '  const safe = (d && d.safe) || lastInput.safe || "";',
    '  const emptyChain = (d && Array.isArray(d.emptyOn) && d.emptyOn[0]) || lastInput.chain;',
    '  if (!cur) {',
    '    const url = walletUrl(emptyChain, safe, null, "queue");',
    '    return `<div class="hdr"><div class="title"><span class="brand-mark">${MARK}</span>` +',
    '      `<strong>Safe Queue (${esc(emptyChain||"")})</strong></div>` +',
    '      `<span class="badge success">EMPTY</span></div>` +',
    '      `<div class="meta">No pending transactions for ${esc(safe)}.</div>` +',
    '      `<div class="acts"><button id="backFleet">← Onboarding &amp; Fleet</button>` +',
    '      `<button data-open="${esc(url)}">Open in Safe{Wallet}</button></div>`;',
    '  }',
    '  const list = rows.map((r, i) => `<button class="qitem ${i===activeRow?"sel":""}" ` +',
    '    `data-idx="${i}">#${esc(r.nonce)} · ${(r.confirmations||[]).length}/${esc(r.threshold)}`+',
    '    ` · ${esc(r.state)}</button>`).join("");',
    '  const [tone, lbl] = riskOf(cur);',
    '  const url = cur.link || walletUrl(cur.chain, safe, cur.safeTxHash, "tx");',
    '  return `<div class="hdr"><div class="title"><span class="brand-mark">${MARK}</span>` +',
    '    `<strong>Safe Queue (${rows.length})</strong></div>` +',
    '    `<span class="badge ${tone}">${lbl}</span></div><div class="qlist">${list}</div>` +',
    '    `<div class="meta">To: ${esc(cur.to)} | Value: ${esc(cur.value)} | ` +',
    '    `Op: ${cur.operation===1?"DELEGATECALL":"CALL"}</div>` + hashBoxes(cur) +',
    '    `<div class="acts"><button id="backFleet">← Onboarding &amp; Fleet</button>` +',
    '    `<button data-open="${esc(url)}">Open in Safe{Wallet}</button></div>`;',
    '}',
    'function renderSingle(d) {',
    '  const t = (d && d.trusted) || d || {};',
    '  const body = (t.request && t.request.body) || {};',
    '  const [tone, lbl] = riskOf(d);',
    '  const warn = [].concat(t.warnings||[], t.safeChanges||[], t.risks||[])',
    '    .map((w) => `<div class="warn">• ${esc(w)}</div>`).join("");',
    '  const uNote = d && d.untrusted && d.untrusted.note ? `<div class="quar">` +',
    '    `Untrusted note: ${esc(d.untrusted.note)}</div>` : "";',
    '  const isDry = d && (d.dryRun === true || lastInput["dry-run"] === true);',
    '  const url = t.link || t.safeWalletUrl ||',
    '    walletUrl(t.shortName || t.chain || lastInput.chain, t.safe || lastInput.safe,',
    '      t.safeTxHash, t.safeTxHash ? "tx" : "home");',
    '  const appCmd = t.approveCommand ? `<div class="hrow"><span>approve</span>` +',
    '    `<code>${esc(t.approveCommand)}</code>` +',
    '    `<button data-copy="${esc(t.approveCommand)}">Copy</button></div>` : "";',
    '  return `<div class="hdr"><div class="title"><span class="brand-mark">${MARK}</span>` +',
    '    `<strong>Safe Review</strong></div>` +',
    '    `<span class="badge ${tone}">${lbl}</span></div>` + signalBanner(d) + warn + uNote +',
    '    `<div class="meta">Nonce: ${esc(t.nonce ?? body.nonce ?? "-")} | ` +',
    '    `To: ${esc((t.tx && t.tx.to) || t.to || body.to || "-")}</div>` + hashBoxes(t) + appCmd +',
    '    `<div class="acts">` +',
    '    (isDry ? `<button id="proposeBtn" class="pri">Confirm &amp; Propose</button>` : "") +',
    '    `<button id="backFleet">← Onboarding &amp; Fleet</button>` +',
    '    `<button data-open="${esc(url)}">Open in Safe{Wallet}</button></div>`;',
    '}',
  ].join('\n');
}

function renderAppScriptSwap(): string {
  return [
    'function renderSwap(d) {',
    '  const s = (d && d.swap) || {};',
    '  const p = (d && d.proposal) || {};',
    '  const body = (p.request && p.request.body) || {};',
    '  const badge = s.orderPosted ? "PROPOSED" : "DRY RUN";',
    '  const url = p.link || walletUrl(s.chain, s.safe, p.safeTxHash,',
    '    p.safeTxHash ? "tx" : "home");',
    '  const cowBtn = s.cowExplorerUrl',
    '    ? `<button data-open="${esc(s.cowExplorerUrl)}">CoW Explorer</button>` : "";',
    '  const uidRow = s.orderUid ? `<div class="hrow"><span>orderUid</span>` +',
    '    `<code>${esc(s.orderUid)}</code>` +',
    '    `<button data-copy="${esc(s.orderUid)}">Copy</button></div>` : "";',
    '  return `<div class="hdr"><div class="title"><span class="brand-mark">${MARK}</span>` +',
    '    `<strong>CoW Swap (${esc(s.chain || "")})</strong></div>` +',
    '    `<span class="badge ok">${badge}</span></div>` +',
    '    `<div class="meta">${esc(s.sellAmount)} ${esc(s.sellToken)} → ` +',
    '    `~${esc(s.quotedBuyAmount)} ${esc(s.buyToken)} ` +',
    '    `(min ${esc(s.minBuyAmount)} | ${esc(s.partnerFeeBps)} bps fee | ` +',
    '    `${esc(s.slippageBps)} bps slippage)</div>` +',
    '    `<div class="meta">Nonce: ${esc(body.nonce ?? p.nonce ?? "-")} | ` +',
    '    `To: ${esc(body.to || "-")}</div>` + hashBoxes(p) + uidRow +',
    '    `<div class="acts"><button class="pri" data-open="${esc(url)}">` +',
    '    `Open in Safe{Wallet}</button>${cowBtn}` +',
    '    `<button id="backFleet">← Onboarding &amp; Fleet</button></div>`;',
    '}',
  ].join('\n');
}

function renderAppScriptMain(): string {
  return [
    'function wireDom(d) {',
    '  const root = document.getElementById("root");',
    '  root.querySelectorAll("[data-copy]").forEach((b) =>',
    '    b.addEventListener("click", () => copyVal(b.getAttribute("data-copy"), b)));',
    '  root.querySelectorAll("[data-idx]").forEach((b) => b.addEventListener("click", () => {',
    '    activeRow = Number(b.getAttribute("data-idx")); render(d);',
    '  }));',
    '  root.querySelectorAll("[data-pick]").forEach((b) => b.addEventListener("click", () => {',
    '    const el = document.getElementById("qSafe");',
    '    if (el) el.value = b.getAttribute("data-pick");',
    '  }));',
    '  const loadBtn = document.getElementById("qLoad");',
    '  if (loadBtn) loadBtn.addEventListener("click", async () => {',
    '    const chain = document.getElementById("qChain").value.trim();',
    '    const safe = document.getElementById("qSafe").value.trim();',
    '    const st = document.getElementById("qStatus");',
    '    if (st) st.textContent = "Loading queue...";',
    '    const r = await callRpc("tools/call", {',
    '      name: "safe_queue", arguments: { chain, safe },',
    '    });',
    '    const body = r && r.result && r.result.structuredContent;',
    '    render(body && body.data ? body.data : (body || { error: "Queue load failed" }));',
    '  });',
    '  const authBtn = document.getElementById("authBtn");',
    '  if (authBtn) authBtn.addEventListener("click", () =>',
    '    callRpc("tools/call", { name: "safe_auth_setup", arguments: { open: true } }));',
    '  const psBtn = document.getElementById("propSetupBtn");',
    '  if (psBtn) psBtn.addEventListener("click", () => {',
    '    const chain = (document.getElementById("qChain") || {}).value || "sep";',
    '    const safe = (document.getElementById("qSafe") || {}).value || "";',
    '    callRpc("tools/call", { name: "safe_proposer_setup",',
    '      arguments: safe ? { chain, safe, open: true } : { chain, open: true } });',
    '  });',
    '  root.querySelectorAll("[data-open]").forEach((b) => b.addEventListener("click", () =>',
    '    callRpc("ui/open-link", { url: b.getAttribute("data-open") })));',
    '  root.querySelectorAll("[data-qchain]").forEach((b) => {',
    '    b.addEventListener("click", async () => {',
    '      const chain = b.getAttribute("data-qchain"), safe = b.getAttribute("data-qsafe");',
    '      const r = await callRpc("tools/call", {',
    '        name: "safe_queue", arguments: { chain, safe },',
    '      });',
    '      const body = r && r.result && r.result.structuredContent;',
    '      render(body && body.data ? body.data : (body || { error: "Queue load failed" }));',
    '    });',
    '  });',
    '  root.querySelectorAll("[data-pchain]").forEach((b) => b.addEventListener("click", () => {',
    '    const chain = b.getAttribute("data-pchain"), safe = b.getAttribute("data-psafe");',
    '    callRpc("tools/call", { name: "safe_proposer_setup",',
    '      arguments: { chain, safe, open: true } });',
    '  }));',
    '  const propBtn = document.getElementById("proposeBtn");',
    '  if (propBtn) propBtn.addEventListener("click", () => {',
    '    const t = (d && d.trusted) || d || {};',
    '    if (!t.safeTxHash) return;',
    '    const args = Object.assign({}, lastInput, { "expect-hash": t.safeTxHash });',
    '    delete args["dry-run"]; delete args.yes;',
    '    if (t.nonce != null) args.nonce = String(t.nonce);',
    '    callRpc("tools/call", { name: "safe_tx_propose_confirm", arguments: args });',
    '  });',
    '}',
    'function render(d) {',
    '  const root = document.getElementById("root");',
    '  const rows = Array.isArray(d && d.rows) ? d.rows : null;',
    '  const isBrief = d && d.trusted && Array.isArray(d.trusted.chains);',
    '  const isFleet = d && Object.prototype.hasOwnProperty.call(d, "defaultSafe");',
    '  root.innerHTML = rows ? renderQueue(rows, d) : isBrief ? renderBrief(d)',
    '    : isFleet ? renderFleet(d) : (d && d.swap && d.proposal) ? renderSwap(d)',
    '      : renderSingle(d || {});',
    '  wireDom(d); wireOnboardDom(d);',
    '  notify("ui/notifications/size-changed", { height: document.body.scrollHeight + 14 });',
    '}',
    'window.addEventListener("message", (ev) => {',
    '  const m = ev.data; if (!m || m.jsonrpc !== "2.0") return;',
    '  if (m.id && pendingCalls.has(m.id)) {',
    '    pendingCalls.get(m.id)(m); pendingCalls.delete(m.id);',
    '  }',
    '  if (m.result && m.result.hostContext) {',
    '    const hc = m.result.hostContext; applyTheme(hc);',
    '    applyVars(hc.styles && hc.styles.variables); notify("ui/notifications/initialized", {});',
    '  }',
    '  if (m.method === "ui/notifications/host-context-changed" && m.params) {',
    '    applyTheme(m.params); applyVars(m.params.styles && m.params.styles.variables);',
    '  }',
    '  if (m.method === "ui/notifications/tool-input" && m.params) {',
    '    lastInput = m.params.arguments || {};',
    '  }',
    '  if (m.method === "ui/notifications/tool-result" && m.params) {',
    '    let p = m.params.structuredContent || null;',
    '    if (!p && Array.isArray(m.params.content) && m.params.content[0]) {',
    '      try { p = JSON.parse(m.params.content[0].text); } catch {}',
    '    }',
    '    render(p && p.data ? p.data : p);',
    '  }',
    '});',
    'callRpc("ui/initialize", { appInfo: { name: "safe-cli-review", version: "1.1.0" },',
    '  appCapabilities: {}, protocolVersion: "2026-01-26" });',
  ].join('\n');
}

function renderReviewAppHtml(): string {
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<title>Safe{Labs} — Review UI</title><style>',
    SAFE_LABS_TOKENS_CSS,
    '*{box-sizing:border-box}',
    'body{margin:0;padding:14px;font-family:var(--font-sans);background:var(--bg);',
    '  color:var(--text);font-size:13px;border-top:3px solid var(--accent)}',
    '.hdr{display:flex;justify-content:space-between;align-items:center;gap:8px;',
    '  margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--rule)}',
    '.title{display:flex;align-items:center;gap:8px}',
    '.brand-mark{display:inline-flex;color:var(--logo-ink)}',
    '.badge{padding:3px 8px;border-radius:var(--radius-none);font-family:var(--font-mono);',
    '  font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}',
    '.success{background:var(--accent);color:var(--on-accent);border:1px solid var(--on-accent)}',
    '.warning{background:var(--warn-bg);color:var(--warn-ink);border:1px solid var(--warn-rule)}',
    '.danger{background:var(--danger-bg);color:var(--danger-ink);',
    '  border:1px solid var(--danger-rule)}',
    '.alert{padding:8px 10px;border-radius:0;margin:8px 0;background:var(--danger-bg);',
    '  border:1px solid var(--danger-rule);border-left:3px solid var(--danger-rule);',
    '  color:var(--danger-ink)}',
    '.quar{padding:8px 10px;border-radius:0;margin:6px 0;font-family:var(--font-mono);',
    '  font-size:12px;background:var(--surface);border:1px dashed var(--rule)}',
    '.meta{color:var(--text-quiet);margin:6px 0;font-size:12px;line-height:1.45}',
    '.bar{display:flex;gap:6px;margin:8px 0}',
    '.bar input,.bar select{padding:7px 9px;border-radius:0;border:1px solid var(--rule);',
    '  background:var(--surface);color:var(--text);font-family:var(--font-mono);font-size:12px}',
    '.bar input{flex:1;min-width:0}',
    '.bar input:focus,.bar select:focus{outline:2px solid var(--accent);outline-offset:-1px}',
    '#qChain{width:76px;flex:0 0 auto}#qSafe{flex:1;min-width:0}',
    '.scard{padding:12px;border-radius:0;margin:8px 0;background:var(--surface);',
    '  border:1px solid var(--rule);border-left:3px solid var(--accent)}',
    '.scard .hdr{border-bottom:1px solid var(--rule);padding-bottom:6px;margin-bottom:6px}',
    '.step-tag{display:inline-block;font-family:var(--font-mono);font-size:10px;',
    '  letter-spacing:.1em;text-transform:uppercase;background:var(--accent);',
    '  color:var(--on-accent);padding:2px 6px}',
    '.okmsg{color:var(--ok-ink);background:var(--surface);border-left:3px solid var(--accent);',
    '  padding:8px 10px;margin:6px 0;font-size:12px}',
    '.chips,.qlist{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}',
    '.qitem.sel{background:var(--accent);color:var(--on-accent);border-color:var(--on-accent)}',
    '.warn{color:var(--warn-ink);background:var(--warn-bg);border-left:3px solid var(--warn-rule);',
    '  padding:6px 8px;margin:6px 0;font-size:12px}',
    '.hrow{display:flex;gap:8px;align-items:center;margin:6px 0;padding:6px 8px;',
    '  background:var(--surface-strong);border:1px solid var(--rule);',
    '  font-family:var(--font-mono);font-size:11px}',
    '.hrow span{text-transform:uppercase;letter-spacing:.06em;color:var(--text-quiet)}',
    '.hrow code{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.ccard{padding:12px;border-radius:0;margin:8px 0;background:var(--surface);',
    '  border:1px solid var(--rule);border-left:3px solid var(--accent)}',
    '.ccard .hdr{border-bottom:1px solid var(--rule);padding-bottom:6px;margin-bottom:6px}',
    '.acts{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}',
    'button{padding:7px 11px;border-radius:0;cursor:pointer;font-family:var(--font-mono);',
    '  font-size:11px;font-weight:600;letter-spacing:.04em;border:1px solid var(--rule);',
    '  background:var(--bg);color:var(--text)}',
    'button:hover{background:var(--surface-strong)}',
    'button.pri{background:var(--accent);color:var(--on-accent);border-color:var(--on-accent);',
    '  text-transform:uppercase}',
    'button.pri:hover{background:var(--mint-400)}',
    '</style></head><body><div id="root">Loading Safe Review UI...</div>',
    `<script>\n${renderAppScriptHelpers()}\n${renderAppScriptBrief()}\n` +
      `${renderAppScriptOnboard()}\n${renderAppScriptOnboardWire()}\n` +
      `${renderAppScriptViews()}\n${renderAppScriptSwap()}\n${renderAppScriptMain()}\n` +
      '</script></body></html>',
  ].join('\n');
}

function tryParseJson(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return null; }
}

function activeProfileSafe(profiles: unknown): string | null {
  if (typeof profiles !== 'object' || profiles === null) return null;
  const data = (profiles as { data?: { active?: unknown; profiles?: Record<string, {
    safe?: unknown;
  }> } }).data;
  if (!data || typeof data.active !== 'string' || !data.profiles) return null;
  const entry = data.profiles[data.active];
  return typeof entry?.safe === 'string' ? entry.safe : null;
}

/** Aggregates local Safe profiles, labels, auth status, onboarding state, and default Safe. */
export async function readFleetJson(runner: McpRunner): Promise<string> {
  const [prof, lab] = await Promise.all([
    runner(['profile', 'list', '--json']),
    runner(['label', 'list', '--json']),
  ]);
  const profiles = tryParseJson(prof.stdout);
  const auth = currentAuthStatus();
  const defaultSafe = configForInit().config.safe ?? activeProfileSafe(profiles);
  return JSON.stringify({
    defaultSafe, auth, onboarding: onboardingState(auth.configured, defaultSafe),
    platform: process.platform, profiles, labels: tryParseJson(lab.stdout),
  }, null, 2);
}

function readPolicyResource(): string {
  const dir = dirname(configPath());
  for (const name of ['policy.yaml', 'policy.json']) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    const stat = statSync(path);
    if (stat.isFile() && stat.size <= POLICY_MAX_BYTES) return readFileSync(path, 'utf8');
  }
  return JSON.stringify({
    configured: false,
    path: join(dir, 'policy.yaml'),
    hint: 'Create policy.yaml or pass --policy <file> to policy check / prepare / tx propose.',
  }, null, 2);
}

function loadReviewHtml(): string {
  const override = process.env.SAFE_MCP_APP_HTML;
  if (override && existsSync(override)) return readFileSync(override, 'utf8');
  return renderReviewAppHtml();
}

async function readSafeTemplateResource(
  uri: string, runner: McpRunner,
): Promise<{ contents: { uri: string; mimeType: string; text: string }[] } | { error: string }> {
  const m = SAFE_URI_RE.exec(uri);
  if (m === null) return { error: `unknown resource URI: "${uri}"` };
  const [, chain, rawSafe, kind] = m as unknown as [
    string, string, string, 'brief' | 'queue' | 'balances',
  ];
  if (!CHAIN_RE.test(chain) || !isAddress(rawSafe, { strict: false })) {
    return { error: `invalid chain or Safe address in URI: "${uri}"` };
  }
  const safe = getAddress(rawSafe);
  const res = await runner([kind, '--chain', chain, '--safe', safe, '--json']);
  const text = res.stdout.trim() || res.stderr.trim() || '{"ok":false}';
  return { contents: [{ uri, mimeType: 'application/json', text }] };
}

function onboardingState(configured: boolean, defaultSafe: string | null) {
  if (!configured) {
    return {
      step: 1, status: 'needs_api_key', nextTool: 'safe_auth_setup',
      nextHint: 'Run safe_auth_setup to store and verify your Safe API key via browser handoff.',
    };
  }
  if (defaultSafe === null) {
    return {
      step: 2, status: 'needs_safe', nextTool: 'safe_owner_safes',
      nextHint: 'Load or discover your Safe (safe_owner_safes / safe_profile_add) and run ' +
        'safe_brief.',
    };
  }
  return {
    step: 3, status: 'ready_for_brief_or_proposer', nextTool: 'safe_brief',
    nextHint: 'Run safe_brief to inspect chains/queue, or safe_proposer_setup to authorize ' +
      'an agent proposer.',
  };
}

async function readStaticSafeResource(uri: string, runner: McpRunner): Promise<string | null> {
  if (uri === 'safe://status') {
    const auth = currentAuthStatus();
    const defaultSafe = configForInit().config.safe ?? null;
    return JSON.stringify({
      version: VERSION, auth, defaultSafe,
      onboarding: onboardingState(auth.configured, defaultSafe),
    }, null, 2);
  }
  if (uri === 'safe://auth') return JSON.stringify(currentAuthStatus(), null, 2);
  if (uri === 'safe://profiles') return (await runner(['profile', 'list', '--json'])).stdout.trim();
  if (uri === 'safe://labels') return (await runner(['label', 'list', '--json'])).stdout.trim();
  if (uri === 'safe://policy') return readPolicyResource();
  if (uri === 'safe://fleet') return readFleetJson(runner);
  return null;
}

/** Reads an MCP resource (`ui://...` or `safe://...`). */
export async function readMcpResource(
  uri: string, runner: McpRunner,
): Promise<{ contents: { uri: string; mimeType: string; text: string }[] } | { error: string }> {
  if (uri === REVIEW_APP_URI || uri === LEGACY_APP_URI) {
    return { contents: [{ uri, mimeType: REVIEW_APP_MIME, text: loadReviewHtml() }] };
  }
  const staticText = await readStaticSafeResource(uri, runner);
  if (staticText !== null) {
    return { contents: [{ uri, mimeType: 'application/json', text: staticText }] };
  }
  return readSafeTemplateResource(uri, runner);
}

const argStr = (args: Record<string, unknown>, key: string) =>
  (typeof args[key] === 'string' ? args[key].trim() : '');

const PROMPT_BUILDERS: Record<string, (a: Record<string, unknown>) => string | null> = {
  onboard: (args) => {
    const safe = argStr(args, 'safe');
    const chain = argStr(args, 'chain');
    const target = safe === '' ? 'the user Safe' : `Safe ${safe}`;
    const scope = chain === '' ? '' : ` on ${chain}`;
    return [
      `Onboard the user to Safe CLI for ${target}${scope} using the agent-native zero-leak flow:`,
      '1. Read safe://status to check onboarding.step (never ask the user to paste keys in chat).',
      '2. If API key is missing, call safe_auth_setup to open the 127.0.0.1 browser handoff.',
      '3. Once authenticated, discover or load their Safe (safe_owner_safes / safe_brief) and ' +
        'save a profile/labels if helpful.',
      '4. If they want the agent to draft & propose transactions, call safe_proposer_setup so ' +
        'they create a vault-backed proposer key and sign with their owner wallet.',
    ].join('\n');
  },
  'review-queue': (args) => {
    const [chain, safe] = [argStr(args, 'chain'), argStr(args, 'safe')];
    if (chain === '' || safe === '') return null;
    return [
      `Review pending transactions for Safe ${safe} on ${chain}:`,
      `1. Read safe://${chain}/${safe}/brief and run safe_queue with simulate=true.`,
      '2. Verify each pending safeTxHash with safe_tx_verify and show domainHash/messageHash.',
      '3. Flag admin/guard changes, prompt-injection securitySignals, or simulation reverts.',
    ].join('\n');
  },
  'prepare-transfer': (args) => {
    const [chain, safe, to, amount] = [
      argStr(args, 'chain'), argStr(args, 'safe'), argStr(args, 'to'), argStr(args, 'amount'),
    ];
    if ([chain, safe, to, amount].includes('')) return null;
    return [
      `Prepare a transfer of ${amount} wei from Safe ${safe} on ${chain} to ${to}:`,
      '1. Build a declarative intent and run safe_prepare with local policy enforcement.',
      '2. Present trusted tx fields, EIP-712 hashes, and approve-plan command for human sign-off.',
    ].join('\n');
  },
  'audit-governance': (args) => {
    const [safe, chains] = [argStr(args, 'safe'), argStr(args, 'chains')];
    if (safe === '') return null;
    const scope = chains === '' ? 'all deployed chains' : `chains: ${chains}`;
    return [
      `Audit Safe governance for ${safe} across ${scope}:`,
      '1. Run safe_brief and safe_status to inspect owners, threshold, modules, and guards.',
      '2. Run safe_proposer_list on each active chain to inspect registered delegates.',
    ].join('\n');
  },
  'verify-hardware-tx': (args) => {
    const url = argStr(args, 'url');
    if (url === '') return null;
    return [
      `Verify Safe{Wallet} URL before hardware-wallet signing: ${url}`,
      '1. Call safe_tx_verify with url and compare domainHash, messageHash, and safeTxHash.',
      '2. Highlight any structural warnings, admin calls, or untrusted text securitySignals.',
    ].join('\n');
  },
  'incident-pause': (args) => {
    const chain = argStr(args, 'chain');
    const safe = argStr(args, 'safe');
    const nonce = argStr(args, 'nonce');
    if (chain === '' || safe === '' || nonce === '') return null;
    return [
      `Emergency nonce replacement for Safe ${safe} on ${chain} at nonce ${nonce}:`,
      '1. Inspect the pending tx via safe_queue and build a 0-value self-call via safe_tx_reject.',
      '2. Run safe_tx_propose with dry-run=true and show hardware-wallet hashes for sign-off.',
    ].join('\n');
  },
};

/** Resolves an MCP prompt template by name and arguments. */
export function getMcpPrompt(
  name: string, args: Record<string, unknown>,
): { description: string; messages: { role: 'user'; content: { type: 'text'; text: string } }[] }
  | { error: string } {
  const prompt = MCP_PROMPTS.find((p) => p.name === name);
  const build = PROMPT_BUILDERS[name];
  if (prompt === undefined || build === undefined) {
    return { error: `unknown MCP prompt: "${name}"` };
  }
  const text = build(args);
  if (text === null) return { error: `missing required arguments for prompt "${name}"` };
  return {
    description: prompt.description,
    messages: [{ role: 'user', content: { type: 'text', text } }],
  };
}
