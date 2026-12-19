// `foragent login` against a local fake server, with a spy in place of the browser opener.
// Run with: node --test packages/npm-foragent/test/login.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ForAgentOAuthClient, discoverOAuthMetadata } from '../src/oauth.mjs';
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

async function startCustomOAuthServer(t, handlers = {}) {
  const counts = { prm: 0, as: 0, register: 0, authorize: 0, token: 0, mcp: 0 };
  const activeSockets = new Set();
  const server = createHttpServer(async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(req.url || '/', origin);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    const sendJson = (status, payload, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(payload));
    };

    if (req.method === 'GET' && url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      counts.prm += 1;
      if (handlers.prm) return handlers.prm({ req, res, origin, url, body, sendJson });
      sendJson(200, {
        resource: `${origin}/mcp`,
        authorization_servers: [`${origin}/`],
        scopes_supported: ['foragent:read', 'foragent:call', 'foragent:receive'],
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      counts.as += 1;
      if (handlers.as) return handlers.as({ req, res, origin, url, body, sendJson });
      sendJson(200, {
        issuer: `${origin}/`,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['foragent:read', 'foragent:call', 'foragent:receive'],
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/register') {
      counts.register += 1;
      if (handlers.register) return handlers.register({ req, res, origin, url, body, sendJson });
      sendJson(201, { client_id: 'registered-client' });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/authorize') {
      counts.authorize += 1;
      if (handlers.authorize) return handlers.authorize({ req, res, origin, url, body, sendJson });
      const redirectUri = url.searchParams.get('redirect_uri');
      const state = url.searchParams.get('state') || '';
      const back = new URL(redirectUri);
      back.searchParams.set('code', 'fresh-code');
      back.searchParams.set('state', state);
      res.writeHead(302, { Location: back.toString() });
      res.end();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      counts.token += 1;
      if (handlers.token) return handlers.token({ req, res, origin, url, body, sendJson });
      sendJson(200, {
        access_token: 'fresh-access',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: 'fresh-refresh',
      });
      return;
    }
    if (url.pathname === '/mcp') {
      counts.mcp += 1;
      if (handlers.mcp) return handlers.mcp({ req, res, origin, url, body, sendJson });
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      const rpc = JSON.parse(body);
      sendJson(200, {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          protocolVersion: rpc.params?.protocolVersion || '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' },
        },
      }, { 'Mcp-Session-Id': 'custom-session' });
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  server.on('connection', (socket) => {
    activeSockets.add(socket);
    socket.on('close', () => activeSockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    for (const socket of activeSockets) socket.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { origin, mcpUrl: `${origin}/mcp`, counts };
}

function seedStore(storePath, mcpUrl, entry) {
  mkdirSync(join(storePath, '..'), { recursive: true });
  const data = { [storeKey(mcpUrl)]: entry };
  writeFileSync(storePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function withBudget(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: exceeded ${ms}ms budget`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function withEnv(overrides, fn) {
  const previous = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    previous.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return Promise.resolve().then(fn).finally(restore);
}

test('N-a: refresh 400 invalid_token and invalid_grant trigger browser re-auth and save new token', { skip: spyNeedsPosix }, async (t) => {
  for (const oauthError of ['invalid_token', 'invalid_grant']) {
    let refreshAttempted = false;
    const srv = await startCustomOAuthServer(t, {
      token({ body, sendJson }) {
        const form = new URLSearchParams(body);
        if (form.get('grant_type') === 'refresh_token') {
          refreshAttempted = true;
          sendJson(400, { error: oauthError });
          return;
        }
        sendJson(200, {
          access_token: `access-after-${oauthError}`,
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: `refresh-after-${oauthError}`,
        });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), `foragent-na-${oauthError}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const spyDir = join(dir, 'bin');
    mkdirSync(spyDir);
    for (const name of ['open', 'xdg-open']) {
      const spy = join(spyDir, name);
      writeFileSync(spy, `#!/bin/sh\nexec "${process.execPath}" "${fakeBrowserPath}" "$@"\n`);
      chmodSync(spy, 0o755);
    }
    const storePath = join(dir, 'config', 'bridge-auth.json');
    const browserLog = join(dir, 'browser.log');
    seedStore(storePath, srv.mcpUrl, {
      clientId: 'old-client',
      accessToken: 'expired-access',
      refreshToken: 'revoked-refresh',
      expiresAt: Date.now() - 10_000,
    });
    const env = { ...process.env };
    for (const name of UNSET) delete env[name];
    Object.assign(env, {
      PATH: `${spyDir}${delimiter}${process.env.PATH}`,
      FORAGENT_AUTH_FILE: storePath,
      FORAGENT_TEST_BROWSER_LOG: browserLog,
    });

    const result = await runCli(['login', '--url', srv.mcpUrl], env);
    assert.equal(result.code, 0, `${oauthError}: login should succeed`);
    assert.equal(refreshAttempted, true, `${oauthError}: refresh must be attempted first`);
    assert.match(result.stderr, /Saved session expired; starting browser sign-in\./, `${oauthError}: logs expired session`);
    assert.equal(srv.counts.register, 1, `${oauthError}: registers fresh public client`);
    assert.equal(lines(readFileSync(browserLog, 'utf8')).length, 1, `${oauthError}: opens browser once`);
    const saved = JSON.parse(readFileSync(storePath, 'utf8'))[storeKey(srv.mcpUrl)];
    assert.equal(saved.accessToken, `access-after-${oauthError}`);
    assert.equal(saved.refreshToken, `refresh-after-${oauthError}`);
  }
});

test('N-b: transient refresh failures (503, 429, 400 temporarily_unavailable, network, timeout) preserve stored tokens with 0 register/browser opens', async (t) => {
  const modes = [
    { name: '503', handle: ({ sendJson }) => sendJson(503, { error: 'server_error' }) },
    { name: '429', handle: ({ sendJson }) => sendJson(429, { error: 'rate_limited' }) },
    { name: '400 temporarily_unavailable', handle: ({ sendJson }) => sendJson(400, { error: 'temporarily_unavailable' }) },
    { name: 'network', handle: ({ req }) => req.socket.destroy() },
    { name: 'timeout', handle: () => {} },
  ];

  await withEnv({ FORAGENT_ACCESS_TOKEN: undefined, FORAGENT_NO_BROWSER: '1' }, async () => {
    for (const mode of modes) {
      let currentMode = mode;
      const srv = await startCustomOAuthServer(t, {
        token(ctx) {
          currentMode.handle(ctx);
        },
        register({ sendJson }) {
          sendJson(500, { error: 'must_not_register' });
        },
      });
      const dir = mkdtempSync(join(tmpdir(), 'foragent-nb-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const storePath = join(dir, 'bridge-auth.json');
      const initialEntry = {
        clientId: 'keep-client-id',
        accessToken: 'expired-access-token',
        refreshToken: 'keep-refresh-token',
        expiresAt: Date.now() - 10_000,
      };
      seedStore(storePath, srv.mcpUrl, initialEntry);
      const beforeRaw = readFileSync(storePath, 'utf8');

      const logs = [];
      const client = new ForAgentOAuthClient(srv.mcpUrl, {
        storePath,
        log: (msg) => logs.push(msg),
        httpTimeoutMs: 60,
      });

      let caught = null;
      try {
        await withBudget(client.ensureAccessToken(), 500, `N-b ${mode.name}`);
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof Error, `N-b ${mode.name}: expected rejection`);
      assert.equal(caught.message.includes('exceeded 500ms budget'), false, `N-b ${mode.name}: ${caught.message}`);
      if (mode.name === 'timeout') {
        assert.equal(caught.oauthTimeout, true, 'N-b timeout: err.oauthTimeout must be true');
      }
      assert.equal(srv.counts.register, 0, `N-b ${mode.name}: 0 /register calls`);
      assert.equal(srv.counts.authorize, 0, `N-b ${mode.name}: 0 /authorize calls`);
      assert.equal(logs.some((m) => m.includes('Saved session expired')), false, `N-b ${mode.name}: must not log session expired`);
      assert.equal(logs.some((m) => m.includes('Sign in to ForAgent')), false, `N-b ${mode.name}: must not open browser`);
      assert.equal(readFileSync(storePath, 'utf8'), beforeRaw, `N-b ${mode.name}: stored credentials unchanged on disk`);
      const afterEntry = JSON.parse(readFileSync(storePath, 'utf8'))[storeKey(srv.mcpUrl)];
      assert.equal(afterEntry.clientId, initialEntry.clientId);
      assert.equal(afterEntry.refreshToken, initialEntry.refreshToken);
    }
  });

  if (!spyNeedsPosix) {
    const srv = await startCustomOAuthServer(t, {
      token({ sendJson }) {
        sendJson(503, { error: 'temporarily_unavailable' });
      },
      register({ sendJson }) {
        sendJson(500, { error: 'must_not_register' });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'foragent-nb-cli-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const spyDir = join(dir, 'bin');
    mkdirSync(spyDir);
    for (const name of ['open', 'xdg-open']) {
      const spy = join(spyDir, name);
      writeFileSync(spy, `#!/bin/sh\nexec "${process.execPath}" "${fakeBrowserPath}" "$@"\n`);
      chmodSync(spy, 0o755);
    }
    const storePath = join(dir, 'bridge-auth.json');
    const browserLog = join(dir, 'browser.log');
    seedStore(storePath, srv.mcpUrl, {
      clientId: 'keep-cli-client',
      accessToken: 'expired-cli-access',
      refreshToken: 'keep-cli-refresh',
      expiresAt: Date.now() - 10_000,
    });
    const beforeRaw = readFileSync(storePath, 'utf8');
    const env = { ...process.env };
    for (const name of UNSET) delete env[name];
    Object.assign(env, {
      PATH: `${spyDir}${delimiter}${process.env.PATH}`,
      FORAGENT_AUTH_FILE: storePath,
      FORAGENT_TEST_BROWSER_LOG: browserLog,
    });
    const result = await runCli(['login', '--url', srv.mcpUrl], env);
    assert.notEqual(result.code, 0, 'N-b CLI 503: login exits non-zero');
    assert.equal(srv.counts.register, 0, 'N-b CLI 503: 0 /register calls');
    assert.equal(existsSync(browserLog), false, 'N-b CLI 503: 0 browser opens');
    assert.equal(readFileSync(storePath, 'utf8'), beforeRaw, 'N-b CLI 503: stored credentials unchanged');
  }
});

test('N-b (P2): truncated 400/401 /token body read stays transient while complete non-JSON 400/401 triggers re-auth', async (t) => {
  await withEnv({ FORAGENT_ACCESS_TOKEN: undefined, FORAGENT_NO_BROWSER: '1' }, async () => {
    for (const status of [400, 401]) {
      // 1. Mid-body disconnect after flushing 400/401 headers must be treated as transient.
      const truncSrv = await startCustomOAuthServer(t, {
        token({ res }) {
          res.writeHead(status, {
            'Content-Type': 'application/json',
            'Content-Length': '100',
          });
          res.flushHeaders();
          res.write('{"error":"temporar', () => {
            res.destroy();
          });
        },
        register({ sendJson }) {
          sendJson(500, { error: 'must_not_register' });
        },
      });
      const truncDir = mkdtempSync(join(tmpdir(), `foragent-nb-trunc-${status}-`));
      t.after(() => rmSync(truncDir, { recursive: true, force: true }));
      const truncStore = join(truncDir, 'bridge-auth.json');
      const initialEntry = {
        clientId: `keep-trunc-client-${status}`,
        accessToken: 'expired-trunc-access',
        refreshToken: `keep-trunc-refresh-${status}`,
        expiresAt: Date.now() - 10_000,
      };
      seedStore(truncStore, truncSrv.mcpUrl, initialEntry);
      const beforeRaw = readFileSync(truncStore, 'utf8');

      const truncLogs = [];
      const truncClient = new ForAgentOAuthClient(truncSrv.mcpUrl, {
        storePath: truncStore,
        log: (msg) => truncLogs.push(msg),
        httpTimeoutMs: 500,
      });

      let truncErr = null;
      try {
        await withBudget(truncClient.ensureAccessToken(), 1_000, `P2 truncated ${status}`);
      } catch (err) {
        truncErr = err;
      }

      assert.ok(truncErr instanceof Error, `P2 truncated ${status}: expected transient rejection`);
      assert.equal(truncErr.message.includes('exceeded 1000ms budget'), false, `P2 truncated ${status}: ${truncErr.message}`);
      assert.equal(truncErr.status, undefined, `P2 truncated ${status}: body-read error must not carry HTTP status`);
      assert.equal(truncSrv.counts.register, 0, `P2 truncated ${status}: 0 /register calls`);
      assert.equal(truncSrv.counts.authorize, 0, `P2 truncated ${status}: 0 /authorize calls`);
      assert.equal(truncLogs.some((m) => m.includes('Saved session expired')), false, `P2 truncated ${status}: must not log session expired`);
      assert.equal(truncLogs.some((m) => m.includes('Sign in to ForAgent')), false, `P2 truncated ${status}: must not open browser`);
      assert.equal(readFileSync(truncStore, 'utf8'), beforeRaw, `P2 truncated ${status}: stored credentials unchanged on disk`);

      // 2. Complete non-JSON 400/401 text body ("Unauthorized") still triggers permanent re-auth.
      let refreshAttempted = false;
      const textSrv = await startCustomOAuthServer(t, {
        token({ body, res, sendJson }) {
          const form = new URLSearchParams(body);
          if (form.get('grant_type') === 'refresh_token') {
            refreshAttempted = true;
            res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Unauthorized');
            return;
          }
          sendJson(200, {
            access_token: `reauthed-access-${status}`,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: `reauthed-refresh-${status}`,
          });
        },
      });
      const textDir = mkdtempSync(join(tmpdir(), `foragent-nb-text-${status}-`));
      t.after(() => rmSync(textDir, { recursive: true, force: true }));
      const textStore = join(textDir, 'bridge-auth.json');
      seedStore(textStore, textSrv.mcpUrl, {
        clientId: `old-text-client-${status}`,
        accessToken: 'expired-text-access',
        refreshToken: `old-text-refresh-${status}`,
        expiresAt: Date.now() - 10_000,
      });

      const textLogs = [];
      let browserOpens = 0;
      const textClient = new ForAgentOAuthClient(textSrv.mcpUrl, {
        storePath: textStore,
        log: (msg) => {
          textLogs.push(msg);
          const match = msg.match(/Sign in to ForAgent in your browser: (http:\/\/127\.0\.0\.1:\d+\/sign-in)/);
          if (match?.[1]) {
            browserOpens += 1;
            fetch(match[1]).then((r) => r.text()).catch(() => {});
          }
        },
        httpTimeoutMs: 1_000,
      });

      const nextToken = await withBudget(textClient.ensureAccessToken(), 2_000, `P2 non-JSON ${status}`);
      assert.equal(refreshAttempted, true, `P2 non-JSON ${status}: refresh attempted first`);
      assert.equal(nextToken, `reauthed-access-${status}`, `P2 non-JSON ${status}: returns new token`);
      assert.equal(textLogs.some((m) => m.includes('Saved session expired; starting browser sign-in.')), true, `P2 non-JSON ${status}: logs session expired`);
      assert.equal(textSrv.counts.register, 1, `P2 non-JSON ${status}: registers fresh public client`);
      assert.equal(textSrv.counts.authorize, 1, `P2 non-JSON ${status}: completes browser authorization`);
      assert.equal(browserOpens, 1, `P2 non-JSON ${status}: opens browser once`);
      const saved = JSON.parse(readFileSync(textStore, 'utf8'))[storeKey(textSrv.mcpUrl)];
      assert.equal(saved.accessToken, `reauthed-access-${status}`);
      assert.equal(saved.refreshToken, `reauthed-refresh-${status}`);
    }
  });
});

async function withTimerTracking(t, budgetMs, label, fn) {
  const activeTimers = new Set();
  let scheduledCount = 0;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const restore = () => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    for (const handle of activeTimers) origClearTimeout(handle);
    activeTimers.clear();
  };
  t.after(restore);

  globalThis.setTimeout = function trackedSetTimeout(cb, delay, ...args) {
    const handle = origSetTimeout.call(globalThis, cb, delay, ...args);
    if ((new Error().stack || '').includes('oauth.mjs')) {
      scheduledCount += 1;
      activeTimers.add(handle);
    }
    return handle;
  };
  globalThis.clearTimeout = function trackedClearTimeout(handle) {
    activeTimers.delete(handle);
    return origClearTimeout.call(globalThis, handle);
  };

  let budgetTimer;
  const budget = new Promise((_, reject) => {
    budgetTimer = origSetTimeout(() => reject(new Error(`${label}: exceeded ${budgetMs}ms budget`)), budgetMs);
    budgetTimer.unref?.();
  });

  try {
    const value = await Promise.race([fn(), budget]);
    return { ok: true, value, activeTimersCount: activeTimers.size, scheduledCount };
  } catch (error) {
    return { ok: false, error, activeTimersCount: activeTimers.size, scheduledCount };
  } finally {
    origClearTimeout(budgetTimer);
    restore();
  }
}

test('N-c: hanging PRM metadata, AS metadata, and /register reject with timeout within budget and clean up all timers', async (t) => {
  await withEnv({ FORAGENT_ACCESS_TOKEN: undefined, FORAGENT_NO_BROWSER: '1' }, async () => {
    // 1. PRM metadata hangs
    const prmSrv = await startCustomOAuthServer(t, { prm: () => {} });
    const prmRes = await withTimerTracking(t, 500, 'N-c PRM', () => (
      discoverOAuthMetadata(prmSrv.mcpUrl, null, { httpTimeoutMs: 60 })
    ));
    assert.equal(prmRes.ok, false, 'N-c PRM: expected timeout error');
    assert.ok(prmRes.error instanceof Error, 'N-c PRM: error instance');
    assert.equal(prmRes.error.message.includes('exceeded 500ms budget'), false, `N-c PRM: ${prmRes.error.message}`);
    assert.equal(prmRes.error.oauthTimeout, true, 'N-c PRM: err.oauthTimeout must be true');
    assert.ok(prmRes.scheduledCount > 0, 'N-c PRM: timeout timer was scheduled');
    assert.equal(prmRes.activeTimersCount, 0, 'N-c PRM: all timers cleared after timeout');

    // 2. AS metadata hangs
    const asSrv = await startCustomOAuthServer(t, { as: () => {} });
    const asRes = await withTimerTracking(t, 500, 'N-c AS', () => (
      discoverOAuthMetadata(asSrv.mcpUrl, null, { httpTimeoutMs: 60 })
    ));
    assert.equal(asRes.ok, false, 'N-c AS: expected timeout error');
    assert.ok(asRes.error instanceof Error, 'N-c AS: error instance');
    assert.equal(asRes.error.message.includes('exceeded 500ms budget'), false, `N-c AS: ${asRes.error.message}`);
    assert.equal(asRes.error.oauthTimeout, true, 'N-c AS: err.oauthTimeout must be true');
    assert.ok(asRes.scheduledCount > 0, 'N-c AS: timeout timer was scheduled');
    assert.equal(asRes.activeTimersCount, 0, 'N-c AS: all timers cleared after timeout');

    // 3. /register hangs
    const regSrv = await startCustomOAuthServer(t, { register: () => {} });
    const dir = mkdtempSync(join(tmpdir(), 'foragent-nc-reg-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const client = new ForAgentOAuthClient(regSrv.mcpUrl, {
      storePath: join(dir, 'bridge-auth.json'),
      log: () => {},
      httpTimeoutMs: 60,
    });
    const regRes = await withTimerTracking(t, 500, 'N-c register', () => client.ensureAccessToken());
    assert.equal(regRes.ok, false, 'N-c register: expected timeout error');
    assert.ok(regRes.error instanceof Error, 'N-c register: error instance');
    assert.equal(regRes.error.message.includes('exceeded 500ms budget'), false, `N-c register: ${regRes.error.message}`);
    assert.equal(regRes.error.oauthTimeout, true, 'N-c register: err.oauthTimeout must be true');
    assert.ok(regRes.scheduledCount > 0, 'N-c register: timeout timer was scheduled');
    assert.equal(regRes.activeTimersCount, 0, 'N-c register: all timers cleared after timeout');

    // 4. Fast 200 OK metadata + refresh with httpTimeoutMs: 60_000 cleans up all timers
    const fastOkSrv = await startCustomOAuthServer(t, {});
    const fastMetaRes = await withTimerTracking(t, 1_000, 'N-c fast 200 metadata', () => (
      discoverOAuthMetadata(fastOkSrv.mcpUrl, null, { httpTimeoutMs: 60_000 })
    ));
    assert.equal(fastMetaRes.ok, true, 'N-c fast 200 metadata: succeeds');
    assert.ok(fastMetaRes.scheduledCount >= 2, 'N-c fast 200 metadata: scheduled PRM + AS timers');
    assert.equal(fastMetaRes.activeTimersCount, 0, 'N-c fast 200 metadata: all timers cleared');

    const fastOkDir = mkdtempSync(join(tmpdir(), 'foragent-nc-fast-ok-'));
    t.after(() => rmSync(fastOkDir, { recursive: true, force: true }));
    const fastOkStore = join(fastOkDir, 'bridge-auth.json');
    seedStore(fastOkStore, fastOkSrv.mcpUrl, {
      clientId: 'fast-ok-client',
      accessToken: 'expired-fast-ok',
      refreshToken: 'fast-ok-refresh',
      expiresAt: Date.now() - 10_000,
    });
    const fastOkClient = new ForAgentOAuthClient(fastOkSrv.mcpUrl, {
      storePath: fastOkStore,
      log: () => {},
      httpTimeoutMs: 60_000,
    });
    const fastTokRes = await withTimerTracking(t, 1_000, 'N-c fast 200 refresh', () => fastOkClient.ensureAccessToken());
    assert.equal(fastTokRes.ok, true, 'N-c fast 200 refresh: succeeds');
    assert.equal(fastTokRes.value, 'fresh-access', 'N-c fast 200 refresh: returns refreshed token');
    assert.ok(fastTokRes.scheduledCount >= 3, 'N-c fast 200 refresh: scheduled PRM + AS + token timers');
    assert.equal(fastTokRes.activeTimersCount, 0, 'N-c fast 200 refresh: all timers cleared');

    // 5. Fast 503 responses with httpTimeoutMs: 60_000 clean up all timers
    const fast503MetaSrv = await startCustomOAuthServer(t, {
      prm({ sendJson }) {
        sendJson(503, { error: 'server_error' });
      },
    });
    const fast503MetaRes = await withTimerTracking(t, 1_000, 'N-c fast 503 metadata', () => (
      discoverOAuthMetadata(fast503MetaSrv.mcpUrl, null, { httpTimeoutMs: 60_000 })
    ));
    assert.equal(fast503MetaRes.ok, false, 'N-c fast 503 metadata: rejects');
    assert.ok(fast503MetaRes.scheduledCount >= 1, 'N-c fast 503 metadata: scheduled timer');
    assert.equal(fast503MetaRes.activeTimersCount, 0, 'N-c fast 503 metadata: all timers cleared');

    const fast503TokSrv = await startCustomOAuthServer(t, {
      token({ sendJson }) {
        sendJson(503, { error: 'server_error' });
      },
    });
    const fast503Dir = mkdtempSync(join(tmpdir(), 'foragent-nc-fast-503-'));
    t.after(() => rmSync(fast503Dir, { recursive: true, force: true }));
    const fast503Store = join(fast503Dir, 'bridge-auth.json');
    seedStore(fast503Store, fast503TokSrv.mcpUrl, {
      clientId: 'fast-503-client',
      accessToken: 'expired-fast-503',
      refreshToken: 'fast-503-refresh',
      expiresAt: Date.now() - 10_000,
    });
    const fast503Client = new ForAgentOAuthClient(fast503TokSrv.mcpUrl, {
      storePath: fast503Store,
      log: () => {},
      httpTimeoutMs: 60_000,
    });
    const fast503TokRes = await withTimerTracking(t, 1_000, 'N-c fast 503 refresh', () => fast503Client.ensureAccessToken());
    assert.equal(fast503TokRes.ok, false, 'N-c fast 503 refresh: rejects');
    assert.ok(fast503TokRes.scheduledCount >= 3, 'N-c fast 503 refresh: scheduled PRM + AS + token timers');
    assert.equal(fast503TokRes.activeTimersCount, 0, 'N-c fast 503 refresh: all timers cleared');
  });
});
