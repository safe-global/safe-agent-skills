// Official Safe{Labs} design system tokens, brand grid shell, and symbol SVG.
// Brand rules: mint (#7ffab7) is for fills and lines only (never text); text on mint is
// always Safe Black (#0a0a0a); cards, panels, inputs, and buttons use 0px corners.

const SYMBOL_PATH_1 =
  'M46.5134 36.9873H41.2903C39.7303 36.9873 38.4663 38.2121 38.4663 39.7236V47.069' +
  'C38.4663 48.5805 37.2023 49.8053 35.6423 49.8053H14.863C13.3031 49.8053 12.0391 ' +
  '51.0301 12.0391 52.5416V57.6024C12.0391 59.1139 13.3031 60.3386 14.863 60.3386' +
  'H36.8451C38.405 60.3386 39.6511 59.1139 39.6511 57.6024V53.542C39.6511 52.0306 ' +
  '40.9151 50.9584 42.475 50.9584H46.5123C48.0723 50.9584 49.3363 49.7336 49.3363 ' +
  '48.2221V39.6918C49.3363 38.1803 48.0723 36.9873 46.5123 36.9873H46.5134Z';

const SYMBOL_PATH_2 =
  'M12.0371 26.9317C12.0371 25.4202 13.3011 24.1955 14.861 24.1955H35.6277C37.1876 ' +
  '24.1955 38.4516 22.9707 38.4516 21.4592V16.3984C38.4516 14.8869 37.1876 13.6621 ' +
  '35.6277 13.6621H13.6573C12.0973 13.6621 10.8333 14.8869 10.8333 16.3984V20.2979' +
  'C10.8333 21.8094 9.56926 23.0342 8.0093 23.0342H3.99C2.43004 23.0342 1.16602 ' +
  '24.2589 1.16602 25.7704V34.31C1.16602 35.8215 2.43533 36.9848 3.99528 36.9848' +
  'H9.21837C10.7783 36.9848 12.0424 35.76 12.0424 34.2485L12.0371 26.9327V26.9317Z';

const SYMBOL_PATH_3 =
  'M22.7934 31.667H27.8104C29.4454 31.667 30.7718 32.9532 30.7718 34.5364V39.3975' +
  'C30.7718 40.9817 29.4443 42.2669 27.8104 42.2669H22.7934C21.1584 42.2669 19.832 ' +
  '40.9807 19.832 39.3975V34.5364C19.832 32.9522 21.1595 31.667 22.7934 31.667Z';

/** Official Safe symbol mark (takes currentColor / --logo-ink; never redrawn). */
export const SAFE_SYMBOL_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="1.166 13.662 48.17 46.676" ' +
  'width="18" height="18" aria-hidden="true">' +
  `<path d="${SYMBOL_PATH_1}" fill="currentColor"></path>` +
  `<path d="${SYMBOL_PATH_2}" fill="currentColor"></path>` +
  `<path d="${SYMBOL_PATH_3}" fill="currentColor"></path></svg>`;

const DARK_VARS = [
  '--bg:#0a0a0a;--surface:#262626;--surface-strong:#333333;',
  '--text:#ffffff;--text-quiet:rgba(255,255,255,0.7);',
  '--accent:#7ffab7;--on-accent:#0a0a0a;',
  '--grid-line:rgba(255,255,255,0.09);--rule:rgba(255,255,255,0.2);',
  '--logo-ink:#ffffff;--panel:rgba(10,10,10,0.72);',
  '--ok-ink:#ffffff;--warn-bg:#2b2106;--warn-ink:#fde68a;--warn-rule:#f59e0b;',
  '--danger-bg:#2a0b0b;--danger-ink:#fca5a5;--danger-rule:#ef4444;',
].join('');

/** Shared Safe{Labs} light/dark CSS custom properties (from tokens.css). */
export const SAFE_LABS_TOKENS_CSS = [
  ':root,[data-theme="light"]{',
  '  --bg:#ffffff;--surface:#e7fff2;--surface-strong:#d0ffe6;',
  '  --text:#0a0a0a;--text-quiet:rgba(38,38,38,0.7);',
  '  --accent:#7ffab7;--on-accent:#0a0a0a;',
  '  --grid-line:rgba(26,26,26,0.1);--rule:rgba(10,10,10,0.16);',
  '  --logo-ink:#0a0a0a;--panel:rgba(255,255,255,0.72);',
  '  --mint-400:#69d89d;--mint-600:#3d936a;--mint-700:#297352;--mint-900:#053c27;',
  '  --ok-ink:#297352;--warn-bg:#fef3c7;--warn-ink:#92400e;--warn-rule:#d97706;',
  '  --danger-bg:#fee2e2;--danger-ink:#b91c1c;--danger-rule:#dc2626;',
  '  --radius-none:0px;',
  '  --font-sans:"Citerne",-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;',
  '  --font-mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace;',
  '}',
  `@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){${DARK_VARS}}}`,
  `[data-theme="dark"]{${DARK_VARS}}`,
].join('\n');

/** Shared Safe{Labs} editorial page shell CSS for localhost onboarding apps. */
export const SAFE_LABS_WEB_CSS = [
  '*{box-sizing:border-box}',
  'body{font-family:var(--font-sans);background-color:var(--bg);color:var(--text);',
  '  background-image:linear-gradient(to right,var(--grid-line) 1px,transparent 1px),',
  '    linear-gradient(to bottom,var(--grid-line) 1px,transparent 1px);',
  '  background-size:48px 48px;margin:0;padding:32px 20px;min-height:100vh;',
  '  display:flex;justify-content:center;align-items:flex-start}',
  '.card{background:var(--bg);border:1px solid var(--rule);border-top:3px solid var(--accent);',
  '  border-radius:var(--radius-none);max-width:500px;width:100%;padding:28px}',
  '.brand{display:flex;align-items:center;gap:10px;margin-bottom:16px;',
  '  padding-bottom:12px;border-bottom:1px solid var(--rule)}',
  '.mark{display:inline-flex;color:var(--logo-ink)}',
  '.eyebrow{font-family:var(--font-mono);font-size:11px;letter-spacing:.1em;',
  '  text-transform:uppercase;color:var(--text-quiet)}',
  'h1{margin:0 0 8px;font-size:24px;line-height:1.15;font-weight:500;letter-spacing:-.015em}',
  'h2{margin:22px 0 8px;font-size:15px;font-weight:500;letter-spacing:-.01em}',
  '.step-tag{display:inline-block;font-family:var(--font-mono);font-size:10px;',
  '  letter-spacing:.1em;text-transform:uppercase;background:var(--accent);',
  '  color:var(--on-accent);padding:2px 6px;margin-right:8px;vertical-align:1px}',
  'p{color:var(--text-quiet);font-size:13px;line-height:1.5;margin:0 0 12px}',
  'a{color:var(--text);text-decoration:underline;text-decoration-color:var(--accent);',
  '  text-underline-offset:3px;text-decoration-thickness:2px}',
  'code{font-family:var(--font-mono);font-size:12px;background:var(--surface);',
  '  color:var(--text);padding:1px 5px;border:1px solid var(--rule)}',
  'label{display:block;margin:14px 0 6px;font-family:var(--font-mono);font-size:11px;',
  '  letter-spacing:.06em;text-transform:uppercase;color:var(--text-quiet)}',
  '.radio{display:flex;align-items:center;gap:8px;margin:6px 0;padding:9px 10px;',
  '  background:var(--surface);border:1px solid var(--rule);font-family:var(--font-sans);',
  '  font-size:13px;letter-spacing:0;text-transform:none;color:var(--text);cursor:pointer}',
  'input[type=password],input[type=text]{width:100%;padding:10px 12px;border-radius:0;',
  '  border:1px solid var(--rule);background:var(--surface);color:var(--text);',
  '  font-family:var(--font-mono);font-size:13px}',
  'input:focus{outline:2px solid var(--accent);outline-offset:-1px}',
  'button{margin-top:16px;width:100%;padding:11px 14px;border:1px solid var(--on-accent);',
  '  border-radius:0;background:var(--accent);color:var(--on-accent);',
  '  font-family:var(--font-mono);font-size:12px;font-weight:600;letter-spacing:.06em;',
  '  text-transform:uppercase;cursor:pointer}',
  'button:hover:not(:disabled){background:var(--mint-400)}',
  'button.sec{background:var(--surface);color:var(--text);border-color:var(--rule)}',
  'button.sec:hover:not(:disabled){background:var(--surface-strong)}',
  'button:disabled{opacity:.5;cursor:not-allowed}',
  'pre{background:var(--surface-strong);color:var(--text);padding:10px;border-radius:0;',
  '  overflow:auto;max-height:180px;font-family:var(--font-mono);font-size:11px;',
  '  border:1px solid var(--rule)}',
  'details{margin-top:14px;border-top:1px solid var(--rule);padding-top:10px}',
  'summary{font-family:var(--font-mono);font-size:11px;letter-spacing:.06em;',
  '  text-transform:uppercase;color:var(--text-quiet);cursor:pointer}',
  '.msg{margin-top:12px;font-size:13px;line-height:1.45}',
  '.msg.ok{color:var(--ok-ink);background:var(--surface);border-left:3px solid var(--accent);',
  '  padding:10px 12px}',
  '.msg.err{color:var(--danger-ink);background:var(--danger-bg);',
  '  border-left:3px solid var(--danger-rule);padding:10px 12px}',
].join('\n');
