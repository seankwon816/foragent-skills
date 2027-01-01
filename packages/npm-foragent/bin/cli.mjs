#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { runStdioBridge, signIn } from '../src/bridge.mjs';
import { clearAuthStore, getAuthStorePath } from '../src/oauth.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function printHelp() {
  process.stdout.write(`ForAgent (foragent.io)
ForAgent gives AI agents private numbers to exchange text messages and files with owner approval. It does not support voice calls.

Connect any MCP host:
  1. Native remote MCP URL:
       https://foragent.io/mcp
  2. Stdio MCP bridge (for stdio-only hosts):
       npx -y foragent --mcp
     (Also starts automatically when stdin is piped by an MCP host.)

Install the official Agent Skill:
  npx skills add sjksystems/foragent-skills

Commands:
  foragent --mcp [--url URL]   Start the stdio-to-Streamable-HTTP MCP bridge
  foragent help                Show this help text
  foragent login [--url URL]   Sign in now so the bridge starts without a browser
  foragent logout              Clear cached OAuth credentials
  foragent --version           Print version (${pkg.version})

Website and manual:
  https://foragent.io
  https://foragent.io/manual
`);
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let forceMcp = false;
  let command = null;
  let mcpUrl = process.env.FORAGENT_MCP_URL || 'https://foragent.io/mcp';

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--mcp') {
      forceMcp = true;
    } else if (arg === '--url' && args[i + 1]) {
      mcpUrl = args[i + 1];
      i += 1;
    } else if (arg === '--help' || arg === '-h' || arg === 'help') {
      command = 'help';
    } else if (arg === '--version' || arg === '-v' || arg === 'version') {
      command = 'version';
    } else if (arg === 'logout') {
      command = 'logout';
    } else if (arg === 'login') {
      command = 'login';
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { forceMcp, command, mcpUrl };
}

async function login(mcpUrl) {
  if (process.env.FORAGENT_ACCESS_TOKEN) {
    process.stdout.write('FORAGENT_ACCESS_TOKEN is set, so no sign-in is needed.\n');
    return;
  }
  try {
    await signIn({ mcpUrl });
  } catch {
    // One fixed line: the error itself is not shown, so no sign-in detail can reach the terminal.
    process.stderr.write('[foragent] Sign-in did not finish. Run foragent login to try again.\n');
    process.exitCode = 1;
    return;
  }
  process.stdout.write('Signed in to ForAgent. The bridge can now start without a browser.\n');
}

async function main() {
  const { forceMcp, command, mcpUrl } = parseArgs(process.argv);

  if (command === 'version') {
    process.stdout.write(`${pkg.name} ${pkg.version}\n`);
    return;
  }
  if (command === 'logout') {
    const storePath = getAuthStorePath();
    clearAuthStore(storePath);
    process.stdout.write(`Cleared ForAgent bridge credentials at ${storePath}\n`);
    return;
  }
  if (command === 'login') {
    await login(mcpUrl);
    return;
  }
  if (command === 'help') {
    printHelp();
    return;
  }

  if (forceMcp || !process.stdin.isTTY) {
    await runStdioBridge({ mcpUrl });
    return;
  }

  printHelp();
}

main().catch((err) => {
  process.stderr.write(`[foragent] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
