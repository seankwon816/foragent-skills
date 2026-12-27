#!/usr/bin/env node
/**
 * Scheduled read-only check comparing repository source versions against live registries
 * (npm, PyPI, and the Official MCP Registry).
 *
 * Advisory only: logs GitHub Actions warnings and writes a Markdown summary when live
 * registry versions differ from repository files, without failing or publishing.
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

function readJsonVersion(relPath) {
  return JSON.parse(readFileSync(join(root, relPath), 'utf8')).version.trim();
}

function readTomlVersion(relPath) {
  const raw = readFileSync(join(root, relPath), 'utf8');
  const match = raw.match(/^version\s*=\s*"([^"]+)"/m);
  if (!match) throw new Error(`Could not find version in ${relPath}`);
  return match[1].trim();
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'foragent-skills-version-monitor' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}`);
  }
  return res.json();
}

async function main() {
  const checks = [
    {
      channel: 'npm (foragent)',
      sourceFile: 'packages/npm-foragent/package.json',
      repoVersion: readJsonVersion('packages/npm-foragent/package.json'),
      fetchLive: async () => {
        const data = await fetchJson('https://registry.npmjs.org/foragent/latest');
        return String(data.version);
      },
    },
    {
      channel: 'PyPI (foragent)',
      sourceFile: 'packages/pypi-foragent/pyproject.toml',
      repoVersion: readTomlVersion('packages/pypi-foragent/pyproject.toml'),
      fetchLive: async () => {
        const data = await fetchJson('https://pypi.org/pypi/foragent/json');
        return String(data.info.version);
      },
    },
    {
      channel: 'Official MCP Registry (io.foragent/foragent)',
      sourceFile: 'mcp-registry/server.json',
      repoVersion: readJsonVersion('mcp-registry/server.json'),
      fetchLive: async () => {
        const data = await fetchJson('https://registry.modelcontextprotocol.io/v0.1/servers?search=io.foragent/foragent');
        const entries = (data.servers ?? []).filter((item) => item?.server?.name === 'io.foragent/foragent');
        const latest = entries.find((item) => item?._meta?.['io.modelcontextprotocol.registry/official']?.isLatest);
        return String((latest ?? entries.at(-1))?.server?.version ?? 'unknown');
      },
    },
  ];

  const rows = [];
  for (const item of checks) {
    try {
      const liveVersion = await item.fetchLive();
      const status = liveVersion === item.repoVersion ? 'match' : 'drift';
      if (status === 'drift') {
        console.log(
          `::warning::Registry version drift for ${item.channel}: repo (${item.sourceFile})=${item.repoVersion}, live=${liveVersion}`,
        );
      } else {
        console.log(`OK ${item.channel}: repo=${item.repoVersion} == live=${liveVersion}`);
      }
      rows.push({ ...item, liveVersion, status });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.log(`::warning::Could not query live registry for ${item.channel}: ${msg}`);
      rows.push({ ...item, liveVersion: `error (${msg})`, status: 'unavailable' });
    }
  }

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const md = [
      '### Weekly Live Registry Version Check (Advisory)',
      '',
      '| Channel | Repo source | Repo version | Live registry | Status |',
      '| --- | --- | --- | --- | --- |',
      ...rows.map(
        (r) => `| ${r.channel} | \`${r.sourceFile}\` | \`${r.repoVersion}\` | \`${r.liveVersion}\` | ${r.status} |`,
      ),
      '',
    ].join('\n');
    appendFileSync(summaryPath, md, 'utf8');
  }
}

main().catch((error) => {
  console.log(`::warning::Registry version check encountered an unexpected error: ${error?.message ?? error}`);
});
