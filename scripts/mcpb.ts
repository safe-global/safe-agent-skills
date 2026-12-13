import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { isEntry } from '../src/lib.ts';

// Packages a self-contained, reproducible Claude Desktop Extension (.mcpb) archive:
//   node scripts/mcpb.ts [out-file]   (npm run mcpb)
// Users double-click dist/safe-cli.mcpb to install the Safe{Labs} MCP 2.0 server and
// inline Safe{Labs} onboarding/review MCP App with zero Terminal or Node setup.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DOS_TIME = 0x0000; // 00:00:00
const DOS_DATE = 0x5c21; // 2026-01-01
const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const ZIP_VERSION_MADE_BY = 0x0314; // Unix + ZIP 2.0
const ZIP_VERSION_NEEDED = 20;
const METHOD_DEFLATE = 8;

type ZipEntry = { path: string; body: Buffer; mode: number };

function localHeader(name: Buffer, crc: number, compLen: number, rawLen: number): Buffer {
  const h = Buffer.alloc(30);
  h.writeUInt32LE(SIG_LOCAL, 0);
  h.writeUInt16LE(ZIP_VERSION_NEEDED, 4);
  h.writeUInt16LE(0, 6);
  h.writeUInt16LE(METHOD_DEFLATE, 8);
  h.writeUInt16LE(DOS_TIME, 10);
  h.writeUInt16LE(DOS_DATE, 12);
  h.writeUInt32LE(crc >>> 0, 14);
  h.writeUInt32LE(compLen, 18);
  h.writeUInt32LE(rawLen, 22);
  h.writeUInt16LE(name.length, 26);
  h.writeUInt16LE(0, 28);
  return Buffer.concat([h, name]);
}

type CentralOpts = {
  name: Buffer; crc: number; compLen: number; rawLen: number; mode: number; offset: number;
};

function centralHeader(o: CentralOpts): Buffer {
  const h = Buffer.alloc(46);
  h.writeUInt32LE(SIG_CENTRAL, 0);
  h.writeUInt16LE(ZIP_VERSION_MADE_BY, 4);
  h.writeUInt16LE(ZIP_VERSION_NEEDED, 6);
  h.writeUInt16LE(0, 8);
  h.writeUInt16LE(METHOD_DEFLATE, 10);
  h.writeUInt16LE(DOS_TIME, 12);
  h.writeUInt16LE(DOS_DATE, 14);
  h.writeUInt32LE(o.crc >>> 0, 16);
  h.writeUInt32LE(o.compLen, 20);
  h.writeUInt32LE(o.rawLen, 24);
  h.writeUInt16LE(o.name.length, 28);
  h.writeUInt16LE(0, 30);
  h.writeUInt16LE(0, 32);
  h.writeUInt16LE(0, 34);
  h.writeUInt16LE(0, 36);
  // Regular file (0o100000) + POSIX permission bits in upper 16 bits.
  h.writeUInt32LE(((0o100000 | o.mode) << 16) >>> 0, 38);
  h.writeUInt32LE(o.offset, 42);
  return Buffer.concat([h, o.name]);
}

function eocdRecord(count: number, cdSize: number, cdOffset: number): Buffer {
  const h = Buffer.alloc(22);
  h.writeUInt32LE(SIG_EOCD, 0);
  h.writeUInt16LE(0, 4);
  h.writeUInt16LE(0, 6);
  h.writeUInt16LE(count, 8);
  h.writeUInt16LE(count, 10);
  h.writeUInt32LE(cdSize, 12);
  h.writeUInt32LE(cdOffset, 16);
  h.writeUInt16LE(0, 20);
  return h;
}

function writeZip(entries: readonly ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const item of entries) {
    const name = Buffer.from(item.path, 'utf8');
    const crc = crc32(item.body);
    const compressed = deflateRawSync(item.body, { level: 9 });
    const lh = localHeader(name, crc, compressed.length, item.body.length);
    locals.push(lh, compressed);
    centrals.push(centralHeader({
      name, crc, compLen: compressed.length, rawLen: item.body.length, mode: item.mode, offset,
    }));
    offset += lh.length + compressed.length;
  }
  const cd = Buffer.concat(centrals);
  return Buffer.concat([...locals, cd, eocdRecord(entries.length, cd.length, offset)]);
}

function buildManifest(version: string): Buffer {
  const manifest = {
    manifest_version: '0.3',
    name: 'safe-cli',
    display_name: 'Safe{Labs} CLI',
    version,
    description: 'Safe smart account MCP 2.0 server with interactive Safe{Labs} onboarding, ' +
      'queue review, EIP-712 verification, simulation, and vault-backed proposing.',
    long_description: 'Inspect Safe smart accounts across chains, decode and simulate ' +
      'transactions, verify EIP-712 hashes for hardware-wallet signing, and propose ' +
      'transactions using vault-backed proposer keys (macOS Keychain or 1Password). Owners ' +
      'always confirm and execute in Safe{Wallet}.',
    icon: 'icon.png',
    author: { name: 'Safe Labs', url: 'https://safe.global' },
    repository: { type: 'git', url: 'https://github.com/safe-global/safe-agent-skills.git' },
    homepage: 'https://github.com/safe-global/safe-agent-skills',
    license: 'MIT',
    keywords: ['safe', 'multisig', 'ethereum', 'smart-account', 'mcp', 'cli'],
    compatibility: {
      platforms: ['darwin', 'win32', 'linux'],
      runtimes: { node: '>=24.0.0' },
    },
    server: {
      type: 'node',
      entry_point: 'server/safe.mjs',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/server/safe.mjs', 'mcp', '--allow-writes'],
        env: { SAFE_API_KEY: '${user_config.api_key}' },
      },
    },
    user_config: {
      api_key: {
        type: 'string',
        title: 'Safe API Key',
        description: 'Optional: create a key at https://developer.safe.global (or leave blank ' +
          'to configure in chat via safe_onboard). Stored in your OS keychain.',
        sensitive: true,
        required: false,
      },
    },
    tools_generated: true,
    prompts_generated: true,
  };
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

const sha256Hex = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

function buildServerJson(version: string, fileSha256: string): Buffer {
  const doc = {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    name: 'io.github.safe-global/safe-cli',
    title: 'Safe{Labs} CLI',
    description: 'Local Safe smart account MCP server: inspect Safes, simulate & verify EIP-712 ' +
      'hashes, and propose.',
    version,
    repository: {
      url: 'https://github.com/safe-global/safe-agent-skills',
      source: 'github',
    },
    packages: [
      {
        registryType: 'mcpb',
        identifier: 'https://github.com/safe-global/safe-agent-skills/releases/download/' +
          `v${version}/safe-cli.mcpb`,
        version,
        fileSha256,
        transport: { type: 'stdio' },
      },
    ],
  };
  return Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

function writeAtomic(target: string, body: Buffer): void {
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.part`;
  writeFileSync(tmp, body);
  renameSync(tmp, target);
}

/** Builds a reproducible .mcpb archive plus server.json and SHA256SUMS next to it. */
export function buildMcpb(outFile?: string): string {
  const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as
    { version: string };
  const bundlePath = join(ROOT, 'dist', 'safe.mjs');
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'build.ts'), 'cli', bundlePath],
    { stdio: 'inherit' });
  const target = outFile ?? join(ROOT, 'dist', 'safe-cli.mcpb');
  const cliBytes = readFileSync(bundlePath);
  const entries: ZipEntry[] = [
    { path: 'manifest.json', body: buildManifest(version), mode: 0o644 },
    { path: 'icon.png', body: readFileSync(join(ROOT, 'assets', 'icon.png')), mode: 0o644 },
    { path: 'LICENSE', body: readFileSync(join(ROOT, 'LICENSE')), mode: 0o644 },
    { path: 'README.md', body: readFileSync(join(ROOT, 'README.md')), mode: 0o644 },
    { path: 'server/safe.mjs', body: cliBytes, mode: 0o755 },
  ];
  const zip = writeZip(entries);
  writeAtomic(target, zip);
  const mcpbSha = sha256Hex(zip);
  const cliSha = sha256Hex(cliBytes);
  const outDir = dirname(target);
  writeAtomic(join(outDir, 'server.json'), buildServerJson(version, mcpbSha));
  writeAtomic(join(outDir, 'SHA256SUMS'),
    Buffer.from(`${cliSha}  safe.mjs\n${mcpbSha}  ${basename(target)}\n`, 'utf8'));
  console.error(`mcpb: wrote ${relative(ROOT, target)} (${zip.length} bytes, sha256 ${mcpbSha})`);
  return target;
}

if (isEntry(import.meta.url)) buildMcpb(process.argv[2]);
