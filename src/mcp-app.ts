import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getAddress, isAddress } from 'viem';
import { configForInit, configPath } from './config.ts';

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

export const REVIEW_APP_URI = 'ui://safe-cli/review-app.html';
const REVIEW_APP_MIME = 'text/html;profile=mcp-app';
export const UI_TOOLS = new Set(['safe_queue', 'safe_tx_verify', 'safe_tx_propose']);

const CHAIN_RE = /^[a-z0-9_-]{1,24}$/;
const SAFE_URI_RE = /^safe:\/\/([a-z0-9_-]+)\/(0x[0-9a-fA-F]{40})\/(queue|balances)$/;
const POLICY_MAX_BYTES = 64 * 1024;

export const MCP_RESOURCES: McpResource[] = [
  {
    uri: REVIEW_APP_URI,
    name: 'Safe Review App',
    description: 'Interactive review card for Safe queue, tx verify, and tx propose --dry-run.',
    mimeType: REVIEW_APP_MIME,
    _meta: { ui: { prefersBorder: false } },
  },
  {
    uri: 'safe://fleet',
    name: 'Safe Fleet & Labels',
    description: 'Local Safe profiles, trusted address labels, and default Safe (no secrets).',
    mimeType: 'application/json',
  },
  {
    uri: 'safe://policy',
    name: 'Safe Policy Configuration',
    description: 'Local Safe transaction policy file or schema hints for policy checks.',
    mimeType: 'application/json',
  },
];

export const MCP_RESOURCE_TEMPLATES: McpResourceTemplate[] = [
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
    name: 'review-queue',
    description: 'Inspect pending Safe queue transactions with simulation, guard checks, ' +
      'and hardware-wallet EIP-712 hash verification.',
    arguments: [
      { name: 'chain', description: 'Chain slug (e.g. eth, arb1, base, sep).', required: true },
      { name: 'safe', description: 'Checksummed Safe address.', required: true },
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
    'const post = (m) => window.parent.postMessage(m, "*");',
    'let rpcId = 1, lastInput = {}, lastRows = [], activeRow = 0, pendingCalls = new Map();',
    'function callRpc(method, params) {',
    '  const id = rpcId++;',
    '  post({ jsonrpc: "2.0", id, method, params });',
    '  return new Promise((res) => pendingCalls.set(id, res));',
    '}',
    'const notify = (method, params) => post({ jsonrpc: "2.0", method, params });',
    'const esc = (s) => String(s ?? "").replaceAll("&","&amp;").replaceAll("<","&lt;")',
    '  .replaceAll(">","&gt;").replaceAll("\\"","&quot;");',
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
    'function riskOf(d) {',
    '  if (!d) return ["info", "READY"];',
    '  const bad = d.error || d.verified === false || (d.safeChanges && d.safeChanges.length);',
    '  if (bad) return ["danger", "HIGH RISK"];',
    '  if ((d.warnings && d.warnings.length) || (d.risks && d.risks.length))',
    '    return ["warning", "WARNINGS"];',
    '  return ["success", "LOW RISK"];',
    '}',
  ].join('\n');
}

function renderAppScriptViews(): string {
  return [
    'function hashBoxes(d) {',
    '  return ["domainHash", "messageHash", "safeTxHash"]',
    '    .filter((k) => d && typeof d[k] === "string")',
    '    .map((k) => `<div class="hrow"><span>${k}</span><code>${esc(d[k])}</code>` +',
    '      `<button data-copy="${esc(d[k])}">Copy</button></div>`).join("");',
    '}',
    'function renderFleet(d) {',
    '  const defSafe = (d && d.defaultSafe) || "";',
    '  const profs = (d && d.profiles && d.profiles.data && d.profiles.data.profiles) || {};',
    '  const chips = Object.entries(profs).map(([n, p]) =>',
    '    `<button class="chip" data-pick="${esc(p.safe)}">${esc(n)}: ${esc(p.safe.slice(0,10))}` +',
    '    `…</button>`).join("");',
    '  return `<div class="hdr"><strong>Safe Review Dashboard</strong>` +',
    '    `<span class="badge success">MCP APP LIVE</span></div>` +',
    '    `<div class="bar"><input id="qChain" value="eth" placeholder="chain" />` +',
    '    `<input id="qSafe" value="${esc(defSafe)}" placeholder="0x Safe" />` +',
    '    `<button id="qLoad">Inspect Queue</button></div>` +',
    '    (chips ? `<div class="chips">${chips}</div>` : "") +',
    '    `<div class="acts"><button id="authBtn">1. API Key Setup</button>` +',
    '    `<button id="propSetupBtn">2. Set Up Proposer</button></div>` +',
    '    `<div id="qStatus" class="meta">Enter chain + Safe to inspect queue or onboard.</div>`;',
    '}',
    'function renderQueue(rows) {',
    '  lastRows = rows; const cur = rows[activeRow] || rows[0];',
    '  if (!cur) return `<div class="hdr"><strong>Safe Queue</strong>` +',
    '    `<span class="badge success">EMPTY</span></div><div class="meta">No pending txs.</div>`;',
    '  const list = rows.map((r, i) => `<button class="qitem ${i===activeRow?"sel":""}" ` +',
    '    `data-idx="${i}">#${esc(r.nonce)} · ${(r.confirmations||[]).length}/${esc(r.threshold)}`+',
    '    ` · ${esc(r.state)}</button>`).join("");',
    '  const [tone, lbl] = riskOf(cur);',
    '  return `<div class="hdr"><strong>Safe Queue (${rows.length})</strong>` +',
    '    `<span class="badge ${tone}">${lbl}</span></div><div class="qlist">${list}</div>` +',
    '    `<div class="meta">To: ${esc(cur.to)} | Value: ${esc(cur.value)} | ` +',
    '    `Op: ${cur.operation===1?"DELEGATECALL":"CALL"}</div>` + hashBoxes(cur) +',
    '    `<div class="acts"><button id="walletBtn">Open in Safe{Wallet}</button></div>`;',
    '}',
    'function renderSingle(d) {',
    '  const [tone, lbl] = riskOf(d);',
    '  const warn = [].concat(d.warnings||[], d.safeChanges||[], d.risks||[])',
    '    .map((w) => `<div class="warn">• ${esc(w)}</div>`).join("");',
    '  return `<div class="hdr"><strong>Safe Transaction Review</strong>` +',
    '    `<span class="badge ${tone}">${lbl}</span></div>` + warn +',
    '    `<div class="meta">Nonce: ${esc(d.nonce ?? "-")} | To: ${esc(d.to ?? "-")}</div>` +',
    '    hashBoxes(d) + `<div class="acts"><button id="proposeBtn">Confirm &amp; Propose</button>`',
    '    + `<button id="walletBtn">Open in Safe{Wallet}</button></div>`;',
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
    '  if (authBtn) authBtn.addEventListener("click", () => {',
    '    const st = document.getElementById("qStatus");',
    '    if (st) st.textContent = "Opening API key setup in browser...";',
    '    callRpc("tools/call", { name: "safe_auth_setup", arguments: { open: true } });',
    '  });',
    '  const psBtn = document.getElementById("propSetupBtn");',
    '  if (psBtn) psBtn.addEventListener("click", () => {',
    '    const chain = (document.getElementById("qChain") || {}).value || "sep";',
    '    const safe = (document.getElementById("qSafe") || {}).value || "";',
    '    const st = document.getElementById("qStatus");',
    '    if (st) st.textContent = "Opening proposer setup wizard in browser...";',
    '    const args = safe ? { chain, safe, open: true } : { chain, open: true };',
    '    callRpc("tools/call", { name: "safe_proposer_setup", arguments: args });',
    '  });',
    '  const propBtn = document.getElementById("proposeBtn");',
    '  if (propBtn) propBtn.addEventListener("click", () => {',
    '    const args = Object.assign({}, lastInput, { "dry-run": false, yes: true });',
    '    callRpc("tools/call", { name: "safe_tx_propose_confirm", arguments: args });',
    '  });',
    '  const wBtn = document.getElementById("walletBtn");',
    '  if (wBtn) wBtn.addEventListener("click", () => {',
    '    const cur = lastRows[activeRow] || d;',
    '    const url = (cur && (cur.link || cur.safeWalletUrl)) || "https://app.safe.global";',
    '    callRpc("ui/open-link", { url });',
    '  });',
    '}',
    'function render(d) {',
    '  const root = document.getElementById("root");',
    '  const rows = Array.isArray(d && d.rows) ? d.rows : null;',
    '  const isFleet = d && Object.prototype.hasOwnProperty.call(d, "defaultSafe");',
    '  root.innerHTML = rows ? renderQueue(rows)',
    '    : isFleet ? renderFleet(d) : renderSingle(d || {});',
    '  wireDom(d);',
    '  notify("ui/notifications/size-changed", { height: document.body.scrollHeight + 14 });',
    '}',
    'window.addEventListener("message", (ev) => {',
    '  const m = ev.data; if (!m || m.jsonrpc !== "2.0") return;',
    '  if (m.id && pendingCalls.has(m.id)) {',
    '    pendingCalls.get(m.id)(m); pendingCalls.delete(m.id);',
    '  }',
    '  if (m.result && m.result.hostContext) {',
    '    applyVars(m.result.hostContext.styles && m.result.hostContext.styles.variables);',
    '    notify("ui/notifications/initialized", {});',
    '  }',
    '  if (m.method === "ui/notifications/host-context-changed" && m.params) {',
    '    applyVars(m.params.styles && m.params.styles.variables);',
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

function renderAppScript(): string {
  return `<script>\n${renderAppScriptHelpers()}\n${renderAppScriptViews()}\n` +
    `${renderAppScriptMain()}\n</script>`;
}

/** Renders the self-contained SEP-1865 MCP App HTML document for Safe transaction review. */
function renderReviewAppHtml(): string {
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<title>Safe CLI Review App</title><style>',
    'body{margin:0;padding:12px;font-family:var(--font-sans,system-ui,sans-serif);',
    '  background:var(--color-background-primary,#0f172a);',
    '  color:var(--color-text-primary,#e2e8f0);font-size:13px}',
    '.hdr{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px}',
    '.badge{padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700}',
    '.success{color:var(--color-text-success,#22c55e);border:1px solid currentColor}',
    '.warning{color:var(--color-text-warning,#eab308);border:1px solid currentColor}',
    '.danger{color:var(--color-text-danger,#ef4444);border:1px solid currentColor}',
    '.info{color:var(--color-text-secondary,#94a3b8);border:1px solid currentColor}',
    '.meta{color:var(--color-text-secondary,#94a3b8);margin:6px 0}',
    '.bar{display:flex;gap:6px;margin:8px 0}.bar input{padding:6px 8px;border-radius:6px;',
    '  border:1px solid var(--color-border-primary,#334155);',
    '  background:var(--color-background-secondary,#1e293b);color:inherit}',
    '#qChain{width:64px}#qSafe{flex:1;min-width:0}',
    '.chips,.qlist{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}',
    '.qitem.sel{border-color:var(--color-text-success,#22c55e)}',
    '.warn{color:var(--color-text-warning,#eab308);margin:4px 0}',
    '.hrow{display:flex;gap:8px;align-items:center;margin:4px 0;font-family:monospace}',
    '.hrow code{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.acts{display:flex;gap:8px;margin-top:10px}',
    'button{padding:6px 10px;border-radius:6px;cursor:pointer;font-weight:600;',
    '  border:1px solid var(--color-border-primary,#334155);',
    '  background:var(--color-background-secondary,#1e293b);color:inherit}',
    '</style></head><body><div id="root">Loading Safe Review App...</div>',
    renderAppScript(),
    '</body></html>',
  ].join('\n');
}

function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Aggregates local Safe profiles, labels, and default Safe (never includes API keys). */
export async function readFleetJson(runner: McpRunner): Promise<string> {
  const [prof, lab] = await Promise.all([
    runner(['profile', 'list', '--json']),
    runner(['label', 'list', '--json']),
  ]);
  const defaultSafe = configForInit().config.safe ?? null;
  const profiles = tryParseJson(prof.stdout);
  const labels = tryParseJson(lab.stdout);
  return JSON.stringify({ defaultSafe, profiles, labels }, null, 2);
}

function readPolicyResource(): string {
  const path = join(dirname(configPath()), 'policy.json');
  if (!existsSync(path)) {
    return JSON.stringify({
      configured: false,
      path,
      hint: 'Create policy.json or pass --policy <file> to policy check / tx propose.',
    }, null, 2);
  }
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > POLICY_MAX_BYTES) {
    return JSON.stringify({ configured: false, path, error: 'policy file invalid or too large' });
  }
  return readFileSync(path, 'utf8');
}

async function readSafeTemplateResource(
  uri: string, runner: McpRunner,
): Promise<{ contents: { uri: string; mimeType: string; text: string }[] } | { error: string }> {
  const m = SAFE_URI_RE.exec(uri);
  if (m === null) return { error: `unknown resource URI: "${uri}"` };
  const [, chain, rawSafe, kind] = m as unknown as [string, string, string, 'queue' | 'balances'];
  if (!CHAIN_RE.test(chain) || !isAddress(rawSafe, { strict: false })) {
    return { error: `invalid chain or Safe address in URI: "${uri}"` };
  }
  const safe = getAddress(rawSafe);
  const res = await runner([kind, '--chain', chain, '--safe', safe, '--json']);
  const text = res.stdout.trim() || res.stderr.trim() || '{"ok":false}';
  return { contents: [{ uri, mimeType: 'application/json', text }] };
}

function loadReviewHtml(): string {
  const override = process.env.SAFE_MCP_APP_HTML;
  if (override && existsSync(override)) return readFileSync(override, 'utf8');
  return renderReviewAppHtml();
}

/** Reads an MCP resource (`ui://...` or `safe://...`). */
export async function readMcpResource(
  uri: string, runner: McpRunner,
): Promise<{ contents: { uri: string; mimeType: string; text: string }[] } | { error: string }> {
  if (uri === REVIEW_APP_URI) {
    return { contents: [{ uri, mimeType: REVIEW_APP_MIME, text: loadReviewHtml() }] };
  }
  if (uri === 'safe://fleet') {
    const text = await readFleetJson(runner);
    return { contents: [{ uri, mimeType: 'application/json', text }] };
  }
  if (uri === 'safe://policy') {
    return { contents: [{ uri, mimeType: 'application/json', text: readPolicyResource() }] };
  }
  return readSafeTemplateResource(uri, runner);
}

const argStr = (args: Record<string, unknown>, key: string) =>
  (typeof args[key] === 'string' ? args[key].trim() : '');

function reviewQueuePrompt(args: Record<string, unknown>): string | null {
  const [chain, safe] = [argStr(args, 'chain'), argStr(args, 'safe')];
  if (chain === '' || safe === '') return null;
  return [
    `Review all pending transactions for Safe ${safe} on chain ${chain}:`,
    `1. Read resource safe://${chain}/${safe}/queue and run safe_queue with simulate=true.`,
    '2. Verify each pending safeTxHash with safe_tx_verify and highlight domainHash/messageHash.',
    '3. Flag any owner/threshold/module/guard changes, delegatecalls, or simulation reverts.',
    '4. Never propose or execute transactions without explicit human confirmation.',
  ].join('\n');
}

function auditGovernancePrompt(args: Record<string, unknown>): string | null {
  const [safe, chains] = [argStr(args, 'safe'), argStr(args, 'chains')];
  if (safe === '') return null;
  const scope = chains === '' ? 'all deployed chains' : `chains: ${chains}`;
  return [
    `Audit Safe governance posture for ${safe} across ${scope}:`,
    '1. Run safe_status to discover deployed chains, owners, thresholds, modules, and guards.',
    '2. Run safe_proposer_list on each active chain to inspect registered delegates.',
    '3. Summarize inconsistencies across chains and any high-privilege modules or guards.',
  ].join('\n');
}

function incidentPausePrompt(args: Record<string, unknown>): string | null {
  const chain = argStr(args, 'chain');
  const safe = argStr(args, 'safe');
  const nonce = argStr(args, 'nonce');
  if (chain === '' || safe === '' || nonce === '') return null;
  return [
    `Emergency nonce replacement for Safe ${safe} on ${chain} at nonce ${nonce}:`,
    '1. Inspect the pending transaction at this nonce via safe_queue.',
    '2. Build a 0-value self-call rejection payload using safe_tx_reject.',
    '3. Run safe_tx_propose with dry-run=true and show hardware-wallet hashes for sign-off.',
  ].join('\n');
}

const PROMPT_BUILDERS: Record<string, (a: Record<string, unknown>) => string | null> = {
  'review-queue': reviewQueuePrompt,
  'audit-governance': auditGovernancePrompt,
  'incident-pause': incidentPausePrompt,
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
