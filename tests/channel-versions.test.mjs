import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkPackagePins, liveServer } from '../scripts/check-registry-versions.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

const EXPECTED_VERSION_FILES = [
  '.cursor-plugin/plugin.json',
  'gemini-extension.json',
  '.antigravity-plugin/plugin.json',
  '.claude-plugin/plugin.json',
  'claude-directory-plugin/.claude-plugin/plugin.json',
  'packages/npm-foragent/package.json',
  'packages/pypi-foragent/pyproject.toml',
  'mcp-registry/server.json',
];

export function readSourceVersion(repoRoot, relPath) {
  const fullPath = join(repoRoot, relPath);
  const raw = readFileSync(fullPath, 'utf8');
  if (relPath.endsWith('.json')) {
    const parsed = JSON.parse(raw);
    assert.equal(typeof parsed.version, 'string', `${relPath} must have a string version`);
    return parsed.version.trim();
  }
  if (relPath.endsWith('.toml')) {
    const match = raw.match(/^version\s*=\s*"([^"]+)"/m);
    assert.ok(match, `${relPath} must define version = "..."`);
    return match[1].trim();
  }
  throw new Error(`Unsupported version source file format: ${relPath}`);
}

export function parseChannelVersionTable(readmeText) {
  const sectionMatch = readmeText.match(/## Channel Versions\s*\n([\s\S]*?)(?:\n## |\s*$)/);
  assert.ok(sectionMatch, 'README.md must contain a "## Channel Versions" section');

  const lines = sectionMatch[1].split('\n').map((line) => line.trim());
  const rows = [];
  for (const line of lines) {
    if (!line.startsWith('|') || !line.endsWith('|')) continue;
    const cells = line
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
    if (cells.length !== 4) continue;
    if (cells[0] === 'Channel' || cells.every((cell) => /^-+$/.test(cell))) continue;

    const stripTicks = (value) => value.replace(/^`|`$/g, '').trim();
    rows.push({
      channel: cells[0],
      installMethod: cells[1],
      version: stripTicks(cells[2]),
      versionFile: stripTicks(cells[3]),
    });
  }
  return rows;
}

export function verifyChannelVersions(repoRoot, readmeTextOverride = null) {
  const readmeText = readmeTextOverride ?? readFileSync(join(repoRoot, 'README.md'), 'utf8');
  const rows = parseChannelVersionTable(readmeText);
  assert.ok(rows.length > 0, 'Channel Versions table must contain at least one row');

  const byFile = new Map();
  for (const row of rows) {
    assert.ok(row.channel.length > 0, 'Channel name must be non-empty');
    assert.ok(row.installMethod.length > 0, `Install method missing for ${row.channel}`);
    assert.match(row.version, /^\d+\.\d+\.\d+$/, `Invalid semver ${row.version} for ${row.channel}`);
    assert.equal(byFile.has(row.versionFile), false, `Duplicate version file row: ${row.versionFile}`);
    byFile.set(row.versionFile, row);

    const actual = readSourceVersion(repoRoot, row.versionFile);
    assert.equal(
      row.version,
      actual,
      `README Channel Versions mismatch for ${row.versionFile}: README has ${row.version}, source file has ${actual}`,
    );
  }

  for (const requiredFile of EXPECTED_VERSION_FILES) {
    assert.equal(
      byFile.has(requiredFile),
      true,
      `README Channel Versions table is missing required source file: ${requiredFile}`,
    );
  }

  // Also ensure mcp-registry/server.json package pins stay aligned with the npm and PyPI manifests.
  const serverJson = JSON.parse(readFileSync(join(repoRoot, 'mcp-registry/server.json'), 'utf8'));
  const npmVersion = readSourceVersion(repoRoot, 'packages/npm-foragent/package.json');
  const pypiVersion = readSourceVersion(repoRoot, 'packages/pypi-foragent/pyproject.toml');
  const npmEntry = (serverJson.packages ?? []).find((pkg) => pkg.registryType === 'npm' && pkg.identifier === 'foragent');
  const pypiEntry = (serverJson.packages ?? []).find((pkg) => pkg.registryType === 'pypi' && pkg.identifier === 'foragent');
  assert.equal(npmEntry?.version, npmVersion, 'mcp-registry/server.json npm version must match packages/npm-foragent/package.json');
  assert.equal(pypiEntry?.version, pypiVersion, 'mcp-registry/server.json pypi version must match packages/pypi-foragent/pyproject.toml');

  return rows;
}

test('README Channel Versions table matches all repository version source files', () => {
  const rows = verifyChannelVersions(root);
  assert.equal(rows.length, EXPECTED_VERSION_FILES.length);
});

test('version mismatch in README Channel Versions table fails check', () => {
  const readmeText = readFileSync(join(root, 'README.md'), 'utf8');
  const brokenReadme = readmeText.replace('| `1.2.4` | `packages/npm-foragent/package.json` |', '| `9.9.9` | `packages/npm-foragent/package.json` |');
  assert.notEqual(brokenReadme, readmeText, 'Expected sample mutation to change README text');
  assert.throws(
    () => verifyChannelVersions(root, brokenReadme),
    /README Channel Versions mismatch for packages\/npm-foragent\/package\.json/,
  );
});

const OURS = [{ registryType: 'npm', identifier: 'foragent' }, { registryType: 'pypi', identifier: 'foragent' }];
const entry = (npm, pypi) => ({
  name: 'io.foragent/foragent', version: '0.3.20',
  packages: [{ ...OURS[0], version: npm }, { ...OURS[1], version: pypi }],
});
/** The two package registries as they answer; `down` names one that gives no answer. */
const registries = ({ down } = {}) => async (url) => {
  const host = new URL(url).host;
  if (host === down) throw new Error(`HTTP 503 from ${url}`);
  return host === 'pypi.org' ? { info: { version: '0.2.2' } } : { version: '1.2.3' };
};
const statuses = async (...args) => (await checkPackagePins(...args)).map((row) => `${row.channel} ${row.status}`);

test('the same server version with an old PyPI pin is drift', async () => {
  assert.deepEqual(await statuses(entry('1.2.3', '0.2.1'), OURS, registries()),
    ['MCP Registry pin npm (foragent) match', 'MCP Registry pin pypi (foragent) drift']);
});

test('pins that are the newest versions match', async () => {
  assert.deepEqual(await statuses(entry('1.2.3', '0.2.2'), OURS, registries()),
    ['MCP Registry pin npm (foragent) match', 'MCP Registry pin pypi (foragent) match']);
});

test('a registry without an answer is unavailable, never drift', async () => {
  assert.deepEqual(await statuses(entry('1.2.3', '0.2.1'), OURS, registries({ down: 'pypi.org' })),
    ['MCP Registry pin npm (foragent) match', 'MCP Registry pin pypi (foragent) unavailable']);
});

test('a package that is missing from the live entry is drift', async () => {
  const live = entry('1.2.3', '0.2.2');
  live.packages.pop();
  assert.deepEqual(await statuses(live, OURS, registries()),
    ['MCP Registry pin pypi (foragent) drift', 'MCP Registry pin npm (foragent) match']);
});

test('the entry marked latest is read, not another server of a similar name', async () => {
  const latest = { 'io.modelcontextprotocol.registry/official': { isLatest: true } };
  const server = await liveServer('io.foragent/foragent', async () => ({ servers: [
    { server: { name: 'io.foragent/foragent-old', version: '9.0.0' }, _meta: latest },
    { server: { name: 'io.foragent/foragent', version: '0.3.20' }, _meta: latest },
    { server: { name: 'io.foragent/foragent', version: '0.3.19' } },
  ] }));
  assert.equal(server.version, '0.3.20');
});
