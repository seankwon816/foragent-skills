#!/usr/bin/env node
/**
 * Scheduled read-only check comparing repository source versions against live registries
 * (npm, PyPI, and the Official MCP Registry). It also compares every package pin that the live MCP Registry
 * entry carries with the newest version of that package: the entry can have our version and still install an old one.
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

const NEWEST = {
  npm: async (name, get) => String((await get(`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`)).version),
  pypi: async (name, get) => String((await get(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`)).info.version),
};

/** The live MCP Registry entry of one server: the one marked latest, else the last one. Null when there is none. */
export async function liveServer(name, get = fetchJson) {
  const data = await get(`https://registry.modelcontextprotocol.io/v0.1/servers?search=${name}`);
  const entries = (data.servers ?? []).filter((item) => item?.server?.name === name);
  const latest = entries.find((item) => item?._meta?.['io.modelcontextprotocol.registry/official']?.isLatest);
  return (latest ?? entries.at(-1))?.server ?? null;
}

/**
 * One row for each package pin of a live server entry. `drift`: the pin is not the newest version, or the pin is
 * missing. `unavailable`: a registry gave no answer, so nothing is known about that pin.
 */
export async function checkPackagePins(server, expected, get = fetchJson) {
  const pins = server?.packages ?? [];
  const row = (kind, name, pin, liveVersion, status) => ({
    channel: `MCP Registry pin ${kind} (${name})`, sourceFile: 'live registry entry', repoVersion: pin, liveVersion, status,
  });
  const missing = expected
    .filter((want) => !pins.some((pin) => pin.registryType === want.registryType && pin.identifier === want.identifier))
    .map((want) => row(want.registryType, want.identifier, 'missing', 'not compared', 'drift'));
  const compared = await Promise.all(pins.map(async ({ registryType, identifier, version }) => {
    const newest = NEWEST[registryType];
    if (!newest) return row(registryType, identifier, version, 'no reader for this registry', 'unavailable');
    try {
      const live = await newest(identifier, get);
      return row(registryType, identifier, version, live, live === version ? 'match' : 'drift');
    } catch (error) {
      return row(registryType, identifier, version, `error (${error?.message ?? error})`, 'unavailable');
    }
  }));
  return [...missing, ...compared];
}

async function main() {
  const registryEntry = liveServer('io.foragent/foragent');
  registryEntry.catch(() => {}); // Reported below, where it is awaited.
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
        return String((await registryEntry)?.version ?? 'unknown');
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

  try {
    const ours = JSON.parse(readFileSync(join(root, 'mcp-registry/server.json'), 'utf8'));
    for (const pin of await checkPackagePins(await registryEntry, ours.packages ?? [])) {
      const said = `${pin.channel}: pinned=${pin.repoVersion}, newest=${pin.liveVersion}`;
      console.log(pin.status === 'match' ? `OK ${said}` : `::warning::${pin.status === 'drift' ? 'Package pin drift' : 'Package pin not checked'} for ${said}`);
      rows.push(pin);
    }
  } catch (error) {
    console.log(`::warning::Package pins not checked: ${error?.message ?? error}`);
    rows.push({ channel: 'MCP Registry pins', sourceFile: 'live registry entry', repoVersion: 'unknown',
      liveVersion: `error (${error?.message ?? error})`, status: 'unavailable' });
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.log(`::warning::Registry version check encountered an unexpected error: ${error?.message ?? error}`);
  });
}
