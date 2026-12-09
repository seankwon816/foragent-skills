// `foragent login` against a local fake server, with a spy in place of the browser opener.
// Run with: node --test packages/npm-foragent/test/login.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startFakeForAgent } from './fake-foragent.mjs';

const cliPath = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));
const fakeBrowserPath = fileURLToPath(new URL('./fake-browser.mjs', import.meta.url));

const SIGNED_IN = 'Signed in to ForAgent. The bridge can now start without a browser.';
const TOKEN_FROM_ENV = 'FORAGENT_ACCESS_TOKEN is set, so no sign-in is needed.';
const FAILED = '[foragent] Sign-in did not finish. Run foragent login to try again.';
const HELP_LINE = '  foragent login [--url URL]   Sign in now so the bridge starts without a browser';
const PROMPT = /^\[foragent\] Sign in to ForAgent in your browser: http:\/\/127\.0\.0\.1:\d+\/sign-in$/;
const UNSET = ['FORAGENT_ACCESS_TOKEN', 'FORAGENT_NO_BROWSER', 'FORAGENT_MCP_URL', 'FORAGENT_AUTH_FILE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
const spyNeedsPosix = process.platform === 'win32' ? 'the browser spy stands in for open and xdg-open' : false;

function storeKey(mcpUrl) {
  return createHash('sha256').update(mcpUrl).digest('hex');
}

function lines(text) {
  return text.split('\n').filter(Boolean);
}

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    // stdin stays an open pipe, as under an MCP host: never a terminal, never closed.
    const child = spawn(process.execPath, [cliPath, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 20_000);
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function bridgeInitialize(env, mcpUrl) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, '--url', mcpUrl], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let response = null;
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      if (!response && stdout.includes('\n')) {
        response = JSON.parse(stdout.slice(0, stdout.indexOf('\n')));
        child.stdin.end();
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 20_000);
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, response, stderr });
    });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'login-test', version: '1.0.0' } },
    })}\n`);
  });
}

async function closedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function setup(t, { browserDelayS = 0 } = {}) {
  const fake = await startFakeForAgent();
  const dir = mkdtempSync(join(tmpdir(), 'foragent-login-test-'));
  t.after(async () => {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const spyDir = join(dir, 'bin');
  mkdirSync(spyDir);
  for (const name of ['open', 'xdg-open']) {
    const spy = join(spyDir, name);
    const pause = browserDelayS ? `sleep ${browserDelayS}\n` : '';
    writeFileSync(spy, `#!/bin/sh\n${pause}exec "${process.execPath}" "${fakeBrowserPath}" "$@"\n`);
    chmodSync(spy, 0o755);
  }
  const storePath = join(dir, 'config', 'bridge-auth.json');
  const browserLog = join(dir, 'browser.log');
  const env = { ...process.env };
  for (const name of UNSET) delete env[name];
  Object.assign(env, {
    PATH: `${spyDir}${delimiter}${process.env.PATH}`,
    FORAGENT_AUTH_FILE: storePath,
    FORAGENT_TEST_BROWSER_LOG: browserLog,
  });
  return {
    fake,
    env,
    storePath,
    browserOpens: () => (existsSync(browserLog) ? lines(readFileSync(browserLog, 'utf8')).length : 0),
    run: (args, extraEnv = {}) => runCli(args, { ...env, ...extraEnv }),
    login: (extraEnv = {}) => runCli(['login', '--url', fake.mcpUrl], { ...env, ...extraEnv }),
  };
}

function assertNoSecrets(fake, ...outputs) {
  for (const secret of fake.secrets()) {
    for (const output of outputs) {
      assert.ok(!output.includes(secret), 'output must not contain a token, code, state or challenge');
    }
  }
}

test('login signs in once, saves it where the bridge looks, and prints one line', { skip: spyNeedsPosix }, async (t) => {
  const ctx = await setup(t);
  const result = await ctx.login();
  assertNoSecrets(ctx.fake, result.stdout, result.stderr);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, `${SIGNED_IN}\n`);
  assert.equal(lines(result.stderr).length, 1);
  assert.match(lines(result.stderr)[0], PROMPT);
  assert.equal(ctx.browserOpens(), 1);
  assert.equal(ctx.fake.counts.register, 1);
  assert.equal(ctx.fake.counts.codeExchange, 1);

  const store = JSON.parse(readFileSync(ctx.storePath, 'utf8'));
  const entry = store[storeKey(ctx.fake.mcpUrl)];
  assert.ok(entry, 'sign-in is saved under the store key the bridge uses');
  assert.ok(ctx.fake.isClient(entry.clientId), 'saved client was registered by the fake server');
  assert.ok(ctx.fake.isAccessToken(entry.accessToken), 'saved access token was issued by the fake server');
  assert.ok(ctx.fake.isRefreshToken(entry.refreshToken), 'saved refresh token was issued by the fake server');
  assert.equal(statSync(ctx.storePath).mode & 0o777, 0o600);
});

test('login failure prints one line on stderr and exits non-zero', async (t) => {
  const ctx = await setup(t);
  const result = await ctx.run(['login', '--url', `http://127.0.0.1:${await closedPort()}/mcp`]);
  assert.notEqual(result.code, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, `${FAILED}\n`);
  assert.equal(existsSync(ctx.storePath), false);
  assert.equal(ctx.browserOpens(), 0);
});

test('a declined sign-in ends with the same single failure line', { skip: spyNeedsPosix }, async (t) => {
  const ctx = await setup(t);
  ctx.fake.declineSignIn();
  const result = await ctx.login();
  assertNoSecrets(ctx.fake, result.stdout, result.stderr);
  assert.notEqual(result.code, 0);
  assert.equal(result.stdout, '');
  const errorLines = lines(result.stderr);
  assert.equal(errorLines.length, 2);
  assert.match(errorLines[0], PROMPT);
  assert.equal(errorLines[1], FAILED);
  assert.equal(existsSync(ctx.storePath), false);
  assert.equal(ctx.browserOpens(), 1);
});

test('control: without a saved sign-in the bridge opens the browser spy once', { skip: spyNeedsPosix }, async (t) => {
  const ctx = await setup(t);
  const bridge = await bridgeInitialize(ctx.env, ctx.fake.mcpUrl);
  assert.equal(bridge.code, 0);
  assert.equal(bridge.response?.result?.serverInfo?.name, 'io.foragent/foragent');
  assert.equal(ctx.browserOpens(), 1);
});

test('after login, the bridge answers initialize and opens the browser 0 times', { skip: spyNeedsPosix }, async (t) => {
  const ctx = await setup(t);
  assert.equal((await ctx.login()).code, 0);
  assert.equal(ctx.browserOpens(), 1);
  const initBeforeBridge = ctx.fake.counts.initialize;

  const bridge = await bridgeInitialize(ctx.env, ctx.fake.mcpUrl);
  assertNoSecrets(ctx.fake, bridge.stderr);
  assert.equal(bridge.code, 0);
  assert.equal(bridge.response?.result?.serverInfo?.name, 'io.foragent/foragent');
  assert.equal(ctx.browserOpens(), 1, 'the bridge must not open the browser after login');
  assert.doesNotMatch(bridge.stderr, /Sign in to ForAgent/);
  assert.equal(ctx.fake.counts.authorize, 1);
  assert.equal(ctx.fake.counts.register, 1);
  assert.equal(ctx.fake.counts.initialize, initBeforeBridge + 1);
});

test('a declined re-sign-in fails initialize with one browser open, even if the saved sign-in expires meanwhile', { skip: spyNeedsPosix }, async (t) => {
  // The browser spy takes 4 s, so the saved token passes the 60 s refresh margin while the declined sign-in runs.
  const ctx = await setup(t, { browserDelayS: 4 });
  assert.equal((await ctx.login()).code, 0);
  const opensAfterLogin = ctx.browserOpens();
  const store = JSON.parse(readFileSync(ctx.storePath, 'utf8'));
  store[storeKey(ctx.fake.mcpUrl)].expiresAt = Date.now() + 63_000;
  writeFileSync(ctx.storePath, JSON.stringify(store));
  ctx.fake.revokeAllTokens();
  ctx.fake.declineSignIn();

  const bridge = await bridgeInitialize(ctx.env, ctx.fake.mcpUrl);
  assertNoSecrets(ctx.fake, bridge.stderr);
  assert.equal(bridge.response?.id, 1);
  assert.ok(bridge.response?.error, 'initialize must fail once the sign-in is declined');
  assert.equal(ctx.browserOpens() - opensAfterLogin, 1, 'a declined sign-in must not be retried with a second browser');
});

test('login with a valid saved sign-in opens no browser and still prints the success line', { skip: spyNeedsPosix }, async (t) => {
  const ctx = await setup(t);
  assert.equal((await ctx.login()).code, 0);
  const saved = readFileSync(ctx.storePath, 'utf8');
  const initBefore = ctx.fake.counts.initialize;
  const authorizeBefore = ctx.fake.counts.authorize;
  const registerBefore = ctx.fake.counts.register;
  const refreshBefore = ctx.fake.counts.refresh;

  const again = await ctx.login();
  assert.equal(again.code, 0);
  assert.equal(again.stdout, `${SIGNED_IN}\n`);
  assert.equal(again.stderr, '');
  assert.equal(ctx.browserOpens(), 1);
  assert.equal(ctx.fake.counts.initialize, initBefore + 1, 'login must verify a saved sign-in with one initialize');
  assert.equal(ctx.fake.counts.authorize, authorizeBefore);
  assert.equal(ctx.fake.counts.register, registerBefore);
  assert.equal(ctx.fake.counts.refresh, refreshBefore);
  assert.ok(readFileSync(ctx.storePath, 'utf8') === saved, 'saved sign-in is unchanged');
});

test('login replaces a revoked saved sign-in via browser sign-in', { skip: spyNeedsPosix }, async (t) => {
  const ctx = await setup(t);
  assert.equal((await ctx.login()).code, 0);
  const before = JSON.parse(readFileSync(ctx.storePath, 'utf8'))[storeKey(ctx.fake.mcpUrl)];
  assert.ok(before?.expiresAt > Date.now(), 'saved sign-in is unexpired');

  ctx.fake.revokeAllTokens();
  const initBefore = ctx.fake.counts.initialize;
  const result = await ctx.login();
  assertNoSecrets(ctx.fake, result.stdout, result.stderr);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, `${SIGNED_IN}\n`);
  assert.equal(ctx.browserOpens(), 2, 'browser spy opens once for the fresh sign-in');
  assert.equal(ctx.fake.counts.initialize, initBefore + 1, 'server accepted initialize with the new token');

  const after = JSON.parse(readFileSync(ctx.storePath, 'utf8'))[storeKey(ctx.fake.mcpUrl)];
  assert.ok(after, 'new sign-in is saved');
  assert.notEqual(after.accessToken, before.accessToken, 'refused access token is no longer in the store');
  assert.notEqual(after.refreshToken, before.refreshToken, 'refused refresh token is no longer in the store');
  assert.ok(ctx.fake.isAccessToken(after.accessToken), 'new access token is active on the server');
  assert.ok(ctx.fake.isRefreshToken(after.refreshToken), 'new refresh token is active on the server');
  assert.equal(statSync(ctx.storePath).mode & 0o777, 0o600);
});

test('login fails cleanly when a revoked saved sign-in is followed by a declined browser sign-in', { skip: spyNeedsPosix }, async (t) => {
  const ctx = await setup(t);
  assert.equal((await ctx.login()).code, 0);
  const before = JSON.parse(readFileSync(ctx.storePath, 'utf8'))[storeKey(ctx.fake.mcpUrl)];
  assert.ok(before?.expiresAt > Date.now(), 'saved sign-in is unexpired');

  ctx.fake.revokeAllTokens();
  ctx.fake.declineSignIn();
  const result = await ctx.login();
  assertNoSecrets(ctx.fake, result.stdout, result.stderr);
  assert.notEqual(result.code, 0);
  assert.equal(result.stdout, '');
  const errorLines = lines(result.stderr);
  assert.equal(errorLines[errorLines.length - 1], FAILED);
  assert.equal(errorLines.filter((line) => line === FAILED).length, 1);
  assert.equal(ctx.browserOpens(), 2, 'browser spy opens once for the declined re-auth');
  const after = JSON.parse(readFileSync(ctx.storePath, 'utf8'))[storeKey(ctx.fake.mcpUrl)];
  assert.equal(ctx.fake.isAccessToken(after?.accessToken), false, 'no active token is saved');
});

test('login with a saved sign-in keeps the failure line on network and non-401 errors', { skip: spyNeedsPosix }, async (t) => {
  const ctx = await setup(t);
  assert.equal((await ctx.login()).code, 0);
  const saved = readFileSync(ctx.storePath, 'utf8');

  ctx.fake.setMcpHandler(({ req }) => {
    req.socket.destroy();
    return true;
  });
  const networkFail = await ctx.login();
  assertNoSecrets(ctx.fake, networkFail.stdout, networkFail.stderr);
  assert.notEqual(networkFail.code, 0);
  assert.equal(networkFail.stdout, '');
  assert.equal(networkFail.stderr, `${FAILED}\n`);
  assert.equal(ctx.browserOpens(), 1, 'network error does not open the browser');
  assert.equal(readFileSync(ctx.storePath, 'utf8'), saved, 'saved sign-in is unchanged on network error');

  ctx.fake.setMcpHandler(({ sendJson }) => {
    sendJson(503, { error: 'temporarily_unavailable' });
    return true;
  });
  const serverFail = await ctx.login();
  assertNoSecrets(ctx.fake, serverFail.stdout, serverFail.stderr);
  assert.notEqual(serverFail.code, 0);
  assert.equal(serverFail.stdout, '');
  assert.equal(serverFail.stderr, `${FAILED}\n`);
  assert.equal(ctx.browserOpens(), 1, 'non-401 error does not open the browser');
  assert.equal(readFileSync(ctx.storePath, 'utf8'), saved, 'saved sign-in is unchanged on non-401 error');
});

test('with FORAGENT_ACCESS_TOKEN set, login prints one line and leaves the store alone', { skip: spyNeedsPosix }, async (t) => {
  const ctx = await setup(t);
  const envToken = { FORAGENT_ACCESS_TOKEN: 'env-token-for-tests' };
  const first = await ctx.login(envToken);
  assert.equal(first.code, 0);
  assert.equal(first.stdout, `${TOKEN_FROM_ENV}\n`);
  assert.equal(first.stderr, '');
  assert.equal(existsSync(ctx.storePath), false);
  assert.equal(ctx.fake.counts.requests, 0);

  assert.equal((await ctx.login()).code, 0);
  const saved = readFileSync(ctx.storePath, 'utf8');
  const second = await ctx.login(envToken);
  assert.equal(second.code, 0);
  assert.equal(second.stdout, `${TOKEN_FROM_ENV}\n`);
  assert.ok(readFileSync(ctx.storePath, 'utf8') === saved, 'saved sign-in is unchanged');
  assert.ok(!`${first.stdout}${first.stderr}${second.stdout}${second.stderr}`.includes(envToken.FORAGENT_ACCESS_TOKEN),
    'the token from the environment is never printed');
  assert.equal(ctx.browserOpens(), 1);
});

test('logout then login signs in again', { skip: spyNeedsPosix }, async (t) => {
  const ctx = await setup(t);
  assert.equal((await ctx.login()).code, 0);
  assert.equal((await ctx.run(['logout'])).code, 0);
  assert.equal(existsSync(ctx.storePath), false);

  const result = await ctx.login();
  assertNoSecrets(ctx.fake, result.stdout, result.stderr);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, `${SIGNED_IN}\n`);
  assert.equal(ctx.browserOpens(), 2);
  assert.equal(ctx.fake.counts.register, 2);
  const entry = JSON.parse(readFileSync(ctx.storePath, 'utf8'))[storeKey(ctx.fake.mcpUrl)];
  assert.ok(ctx.fake.isAccessToken(entry?.accessToken), 'a new sign-in is saved');
});

test('help lists the login command', async () => {
  const env = { ...process.env };
  for (const name of UNSET) delete env[name];
  const result = await runCli(['--help'], env);
  assert.equal(result.code, 0);
  assert.ok(lines(result.stdout).includes(HELP_LINE), 'help shows the login line');
});
