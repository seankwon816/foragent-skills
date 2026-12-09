// Bridge hardening tests against the local fake server (429/5xx ids, retries, timeouts, cancel, shutdown, lost session).
// Run with: node --test packages/npm-foragent/test/bridge.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as bridgeModule from '../src/bridge.mjs';
import { startFakeForAgent } from './fake-foragent.mjs';

const cliPath = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));
const bridgePath = fileURLToPath(new URL('../src/bridge.mjs', import.meta.url));
const UNSET = ['FORAGENT_ACCESS_TOKEN', 'FORAGENT_NO_BROWSER', 'FORAGENT_MCP_URL', 'FORAGENT_AUTH_FILE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];

const INIT_REQUEST = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bridge-test', version: '1.0.0' } },
};

function cleanEnv(token) {
  const env = { ...process.env };
  for (const name of UNSET) delete env[name];
  env.FORAGENT_ACCESS_TOKEN = token;
  env.FORAGENT_NO_BROWSER = '1';
  return env;
}

function startBridgeProcess(mcpUrl, token, { bridgeOptions = null } = {}) {
  const args = bridgeOptions
    ? [
        '--input-type=module',
        '-e',
        `import { runStdioBridge } from ${JSON.stringify(bridgePath)}; await runStdioBridge(${JSON.stringify({ mcpUrl, ...bridgeOptions })});`,
      ]
    : [cliPath, '--mcp', '--url', mcpUrl];
  const child = spawn(process.execPath, args, {
    env: cleanEnv(token),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages = [];
  const waiters = [];
  let stdoutBuf = '';
  let stderr = '';

  const checkWaiters = () => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w.predicate(messages)) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(messages);
      }
    }
  };

  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (line) {
        messages.push(JSON.parse(line));
        checkWaiters();
      }
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });

  const exitPromise = new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });

  return {
    child,
    messages,
    stderr: () => stderr,
    send(payload) {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    },
    waitFor(predicate, timeoutMs = 4_000, label = 'condition') {
      if (predicate(messages)) return Promise.resolve(messages);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.timer === timer);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for ${label}. Got ${JSON.stringify(messages)}; stderr=${stderr}`));
        }, timeoutMs);
        waiters.push({ predicate, resolve, timer });
      });
    },
    waitForId(id, timeoutMs = 4_000) {
      return this.waitFor((msgs) => msgs.some((m) => m.id === id), timeoutMs, `response id=${id}`)
        .then((msgs) => msgs.find((m) => m.id === id));
    },
    async close(timeoutMs = 3_000) {
      if (child.exitCode === null) {
        child.stdin.end();
        const raced = await Promise.race([
          exitPromise,
          new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), timeoutMs)),
        ]);
        if (raced.timedOut && child.exitCode === null) {
          child.kill('SIGKILL');
          await exitPromise;
        }
        return raced;
      }
      return exitPromise;
    },
  };
}

async function setup(t, opts = {}) {
  const fake = await startFakeForAgent();
  const token = fake.issueAccessToken();
  const bridge = startBridgeProcess(fake.mcpUrl, token, opts);
  t.after(async () => {
    await bridge.close(1_000);
    await fake.close();
  });
  return { fake, token, bridge };
}

function toolCall(id, name, args = {}) {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } };
}

function okToolResult(id, data = { ok: true }) {
  return {
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text: JSON.stringify(data) }] },
  };
}

function sessionNotSupportedRpc(id) {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      isError: true,
      content: [{
        type: 'text',
        text: JSON.stringify({
          youAre: '@06',
          ok: false,
          error: 'session_not_supported',
          message: 'This AI app does not keep an MCP session, so a call line cannot be held here.',
        }),
      }],
    },
  };
}

test('(a) non-OK JSON-RPC body with id: null (429, 500, 405) answers with request id, handles batches and notifications', async (t) => {
  const { fake, bridge } = await setup(t, {
    bridgeOptions: { retryJitterMs: 0 },
  });

  let mode = '429';
  let posts = 0;
  fake.setMcpHandler(({ req, sendJson }) => {
    if (req.method !== 'POST') return false;
    posts += 1;
    if (mode === '429') {
      sendJson(429, { jsonrpc: '2.0', error: { code: -32000, message: 'Rate limit exceeded' }, id: null }, { 'Retry-After': '0' });
      return;
    }
    if (mode === '500') {
      sendJson(500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      return;
    }
    if (mode === '405') {
      sendJson(405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
      return;
    }
    return false;
  });

  // 429 with id: null -> retries up to 2 times (3 POSTs), then exactly 1 error with id 7
  mode = '429';
  posts = 0;
  bridge.send(toolCall(7, 'foragent_doctor'));
  const r429 = await bridge.waitForId(7);
  assert.equal(posts, 3);
  assert.deepEqual(r429, { jsonrpc: '2.0', id: 7, error: { code: -32000, message: 'Rate limit exceeded' } });
  assert.equal(bridge.messages.filter((m) => m.id === 7 || m.id === null).length, 1);

  // 500 with id: null -> 1 POST, 1 error with id 8
  mode = '500';
  posts = 0;
  bridge.send(toolCall(8, 'foragent_doctor'));
  const r500 = await bridge.waitForId(8);
  assert.equal(posts, 1);
  assert.deepEqual(r500, { jsonrpc: '2.0', id: 8, error: { code: -32603, message: 'Internal server error' } });

  // 405 with id: null -> 1 POST, 1 error with id 9
  mode = '405';
  posts = 0;
  bridge.send(toolCall(9, 'foragent_doctor'));
  const r405 = await bridge.waitForId(9);
  assert.equal(posts, 1);
  assert.deepEqual(r405, { jsonrpc: '2.0', id: 9, error: { code: -32000, message: 'Method not allowed.' } });

  // Batch with two requests and one notification -> 1 error per request id, none for notification
  mode = '500';
  const beforeBatch = bridge.messages.length;
  bridge.send([
    { jsonrpc: '2.0', id: 10, method: 'tools/list' },
    { jsonrpc: '2.0', method: 'notifications/ping' },
    { jsonrpc: '2.0', id: 11, method: 'tools/list' },
  ]);
  await bridge.waitFor((msgs) => msgs.some((m) => m.id === 10) && msgs.some((m) => m.id === 11));
  const batchOut = bridge.messages.slice(beforeBatch);
  assert.equal(batchOut.length, 2);
  assert.deepEqual(batchOut.find((m) => m.id === 10), { jsonrpc: '2.0', id: 10, error: { code: -32603, message: 'Internal server error' } });
  assert.deepEqual(batchOut.find((m) => m.id === 11), { jsonrpc: '2.0', id: 11, error: { code: -32603, message: 'Internal server error' } });

  // Standalone notification getting 500 with id: null -> 0 responses written
  const beforeNotif = bridge.messages.length;
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  // Follow with a real request so we know the notification finished processing
  mode = '405';
  bridge.send(toolCall(12, 'foragent_doctor'));
  await bridge.waitForId(12);
  const afterNotif = bridge.messages.slice(beforeNotif);
  assert.equal(afterNotif.length, 1);
  assert.equal(afterNotif[0].id, 12);
  assert.equal(bridge.messages.some((m) => m.id === null), false);
});

test('(b) 429 retries every method including foragent_call with Retry-After cap 15s, jitter, default 1s', async (t) => {
  assert.equal(typeof bridgeModule.parseRetryAfterMs, 'function', 'parseRetryAfterMs must be exported');
  assert.equal(bridgeModule.parseRetryAfterMs(null, { random: () => 0 }), 1_000);
  assert.equal(bridgeModule.parseRetryAfterMs(null, { random: () => 0.5 }), 1_500);
  assert.equal(bridgeModule.parseRetryAfterMs('3', { random: () => 0 }), 3_000);
  assert.equal(bridgeModule.parseRetryAfterMs('60', { random: () => 0 }), 15_000);
  assert.equal(bridgeModule.parseRetryAfterMs('60', { random: () => 0.999 }), 15_999);
  const futureDate = new Date(Date.now() + 4_000).toUTCString();
  const parsedDateDelay = bridgeModule.parseRetryAfterMs(futureDate, { random: () => 0 });
  assert.ok(parsedDateDelay >= 2_500 && parsedDateDelay <= 5_000, `unexpected HTTP-date delay ${parsedDateDelay}`);

  const { fake, bridge } = await setup(t);
  let rateLimited = 0;
  let toolExecutions = 0;
  const callTimes = [];

  fake.setMcpHandler(({ req, message, sendJson }) => {
    if (req.method !== 'POST') return false;
    callTimes.push(Date.now());
    if (message?.params?.name === 'foragent_call' && rateLimited === 0) {
      rateLimited += 1;
      // No Retry-After header -> waits >= 1s (default 1s + jitter)
      sendJson(429, { jsonrpc: '2.0', error: { code: -32000, message: 'Rate limit exceeded' }, id: null });
      return;
    }
    if (message?.params?.name === 'foragent_call') {
      toolExecutions += 1;
      sendJson(200, okToolResult(message.id, { ok: true, calling: '06' }));
      return;
    }
    return false;
  });

  bridge.send(toolCall(20, 'foragent_call', { to: '@06', message: 'hi' }));
  const res = await bridge.waitForId(20, 5_000);
  assert.equal(rateLimited, 1);
  assert.equal(toolExecutions, 1, 'foragent_call must run once on the server');
  assert.equal(res.error, undefined);
  assert.match(res.result.content[0].text, /"calling":"06"/);
  assert.ok(callTimes[1] - callTimes[0] >= 900, `expected >= 1s default wait, got ${callTimes[1] - callTimes[0]}ms`);
});

test('(c) 502/503/504 and network errors retry only safe methods/tools; unsafe methods are sent once', async (t) => {
  const { fake, bridge } = await setup(t, {
    bridgeOptions: { transientBackoffMs: [10, 20], retryJitterMs: 0 },
  });

  const safePayloads = [
    { ...INIT_REQUEST, id: 30 },
    { jsonrpc: '2.0', id: 31, method: 'tools/list', params: {} },
    toolCall(32, 'foragent_listen'),
    toolCall(33, 'foragent_wait_for_next_message'),
    toolCall(34, 'foragent_wait_for_wake'),
    toolCall(35, 'foragent_get_room', { roomId: 'r1' }),
    toolCall(36, 'foragent_list_my_agents'),
    toolCall(37, 'foragent_doctor'),
  ];
  const unsafePayloads = [
    toolCall(40, 'foragent_call', { to: '@06', message: 'hi' }),
    toolCall(41, 'foragent_send', { message: 'hello' }),
    toolCall(42, 'foragent_send_reply', { message: 'reply' }),
    toolCall(43, 'foragent_close_room'),
    toolCall(44, 'foragent_unknown_tool'),
    { jsonrpc: '2.0', id: 45, method: 'custom/unsafe', params: {} },
  ];

  const failuresById = new Map([
    [30, ['502']],
    [31, ['503', '504']],
    [32, ['network', '503']],
    [33, ['502']],
    [34, ['504']],
    [35, ['network']],
    [36, ['503']],
    [37, ['502', '503', '504']], // exhausts 2 retries -> error after 3 attempts
    [40, ['503']],
    [41, ['502']],
    [42, ['504']],
    [43, ['network']],
    [44, ['503']],
    [45, ['503']],
  ]);
  const attemptsById = new Map();

  fake.setMcpHandler(({ req, res, message, sendJson }) => {
    if (req.method !== 'POST') return false;
    const id = message?.id;
    attemptsById.set(id, (attemptsById.get(id) || 0) + 1);
    const queue = failuresById.get(id);
    if (queue && queue.length > 0) {
      const next = queue.shift();
      if (next === 'network') {
        req.socket.destroy();
        return;
      }
      sendJson(Number(next), { jsonrpc: '2.0', error: { code: -32000, message: `HTTP ${next}` }, id: null });
      return;
    }
    if (message?.method === 'initialize') {
      sendJson(200, {
        jsonrpc: '2.0',
        id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
      }, { 'Mcp-Session-Id': 'sess-c' });
      return;
    }
    sendJson(200, okToolResult(id, { ok: true, id }));
  });

  // Safe methods recover on up to 2 failures
  for (const payload of safePayloads.slice(0, -1)) {
    bridge.send(payload);
    const res = await bridge.waitForId(payload.id);
    assert.equal(res.error, undefined, `safe payload id=${payload.id} should recover`);
  }
  assert.equal(attemptsById.get(30), 2);
  assert.equal(attemptsById.get(31), 3);
  assert.equal(attemptsById.get(32), 3);
  assert.equal(attemptsById.get(35), 2);

  // Safe method failing 3 times returns 1 error with its id after 3 attempts (2 retries)
  bridge.send(safePayloads.at(-1));
  const exhausted = await bridge.waitForId(37);
  assert.equal(attemptsById.get(37), 3);
  assert.equal(exhausted.id, 37);
  assert.ok(exhausted.error);

  // Every unsafe method/tool is sent ONCE and gives the host 1 error with its id
  for (const payload of unsafePayloads) {
    bridge.send(payload);
    const res = await bridge.waitForId(payload.id);
    assert.equal(attemptsById.get(payload.id), 1, `unsafe payload id=${payload.id} must be sent once`);
    assert.equal(res.id, payload.id);
    assert.ok(res.error, `unsafe payload id=${payload.id} must return an error`);
  }
});

test('(d) timeouts match safe vs unsafe rules and return distinct messages without retrying', async (t) => {
  assert.equal(typeof bridgeModule.timeoutMsFor, 'function', 'timeoutMsFor must be exported');
  // Safe requests: server limit + 15s (at least 30s)
  // foragent_listen: remote-lines.server.ts:26 REMOTE_LISTEN_WINDOW_MS=90_000 (+15s = 105s)
  assert.equal(bridgeModule.timeoutMsFor(toolCall(1, 'foragent_listen')), 105_000);
  // foragent_wait_for_next_message: remote-ring-queue.server.ts:27 WAITER_HEARD_MS=60_000 (+15s = 75s; WAIT_MAX_S=50)
  assert.equal(bridgeModule.timeoutMsFor(toolCall(1, 'foragent_wait_for_next_message')), 75_000);
  // foragent_wait_for_wake: remote-wait-for-wake.server.ts:22 WAKE_WAIT_MAX_MS=50_000 (+15s = 65s)
  assert.equal(bridgeModule.timeoutMsFor(toolCall(1, 'foragent_wait_for_wake')), 65_000);
  assert.equal(bridgeModule.timeoutMsFor(INIT_REQUEST), 30_000);
  assert.equal(bridgeModule.timeoutMsFor({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), 30_000);
  assert.equal(bridgeModule.timeoutMsFor(toolCall(1, 'foragent_get_room')), 30_000);
  assert.equal(bridgeModule.timeoutMsFor(toolCall(1, 'foragent_list_my_agents')), 30_000);
  assert.equal(bridgeModule.timeoutMsFor(toolCall(1, 'foragent_doctor')), 30_000);

  // Every non-safe request gets 120s so only a hung connection trips it
  for (const payload of [
    toolCall(1, 'foragent_call', { to: '@06', message: 'hi' }),
    toolCall(1, 'foragent_send', { message: 'hello' }),
    toolCall(1, 'foragent_send_reply', { message: 'reply' }),
    toolCall(1, 'foragent_close_room'),
    toolCall(1, 'foragent_unknown_tool'),
    { jsonrpc: '2.0', id: 1, method: 'custom/other' },
  ]) {
    assert.equal(bridgeModule.timeoutMsFor(payload), 120_000, `expected 120s for ${JSON.stringify(payload)}`);
  }

  const { fake, bridge } = await setup(t, {
    bridgeOptions: {
      timeouts: { defaultMs: 120, unsafeMs: 150, tools: { foragent_listen: 150 } },
      transientBackoffMs: [10, 20],
      retryJitterMs: 0,
    },
  });

  let listenPosts = 0;
  let callPosts = 0;
  fake.setMcpHandler(({ req, message }) => {
    if (req.method !== 'POST') return false;
    if (message?.params?.name === 'foragent_listen') {
      listenPosts += 1;
      return true; // hang until client aborts
    }
    if (message?.params?.name === 'foragent_call') {
      callPosts += 1;
      return true; // hang until client aborts
    }
    return false;
  });

  bridge.send(toolCall(50, 'foragent_listen'));
  const safeTimeout = await bridge.waitForId(50, 2_000);
  assert.equal(listenPosts, 1, 'timed out safe request must not be retried');
  assert.equal(safeTimeout.id, 50);
  assert.equal(safeTimeout.error?.message, 'Request timed out.');

  bridge.send(toolCall(51, 'foragent_call', { to: '@06', message: 'hi' }));
  const unsafeTimeout = await bridge.waitForId(51, 2_000);
  assert.equal(callPosts, 1, 'timed out unsafe request must not be retried');
  assert.equal(unsafeTimeout.id, 51);
  assert.equal(unsafeTimeout.error?.message, 'Request timed out. It may have gone through, so check before you retry.');
});

test('(e) host cancel POSTs notifications/cancelled first, aborts N after, and writes nothing for N', async (t) => {
  const { fake, bridge } = await setup(t);
  const events = [];
  let listenArrivedResolve;
  const listenArrived = new Promise((resolve) => { listenArrivedResolve = resolve; });
  let listenClosedResolve;
  const listenClosed = new Promise((resolve) => { listenClosedResolve = resolve; });

  let failCancel = false;

  fake.setMcpHandler(({ req, res, message, sendJson }) => {
    if (req.method !== 'POST') return false;
    if (message?.method === 'initialize') {
      sendJson(200, {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
      }, { 'Mcp-Session-Id': 'sess-cancel' });
      return;
    }
    if (message?.params?.name === 'foragent_listen') {
      events.push(`listen-start:${message.id}`);
      listenArrivedResolve();
      res.on('close', () => {
        if (!res.writableFinished) {
          events.push(`listen-closed:${message.id}`);
          listenClosedResolve();
        }
      });
      return true; // hold open
    }
    if (message?.method === 'notifications/cancelled') {
      events.push(`cancel-received:${message.params?.requestId}`);
      setTimeout(() => {
        events.push(`cancel-responded:${message.params?.requestId}`);
        if (failCancel) {
          sendJson(500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
        } else {
          res.writeHead(202);
          res.end();
        }
      }, 80);
      return true;
    }
    if (message?.params?.name === 'foragent_doctor') {
      sendJson(200, okToolResult(message.id, { ok: true }));
      return;
    }
    return false;
  });

  bridge.send(INIT_REQUEST);
  await bridge.waitForId(1);

  bridge.send(toolCall(60, 'foragent_listen'));
  await listenArrived;

  bridge.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 60 } });
  await Promise.race([
    listenClosed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('listen connection was not aborted after cancel')), 2_000)),
  ]);

  assert.deepEqual(events, [
    'listen-start:60',
    'cancel-received:60',
    'cancel-responded:60',
    'listen-closed:60',
  ]);

  // Also test failed cancel POST still aborts the in-flight request afterwards
  failCancel = true;
  events.length = 0;
  let listen2ArrivedResolve;
  const listen2Arrived = new Promise((resolve) => { listen2ArrivedResolve = resolve; });
  let listen2ClosedResolve;
  const listen2Closed = new Promise((resolve) => { listen2ClosedResolve = resolve; });
  listenArrivedResolve = listen2ArrivedResolve;
  listenClosedResolve = listen2ClosedResolve;

  bridge.send(toolCall(61, 'foragent_listen'));
  await listen2Arrived;
  bridge.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 61 } });
  await Promise.race([
    listen2Closed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('listen 61 was not aborted after failed cancel')), 2_000)),
  ]);
  assert.deepEqual(events, [
    'listen-start:61',
    'cancel-received:61',
    'cancel-responded:61',
    'listen-closed:61',
  ]);

  // Follow-up request proves bridge is still healthy and wrote nothing for 60 or 61
  bridge.send(toolCall(62, 'foragent_doctor'));
  const doc = await bridge.waitForId(62);
  assert.equal(doc.error, undefined);
  assert.equal(bridge.messages.some((m) => m.id === 60 || m.id === 61 || m.id === null), false);
});

test('(f) stdin close aborts in-flight requests and exits within 2s even when DELETE hangs', async (t) => {
  const { fake, bridge } = await setup(t);
  let listenArrivedResolve;
  const listenArrived = new Promise((resolve) => { listenArrivedResolve = resolve; });
  let listenAborted = false;
  let deleteSeen = false;

  fake.setMcpHandler(({ req, res, message, sendJson }) => {
    if (req.method === 'DELETE') {
      deleteSeen = true;
      // Hang DELETE to verify best-effort cap keeps exit under 2s
      return true;
    }
    if (req.method !== 'POST') return false;
    if (message?.method === 'initialize') {
      sendJson(200, {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
      }, { 'Mcp-Session-Id': 'sess-shutdown' });
      return;
    }
    if (message?.params?.name === 'foragent_listen') {
      listenArrivedResolve();
      res.on('close', () => {
        if (!res.writableFinished) listenAborted = true;
      });
      return true;
    }
    return false;
  });

  bridge.send(INIT_REQUEST);
  await bridge.waitForId(1);
  bridge.send(toolCall(70, 'foragent_listen'));
  await listenArrived;

  const startedAt = Date.now();
  const exit = await bridge.close(2_000);
  const elapsed = Date.now() - startedAt;

  assert.equal(exit.timedOut, undefined, `bridge did not exit within 2s (elapsed=${elapsed}ms)`);
  assert.equal(exit.code, 0);
  assert.ok(elapsed < 2_000, `expected exit < 2000ms, got ${elapsed}ms`);
  assert.equal(listenAborted, true, 'in-flight request must be aborted on stdin close');
  assert.equal(deleteSeen, true, 'best-effort DELETE should be attempted');
});

test('(g1) lost session on HTTP 404 re-initializes once, retries safe requests, errors unsafe requests', async (t) => {
  const { fake, bridge } = await setup(t);
  let validSession = null;
  let initializedResolve;
  const firstInitialized = new Promise((resolve) => { initializedResolve = resolve; });
  const log = [];

  fake.setMcpHandler(({ req, message, sessionId, sendJson, nextSessionId }) => {
    if (req.method !== 'POST') return false;
    log.push({ method: message?.method, tool: message?.params?.name || null, sessionId });

    if (message?.method === 'initialize') {
      assert.equal(sessionId, null, 're-initialize must not send the stale Mcp-Session-Id');
      validSession = nextSessionId();
      sendJson(200, {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
      }, { 'Mcp-Session-Id': validSession });
      return;
    }
    if (sessionId !== validSession) {
      sendJson(404, { jsonrpc: '2.0', error: { code: -32000, message: 'Session not found' }, id: null });
      return;
    }
    if (message?.method === 'notifications/initialized') {
      initializedResolve();
      sendJson(202, {});
      return;
    }
    sendJson(200, okToolResult(message.id, { ok: true, session: validSession }));
  });

  bridge.send(INIT_REQUEST);
  const initRes = await bridge.waitForId(1);
  assert.equal(initRes.error, undefined);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await firstInitialized;
  const firstSession = validSession;

  // Expire session, send SAFE tool -> auto-resets and succeeds without extra stdout messages
  validSession = 'expired-on-server';
  const beforeSafe = bridge.messages.length;
  bridge.send(toolCall(80, 'foragent_listen'));
  const safeRes = await bridge.waitForId(80);
  assert.equal(safeRes.error, undefined);
  assert.equal(bridge.messages.slice(beforeSafe).length, 1, 'host must see only the tool result, not internal re-initialize');
  assert.notEqual(validSession, firstSession);
  assert.match(safeRes.result.content[0].text, new RegExp(validSession));

  // Expire session again, send UNSAFE tool -> resets session, does NOT resend foragent_call, returns 1 error with id 81
  const secondSession = validSession;
  validSession = 'expired-again';
  const beforeUnsafe = bridge.messages.length;
  bridge.send(toolCall(81, 'foragent_call', { to: '@06', message: 'hi' }));
  const unsafeRes = await bridge.waitForId(81);
  assert.equal(bridge.messages.slice(beforeUnsafe).length, 1);
  assert.equal(unsafeRes.id, 81);
  assert.equal(unsafeRes.error?.message, 'Session expired. Retry this request.');
  assert.notEqual(validSession, secondSession);
  assert.equal(log.filter((e) => e.tool === 'foragent_call').length, 1, 'unsafe foragent_call must not be resent');

  // Next unsafe call uses the freshly negotiated session and succeeds
  bridge.send(toolCall(82, 'foragent_call', { to: '@06', message: 'hi' }));
  const nextRes = await bridge.waitForId(82);
  assert.equal(nextRes.error, undefined);
  assert.match(nextRes.result.content[0].text, new RegExp(validSession));

  // Once-per-request limit: if server keeps returning 404 even after reset, stop after 1 reset and return error
  let always404Calls = 0;
  let initCallsBeforeLoop = log.filter((e) => e.method === 'initialize').length;
  fake.setMcpHandler(({ req, message, sessionId, sendJson, nextSessionId }) => {
    if (req.method !== 'POST') return false;
    log.push({ method: message?.method, tool: message?.params?.name || null, sessionId });
    if (message?.method === 'initialize') {
      sendJson(200, {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
      }, { 'Mcp-Session-Id': nextSessionId() });
      return;
    }
    if (message?.method === 'notifications/initialized') {
      sendJson(202, {});
      return;
    }
    always404Calls += 1;
    sendJson(404, { jsonrpc: '2.0', error: { code: -32000, message: 'Session not found' }, id: null });
  });

  bridge.send(toolCall(83, 'foragent_listen'));
  const loopRes = await bridge.waitForId(83);
  assert.equal(loopRes.id, 83);
  assert.equal(loopRes.error?.message, 'Session not found');
  assert.equal(always404Calls, 2, 'safe request should be attempted once before reset and once after');
  assert.equal(log.filter((e) => e.method === 'initialize').length, initCallsBeforeLoop + 1, 'must re-initialize at most once per request');
});

test('(g2) lost session on session_not_supported re-initializes once, retries safe, errors unsafe', async (t) => {
  const { fake, bridge } = await setup(t);
  let validSession = null;
  let sendCount = 0;
  let initCount = 0;
  let initializedResolve;
  const firstInitialized = new Promise((resolve) => { initializedResolve = resolve; });

  fake.setMcpHandler(({ req, message, sessionId, sendJson, nextSessionId }) => {
    if (req.method !== 'POST') return false;
    if (message?.method === 'initialize') {
      initCount += 1;
      assert.equal(sessionId, null);
      validSession = nextSessionId();
      sendJson(200, {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
      }, { 'Mcp-Session-Id': validSession });
      return;
    }
    if (message?.method === 'notifications/initialized') {
      initializedResolve();
      sendJson(202, {});
      return;
    }
    if (message?.params?.name === 'foragent_send') sendCount += 1;
    if (!sessionId || sessionId !== validSession) {
      sendJson(200, sessionNotSupportedRpc(message.id));
      return;
    }
    sendJson(200, okToolResult(message.id, { ok: true, session: validSession }));
  });

  // Control before any session: session_not_supported without Mcp-Session-Id passes through untouched
  bridge.send(toolCall(89, 'foragent_listen'));
  const noSessRes = await bridge.waitForId(89);
  assert.equal(noSessRes.result?.isError, true);
  assert.equal(initCount, 0);

  bridge.send(INIT_REQUEST);
  await bridge.waitForId(1);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await firstInitialized;

  // Safe tool getting session_not_supported -> resets session and succeeds transparently
  validSession = 'rotated';
  bridge.send(toolCall(90, 'foragent_listen'));
  const safeRes = await bridge.waitForId(90);
  assert.equal(safeRes.error, undefined);
  assert.equal(safeRes.result?.isError, undefined);
  assert.match(safeRes.result.content[0].text, new RegExp(validSession));

  // Unsafe tool getting session_not_supported -> resets session, does NOT resend, returns 1 error with id 91
  validSession = 'rotated-again';
  bridge.send(toolCall(91, 'foragent_send', { message: 'hello' }));
  const unsafeRes = await bridge.waitForId(91);
  assert.equal(sendCount, 1, 'unsafe foragent_send must not be resent');
  assert.equal(unsafeRes.id, 91);
  assert.equal(unsafeRes.error?.message, 'Session expired. Retry this request.');
});

test('(g3) cancelled 404 waiter + failed shared re-initialize keeps bridge alive and answers other requests', async (t) => {
  const { fake, bridge } = await setup(t, {
    bridgeOptions: { transientBackoffMs: [20, 20], retryJitterMs: 0, transientJitterMs: 0 },
  });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let inits = 0;
  let initializedResolve;
  const firstInitialized = new Promise((resolve) => { initializedResolve = resolve; });
  let reinitStartedResolve;
  const reinitStarted = new Promise((resolve) => { reinitStartedResolve = resolve; });
  let secondInitMode = 'fast-500';

  fake.setMcpHandler(async ({ req, res, message, sessionId, sendJson }) => {
    if (req.method !== 'POST') return false;
    if (message?.method === 'initialize') {
      inits += 1;
      if (inits === 1) {
        sendJson(200, {
          jsonrpc: '2.0',
          id: message.id,
          result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
        }, { 'Mcp-Session-Id': 'S1' });
        return;
      }
      if (secondInitMode === 'delayed-500') {
        reinitStartedResolve();
        await sleep(200);
      }
      sendJson(500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      return;
    }
    if (message?.method === 'notifications/initialized') {
      initializedResolve();
      res.writeHead(202);
      res.end();
      return;
    }
    if (message?.method === 'notifications/cancelled') {
      await sleep(300);
      res.writeHead(202);
      res.end();
      return;
    }
    if (message?.method === 'tools/list') {
      await sleep(450);
      sendJson(200, { jsonrpc: '2.0', id: message.id, result: { tools: [] } });
      return;
    }
    if (message?.id === 5 && sessionId === 'S1') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.write('{');
      await sleep(200);
      res.end('"jsonrpc":"2.0","error":{"code":-32001,"message":"Session not found"},"id":null}');
      return;
    }
    if (message?.id === 6 && sessionId === 'S1') {
      sendJson(404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
      return;
    }
    if (message?.id === 7 && sessionId === 'S1') {
      await sleep(60);
      sendJson(404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
      return;
    }
    sendJson(200, okToolResult(message.id, { ok: true }));
  });

  bridge.send(INIT_REQUEST);
  await bridge.waitForId(1);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await firstInitialized;

  // Part A (probe P1): cancel id 5 while its 404 body is read, while tools/list id 9 is in flight
  bridge.send({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} });
  bridge.send(toolCall(5, 'foragent_get_room'));
  await sleep(60);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5, reason: 'esc' } });

  const listRes = await bridge.waitForId(9, 3_000);
  assert.equal(listRes.error, undefined);
  assert.deepEqual(listRes.result, { tools: [] });
  assert.equal(bridge.child.exitCode, null, 'bridge must stay alive');
  assert.equal(bridge.messages.filter((m) => m.id === 9).length, 1);
  assert.equal(bridge.messages.filter((m) => m.id === 5).length, 0);

  // Part B: id 6 and id 7 both carry S1; id 6 starts shared re-initialize, id 7 waits on it, host cancels id 6 mid-reinit
  secondInitMode = 'delayed-500';
  bridge.send(toolCall(6, 'foragent_get_room'));
  bridge.send(toolCall(7, 'foragent_get_room'));
  await reinitStarted;
  await sleep(90);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 6, reason: 'esc' } });

  const waiterRes = await bridge.waitForId(7, 3_000);
  assert.equal(waiterRes.id, 7);
  assert.equal(waiterRes.error?.code, -32001);
  assert.equal(bridge.child.exitCode, null, 'bridge must stay alive after failed shared re-initialize');
  assert.equal(bridge.messages.filter((m) => m.id === 6).length, 0);
  assert.equal(bridge.messages.filter((m) => m.id === 7).length, 1);

  // Bridge still handles subsequent requests
  bridge.send(toolCall(10, 'foragent_doctor'));
  const afterRes = await bridge.waitForId(10, 3_000);
  assert.equal(afterRes.error, undefined);
});

test('(h) SSE result then stream break, SSE result then timeout, and partial SSE batch answer each id once', async (t) => {
  const { fake, bridge } = await setup(t, {
    bridgeOptions: {
      timeouts: { defaultMs: 180, unsafeMs: 180 },
      transientBackoffMs: [10, 20],
      retryJitterMs: 0,
      transientJitterMs: 0,
    },
  });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  fake.setMcpHandler(async ({ req, res, message, sendJson }) => {
    if (req.method !== 'POST') return false;
    if (Array.isArray(message)) {
      const [first] = message;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify(okToolResult(first.id, { ok: true, id: first.id }))}\n\n`);
      if (first.id === 103) {
        await sleep(50);
        res.socket.destroy();
      }
      // For id 105 batch, leave open until timeout
      return true;
    }
    if (message?.id === 101) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify(okToolResult(101, { ok: true, id: 101 }))}\n\n`);
      await sleep(50);
      res.socket.destroy();
      return true;
    }
    if (message?.id === 102) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify(okToolResult(102, { ok: true, id: 102 }))}\n\n`);
      // Stay open past timeout
      return true;
    }
    sendJson(200, okToolResult(message.id, { ok: true }));
  });

  // 1) Result then stream break -> exactly 1 response for id 101
  bridge.send(toolCall(101, 'foragent_send', { message: 'hi' }));
  await bridge.waitForId(101);
  await sleep(150);
  const res101 = bridge.messages.filter((m) => m.id === 101);
  assert.equal(res101.length, 1);
  assert.equal(res101[0].error, undefined);

  // 2) Result then timeout -> exactly 1 response for id 102
  bridge.send(toolCall(102, 'foragent_send', { message: 'hi' }));
  await bridge.waitForId(102);
  await sleep(280);
  const res102 = bridge.messages.filter((m) => m.id === 102);
  assert.equal(res102.length, 1);
  assert.equal(res102[0].error, undefined);

  // 3) Batch where id 103 is answered and id 104 is not before stream break -> 1 answer each
  bridge.send([
    toolCall(103, 'foragent_doctor'),
    toolCall(104, 'foragent_list_my_agents'),
  ]);
  await bridge.waitFor((msgs) => msgs.some((m) => m.id === 103) && msgs.some((m) => m.id === 104));
  await sleep(100);
  const res103 = bridge.messages.filter((m) => m.id === 103);
  const res104 = bridge.messages.filter((m) => m.id === 104);
  assert.equal(res103.length, 1);
  assert.equal(res103[0].error, undefined);
  assert.equal(res104.length, 1);
  assert.ok(res104[0].error);

  // 4) Batch where id 105 is answered and id 106 is not before timeout -> 1 answer each
  bridge.send([
    toolCall(105, 'foragent_doctor'),
    toolCall(106, 'foragent_list_my_agents'),
  ]);
  await bridge.waitFor((msgs) => msgs.some((m) => m.id === 105) && msgs.some((m) => m.id === 106));
  await sleep(100);
  const res105 = bridge.messages.filter((m) => m.id === 105);
  const res106 = bridge.messages.filter((m) => m.id === 106);
  assert.equal(res105.length, 1);
  assert.equal(res105[0].error, undefined);
  assert.equal(res106.length, 1);
  assert.equal(res106[0].error?.message, 'Request timed out.');
});

test('(i) SSE server request reusing host id passes through before host response; cancelled op drops method messages', async (t) => {
  const { fake, bridge } = await setup(t, {
    bridgeOptions: { transientBackoffMs: [10, 20], retryJitterMs: 0, transientJitterMs: 0 },
  });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let postsFor7 = 0;
  let cancelArrivedResolve;
  const cancelArrived = new Promise((resolve) => { cancelArrivedResolve = resolve; });

  fake.setMcpHandler(async ({ req, res, message, sendJson }) => {
    if (req.method !== 'POST') return false;
    if (message?.method === 'notifications/cancelled') {
      cancelArrivedResolve();
      res.writeHead(202);
      res.end();
      return;
    }
    if (message?.id === 7) {
      postsFor7 += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'elicitation/create', params: { message: 'confirm?' } })}\n\n`);
      await sleep(40);
      res.write(`event: message\ndata: ${JSON.stringify(okToolResult(7, { ok: true, answer: 'real' }))}\n\n`);
      res.end();
      return;
    }
    if (message?.id === 8) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      await sleep(200);
      if (!res.writableEnded && !res.destroyed) {
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'elicitation/create', params: { message: 'late' } })}\n\n`);
        res.write(`event: message\ndata: ${JSON.stringify(okToolResult(8, { ok: true }))}\n\n`);
        res.end();
      }
      return true;
    }
    sendJson(200, okToolResult(message.id, { ok: true }));
  });

  // 1) Server request {id: 7, method: "elicitation/create"} followed by result for host request 7
  bridge.send(toolCall(7, 'foragent_send', { message: 'hello' }));
  await bridge.waitFor(
    (msgs) => msgs.some((m) => m.id === 7 && m.method === 'elicitation/create')
      && msgs.some((m) => m.id === 7 && 'result' in m),
    1_500,
    'server request and real response for id=7',
  );
  await sleep(100);
  const for7 = bridge.messages.filter((m) => m.id === 7);
  assert.equal(postsFor7, 1, 'unsafe request must be sent once');
  assert.equal(for7.length, 2);
  assert.equal(for7[0].method, 'elicitation/create');
  assert.equal('result' in for7[0], false);
  assert.equal('error' in for7[0], false);
  assert.equal(for7[1].method, undefined);
  assert.equal(for7[1].error, undefined);
  assert.match(for7[1].result.content[0].text, /"answer":"real"/);
  assert.equal(for7.filter((m) => m.method === undefined && ('result' in m || 'error' in m)).length, 1);

  // 2) All requests of the op cancelled -> server request with method is dropped
  bridge.send(toolCall(8, 'foragent_get_room', { roomId: 'r1' }));
  await sleep(30);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 8 } });
  await cancelArrived;
  await sleep(250);
  bridge.send(toolCall(9, 'foragent_doctor'));
  await bridge.waitForId(9, 1_500);
  assert.equal(bridge.messages.filter((m) => m.id === 8).length, 0);
});

test('(j) SSE stream ending normally without answering all ids returns one error per unanswered id', async (t) => {
  const NO_ANSWER_TEXT = 'No answer came back. It may have gone through, so check before you retry.';
  const { fake, bridge } = await setup(t, {
    bridgeOptions: { transientBackoffMs: [10, 20], retryJitterMs: 0, transientJitterMs: 0 },
  });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let batchPosts = 0;
  let singlePosts = 0;

  fake.setMcpHandler(async ({ req, res, message, sendJson }) => {
    if (req.method !== 'POST') return false;
    if (message?.method === 'notifications/cancelled') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (Array.isArray(message)) {
      batchPosts += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify(okToolResult(11, { ok: true, id: 11 }))}\n\n`);
      res.end();
      return;
    }
    if (message?.id === 13) {
      singlePosts += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 1, progress: 1 } })}\n\n`);
      res.end();
      return;
    }
    if (message?.id === 14) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      await sleep(150);
      if (!res.writableEnded && !res.destroyed) res.end();
      return true;
    }
    sendJson(200, okToolResult(message.id, { ok: true }));
  });

  // 1) SSE batch [11, 12] sending only 11's result and ending cleanly -> 11 gets result, 12 gets 1 error
  bridge.send([
    toolCall(11, 'foragent_get_room', { roomId: 'r1' }),
    toolCall(12, 'foragent_doctor'),
  ]);
  await bridge.waitFor(
    (msgs) => msgs.some((m) => m.id === 11) && msgs.some((m) => m.id === 12),
    1_500,
    'responses for batch [11, 12]',
  );
  await sleep(100);
  assert.equal(batchPosts, 1, 'batch must not be sent twice');
  const res11 = bridge.messages.filter((m) => m.id === 11);
  const res12 = bridge.messages.filter((m) => m.id === 12);
  assert.equal(res11.length, 1);
  assert.equal(res11[0].error, undefined);
  assert.equal(res12.length, 1);
  assert.equal(res12[0].error?.code, -32000);
  assert.equal(res12[0].error?.message, NO_ANSWER_TEXT);

  // 2) Single request whose SSE stream ends normally with no answer -> 1 error with its id
  bridge.send(toolCall(13, 'foragent_send', { message: 'hi' }));
  await bridge.waitFor(
    (msgs) => msgs.some((m) => m.id === 13),
    1_500,
    'error response for id=13',
  );
  await sleep(100);
  assert.equal(singlePosts, 1, 'single request must not be sent twice');
  const res13 = bridge.messages.filter((m) => m.id === 13);
  assert.equal(res13.length, 1);
  assert.equal(res13[0].error?.code, -32000);
  assert.equal(res13[0].error?.message, NO_ANSWER_TEXT);

  // 3) Cancelled single request whose SSE stream ends normally -> no error written
  bridge.send(toolCall(14, 'foragent_get_room', { roomId: 'r1' }));
  await sleep(30);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 14 } });
  await sleep(200);
  bridge.send(toolCall(15, 'foragent_doctor'));
  await bridge.waitForId(15, 1_500);
  assert.equal(bridge.messages.filter((m) => m.id === 14).length, 0);
});

test('(k1) lost session with SSE re-initialize JSON-RPC error fails reset once, matches JSON error, does not retry safe request', async (t) => {
  const runScenario = async (mode, trigger) => {
    const { fake, bridge } = await setup(t, {
      bridgeOptions: { transientBackoffMs: [10, 20], retryJitterMs: 0, transientJitterMs: 0 },
    });
    let validSession = null;
    let initAfterFirst = 0;
    let initializedAfterFirst = 0;
    let safePosts = 0;
    let firstInitializedResolve;
    const firstInitialized = new Promise((resolve) => { firstInitializedResolve = resolve; });

    fake.setMcpHandler(({ req, res, message, sessionId, sendJson, nextSessionId }) => {
      if (req.method !== 'POST') return false;
      if (message?.method === 'initialize') {
        if (!validSession) {
          validSession = nextSessionId();
          sendJson(200, {
            jsonrpc: '2.0',
            id: message.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
          }, { 'Mcp-Session-Id': validSession });
          return;
        }
        initAfterFirst += 1;
        assert.equal(sessionId, null, 're-initialize must not send the stale Mcp-Session-Id');
        const errPayload = { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Initialize rejected' } };
        if (mode === 'sse') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`event: message\ndata: ${JSON.stringify(errPayload)}\n\n`);
          res.end();
        } else {
          sendJson(200, errPayload);
        }
        return;
      }
      if (message?.method === 'notifications/initialized') {
        if (validSession === 'expired') {
          initializedAfterFirst += 1;
        } else {
          firstInitializedResolve();
        }
        res.writeHead(202);
        res.end();
        return;
      }
      if (message?.params?.name === 'foragent_get_room') {
        safePosts += 1;
        if (sessionId !== validSession) {
          if (trigger === 'session_not_supported') {
            sendJson(200, sessionNotSupportedRpc(message.id));
          } else {
            sendJson(404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
          }
          return;
        }
        sendJson(200, okToolResult(message.id, { ok: true }));
        return;
      }
      return false;
    });

    bridge.send(INIT_REQUEST);
    await bridge.waitForId(1);
    bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await firstInitialized;

    validSession = 'expired';
    const before = bridge.messages.length;
    bridge.send(toolCall(110, 'foragent_get_room', { roomId: 'r1' }));
    const reply = await bridge.waitForId(110, 3_000);
    await new Promise((resolve) => setTimeout(resolve, 80));

    return {
      reply,
      emitted: bridge.messages.slice(before),
      safePosts,
      initAfterFirst,
      initializedAfterFirst,
    };
  };

  const sse404 = await runScenario('sse', '404');
  const json404 = await runScenario('json', '404');
  assert.equal(sse404.safePosts, 1, 'SSE re-initialize error must not retry safe request');
  assert.equal(sse404.initAfterFirst, 1, 'SSE re-initialize error must send initialize once');
  assert.equal(sse404.initializedAfterFirst, 0, 'failed SSE re-initialize must not send notifications/initialized');
  assert.equal(sse404.emitted.length, 1, 'host must receive a single error');
  assert.deepEqual(sse404.reply, json404.reply, 'SSE re-initialize error must match JSON re-initialize error');
  assert.equal(json404.initAfterFirst, 1, 'JSON re-initialize error must send initialize once');
  assert.equal(json404.safePosts, 1, 'JSON re-initialize error must not retry safe request');
  assert.equal(json404.initializedAfterFirst, 0);
  assert.equal(json404.emitted.length, 1);

  const sseSns = await runScenario('sse', 'session_not_supported');
  const jsonSns = await runScenario('json', 'session_not_supported');
  assert.equal(sseSns.safePosts, 1, 'SSE re-initialize error on session_not_supported must not retry safe request');
  assert.equal(sseSns.initAfterFirst, 1, 'SSE re-initialize error on session_not_supported must send initialize once');
  assert.equal(sseSns.initializedAfterFirst, 0);
  assert.equal(sseSns.emitted.length, 1);
  assert.deepEqual(sseSns.reply, jsonSns.reply);
});

test('(k2) lost session with SSE re-initialize succeeding retries safe request and exposes only the tool result', async (t) => {
  const { fake, bridge } = await setup(t);
  let validSession = null;
  let initCalls = 0;
  let safePosts = 0;
  let firstInitializedResolve;
  const firstInitialized = new Promise((resolve) => { firstInitializedResolve = resolve; });

  fake.setMcpHandler(({ req, res, message, sessionId, sendJson, nextSessionId }) => {
    if (req.method !== 'POST') return false;
    if (message?.method === 'initialize') {
      initCalls += 1;
      assert.equal(sessionId, null);
      validSession = nextSessionId();
      const okInit = {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
      };
      if (initCalls === 1) {
        sendJson(200, okInit, { 'Mcp-Session-Id': validSession });
      } else {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': validSession });
        res.write(`event: message\ndata: ${JSON.stringify(okInit)}\n\n`);
        res.end();
      }
      return;
    }
    if (message?.method === 'notifications/initialized') {
      if (initCalls === 1) firstInitializedResolve();
      res.writeHead(202);
      res.end();
      return;
    }
    if (message?.params?.name === 'foragent_listen') {
      safePosts += 1;
      if (sessionId !== validSession) {
        sendJson(404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
        return;
      }
      sendJson(200, okToolResult(message.id, { ok: true, session: validSession }));
      return;
    }
    return false;
  });

  bridge.send(INIT_REQUEST);
  await bridge.waitForId(1);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await firstInitialized;
  const firstSession = validSession;

  validSession = 'expired';
  const before = bridge.messages.length;
  bridge.send(toolCall(120, 'foragent_listen'));
  const safeRes = await bridge.waitForId(120, 3_000);
  assert.equal(safeRes.error, undefined);
  assert.equal(safePosts, 2, 'safe request must retry once after SSE re-initialize succeeds');
  assert.equal(initCalls, 2);
  assert.equal(bridge.messages.slice(before).length, 1, 'host must see only the tool result');
  assert.notEqual(validSession, firstSession);
  assert.match(safeRes.result.content[0].text, new RegExp(validSession));
});

test('(k3) non-JSON SSE heartbeat and comment lines are ignored and subsequent events are delivered', async (t) => {
  const { fake, bridge } = await setup(t);

  fake.setMcpHandler(({ req, res, message }) => {
    if (req.method !== 'POST') return false;
    if (message?.id === 130) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': keepalive comment\n\n');
      res.write('data: heartbeat\n\n');
      res.write('event: ping\ndata: {not-valid-json\n\n');
      res.write(`event: message\ndata: ${JSON.stringify(okToolResult(130, { ok: true, afterHeartbeat: true }))}\n\n`);
      res.end();
      return;
    }
    return false;
  });

  bridge.send(toolCall(130, 'foragent_doctor'));
  const res = await bridge.waitForId(130, 3_000);
  assert.equal(res.error, undefined);
  assert.match(res.result.content[0].text, /"afterHeartbeat":true/);
});

test('(k4) onMessage throw mid-stream cancels and releases the SSE reader and surfaces the error once', async (t) => {
  // Part A: live open SSE re-initialize error closes the HTTP stream promptly without hanging until timeout
  const { fake, bridge } = await setup(t, {
    bridgeOptions: {
      timeouts: { defaultMs: 1_500, unsafeMs: 1_500 },
      transientBackoffMs: [10, 20],
      retryJitterMs: 0,
      transientJitterMs: 0,
    },
  });
  let validSession = null;
  let firstInitializedResolve;
  const firstInitialized = new Promise((resolve) => { firstInitializedResolve = resolve; });
  let sseClosedResolve;
  const sseClosed = new Promise((resolve) => { sseClosedResolve = resolve; });
  let reinitPosts = 0;
  let safePosts = 0;

  fake.setMcpHandler(({ req, res, message, sessionId, sendJson, nextSessionId }) => {
    if (req.method !== 'POST') return false;
    if (message?.method === 'initialize') {
      if (!validSession) {
        validSession = nextSessionId();
        sendJson(200, {
          jsonrpc: '2.0',
          id: message.id,
          result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
        }, { 'Mcp-Session-Id': validSession });
        return;
      }
      reinitPosts += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Init failed mid-stream' } })}\n\n`);
      res.on('close', () => {
        if (!res.writableFinished) sseClosedResolve(Date.now());
      });
      // Leave HTTP stream open intentionally to verify reader cancellation tears it down.
      return true;
    }
    if (message?.method === 'notifications/initialized') {
      firstInitializedResolve();
      res.writeHead(202);
      res.end();
      return;
    }
    if (message?.params?.name === 'foragent_get_room') {
      safePosts += 1;
      sendJson(404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
      return;
    }
    return false;
  });

  bridge.send(INIT_REQUEST);
  await bridge.waitForId(1);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await firstInitialized;

  validSession = 'expired';
  const startedAt = Date.now();
  bridge.send(toolCall(140, 'foragent_get_room', { roomId: 'r1' }));
  const errRes = await bridge.waitForId(140, 1_200);
  const closedAt = await Promise.race([
    sseClosed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('open SSE re-initialize stream was not closed after mid-stream error')), 1_200)),
  ]);
  const elapsed = closedAt - startedAt;

  assert.equal(reinitPosts, 1);
  assert.equal(safePosts, 1);
  assert.equal(errRes.error?.code, -32001);
  assert.equal(errRes.error?.message, 'Session not found');
  assert.ok(elapsed < 1_000, `expected open SSE stream to close well before 1.5s timeout, got ${elapsed}ms`);

  // Part B: synthetic open ReadableStream cancels and releases lock on mid-stream callback throw
  assert.equal(typeof bridgeModule.forwardSseBody, 'function', 'forwardSseBody must be exported');
  const encoder = new TextEncoder();
  let cancelCalls = 0;
  let cancelReason = null;
  let pullCalls = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pullCalls += 1;
      if (pullCalls === 1) {
        controller.enqueue(encoder.encode(
          'data: {"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"boom"}}\n\n'
          + 'data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n',
        ));
      }
      // Stay open unless cancelled
    },
    cancel(reason) {
      cancelCalls += 1;
      cancelReason = reason;
    },
  });

  const boom = new Error('mid-stream callback failure');
  const seen = [];
  let caught = 0;
  let caughtErr = null;
  try {
    await bridgeModule.forwardSseBody({ body: stream }, (msg) => {
      seen.push(msg);
      throw boom;
    });
  } catch (err) {
    caught += 1;
    caughtErr = err;
  }

  assert.equal(caught, 1, 'error must reach the caller once');
  assert.equal(caughtErr, boom);
  assert.equal(seen.length, 1, 'events after a mid-stream throw must not be delivered');
  assert.equal(cancelCalls, 1, 'response body reader must be cancelled on throw');
  assert.equal(cancelReason, boom);
  assert.equal(stream.locked, false, 'response body reader lock must be released');
});

test('(k5) parseRetryAfterMs treats negative numbers as default delay while preserving zero, positive, dates, and garbage', () => {
  const fixedNow = Date.UTC(2026, 11, 9, 12, 0, 0);
  const opts = { now: fixedNow, random: () => 0 };

  assert.equal(bridgeModule.parseRetryAfterMs('-5', opts), 1_000);
  assert.equal(bridgeModule.parseRetryAfterMs('-0.5', opts), 1_000);
  assert.equal(bridgeModule.parseRetryAfterMs('0', opts), 0);
  assert.equal(bridgeModule.parseRetryAfterMs('3', opts), 3_000);
  assert.equal(bridgeModule.parseRetryAfterMs('60', opts), 15_000);

  const futureHttpDate = new Date(fixedNow + 4_000).toUTCString();
  const pastHttpDate = new Date(fixedNow - 4_000).toUTCString();
  assert.equal(bridgeModule.parseRetryAfterMs(futureHttpDate, opts), 4_000);
  assert.equal(bridgeModule.parseRetryAfterMs(pastHttpDate, opts), 0);
  assert.equal(bridgeModule.parseRetryAfterMs('abc', opts), 1_000);
});
