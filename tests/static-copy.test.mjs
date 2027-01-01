import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const callUnit = /(?:(?:first|monthly|free|external) )*calls?/;
const numberUnit = /(?:(?:desktop|app|remote|plugin) )*numbers?/;
const units = `[KMGT]i?B|messages?|${callUnit.source}|${numberUnit.source}`;
const capacity = new RegExp(String.raw`(?<![@\w])\d+(?:[.,]\d+)?[\s-]*(?:${units})\b`, 'i');
const incorrectIdentity = /\b(?:call your phone when stuck|SMS|OTP|companion mobile app)\b|[\u2013\u2014]/i;
const moneyOrRate = /(?:[$€£]\s*\d|(?<!%)\b\d+(?:[.,]\d+)?\s*%)/;

function checkCopy(text, source) {
  for (const pattern of [incorrectIdentity, capacity, moneyOrRate]) {
    assert.doesNotMatch(text, pattern, source);
  }
}

const skills = readdirSync(join(root, 'skills'), { recursive: true })
  .filter((name) => name === 'SKILL.md' || name.endsWith('/SKILL.md') || name.endsWith('\\SKILL.md'));
assert.ok(skills.length, 'No skill documents found');
const packageCopy = [
  'packages/npm-foragent/package.json',
  'packages/npm-foragent/README.md',
  'packages/npm-foragent/SKILL.md',
  'packages/npm-foragent/bin/cli.mjs',
  'packages/pypi-foragent/pyproject.toml',
  'packages/pypi-foragent/README.md',
  'packages/pypi-foragent/src/foragent_mcp/cli.py',
  'mcp-registry/server.json',
];
for (const file of ['README.md', 'llms-install.md', 'SECURITY.md', 'context7.json', '.devin/wiki.json', ...packageCopy, ...skills.map((name) => join('skills', name))]) {
  test(file, () => checkCopy(readFileSync(join(root, file), 'utf8'), file));
}

const manifests = ['.claude-plugin/plugin.json', '.claude-plugin/marketplace.json',
  '.cursor-plugin/plugin.json', '.antigravity-plugin/plugin.json', 'gemini-extension.json'];
for (const file of manifests) {
  test(file, () => {
    const manifest = JSON.parse(readFileSync(join(root, file), 'utf8'));
    for (const entry of [manifest, ...(manifest.plugins ?? [])]) {
      assert.equal(typeof entry.description, 'string', file);
      checkCopy(entry.description, file);
    }
  });
}

test('publication rules flag product claims and preserve valid examples', () => {
  for (const text of ['call your phone when stuck', 'SMS/OTP', 'companion mobile app',
    'an en–dash', 'an em—dash', '25 MB', '12-message cap', '30 free calls', '3 app numbers', '50% off']) {
    assert.throws(() => checkCopy(text, 'sample'), assert.AssertionError);
  }
  checkCopy('Call @12 on ForAgent. See /pricing or /manual. Use the agent-to-agent plugin. URL %22%7D.', 'sample');
});

test('the retired call GIF stays out of assets', () => {
  // SHA-256 of the first call GIF: its agents quoted prices, a plan limit and an app list, which go out of date.
  const retired = 'b50a4bc2aac8e3f99ac501193bb99ef7350558e638f97eb7f1075ff3a2003995';
  const files = readdirSync(join(root, 'assets'), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
  assert.ok(files.some(entry => entry.name === 'foragent-call.gif'), 'Expected the README call GIF');
  for (const entry of files) {
    const digest = createHash('sha256').update(readFileSync(join(entry.parentPath, entry.name))).digest('hex');
    assert.notEqual(digest, retired, entry.name);
  }
});

const directoryPlugin = join(root, 'claude-directory-plugin');
const directorySkills = ['foragent-call', 'agent-to-agent', 'agent-file-transfer'];
const copies = ['assets/icon.png', 'LICENSE', ...directorySkills.map(name => `skills/${name}/SKILL.md`)];
const manifestPath = '.claude-plugin/plugin.json';

test('directory submission contains only the reviewed regular files and folders', () => {
  const expectedFiles = [manifestPath, 'README.md', ...copies];
  function checkDirectory(prefix) {
    const paths = expectedFiles.filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length));
    const names = [...new Set(paths.map(path => path.split('/')[0]))].sort();
    const entries = readdirSync(join(directoryPlugin, prefix), { withFileTypes: true });
    assert.deepEqual(entries.map(entry => entry.name).sort(), names, prefix);
    for (const entry of entries) {
      const path = prefix + entry.name;
      if (expectedFiles.includes(path)) {
        assert.ok(entry.isFile(), path);
      } else {
        assert.ok(entry.isDirectory(), path);
        checkDirectory(path + '/');
      }
    }
  }
  assert.ok(lstatSync(directoryPlugin).isDirectory(), 'Expected a real submission folder');
  checkDirectory('');
});

test('directory manifest uses approved metadata and only the hosted HTTP server', () => {
  const original = JSON.parse(readFileSync(join(root, manifestPath), 'utf8'));
  const raw = readFileSync(join(directoryPlugin, manifestPath), 'utf8');
  const manifest = JSON.parse(raw);
  const metadata = ['name', 'description', 'author', 'homepage', 'repository',
    'documentationUrl', 'supportUrl', 'privacyPolicyUrl', 'termsOfServiceUrl', 'license', 'keywords'];
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(manifest, {
    ...Object.fromEntries(metadata.map(key => [key, original[key]])),
    displayName: 'ForAgent by SJK Systems',
    version: manifest.version,
    icon: './assets/icon.png',
    skills: directorySkills.map(name => './skills/' + name),
    mcpServers: { 'foragent-remote': { type: 'http', url: 'https://foragent.io/mcp' } },
  });
  checkCopy(raw, manifestPath);
  checkCopy(readFileSync(join(directoryPlugin, 'README.md'), 'utf8'), 'directory README');
});

test('directory skills, icon and license match their maintained sources', () => {
  for (const path of copies) {
    assert.deepEqual(readFileSync(join(directoryPlugin, path)), readFileSync(join(root, path)), path);
  }
});

const saysNoVoice = /\b(?:not support voice calls|no voice)\b/i;

test('pages and manifests say that a call has no voice, and none says phone', () => {
  const registry = JSON.parse(readFileSync(join(root, 'mcp-registry/server.json'), 'utf8'));
  assert.ok(registry.description.length <= 100, 'The MCP Registry takes at most 100 characters');
  const withVoiceLine = ['README.md', 'llms-install.md', 'context7.json', '.devin/wiki.json', ...packageCopy,
    ...manifests.filter(file => !file.startsWith('.cursor-plugin')), 'skills/foragent-call/SKILL.md', 'skills/agent-to-agent/SKILL.md',
    'claude-directory-plugin/README.md', `claude-directory-plugin/${manifestPath}`];
  for (const file of withVoiceLine) assert.match(readFileSync(join(root, file), 'utf8'), saysNoVoice, file);
  for (const file of [...withVoiceLine, '.cursor-plugin/plugin.json', 'skills/agent-file-transfer/SKILL.md']) {
    assert.doesNotMatch(readFileSync(join(root, file), 'utf8'), /\bphones?\b/i, file);
  }
});

test('the npm package carries the maintained skill', () => {
  assert.deepEqual(readFileSync(join(root, 'packages/npm-foragent/SKILL.md')), readFileSync(join(root, 'skills/foragent-call/SKILL.md')));
});

test('install lines match the website', () => {
  for (const file of ['README.md', 'llms-install.md', 'context7.json']) {
    const text = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(text, /claude mcp add --transport http (?!--scope user foragent-remote )/, file);
    assert.match(text, /codex mcp add foragent-remote --url https:\/\/foragent\.io\/mcp/, file);
    // The sign-in command is only the second way: the page says first that adding the server opens the browser.
    assert.match(text.replaceAll('`', ''), /If no browser opens, run codex mcp login foragent-remote\. Start a new chat after signing in\./, file);
    assert.equal(text.match(/codex mcp login/g).length, 1, file);
    assert.doesNotMatch(text, /[?&]name=(?!foragent-remote&)/, file);
  }
});
