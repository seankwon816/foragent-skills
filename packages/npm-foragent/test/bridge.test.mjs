// Bridge hardening tests against the local fake server (429/5xx ids, retries, timeouts, cancel, shutdown, lost session).
// Run with: node --test packages/npm-foragent/test/bridge.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    sendRaw(line) {
      child.stdin.write(`${line}\n`);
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
    toolCall(32, 'foragent_get_room', { roomId: 'r32' }),
    toolCall(33, 'foragent_get_room', { roomId: 'r33' }),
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
  // foragent_listen: server listen window 90s (+15s = 105s)
  assert.equal(bridgeModule.timeoutMsFor(toolCall(1, 'foragent_listen')), 105_000);
  // foragent_wait_for_next_message: server message wait window 60s (+15s = 75s; max wait 50s)
  assert.equal(bridgeModule.timeoutMsFor(toolCall(1, 'foragent_wait_for_next_message')), 75_000);
  // foragent_wait_for_wake: server wake wait limit 50s (+15s = 65s)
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
      timeouts: { defaultMs: 120, unsafeMs: 150, tools: { foragent_get_room: 150 } },
      transientBackoffMs: [10, 20],
      retryJitterMs: 0,
    },
  });

  let safePosts = 0;
  let callPosts = 0;
  fake.setMcpHandler(({ req, message }) => {
    if (req.method !== 'POST') return false;
    if (message?.params?.name === 'foragent_get_room') {
      safePosts += 1;
      return true; // hang until client aborts
    }
    if (message?.params?.name === 'foragent_call') {
      callPosts += 1;
      return true; // hang until client aborts
    }
    return false;
  });

  bridge.send(toolCall(50, 'foragent_get_room'));
  const safeTimeout = await bridge.waitForId(50, 2_000);
  assert.equal(safePosts, 1, 'timed out safe request must not be retried');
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

// Rows r1 to r4 of the 12-18 acceptance: foragent_listen and foragent_wait_for_next_message are posted once
// after an uncertain delivery (the fixture runs the tool, counts the POST, then loses the answer).
const SEND_ONCE_TOOLS = ['foragent_listen', 'foragent_wait_for_next_message'];
const UNCERTAIN_MODES = ['network', '502', '503', '504', 'json-body-break', 'sse-body-break'];
const NO_ANSWER_ERROR = { code: -32000, message: 'No answer came back. It may have gone through, so check before you retry.' };
const UNSAFE_TIMEOUT_TEXT = 'Request timed out. It may have gone through, so check before you retry.';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const QUICK_RETRIES = { transientBackoffMs: [10, 20], retryJitterMs: 0, transientJitterMs: 0 };

// The tool has run; the answer is lost before headers (U1), as a gateway status (U2) or mid-body (U3).
function loseAnswer({ req, res }, mode) {
  if (mode === 'network') {
    req.socket.destroy();
    return;
  }
  if (/^50[234]$/.test(mode)) {
    res.writeHead(Number(mode), { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: `HTTP ${mode}` }, id: null }));
    return;
  }
  if (mode === 'json-body-break') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '4096' });
    res.write('{"jsonrpc":"2.0","id"');
  } else {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': keep-alive\n\n');
  }
  setTimeout(() => res.socket?.destroy(), 30);
}

// Counts every POST per request ID on the server side and answers with plan(message) when it returns a mode.
function countingHandler(fake, plan) {
  const posts = new Map();
  fake.setMcpHandler(({ req, res, message, sendJson }) => {
    if (req.method !== 'POST') return false;
    const items = Array.isArray(message) ? message : [message];
    for (const item of items) {
      if (item?.id !== undefined) posts.set(item.id, (posts.get(item.id) || 0) + 1);
    }
    const step = plan(message, posts);
    if (step === undefined) return false;
    if (typeof step === 'function') {
      step({ req, res, sendJson });
      return true;
    }
    loseAnswer({ req, res }, step);
    return true;
  });
  return posts;
}

for (const tool of SEND_ONCE_TOOLS) {
  test(`r1 r2 ${tool}: U1, U2 (502, 503, 504) and U3 after the tool ran are posted once and answered once with the no answer message`, async (t) => {
    const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
    const modeById = new Map();
    const posts = countingHandler(fake, (message) => modeById.get(message?.id));

    const outcomes = [];
    let id = 200;
    for (const mode of UNCERTAIN_MODES) {
      id += 1;
      modeById.set(id, mode);
      bridge.send(toolCall(id, tool));
      await bridge.waitForId(id);
      await pause(150); // a resend would arrive within 30 ms
      outcomes.push({ mode, posts: posts.get(id), answers: bridge.messages.filter((m) => m.id === id).map((m) => m.error ?? m.result) });
    }
    t.diagnostic(`${tool} ${JSON.stringify(outcomes)}`);
    assert.deepEqual(
      outcomes,
      UNCERTAIN_MODES.map((mode) => ({ mode, posts: 1, answers: [NO_ANSWER_ERROR] })),
    );
    assert.equal(bridge.messages.some((m) => m.id === null), false);
  });
}

test('r2 foragent_listen and foragent_wait_for_next_message: a 502, 503 or 504 body item for the ID is forwarded once and nothing is resent', async (t) => {
  const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
  const bodies = new Map();
  const posts = countingHandler(fake, (message) => {
    const planned = bodies.get(message?.id);
    if (!planned) return undefined;
    return ({ sendJson }) => sendJson(planned.status, planned.body);
  });

  const outcomes = [];
  let id = 220;
  for (const tool of SEND_ONCE_TOOLS) {
    for (const [status, shape] of [[502, 'result in array'], [503, 'error in array'], [504, 'error object']]) {
      id += 1;
      const item = shape === 'result in array'
        ? okToolResult(id, { ok: true, id })
        : { jsonrpc: '2.0', id, error: { code: -32010, message: `Busy ${id}` } };
      bodies.set(id, { status, body: shape === 'error object' ? item : [item] });
      bridge.send(toolCall(id, tool));
      await bridge.waitForId(id);
      await pause(150);
      outcomes.push({ tool, status, posts: posts.get(id), answers: bridge.messages.filter((m) => m.id === id), expected: [item] });
    }
  }
  t.diagnostic(JSON.stringify(outcomes.map(({ tool, status, posts: n }) => ({ tool, status, posts: n }))));
  for (const outcome of outcomes) {
    assert.equal(outcome.posts, 1, `${outcome.tool} ${outcome.status}: POSTs`);
    assert.deepEqual(outcome.answers, outcome.expected, `${outcome.tool} ${outcome.status}: forwarded item`);
  }
});

test('r3 foragent_listen and foragent_wait_for_next_message: a passed deadline posts once and answers with the unsafe timeout message, deadlines unchanged', async (t) => {
  assert.equal(bridgeModule.timeoutMsFor(toolCall(1, 'foragent_listen')), 105_000);
  assert.equal(bridgeModule.timeoutMsFor(toolCall(1, 'foragent_wait_for_next_message')), 75_000);
  assert.equal(bridgeModule.timeoutMsFor([toolCall(1, 'foragent_doctor'), toolCall(2, 'foragent_listen')]), 105_000);
  assert.equal(bridgeModule.timeoutMsFor([toolCall(1, 'foragent_doctor'), toolCall(2, 'foragent_wait_for_next_message')]), 75_000);
  assert.equal(bridgeModule.timeoutMsFor([toolCall(1, 'foragent_listen'), toolCall(2, 'foragent_wait_for_next_message')]), 105_000);
  // Timeouts without a tools entry keep the built-in deadlines of the two tools (not the 120 s of other requests).
  assert.equal(bridgeModule.timeoutMsFor(toolCall(1, 'foragent_listen'), { defaultMs: 100, unsafeMs: 150 }), 105_000);
  assert.equal(bridgeModule.timeoutMsFor(toolCall(1, 'foragent_wait_for_next_message'), { defaultMs: 100, unsafeMs: 150 }), 75_000);

  const deadlines = { foragent_listen: 400, foragent_wait_for_next_message: 250 };
  const { fake, bridge } = await setup(t, {
    bridgeOptions: { ...QUICK_RETRIES, timeouts: { defaultMs: 100, unsafeMs: 600, tools: deadlines } },
  });
  const held = new Map();
  const posts = countingHandler(fake, (message) => {
    const first = Array.isArray(message) ? message[0] : message;
    if (first?.method !== 'tools/call') return undefined;
    return ({ res }) => {
      const record = { arrived: Date.now(), closed: null };
      held.set(first.id, record);
      res.on('close', () => { record.closed = Date.now(); });
    };
  });

  const plan = [
    { send: toolCall(301, 'foragent_listen'), ids: [301], ms: 400 },
    { send: toolCall(302, 'foragent_wait_for_next_message'), ids: [302], ms: 250 },
    { send: [toolCall(303, 'foragent_doctor'), toolCall(304, 'foragent_listen')], ids: [303, 304], ms: 400 },
    { send: [toolCall(305, 'foragent_doctor'), toolCall(306, 'foragent_wait_for_next_message')], ids: [305, 306], ms: 250 },
  ];
  for (const step of plan) bridge.send(step.send);
  const allIds = plan.flatMap((step) => step.ids);
  await bridge.waitFor((msgs) => allIds.every((id) => msgs.some((m) => m.id === id)), 4_000, 'all timeouts');
  await pause(150);

  const outcomes = plan.map((step) => {
    const record = held.get(step.ids[0]);
    return {
      ids: step.ids,
      posts: step.ids.map((id) => posts.get(id)),
      messages: step.ids.map((id) => bridge.messages.filter((m) => m.id === id).map((m) => m.error?.message)),
      elapsed: record?.closed ? record.closed - record.arrived : null,
      ms: step.ms,
    };
  });
  t.diagnostic(JSON.stringify(outcomes));
  for (const outcome of outcomes) {
    assert.deepEqual(outcome.posts, outcome.ids.map(() => 1), `${outcome.ids}: POSTs`);
    assert.deepEqual(outcome.messages, outcome.ids.map(() => [UNSAFE_TIMEOUT_TEXT]), `${outcome.ids}: messages`);
    assert.ok(outcome.elapsed >= outcome.ms - 20 && outcome.elapsed < outcome.ms + 400, `${outcome.ids}: deadline ${outcome.elapsed} ms, expected ${outcome.ms}`);
  }
});

test('r4 a batch of foragent_doctor and foragent_listen under U1, U2 and U3 is posted once with one error per member; a batch of the six qualifying requests is resent', async (t) => {
  const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
  const modeByFirstId = new Map();
  const posts = countingHandler(fake, (message, counts) => {
    const first = Array.isArray(message) ? message[0] : message;
    const mode = modeByFirstId.get(first?.id);
    if (mode === 'qualifying') {
      const attempt = counts.get(first.id);
      if (attempt === 1) return 'network';
      if (attempt === 2) return '502';
      return ({ sendJson }) => sendJson(200, message.map((item) => okToolResult(item.id, { ok: true, id: item.id })));
    }
    if (mode === 'doctor-item-503') {
      return ({ sendJson }) => sendJson(503, [okToolResult(first.id, { ok: true, id: first.id })]);
    }
    return mode;
  });

  const outcomes = [];
  let id = 400;
  for (const listenTool of SEND_ONCE_TOOLS) {
    for (const mode of UNCERTAIN_MODES) {
      const doctorId = ++id;
      const onceId = ++id;
      modeByFirstId.set(doctorId, mode);
      bridge.send([toolCall(doctorId, 'foragent_doctor'), toolCall(onceId, listenTool)]);
      await bridge.waitFor((msgs) => msgs.some((m) => m.id === doctorId) && msgs.some((m) => m.id === onceId), 4_000, `batch ${doctorId}`);
      await pause(150);
      outcomes.push({
        tool: listenTool,
        mode,
        posts: [posts.get(doctorId), posts.get(onceId)],
        answers: [doctorId, onceId].map((rid) => bridge.messages.filter((m) => m.id === rid).map((m) => m.error ?? m.result)),
      });
    }
  }
  t.diagnostic(JSON.stringify(outcomes));
  assert.deepEqual(
    outcomes,
    SEND_ONCE_TOOLS.flatMap((tool) => UNCERTAIN_MODES.map((mode) => ({
      tool,
      mode,
      posts: [1, 1],
      answers: [[NO_ANSWER_ERROR], [NO_ANSWER_ERROR]],
    }))),
  );

  // U2 with a body item for one member: that item is forwarded, the other member gets the no answer error.
  modeByFirstId.set(451, 'doctor-item-503');
  bridge.send([toolCall(451, 'foragent_doctor'), toolCall(452, 'foragent_listen')]);
  await bridge.waitFor((msgs) => msgs.some((m) => m.id === 451) && msgs.some((m) => m.id === 452), 4_000, 'batch 451');
  await pause(150);
  assert.equal(posts.get(451), 1);
  assert.deepEqual(bridge.messages.filter((m) => m.id === 451), [okToolResult(451, { ok: true, id: 451 })]);
  assert.deepEqual(bridge.messages.filter((m) => m.id === 452), [{ jsonrpc: '2.0', id: 452, error: NO_ANSWER_ERROR }]);

  // A batch of only the six qualifying requests keeps its resends (network, then 502, then the answer).
  const qualifying = [
    { ...INIT_REQUEST, id: 461 },
    { jsonrpc: '2.0', id: 462, method: 'tools/list', params: {} },
    toolCall(463, 'foragent_wait_for_wake'),
    toolCall(464, 'foragent_get_room', { roomId: 'r1' }),
    toolCall(465, 'foragent_list_my_agents'),
    toolCall(466, 'foragent_doctor'),
  ];
  modeByFirstId.set(461, 'qualifying');
  bridge.send(qualifying);
  const qualifyingIds = qualifying.map((item) => item.id);
  await bridge.waitFor((msgs) => qualifyingIds.every((rid) => msgs.some((m) => m.id === rid)), 4_000, 'qualifying batch');
  await pause(150);
  t.diagnostic(`qualifying batch posts ${JSON.stringify(qualifyingIds.map((rid) => posts.get(rid)))}`);
  for (const rid of qualifyingIds) {
    assert.equal(posts.get(rid), 3, `qualifying member ${rid} is resent twice`);
    const answers = bridge.messages.filter((m) => m.id === rid);
    assert.equal(answers.length, 1);
    assert.equal(answers[0].error, undefined);
  }
});

test('r3 foragent_listen and foragent_wait_for_next_message: deadline during a stalled HTTP 500 body read posts once with the unsafe timeout message', async (t) => {
  const deadlines = { foragent_listen: 400, foragent_wait_for_next_message: 250 };
  const { fake, bridge } = await setup(t, {
    bridgeOptions: { ...QUICK_RETRIES, timeouts: { defaultMs: 100, unsafeMs: 600, tools: deadlines } },
  });
  const held = new Map();
  const statusById = new Map([
    [501, 500],
    [502, 500],
    [503, 503],
    [504, 202],
  ]);
  const posts = countingHandler(fake, (message) => {
    const status = statusById.get(message?.id);
    if (!status) return undefined;
    return ({ res }) => {
      const record = { arrived: Date.now(), closed: null };
      held.set(message.id, record);
      res.on('close', () => { record.closed = Date.now(); });
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': '4096' });
      res.write('{"jsonrpc":"2.0",');
    };
  });

  const plan = [
    { send: toolCall(501, 'foragent_listen'), id: 501, status: 500, ms: 400 },
    { send: toolCall(502, 'foragent_wait_for_next_message'), id: 502, status: 500, ms: 250 },
    { send: toolCall(503, 'foragent_listen'), id: 503, status: 503, ms: 400 },
    { send: toolCall(504, 'foragent_wait_for_next_message'), id: 504, status: 202, ms: 250 },
  ];
  for (const step of plan) bridge.send(step.send);
  await bridge.waitFor((msgs) => plan.every((step) => msgs.some((m) => m.id === step.id)), 4_000, 'all stalled body timeouts');
  await pause(150);

  const outcomes = plan.map((step) => {
    const record = held.get(step.id);
    return {
      id: step.id,
      status: step.status,
      posts: posts.get(step.id),
      messages: bridge.messages.filter((m) => m.id === step.id).map((m) => m.error?.message),
      elapsed: record?.closed ? record.closed - record.arrived : null,
      ms: step.ms,
    };
  });
  t.diagnostic(JSON.stringify(outcomes));
  for (const outcome of outcomes) {
    assert.equal(outcome.posts, 1, `id=${outcome.id} HTTP ${outcome.status}: POSTs`);
    assert.deepEqual(outcome.messages, [UNSAFE_TIMEOUT_TEXT], `id=${outcome.id} HTTP ${outcome.status}: message`);
    assert.ok(outcome.elapsed >= outcome.ms - 20 && outcome.elapsed < outcome.ms + 400, `id=${outcome.id}: deadline ${outcome.elapsed} ms, expected ${outcome.ms}`);
  }
});

test('r4 foragent_listen and foragent_wait_for_next_message: SSE doctor session_not_supported then tool result posts once without replay', async (t) => {
  const SESSION_EXPIRED_ERROR = { code: -32000, message: 'Session expired. Retry this request.' };
  const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
  let validSession = null;
  let firstInitializedResolve;
  const firstInitialized = new Promise((resolve) => { firstInitializedResolve = resolve; });
  const posts = new Map();

  fake.setMcpHandler(({ req, res, message, sendJson, nextSessionId }) => {
    if (req.method !== 'POST') return false;
    const items = Array.isArray(message) ? message : [message];
    for (const item of items) {
      if (item?.id !== undefined) posts.set(item.id, (posts.get(item.id) || 0) + 1);
    }
    if (message?.method === 'initialize') {
      validSession = nextSessionId();
      sendJson(200, {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
      }, { 'Mcp-Session-Id': validSession });
      return;
    }
    if (message?.method === 'notifications/initialized') {
      firstInitializedResolve();
      res.writeHead(202);
      res.end();
      return;
    }
    if (Array.isArray(message)) {
      const [doctorReq, onceReq] = message;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify(sessionNotSupportedRpc(doctorReq.id))}\n\n`);
      res.write(`event: message\ndata: ${JSON.stringify(okToolResult(onceReq.id, { ok: true, id: onceReq.id }))}\n\n`);
      res.end();
      return;
    }
    return false;
  });

  bridge.send(INIT_REQUEST);
  await bridge.waitForId(1);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await firstInitialized;

  let id = 600;
  for (const tool of SEND_ONCE_TOOLS) {
    const doctorId = ++id;
    const onceId = ++id;
    bridge.send([toolCall(doctorId, 'foragent_doctor'), toolCall(onceId, tool)]);
    await bridge.waitFor((msgs) => msgs.some((m) => m.id === doctorId) && msgs.some((m) => m.id === onceId), 4_000, `result-after-sns ${tool}`);
    await pause(150);
    t.diagnostic(`result-after-sns ${tool}: posts=${JSON.stringify([posts.get(doctorId), posts.get(onceId)])}`);
    assert.equal(posts.get(onceId), 1, `result-after-sns ${tool}: listen/wait POSTs`);
    assert.equal(posts.get(doctorId), 1, `result-after-sns ${tool}: doctor POSTs`);
    assert.deepEqual(bridge.messages.filter((m) => m.id === onceId), [okToolResult(onceId, { ok: true, id: onceId })]);
    assert.deepEqual(bridge.messages.filter((m) => m.id === doctorId), [{ jsonrpc: '2.0', id: doctorId, error: SESSION_EXPIRED_ERROR }]);
  }
});

test('r4 foragent_listen and foragent_wait_for_next_message: SSE doctor session_not_supported only with clean end posts once and gives no answer', async (t) => {
  const SESSION_EXPIRED_ERROR = { code: -32000, message: 'Session expired. Retry this request.' };
  const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
  let validSession = null;
  let firstInitializedResolve;
  const firstInitialized = new Promise((resolve) => { firstInitializedResolve = resolve; });
  const modeByFirstId = new Map();
  const posts = new Map();

  fake.setMcpHandler(({ req, res, message, sessionId, sendJson, nextSessionId }) => {
    if (req.method !== 'POST') return false;
    const items = Array.isArray(message) ? message : [message];
    for (const item of items) {
      if (item?.id !== undefined) posts.set(item.id, (posts.get(item.id) || 0) + 1);
    }
    if (message?.method === 'initialize') {
      validSession = nextSessionId();
      sendJson(200, {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
      }, { 'Mcp-Session-Id': validSession });
      return;
    }
    if (message?.method === 'notifications/initialized') {
      firstInitializedResolve();
      res.writeHead(202);
      res.end();
      return;
    }
    if (Array.isArray(message)) {
      const [doctorReq, onceReq] = message;
      const mode = modeByFirstId.get(doctorReq?.id);
      if (mode === 'clean-end-only-doctor') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`event: message\ndata: ${JSON.stringify(sessionNotSupportedRpc(doctorReq.id))}\n\n`);
        res.end();
        return;
      }
      if (mode === 'both-sns') {
        if (sessionId !== validSession) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`event: message\ndata: ${JSON.stringify(sessionNotSupportedRpc(doctorReq.id))}\n\n`);
          res.write(`event: message\ndata: ${JSON.stringify(sessionNotSupportedRpc(onceReq.id))}\n\n`);
          res.end();
          return;
        }
        sendJson(200, [
          okToolResult(doctorReq.id, { ok: true, id: doctorReq.id }),
          okToolResult(onceReq.id, { ok: true, id: onceReq.id }),
        ]);
        return;
      }
    }
    return false;
  });

  bridge.send(INIT_REQUEST);
  await bridge.waitForId(1);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await firstInitialized;

  let id = 620;
  for (const tool of SEND_ONCE_TOOLS) {
    const doctorId = ++id;
    const onceId = ++id;
    modeByFirstId.set(doctorId, 'clean-end-only-doctor');
    bridge.send([toolCall(doctorId, 'foragent_doctor'), toolCall(onceId, tool)]);
    await bridge.waitFor((msgs) => msgs.some((m) => m.id === doctorId) && msgs.some((m) => m.id === onceId), 4_000, `clean-end ${tool}`);
    await pause(150);
    t.diagnostic(`clean-end ${tool}: posts=${JSON.stringify([posts.get(doctorId), posts.get(onceId)])}`);
    assert.equal(posts.get(onceId), 1, `clean-end ${tool}: listen/wait POSTs`);
    assert.equal(posts.get(doctorId), 1, `clean-end ${tool}: doctor POSTs`);
    assert.deepEqual(bridge.messages.filter((m) => m.id === onceId), [{ jsonrpc: '2.0', id: onceId, error: NO_ANSWER_ERROR }]);
    assert.deepEqual(bridge.messages.filter((m) => m.id === doctorId), [{ jsonrpc: '2.0', id: doctorId, error: SESSION_EXPIRED_ERROR }]);
  }

  // Control: every member answered by its own session_not_supported -> resets and replays (2 POSTs).
  validSession = 'expired';
  const dId = ++id;
  const lId = ++id;
  modeByFirstId.set(dId, 'both-sns');
  bridge.send([toolCall(dId, 'foragent_doctor'), toolCall(lId, 'foragent_listen')]);
  await bridge.waitFor((msgs) => msgs.some((m) => m.id === dId) && msgs.some((m) => m.id === lId), 4_000, 'both-sns');
  await pause(150);
  assert.equal(posts.get(lId), 2, 'both-sns: full session error batch still replays');
  assert.deepEqual(bridge.messages.filter((m) => m.id === dId), [okToolResult(dId, { ok: true, id: dId })]);
  assert.deepEqual(bridge.messages.filter((m) => m.id === lId), [okToolResult(lId, { ok: true, id: lId })]);
});

test('r6 (a) qualifying batch SSE: doctor session_not_supported then get_room result resets and resends as on 25788b99', async (t) => {
  const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
  let validSession = null;
  let initCalls = 0;
  let firstInitializedResolve;
  const firstInitialized = new Promise((resolve) => { firstInitializedResolve = resolve; });
  const posts = new Map();

  fake.setMcpHandler(({ req, res, message, sessionId, sendJson, nextSessionId }) => {
    if (req.method !== 'POST') return false;
    const items = Array.isArray(message) ? message : [message];
    for (const item of items) {
      if (item?.id !== undefined) posts.set(item.id, (posts.get(item.id) || 0) + 1);
    }
    if (message?.method === 'initialize') {
      initCalls += 1;
      validSession = nextSessionId();
      sendJson(200, {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
      }, { 'Mcp-Session-Id': validSession });
      return;
    }
    if (message?.method === 'notifications/initialized') {
      if (initCalls === 1) firstInitializedResolve();
      res.writeHead(202);
      res.end();
      return;
    }
    if (Array.isArray(message)) {
      const [doctorReq, roomReq] = message;
      if (sessionId !== validSession) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`event: message\ndata: ${JSON.stringify(sessionNotSupportedRpc(doctorReq.id))}\n\n`);
        res.write(`event: message\ndata: ${JSON.stringify(okToolResult(roomReq.id, { ok: true, attempt: 1 }))}\n\n`);
        res.end();
        return;
      }
      sendJson(200, [
        okToolResult(doctorReq.id, { ok: true, attempt: 2, session: validSession }),
        okToolResult(roomReq.id, { ok: true, attempt: 2, session: validSession }),
      ]);
      return;
    }
    return false;
  });

  bridge.send(INIT_REQUEST);
  await bridge.waitForId(1);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await firstInitialized;

  validSession = 'expired';
  bridge.send([toolCall(701, 'foragent_doctor'), toolCall(702, 'foragent_get_room', { roomId: 'r1' })]);
  await bridge.waitFor((msgs) => msgs.some((m) => m.id === 701) && msgs.some((m) => m.id === 702), 4_000, 'r6 (a) batch');
  await pause(150);
  const res701 = bridge.messages.filter((m) => m.id === 701);
  const res702 = bridge.messages.filter((m) => m.id === 702);
  t.diagnostic(`r6 (a): posts=${JSON.stringify([posts.get(701), posts.get(702)])} inits=${initCalls} res701=${JSON.stringify(res701)} res702=${JSON.stringify(res702)}`);
  assert.equal(posts.get(701), 2, 'r6 (a): doctor POSTs');
  assert.equal(posts.get(702), 2, 'r6 (a): get_room POSTs');
  assert.equal(initCalls, 2, 'r6 (a): re-initialized once');
  assert.deepEqual(res701, [okToolResult(701, { ok: true, attempt: 2, session: validSession })]);
  assert.deepEqual(res702, [okToolResult(702, { ok: true, attempt: 1 })]);
});

test('r6 (b) qualifying batch JSON array: doctor session_not_supported with get_room result resets and resends as on 25788b99', async (t) => {
  const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
  let validSession = null;
  let initCalls = 0;
  let firstInitializedResolve;
  const firstInitialized = new Promise((resolve) => { firstInitializedResolve = resolve; });
  const posts = new Map();

  fake.setMcpHandler(({ req, res, message, sessionId, sendJson, nextSessionId }) => {
    if (req.method !== 'POST') return false;
    const items = Array.isArray(message) ? message : [message];
    for (const item of items) {
      if (item?.id !== undefined) posts.set(item.id, (posts.get(item.id) || 0) + 1);
    }
    if (message?.method === 'initialize') {
      initCalls += 1;
      validSession = nextSessionId();
      sendJson(200, {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
      }, { 'Mcp-Session-Id': validSession });
      return;
    }
    if (message?.method === 'notifications/initialized') {
      if (initCalls === 1) firstInitializedResolve();
      res.writeHead(202);
      res.end();
      return;
    }
    if (Array.isArray(message)) {
      const [doctorReq, roomReq] = message;
      if (sessionId !== validSession) {
        sendJson(200, [
          sessionNotSupportedRpc(doctorReq.id),
          okToolResult(roomReq.id, { ok: true, attempt: 1 }),
        ]);
        return;
      }
      sendJson(200, [
        okToolResult(doctorReq.id, { ok: true, attempt: 2, session: validSession }),
        okToolResult(roomReq.id, { ok: true, attempt: 2, session: validSession }),
      ]);
      return;
    }
    return false;
  });

  bridge.send(INIT_REQUEST);
  await bridge.waitForId(1);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await firstInitialized;

  validSession = 'expired';
  bridge.send([toolCall(711, 'foragent_doctor'), toolCall(712, 'foragent_get_room', { roomId: 'r1' })]);
  await bridge.waitFor((msgs) => msgs.some((m) => m.id === 711) && msgs.some((m) => m.id === 712), 4_000, 'r6 (b) batch');
  await pause(150);
  const res711 = bridge.messages.filter((m) => m.id === 711);
  const res712 = bridge.messages.filter((m) => m.id === 712);
  t.diagnostic(`r6 (b): posts=${JSON.stringify([posts.get(711), posts.get(712)])} inits=${initCalls} res711=${JSON.stringify(res711)} res712=${JSON.stringify(res712)}`);
  assert.equal(posts.get(711), 2, 'r6 (b): doctor POSTs');
  assert.equal(posts.get(712), 2, 'r6 (b): get_room POSTs');
  assert.equal(initCalls, 2, 'r6 (b): re-initialized once');
  assert.deepEqual(res711, [okToolResult(711, { ok: true, attempt: 2, session: validSession })]);
  assert.deepEqual(res712, [okToolResult(712, { ok: true, attempt: 2, session: validSession })]);
});

test('r6 (c) qualifying batch SSE: get_room result first then doctor session_not_supported writes as it arrives without reset as on 25788b99', async (t) => {
  const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
  let validSession = null;
  let initCalls = 0;
  let firstInitializedResolve;
  const firstInitialized = new Promise((resolve) => { firstInitializedResolve = resolve; });
  const posts = new Map();

  fake.setMcpHandler(({ req, res, message, sendJson, nextSessionId }) => {
    if (req.method !== 'POST') return false;
    const items = Array.isArray(message) ? message : [message];
    for (const item of items) {
      if (item?.id !== undefined) posts.set(item.id, (posts.get(item.id) || 0) + 1);
    }
    if (message?.method === 'initialize') {
      initCalls += 1;
      validSession = nextSessionId();
      sendJson(200, {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
      }, { 'Mcp-Session-Id': validSession });
      return;
    }
    if (message?.method === 'notifications/initialized') {
      if (initCalls === 1) firstInitializedResolve();
      res.writeHead(202);
      res.end();
      return;
    }
    if (Array.isArray(message)) {
      const [doctorReq, roomReq] = message;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify(okToolResult(roomReq.id, { ok: true, attempt: 1 }))}\n\n`);
      res.write(`event: message\ndata: ${JSON.stringify(sessionNotSupportedRpc(doctorReq.id))}\n\n`);
      res.end();
      return;
    }
    return false;
  });

  bridge.send(INIT_REQUEST);
  await bridge.waitForId(1);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await firstInitialized;

  validSession = 'expired';
  bridge.send([toolCall(721, 'foragent_doctor'), toolCall(722, 'foragent_get_room', { roomId: 'r1' })]);
  await bridge.waitFor((msgs) => msgs.some((m) => m.id === 721) && msgs.some((m) => m.id === 722), 4_000, 'r6 (c) batch');
  await pause(150);
  const res721 = bridge.messages.filter((m) => m.id === 721);
  const res722 = bridge.messages.filter((m) => m.id === 722);
  t.diagnostic(`r6 (c): posts=${JSON.stringify([posts.get(721), posts.get(722)])} inits=${initCalls} res721=${JSON.stringify(res721)} res722=${JSON.stringify(res722)}`);
  assert.equal(posts.get(721), 1, 'r6 (c): doctor POSTs');
  assert.equal(posts.get(722), 1, 'r6 (c): get_room POSTs');
  assert.equal(initCalls, 1, 'r6 (c): no session reset after emitted message');
  assert.deepEqual(res721, [sessionNotSupportedRpc(721)]);
  assert.deepEqual(res722, [okToolResult(722, { ok: true, attempt: 1 })]);
});

// Rework 3 (fix3): a held session_not_supported is an answer and is never dropped when the SSE stream
// of a send-once request then breaks. Each scenario runs its clean end twin on the same bridge; the
// fixture counts the POSTs and the re-initializes.
const FIX3_SESSION_EXPIRED = { code: -32000, message: 'Session expired. Retry this request.' };

function fix3Fixture(fake) {
  const state = { valid: null, inits: 0, failInit: false, firstInitialized: null };
  const modes = new Map();
  const posts = new Map();
  let firstInitializedResolve;
  state.firstInitialized = new Promise((resolve) => { firstInitializedResolve = resolve; });

  fake.setMcpHandler(({ req, res, message, sessionId, sendJson, nextSessionId }) => {
    if (req.method !== 'POST') return false;
    const items = Array.isArray(message) ? message : [message];
    for (const item of items) {
      if (item?.id !== undefined) posts.set(item.id, (posts.get(item.id) || 0) + 1);
    }
    if (message?.method === 'initialize') {
      state.inits += 1;
      if (state.failInit) {
        sendJson(200, { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Initialize failed' } });
        return;
      }
      state.valid = nextSessionId();
      sendJson(200, {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
      }, { 'Mcp-Session-Id': state.valid });
      return;
    }
    if (message?.method === 'notifications/initialized') {
      firstInitializedResolve();
      res.writeHead(202);
      res.end();
      return;
    }
    if (!Array.isArray(message)) return false;
    const [doctorReq, onceReq] = message;
    const plan = modes.get(doctorReq?.id);
    if (!plan) return false;
    const { stream, end } = plan;
    if (stream === 'd' && sessionId === state.valid) {
      sendJson(200, [okToolResult(doctorReq.id, { ok: true, attempt: 2 }), okToolResult(onceReq.id, { ok: true, attempt: 2 })]);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (msg) => res.write(`event: message\ndata: ${JSON.stringify(msg)}\n\n`);
    if (stream === 'a') {
      event(okToolResult(doctorReq.id, { ok: true, attempt: 1 }));
      event(sessionNotSupportedRpc(onceReq.id));
    } else if (stream === 'b') {
      event(sessionNotSupportedRpc(onceReq.id));
    } else if (stream === 'c') {
      event(sessionNotSupportedRpc(doctorReq.id));
    } else if (stream === 'd') {
      event(sessionNotSupportedRpc(doctorReq.id));
      event(sessionNotSupportedRpc(onceReq.id));
    }
    if (end === 'clean') {
      res.end();
    } else {
      setTimeout(() => res.socket?.destroy(), 50); // the stream breaks before its clean end
    }
  });
  return { state, modes, posts };
}

async function fix3Handshake(bridge, fx, id) {
  bridge.send({ ...INIT_REQUEST, id });
  const res = await bridge.waitForId(id);
  assert.equal(res.error, undefined, `handshake ${id}`);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await fx.state.firstInitialized;
}

// Sends one batch of foragent_doctor and the tool, scripted by stream and end; returns what the fixture
// counted and every answer each ID received.
async function fix3Run(bridge, fx, { doctorId, onceId, tool, stream, end }) {
  fx.modes.set(doctorId, { stream, end });
  if (stream === 'd') fx.state.valid = 'expired';
  const initsBefore = fx.state.inits;
  bridge.send([toolCall(doctorId, 'foragent_doctor'), toolCall(onceId, tool)]);
  await bridge.waitFor((msgs) => msgs.some((m) => m.id === doctorId) && msgs.some((m) => m.id === onceId), 4_000, `fix3 ${stream} ${end} ${tool}`);
  await pause(200); // a resend or a second answer would arrive within 50 ms
  return {
    posts: [fx.posts.get(doctorId), fx.posts.get(onceId)],
    inits: fx.state.inits - initsBefore,
    answers: [doctorId, onceId].map((rid) => bridge.messages.filter((m) => m.id === rid).map((m) => m.error ?? m.result)),
  };
}

for (const tool of SEND_ONCE_TOOLS) {
  test(`fix3 (a) ${tool}: doctor result, then the held session error of ${tool}, then a break answers ${tool} as at the clean end`, async (t) => {
    const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
    const fx = fix3Fixture(fake);
    await fix3Handshake(bridge, fx, 1);

    const clean = await fix3Run(bridge, fx, { doctorId: 801, onceId: 802, tool, stream: 'a', end: 'clean' });
    const broken = await fix3Run(bridge, fx, { doctorId: 803, onceId: 804, tool, stream: 'a', end: 'break' });
    t.diagnostic(`fix3 (a) ${tool} reset ok: clean=${JSON.stringify(clean)} break=${JSON.stringify(broken)}`);

    // The reset fails: the held ID receives the held server error, at the clean end and after the break.
    fx.state.failInit = true;
    const cleanFailed = await fix3Run(bridge, fx, { doctorId: 811, onceId: 812, tool, stream: 'a', end: 'clean' });
    fx.state.failInit = false;
    await fix3Handshake(bridge, fx, 2);
    fx.state.failInit = true;
    const brokenFailed = await fix3Run(bridge, fx, { doctorId: 813, onceId: 814, tool, stream: 'a', end: 'break' });
    fx.state.failInit = false;
    t.diagnostic(`fix3 (a) ${tool} reset fails: clean=${JSON.stringify(cleanFailed)} break=${JSON.stringify(brokenFailed)}`);

    const expected = {
      posts: [1, 1],
      inits: 1,
      answers: [[okToolResult(0, { ok: true, attempt: 1 }).result], [FIX3_SESSION_EXPIRED]],
    };
    assert.deepEqual(clean, expected, 'clean end');
    assert.deepEqual(broken, clean, 'break answers every held ID as the clean end does');
    const heldError = sessionNotSupportedRpc(0).result;
    assert.deepEqual(cleanFailed, {
      posts: [1, 1],
      inits: 1,
      answers: [[okToolResult(0, { ok: true, attempt: 1 }).result], [heldError]],
    }, 'clean end, reset fails');
    assert.deepEqual(brokenFailed, cleanFailed, 'break, reset fails');
  });

  test(`fix3 (b) ${tool}: the held session error of ${tool}, then a break before the doctor answer answers ${tool} as at the clean end`, async (t) => {
    const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
    const fx = fix3Fixture(fake);
    await fix3Handshake(bridge, fx, 1);

    const clean = await fix3Run(bridge, fx, { doctorId: 821, onceId: 822, tool, stream: 'b', end: 'clean' });
    const broken = await fix3Run(bridge, fx, { doctorId: 823, onceId: 824, tool, stream: 'b', end: 'break' });
    t.diagnostic(`fix3 (b) ${tool}: clean=${JSON.stringify(clean)} break=${JSON.stringify(broken)}`);
    const expected = { posts: [1, 1], inits: 1, answers: [[NO_ANSWER_ERROR], [FIX3_SESSION_EXPIRED]] };
    assert.deepEqual(clean, expected, 'clean end');
    assert.deepEqual(broken, expected, 'break: the held ID as at the clean end, doctor gets the no answer error');
  });

  test(`fix3 (c) ${tool}: the held session error of doctor, then a break answers doctor as at the clean end and ${tool} with no answer`, async (t) => {
    const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
    const fx = fix3Fixture(fake);
    await fix3Handshake(bridge, fx, 1);

    const clean = await fix3Run(bridge, fx, { doctorId: 831, onceId: 832, tool, stream: 'c', end: 'clean' });
    const broken = await fix3Run(bridge, fx, { doctorId: 833, onceId: 834, tool, stream: 'c', end: 'break' });
    t.diagnostic(`fix3 (c) ${tool}: clean=${JSON.stringify(clean)} break=${JSON.stringify(broken)}`);
    const expected = { posts: [1, 1], inits: 1, answers: [[FIX3_SESSION_EXPIRED], [NO_ANSWER_ERROR]] };
    assert.deepEqual(clean, expected, 'clean end');
    assert.deepEqual(broken, expected, 'break');
  });

  test(`fix3 (d) ${tool}: every member held, nothing written, then a break resets and resends once as at the clean end`, async (t) => {
    const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
    const fx = fix3Fixture(fake);
    await fix3Handshake(bridge, fx, 1);

    const clean = await fix3Run(bridge, fx, { doctorId: 841, onceId: 842, tool, stream: 'd', end: 'clean' });
    const broken = await fix3Run(bridge, fx, { doctorId: 843, onceId: 844, tool, stream: 'd', end: 'break' });
    t.diagnostic(`fix3 (d) ${tool}: clean=${JSON.stringify(clean)} break=${JSON.stringify(broken)}`);
    const resent = okToolResult(0, { ok: true, attempt: 2 }).result;
    const expected = { posts: [2, 2], inits: 1, answers: [[resent], [resent]] };
    assert.deepEqual(clean, expected, 'clean end');
    assert.deepEqual(broken, expected, 'break');
  });
}

// Rework 4 (fix4): a cancelled foragent_listen or foragent_wait_for_next_message is never part of a
// resend after a session reset. The fixture answers both members of a batch with session_not_supported,
// keeps the stream open until it has seen the notifications/cancelled POST of the cancelled ID (or, for
// (e), holds the internal initialize until then), and only then ends or breaks the stream. It counts
// every POST. A sentinel request answered after the outcome closes each run, so no run waits on a timer.
function fix4Fixture(fake) {
  const state = { valid: null, inits: 0, failInit: false, holdInitFor: null, firstInitialized: null };
  const plans = new Map();
  const posts = new Map();
  const events = new Set();
  const waiters = [];
  let firstInitializedResolve;
  state.firstInitialized = new Promise((resolve) => { firstInitializedResolve = resolve; });

  const fire = (name) => {
    events.add(name);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (events.has(waiters[i].name)) {
        waiters[i].resolve();
        waiters.splice(i, 1);
      }
    }
  };
  const when = (name) => (events.has(name) ? Promise.resolve() : new Promise((resolve) => waiters.push({ name, resolve })));
  const write = (res, msg) => new Promise((resolve) => res.write(`event: message\ndata: ${JSON.stringify(msg)}\n\n`, resolve));

  fake.setMcpHandler(async ({ req, res, message, sendJson, nextSessionId }) => {
    if (req.method !== 'POST') return false;
    const items = Array.isArray(message) ? message : [message];
    for (const item of items) {
      if (item?.id !== undefined) posts.set(item.id, (posts.get(item.id) || 0) + 1);
    }
    if (message?.method === 'initialize') {
      state.inits += 1;
      if (state.holdInitFor !== null) {
        const rid = state.holdInitFor;
        state.holdInitFor = null;
        fire(`init-held:${rid}`);
        await when(`cancel:${rid}`); // the internal initialize waits until the cancellation has arrived
      }
      if (state.failInit) {
        sendJson(200, { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Initialize failed' } });
        return;
      }
      state.valid = nextSessionId();
      sendJson(200, {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
      }, { 'Mcp-Session-Id': state.valid });
      return;
    }
    if (message?.method === 'notifications/initialized') {
      firstInitializedResolve();
      res.writeHead(202);
      res.end();
      return;
    }
    if (message?.method === 'notifications/cancelled') {
      res.writeHead(202);
      res.end();
      fire(`cancel:${message.params?.requestId}`);
      return;
    }
    if (!Array.isArray(message)) {
      if (message?.method !== 'tools/call') return false;
      sendJson(200, okToolResult(message.id, { ok: true, sentinel: true }));
      return;
    }
    const [firstReq, secondReq] = message;
    const plan = plans.get(firstReq?.id);
    if (!plan) return false;
    if (posts.get(firstReq.id) > 1) {
      sendJson(200, [okToolResult(firstReq.id, { ok: true, attempt: 2 }), okToolResult(secondReq.id, { ok: true, attempt: 2 })]);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    await write(res, sessionNotSupportedRpc(firstReq.id));
    await write(res, sessionNotSupportedRpc(secondReq.id));
    fire(`held:${firstReq.id}`);
    if (plan.waitFor !== null) await when(`cancel:${plan.waitFor}`);
    if (plan.end === 'clean') {
      res.end();
    } else {
      res.socket?.end(); // the stream breaks: the connection closes before the end of the body
    }
  });
  return { state, plans, posts, when };
}

async function fix4Handshake(bridge, fx, id) {
  bridge.send({ ...INIT_REQUEST, id });
  const res = await bridge.waitForId(id);
  assert.equal(res.error, undefined, `handshake ${id}`);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await fx.state.firstInitialized;
}

// Sends one batch [first, second], cancels cancelId while both session errors are held (or, with
// duringReset, while the internal initialize is held), then waits for the answer of the other member
// and for a sentinel. Returns the fixture's POST counts, the re-initializes and every answer per ID.
async function fix4Run(bridge, fx, { ids: [firstId, secondId], names: [firstName, secondName], cancelId, end, duringReset = false, sentinelId }) {
  fx.plans.set(firstId, { end, waitFor: duringReset ? null : cancelId });
  if (duringReset) fx.state.holdInitFor = cancelId;
  const initsBefore = fx.state.inits;
  bridge.send([toolCall(firstId, firstName), toolCall(secondId, secondName)]);
  await fx.when(duringReset ? `init-held:${cancelId}` : `held:${firstId}`);
  bridge.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: cancelId } });
  const otherId = cancelId === firstId ? secondId : firstId;
  await bridge.waitForId(otherId, 4_000);
  // Whatever this batch still writes comes before the answer of a request sent after its outcome.
  bridge.send(toolCall(sentinelId, 'foragent_get_room', { roomId: 'r1' }));
  await bridge.waitForId(sentinelId, 4_000);
  return {
    posts: [fx.posts.get(firstId), fx.posts.get(secondId)],
    inits: fx.state.inits - initsBefore,
    answers: [firstId, secondId].map((rid) => bridge.messages.filter((m) => m.id === rid).map((m) => m.error ?? m.result)),
  };
}

const FIX4_RESENT = okToolResult(0, { ok: true, attempt: 2 }).result;
const FIX4_HELD = sessionNotSupportedRpc(0).result;

for (const tool of SEND_ONCE_TOOLS) {
  test(`fix4 (a) (b) ${tool}: cancelled while both session errors are held, then a break or a clean end, the batch is posted once`, async (t) => {
    const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
    const fx = fix4Fixture(fake);
    await fix4Handshake(bridge, fx, 1);
    const names = ['foragent_doctor', tool];

    const runs = {};
    let n = 900;
    for (const end of ['break', 'clean']) {
      runs[end] = await fix4Run(bridge, fx, { ids: [n + 1, n + 2], names, cancelId: n + 2, end, sentinelId: n + 3 });
      n += 10;
    }
    // The reset fails: doctor gets the held server error.
    for (const end of ['break', 'clean']) {
      fx.state.failInit = true;
      runs[`${end} reset fails`] = await fix4Run(bridge, fx, { ids: [n + 1, n + 2], names, cancelId: n + 2, end, sentinelId: n + 3 });
      fx.state.failInit = false;
      await fix4Handshake(bridge, fx, n + 4);
      n += 10;
    }
    t.diagnostic(`fix4 (a) (b) ${tool}: ${JSON.stringify(runs)}`);

    for (const [name, run] of Object.entries(runs)) {
      assert.deepEqual(run.posts, [1, 1], `fix4 ${name} ${tool}: the batch is posted once (no second POST of the batch)`);
    }
    assert.deepEqual(runs.break, { posts: [1, 1], inits: 1, answers: [[FIX3_SESSION_EXPIRED], []] }, '(a) break');
    assert.deepEqual(runs.clean, runs.break, '(b) clean end twin');
    assert.deepEqual(runs['break reset fails'], { posts: [1, 1], inits: 1, answers: [[FIX4_HELD], []] }, '(a) break, reset fails');
    assert.deepEqual(runs['clean reset fails'], runs['break reset fails'], '(b) clean end, reset fails');
  });

  test(`fix4 (c) ${tool}: control, doctor cancelled alone while both are held, clean end and break reset and resend once`, async (t) => {
    const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
    const fx = fix4Fixture(fake);
    await fix4Handshake(bridge, fx, 1);
    const names = ['foragent_doctor', tool];

    const clean = await fix4Run(bridge, fx, { ids: [941, 942], names, cancelId: 941, end: 'clean', sentinelId: 943 });
    const broken = await fix4Run(bridge, fx, { ids: [951, 952], names, cancelId: 951, end: 'break', sentinelId: 953 });
    t.diagnostic(`fix4 (c) ${tool}: clean=${JSON.stringify(clean)} break=${JSON.stringify(broken)}`);
    const expected = { posts: [2, 2], inits: 1, answers: [[], [FIX4_RESENT]] };
    assert.deepEqual(clean, expected, 'clean end');
    assert.deepEqual(broken, expected, 'break');
  });

  test(`fix4 (e) ${tool}: cancelled while the reset is in flight, the batch is posted once`, async (t) => {
    const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
    const fx = fix4Fixture(fake);
    await fix4Handshake(bridge, fx, 1);
    const names = ['foragent_doctor', tool];

    const clean = await fix4Run(bridge, fx, { ids: [961, 962], names, cancelId: 962, end: 'clean', duringReset: true, sentinelId: 963 });
    const broken = await fix4Run(bridge, fx, { ids: [971, 972], names, cancelId: 972, end: 'break', duringReset: true, sentinelId: 973 });
    t.diagnostic(`fix4 (e) ${tool}: clean=${JSON.stringify(clean)} break=${JSON.stringify(broken)}`);
    assert.deepEqual(clean.posts, [1, 1], `fix4 (e) clean ${tool}: the batch is posted once (no second POST of the batch)`);
    assert.deepEqual(broken.posts, [1, 1], `fix4 (e) break ${tool}: the batch is posted once (no second POST of the batch)`);
    const expected = { posts: [1, 1], inits: 1, answers: [[FIX3_SESSION_EXPIRED], []] };
    assert.deepEqual(clean, expected, 'clean end');
    assert.deepEqual(broken, expected, 'break');
  });
}

test('fix4 (d) control for R6: foragent_doctor and foragent_get_room both held, one cancelled, clean end resets and resends as on 9b458223', async (t) => {
  const { fake, bridge } = await setup(t, { bridgeOptions: QUICK_RETRIES });
  const fx = fix4Fixture(fake);
  await fix4Handshake(bridge, fx, 1);
  const names = ['foragent_doctor', 'foragent_get_room'];

  const doctorCancelled = await fix4Run(bridge, fx, { ids: [981, 982], names, cancelId: 981, end: 'clean', sentinelId: 983 });
  const roomCancelled = await fix4Run(bridge, fx, { ids: [991, 992], names, cancelId: 992, end: 'clean', sentinelId: 993 });
  t.diagnostic(`fix4 (d): doctor cancelled=${JSON.stringify(doctorCancelled)} get_room cancelled=${JSON.stringify(roomCancelled)}`);
  assert.deepEqual(doctorCancelled, { posts: [2, 2], inits: 1, answers: [[], [FIX4_RESENT]] }, 'doctor cancelled');
  assert.deepEqual(roomCancelled, { posts: [2, 2], inits: 1, answers: [[FIX4_RESENT], []] }, 'get_room cancelled');
});

// Bundle 12-19 (N-d through N-i): OAuth cancellation wiring and send-once replay guards.
function oauthStoreKey(mcpUrl) {
  return createHash('sha256').update(mcpUrl).digest('hex');
}

function writeOAuthStore(storePath, mcpUrl, entry) {
  writeFileSync(storePath, `${JSON.stringify({ [oauthStoreKey(mcpUrl)]: entry }, null, 2)}\n`, { mode: 0o600 });
}

function createBarrierBus() {
  const fired = new Set();
  const waiters = [];
  return {
    fire(name) {
      fired.add(name);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (fired.has(waiters[i].name)) {
          waiters[i].resolve();
          waiters.splice(i, 1);
        }
      }
    },
    when(name, timeoutMs = 4_000) {
      if (fired.has(name)) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.timer === timer);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for event "${name}"`));
        }, timeoutMs);
        timer.unref?.();
        waiters.push({
          name,
          timer,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      });
    },
  };
}

async function startOAuthBridgeServer(t, handlers = {}) {
  const counts = { prm: 0, as: 0, register: 0, token: 0, mcp: 0 };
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
      sendJson(200, {
        resource: `${origin}/mcp`,
        authorization_servers: [`${origin}/`],
        scopes_supported: ['foragent:read', 'foragent:call', 'foragent:receive'],
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      counts.as += 1;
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
      if (handlers.register) return handlers.register({ req, res, origin, body, sendJson });
      sendJson(503, { error: 'server_error' });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      counts.token += 1;
      if (handlers.token) return handlers.token({ req, res, origin, body, sendJson });
      sendJson(200, {
        access_token: `tok-refreshed-${counts.token}`,
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: `ref-rotated-${counts.token}`,
      });
      return;
    }
    if (url.pathname === '/mcp') {
      counts.mcp += 1;
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      let message = null;
      if (body) {
        try { message = JSON.parse(body); } catch {}
      }
      if (handlers.mcp) {
        const handled = await handlers.mcp({
          req,
          res,
          origin,
          body,
          message,
          bearer: (req.headers.authorization || '').replace(/^Bearer /, ''),
          sessionId: req.headers['mcp-session-id'] || null,
          sendJson,
        });
        if (handled !== false) return;
      }
      if (message?.method === 'initialize') {
        sendJson(200, {
          jsonrpc: '2.0',
          id: message.id,
          result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
        }, { 'Mcp-Session-Id': 'oauth-sess-1' });
        return;
      }
      if (message?.method === 'notifications/initialized' || message?.method === 'notifications/cancelled') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (message && !Array.isArray(message) && message.id !== undefined) {
        sendJson(200, okToolResult(message.id, { ok: true, id: message.id }));
        return;
      }
      res.writeHead(404);
      res.end('Unhandled');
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

function startOAuthBridgeProcess(t, mcpUrl, storePath, { bridgeOptions = {} } = {}) {
  const env = { ...process.env };
  for (const name of UNSET) delete env[name];
  env.FORAGENT_NO_BROWSER = '1';
  env.FORAGENT_AUTH_FILE = storePath;

  const script = `
    import { runStdioBridge } from ${JSON.stringify(bridgePath)};
    process.on('unhandledRejection', (err) => {
      if (process.connected) {
        process.send({ type: 'unhandledRejection', message: err instanceof Error ? err.message : String(err) });
      }
    });
    const run = runStdioBridge(${JSON.stringify({ mcpUrl, storePath, ...bridgeOptions })});
    process.stdin.on('data', () => {
      setImmediate(() => {
        if (process.connected) process.send({ type: 'stdin-processed' });
      });
    });
    await run;
    if (process.connected) process.send({ type: 'bridge-returned' });
  `;

  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  const messages = [];
  const waiters = [];
  const unhandledRejections = [];
  const processedWaiters = [];
  let stdoutBuf = '';
  let stderr = '';
  let resolveBridgeReturned;
  const bridgeReturned = new Promise((resolve) => { resolveBridgeReturned = resolve; });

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

  child.on('message', (msg) => {
    if (msg?.type === 'unhandledRejection') {
      unhandledRejections.push(msg.message);
    } else if (msg?.type === 'stdin-processed') {
      const next = processedWaiters.shift();
      if (next) next();
    } else if (msg?.type === 'bridge-returned') {
      resolveBridgeReturned();
    }
  });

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

  const handle = {
    child,
    messages,
    unhandledRejections,
    bridgeReturned,
    stderr: () => stderr,
    send(payload) {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    },
    sendRaw(line) {
      child.stdin.write(`${line}\n`);
    },
    sendAndWaitProcessed(payload, timeoutMs = 4_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for stdin-processed; stderr=${stderr}`));
        }, timeoutMs);
        timer.unref?.();
        processedWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      });
    },
    waitFor(predicate, timeoutMs = 4_000, label = 'condition') {
      if (predicate(messages)) return Promise.resolve(messages);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.timer === timer);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for ${label}. Got ${JSON.stringify(messages)}; stderr=${stderr}`));
        }, timeoutMs);
        timer.unref?.();
        waiters.push({ predicate, resolve, timer });
      });
    },
    waitForId(id, timeoutMs = 4_000) {
      return this.waitFor((msgs) => msgs.some((m) => m.id === id), timeoutMs, `response id=${id}`)
        .then((msgs) => msgs.find((m) => m.id === id));
    },
    endStdin() {
      child.stdin.end();
    },
    async close(timeoutMs = 3_000) {
      if (child.exitCode === null) {
        if (!child.stdin.writableEnded) child.stdin.end();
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

  t.after(async () => {
    await handle.close(1_000);
  });
  return handle;
}

test('N-d: cancel during initial or 401 ensureAccessToken stops cleanly while stdin stays open and /token hangs', async (t) => {
  // 1. Initial ensureAccessToken cancelled while /token is held and later fails 503 (stdin stays open throughout).
  {
    const bus = createBarrierBus();
    let releaseToken;
    const tokenGate = new Promise((resolve) => { releaseToken = resolve; });
    let tokenResponded = false;
    let cancelPosts = 0;
    const srv = await startOAuthBridgeServer(t, {
      mcp({ res, message }) {
        if (message?.method === 'notifications/cancelled' && message.params?.requestId === 1001) {
          cancelPosts += 1;
          bus.fire('second-cancel-received');
          res.writeHead(202);
          res.end();
          return true;
        }
        return false;
      },
      async token({ sendJson }) {
        bus.fire('token-held');
        await tokenGate;
        sendJson(503, { error: 'server_error' });
        tokenResponded = true;
        bus.fire('token-responded');
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'foragent-nd-init-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'bridge-auth.json');
    writeOAuthStore(storePath, srv.mcpUrl, {
      clientId: 'client-nd',
      accessToken: 'expired-tok',
      refreshToken: 'refresh-nd',
      expiresAt: 1,
    });
    const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath, {
      bridgeOptions: { timeouts: { shutdownDrainMs: 2_000 } },
    });

    bridge.send(toolCall(1001, 'foragent_doctor'));
    await bus.when('token-held');
    await bridge.sendAndWaitProcessed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1001 } });
    assert.equal(cancelPosts, 0, 'N-d initial: first cancel must abort awaiting-auth op without posting cancel to /mcp');

    // While /token is STILL hanging and stdin is STILL open, seed a cached token and send a second cancel:
    // it reaches /mcp only if request 1001 already exited sendHttp and cleared activeByRequestId on the first cancel.
    writeOAuthStore(storePath, srv.mcpUrl, {
      clientId: 'client-nd',
      accessToken: 'probe-cached-tok',
      refreshToken: 'refresh-nd',
      expiresAt: Date.now() + 3_600_000,
    });
    bridge.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1001 } });
    await bus.when('second-cancel-received', 1_500);
    assert.equal(cancelPosts, 1, 'N-d initial: second cancel reached /mcp while /token was still hanging');
    assert.equal(tokenResponded, false, 'N-d initial: /token must still be unresolved when op exit is proven');
    assert.equal(bridge.child.exitCode, null, 'N-d initial: bridge stays open while proving cancellation');

    await pause(40);
    releaseToken();
    await bus.when('token-responded');
    await pause(40);

    // Bridge stays responsive on open stdin after late 503 rejection, with 0 frames for 1001 and 0 unhandledRejections.
    bridge.sendRaw('{');
    await bridge.waitFor((msgs) => msgs.some((m) => m.id === null && m.error?.code === -32700), 2_000, 'parse error');
    assert.equal(bridge.child.exitCode, null, 'N-d initial: stdin still open after 503 settlement');
    assert.equal(bridge.messages.filter((m) => m.id === 1001).length, 0, 'N-d initial: 0 stdout frames for cancelled ID');
    assert.deepEqual(bridge.unhandledRejections, [], 'N-d initial: 0 unhandledRejection events');
    assert.equal(bridge.stderr().includes('OAuth token request failed'), false, `N-d initial: no 503 error logged (stderr=${bridge.stderr()})`);
    assert.equal(srv.counts.register, 0, 'N-d initial: 0 /register calls');

    const exit = await bridge.close(2_000);
    assert.equal(exit.code, 0, `N-d initial: clean exit (stderr=${bridge.stderr()})`);
  }

  // 2. 401 refresh cancelled while /token is held and later fails 503 (stdin stays open throughout).
  {
    const bus = createBarrierBus();
    let releaseToken;
    const tokenGate = new Promise((resolve) => { releaseToken = resolve; });
    let tokenResponded = false;
    let cancelPosts = 0;
    const srv = await startOAuthBridgeServer(t, {
      mcp({ origin, res, message, sendJson }) {
        if (message?.method === 'notifications/cancelled' && message.params?.requestId === 1002) {
          cancelPosts += 1;
          bus.fire('second-cancel-received');
          res.writeHead(202);
          res.end();
          return true;
        }
        if (message?.id === 1002) {
          sendJson(401, { error: 'invalid_token' }, {
            'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
          });
          return true;
        }
        return false;
      },
      async token({ sendJson }) {
        bus.fire('token-held');
        await tokenGate;
        sendJson(503, { error: 'server_error' });
        tokenResponded = true;
        bus.fire('token-responded');
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'foragent-nd-401-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'bridge-auth.json');
    writeOAuthStore(storePath, srv.mcpUrl, {
      clientId: 'client-nd-401',
      accessToken: 'stale-tok',
      refreshToken: 'refresh-nd-401',
      expiresAt: Date.now() + 3_600_000,
    });
    const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath, {
      bridgeOptions: { timeouts: { shutdownDrainMs: 2_000 } },
    });

    bridge.send(toolCall(1002, 'foragent_doctor'));
    await bus.when('token-held');
    await bridge.sendAndWaitProcessed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1002 } });
    assert.equal(cancelPosts, 0, 'N-d 401: first cancel must abort awaiting-auth op without posting cancel to /mcp');

    // While /token is STILL hanging and stdin is STILL open, a second cancel reaches /mcp only because
    // request 1002 already exited its 401 refresh await and cleared activeByRequestId.
    bridge.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1002 } });
    await bus.when('second-cancel-received', 1_500);
    assert.equal(cancelPosts, 1, 'N-d 401: second cancel reached /mcp while /token was still hanging');
    assert.equal(tokenResponded, false, 'N-d 401: /token must still be unresolved when op exit is proven');
    assert.equal(bridge.child.exitCode, null, 'N-d 401: bridge stays open while proving cancellation');

    await pause(40);
    releaseToken();
    await bus.when('token-responded');
    await pause(40);

    bridge.sendRaw('{');
    await bridge.waitFor((msgs) => msgs.some((m) => m.id === null && m.error?.code === -32700), 2_000, 'parse error');
    assert.equal(bridge.child.exitCode, null, 'N-d 401: stdin still open after 503 settlement');
    assert.equal(bridge.messages.filter((m) => m.id === 1002).length, 0, 'N-d 401: 0 stdout frames for cancelled ID');
    assert.deepEqual(bridge.unhandledRejections, [], 'N-d 401: 0 unhandledRejection events');
    assert.equal(bridge.stderr().includes('OAuth token request failed'), false, `N-d 401: no 503 error logged (stderr=${bridge.stderr()})`);
    assert.equal(srv.counts.register, 0, 'N-d 401: 0 /register calls');

    const exit = await bridge.close(2_000);
    assert.equal(exit.code, 0, `N-d 401: clean exit (stderr=${bridge.stderr()})`);
  }

  // 3. Live bridge proves cancellation before refresh fails 503, then stays healthy for follow-up requests.
  {
    const bus = createBarrierBus();
    let releaseFirstToken;
    const firstTokenGate = new Promise((resolve) => { releaseFirstToken = resolve; });
    let tokenCalls = 0;
    let firstTokenResponded = false;
    let cancelPosts = 0;
    const srv = await startOAuthBridgeServer(t, {
      mcp({ res, message }) {
        if (message?.method === 'notifications/cancelled' && message.params?.requestId === 1003) {
          cancelPosts += 1;
          bus.fire('second-cancel-received');
          res.writeHead(202);
          res.end();
          return true;
        }
        return false;
      },
      async token({ sendJson }) {
        tokenCalls += 1;
        if (tokenCalls === 1) {
          bus.fire('token-held');
          await firstTokenGate;
          sendJson(503, { error: 'server_error' });
          firstTokenResponded = true;
          bus.fire('token-responded');
          return;
        }
        sendJson(200, {
          access_token: 'tok-recovered',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'refresh-recovered',
        });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'foragent-nd-live-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'bridge-auth.json');
    writeOAuthStore(storePath, srv.mcpUrl, {
      clientId: 'client-nd-live',
      accessToken: 'expired-tok',
      refreshToken: 'refresh-nd-live',
      expiresAt: 1,
    });
    const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath);

    bridge.send(toolCall(1003, 'foragent_doctor'));
    await bus.when('token-held');
    await bridge.sendAndWaitProcessed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1003 } });
    assert.equal(cancelPosts, 0, 'N-d live: first cancel must abort awaiting-auth op without posting cancel to /mcp');

    writeOAuthStore(storePath, srv.mcpUrl, {
      clientId: 'client-nd-live',
      accessToken: 'probe-cached-live',
      refreshToken: 'refresh-nd-live',
      expiresAt: Date.now() + 3_600_000,
    });
    bridge.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1003 } });
    await bus.when('second-cancel-received', 1_500);
    assert.equal(cancelPosts, 1, 'N-d live: second cancel reached /mcp while /token #1 was still hanging');
    assert.equal(firstTokenResponded, false, 'N-d live: /token #1 must still be unresolved when op exit is proven');

    writeOAuthStore(storePath, srv.mcpUrl, {
      clientId: 'client-nd-live',
      accessToken: 'expired-tok',
      refreshToken: 'refresh-nd-live',
      expiresAt: 1,
    });
    await pause(40);
    releaseFirstToken();
    await bus.when('token-responded');
    await pause(40);

    bridge.send(toolCall(1004, 'foragent_doctor'));
    const okRes = await bridge.waitForId(1004);
    assert.equal(okRes.error, undefined, 'N-d live: follow-up request succeeds');
    assert.equal(tokenCalls, 2, 'N-d live: second /token call succeeded after first 503');
    assert.equal(bridge.messages.filter((m) => m.id === 1003).length, 0, 'N-d live: 0 stdout frames for cancelled ID');
    assert.deepEqual(bridge.unhandledRejections, [], 'N-d live: 0 unhandledRejection events');
    assert.equal(bridge.stderr().includes('OAuth token request failed'), false, `N-d live: no 503 error logged (stderr=${bridge.stderr()})`);
    assert.equal(srv.counts.register, 0, 'N-d live: 0 /register calls');

    const exit = await bridge.close(2_000);
    assert.equal(exit.code, 0, `N-d live: clean exit (stderr=${bridge.stderr()})`);
  }
});

test('N-e: 12-19 P2.6 batch [listen/wait, doctor] cancelled during post-reset token refresh posts once (404 and SSE session_not_supported)', async (t) => {
  const scenarios = [
    { name: '404 + foragent_listen', mode: '404', tool: 'foragent_listen', ids: [1101, 1102], sentinel: 1103 },
    { name: 'SSE session_not_supported + foragent_listen', mode: 'sse', tool: 'foragent_listen', ids: [1111, 1112], sentinel: 1113 },
    { name: 'SSE session_not_supported + foragent_wait_for_next_message', mode: 'sse', tool: 'foragent_wait_for_next_message', ids: [1121, 1122], sentinel: 1123 },
  ];

  for (const sc of scenarios) {
    const bus = createBarrierBus();
    let releaseToken;
    const tokenGate = new Promise((resolve) => { releaseToken = resolve; });
    let initCalls = 0;
    let batchPosts = 0;
    const dir = mkdtempSync(join(tmpdir(), 'foragent-ne-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'bridge-auth.json');

    let serverMcpUrl;
    const srv = await startOAuthBridgeServer(t, {
      mcp({ res, message, sendJson }) {
        if (message?.method === 'initialize') {
          initCalls += 1;
          sendJson(200, {
            jsonrpc: '2.0',
            id: message.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
          }, { 'Mcp-Session-Id': `sess-ne-${initCalls}` });
          return true;
        }
        if (message?.method === 'notifications/initialized') {
          if (initCalls === 1) {
            bus.fire('init-1-done');
          } else if (initCalls === 2) {
            // Expire cached token right as resetSession completes so top-of-loop ensureAccessToken refreshes.
            writeOAuthStore(storePath, serverMcpUrl, {
              clientId: 'client-ne',
              accessToken: 'tok-ne-1',
              refreshToken: 'ref-ne-1',
              expiresAt: 1,
            });
          }
          res.writeHead(202);
          res.end();
          return true;
        }
        if (Array.isArray(message)) {
          batchPosts += 1;
          if (batchPosts === 1) {
            if (sc.mode === '404') {
              sendJson(404, { jsonrpc: '2.0', error: { code: -32000, message: 'Session not found' }, id: null });
            } else {
              res.writeHead(200, { 'Content-Type': 'text/event-stream' });
              res.write(`event: message\ndata: ${JSON.stringify(sessionNotSupportedRpc(message[0].id))}\n\n`);
              res.write(`event: message\ndata: ${JSON.stringify(sessionNotSupportedRpc(message[1].id))}\n\n`);
              res.end();
            }
            return true;
          }
          sendJson(200, [
            okToolResult(message[0].id, { ok: true, attempt: 2 }),
            okToolResult(message[1].id, { ok: true, attempt: 2 }),
          ]);
          return true;
        }
        return false;
      },
      async token({ sendJson }) {
        bus.fire('token-held');
        await tokenGate;
        sendJson(200, {
          access_token: 'tok-ne-2',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'ref-ne-2',
        });
      },
    });
    serverMcpUrl = srv.mcpUrl;
    writeOAuthStore(storePath, srv.mcpUrl, {
      clientId: 'client-ne',
      accessToken: 'tok-ne-1',
      refreshToken: 'ref-ne-1',
      expiresAt: Date.now() + 3_600_000,
    });

    const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath, { bridgeOptions: QUICK_RETRIES });
    bridge.send({ ...INIT_REQUEST, id: sc.ids[0] - 1 });
    await bridge.waitForId(sc.ids[0] - 1);
    bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await bus.when('init-1-done');

    const [onceId, doctorId] = sc.ids;
    bridge.send([toolCall(onceId, sc.tool), toolCall(doctorId, 'foragent_doctor')]);
    await bus.when('token-held');
    await bridge.sendAndWaitProcessed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: onceId } });
    releaseToken();

    const doctorRes = await bridge.waitForId(doctorId);
    bridge.send(toolCall(sc.sentinel, 'foragent_get_room', { roomId: 'r1' }));
    await bridge.waitForId(sc.sentinel);

    assert.equal(batchPosts, 1, `N-e (${sc.name}): must POST tool batch once`);
    assert.deepEqual(doctorRes, { jsonrpc: '2.0', id: doctorId, error: FIX3_SESSION_EXPIRED }, `N-e (${sc.name}): doctor gets session expired`);
    assert.equal(bridge.messages.filter((m) => m.id === onceId).length, 0, `N-e (${sc.name}): cancelled send-once id gets no answer`);
  }

  // Failing 503 refresh after 404 session-reset while listen is cancelled: sibling still gets Session expired (not 503).
  {
    const bus = createBarrierBus();
    let releaseToken;
    const tokenGate = new Promise((resolve) => { releaseToken = resolve; });
    let initCalls = 0;
    let batchPosts = 0;
    let tokenCalls = 0;
    const dir = mkdtempSync(join(tmpdir(), 'foragent-ne-503-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'bridge-auth.json');
    let serverMcpUrl;

    const srv = await startOAuthBridgeServer(t, {
      mcp({ res, message, sendJson }) {
        if (message?.method === 'initialize') {
          initCalls += 1;
          sendJson(200, {
            jsonrpc: '2.0',
            id: message.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
          }, { 'Mcp-Session-Id': `sess-ne503-${initCalls}` });
          return true;
        }
        if (message?.method === 'notifications/initialized') {
          if (initCalls === 1) {
            bus.fire('init-1-done');
          } else if (initCalls === 2) {
            writeOAuthStore(storePath, serverMcpUrl, {
              clientId: 'client-ne-503',
              accessToken: 'tok-ne-503-1',
              refreshToken: 'ref-ne-503-1',
              expiresAt: 1,
            });
          }
          res.writeHead(202);
          res.end();
          return true;
        }
        if (Array.isArray(message)) {
          batchPosts += 1;
          if (batchPosts === 1) {
            sendJson(404, { jsonrpc: '2.0', error: { code: -32000, message: 'Session not found' }, id: null });
            return true;
          }
          sendJson(200, [
            okToolResult(message[0].id, { ok: true, attempt: 2 }),
            okToolResult(message[1].id, { ok: true, attempt: 2 }),
          ]);
          return true;
        }
        return false;
      },
      async token({ sendJson }) {
        tokenCalls += 1;
        if (tokenCalls === 1) {
          bus.fire('token-held');
          await tokenGate;
          sendJson(503, { error: 'server_error' });
          return;
        }
        sendJson(200, {
          access_token: 'tok-ne-503-2',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'ref-ne-503-2',
        });
      },
    });
    serverMcpUrl = srv.mcpUrl;
    writeOAuthStore(storePath, srv.mcpUrl, {
      clientId: 'client-ne-503',
      accessToken: 'tok-ne-503-1',
      refreshToken: 'ref-ne-503-1',
      expiresAt: Date.now() + 3_600_000,
    });

    const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath, { bridgeOptions: QUICK_RETRIES });
    bridge.send({ ...INIT_REQUEST, id: 1130 });
    await bridge.waitForId(1130);
    bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await bus.when('init-1-done');

    bridge.send([toolCall(1131, 'foragent_listen'), toolCall(1132, 'foragent_doctor')]);
    await bus.when('token-held');
    await bridge.sendAndWaitProcessed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1131 } });
    releaseToken();

    const doctorRes = await bridge.waitForId(1132);
    bridge.send(toolCall(1133, 'foragent_get_room', { roomId: 'r1' }));
    await bridge.waitForId(1133);

    assert.equal(batchPosts, 1, 'N-e (404 + 503 refresh): must POST tool batch once');
    assert.deepEqual(doctorRes, { jsonrpc: '2.0', id: 1132, error: FIX3_SESSION_EXPIRED }, 'N-e (404 + 503 refresh): doctor gets session expired, not 503');
    assert.equal(bridge.messages.filter((m) => m.id === 1131).length, 0, 'N-e (404 + 503 refresh): cancelled listen gets no answer');
  }
});

test('N-f: batch [listen, doctor] getting 401 posts once when listen is cancelled (a) before 401 refresh or (b) during 401 refresh', async (t) => {
  // (a) Cancelled before 401 refresh starts
  {
    const bus = createBarrierBus();
    let release401;
    const gate401 = new Promise((resolve) => { release401 = resolve; });
    let batchPosts = 0;
    const srv = await startOAuthBridgeServer(t, {
      async mcp({ origin, message, sendJson }) {
        if (Array.isArray(message)) {
          batchPosts += 1;
          if (batchPosts === 1) {
            bus.fire('batch-arrived');
            await gate401;
            sendJson(401, { error: 'invalid_token' }, {
              'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
            });
            return true;
          }
          sendJson(200, [
            okToolResult(message[0].id, { ok: true, attempt: 2 }),
            okToolResult(message[1].id, { ok: true, attempt: 2 }),
          ]);
          return true;
        }
        return false;
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'foragent-nf-a-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'bridge-auth.json');
    writeOAuthStore(storePath, srv.mcpUrl, {
      clientId: 'client-nf-a',
      accessToken: 'tok-nf-a',
      refreshToken: 'ref-nf-a',
      expiresAt: Date.now() + 3_600_000,
    });
    const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath, { bridgeOptions: QUICK_RETRIES });

    bridge.send([toolCall(1201, 'foragent_listen'), toolCall(1202, 'foragent_doctor')]);
    await bus.when('batch-arrived');
    await bridge.sendAndWaitProcessed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1201 } });
    release401();

    const doctorRes = await bridge.waitForId(1202);
    bridge.send(toolCall(1203, 'foragent_get_room', { roomId: 'r1' }));
    await bridge.waitForId(1203);

    assert.equal(batchPosts, 1, 'N-f (a): must POST tool batch once');
    assert.equal(srv.counts.token, 0, 'N-f (a): must not start 401 refresh when send-once already cancelled');
    assert.deepEqual(doctorRes, { jsonrpc: '2.0', id: 1202, error: { code: -32000, message: 'Remote MCP HTTP 401' } });
    assert.equal(bridge.messages.filter((m) => m.id === 1201).length, 0, 'N-f (a): cancelled listen id gets no answer');
  }

  // (b) Cancelled while 401 refresh is in flight
  {
    const bus = createBarrierBus();
    let releaseToken;
    const tokenGate = new Promise((resolve) => { releaseToken = resolve; });
    let batchPosts = 0;
    const srv = await startOAuthBridgeServer(t, {
      mcp({ origin, message, sendJson }) {
        if (Array.isArray(message)) {
          batchPosts += 1;
          if (batchPosts === 1) {
            sendJson(401, { jsonrpc: '2.0', error: { code: -32000, message: 'Unauthorized' }, id: null }, {
              'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
            });
            return true;
          }
          sendJson(200, [
            okToolResult(message[0].id, { ok: true, attempt: 2 }),
            okToolResult(message[1].id, { ok: true, attempt: 2 }),
          ]);
          return true;
        }
        return false;
      },
      async token({ sendJson }) {
        bus.fire('token-held');
        await tokenGate;
        sendJson(200, {
          access_token: 'tok-nf-b-2',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'ref-nf-b-2',
        });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'foragent-nf-b-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'bridge-auth.json');
    writeOAuthStore(storePath, srv.mcpUrl, {
      clientId: 'client-nf-b',
      accessToken: 'tok-nf-b-1',
      refreshToken: 'ref-nf-b-1',
      expiresAt: Date.now() + 3_600_000,
    });
    const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath, { bridgeOptions: QUICK_RETRIES });

    bridge.send([toolCall(1211, 'foragent_listen'), toolCall(1212, 'foragent_doctor')]);
    await bus.when('token-held');
    await bridge.sendAndWaitProcessed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1211 } });
    releaseToken();

    const doctorRes = await bridge.waitForId(1212);
    bridge.send(toolCall(1213, 'foragent_get_room', { roomId: 'r1' }));
    await bridge.waitForId(1213);

    assert.equal(batchPosts, 1, 'N-f (b): must POST tool batch once');
    assert.deepEqual(doctorRes, { jsonrpc: '2.0', id: 1212, error: { code: -32000, message: 'Unauthorized' } });
    assert.equal(bridge.messages.filter((m) => m.id === 1211).length, 0, 'N-f (b): cancelled listen id gets no answer');
  }

  // (c) Cancelled while 401 refresh is in flight and /token then fails 503: sibling still gets original 401 (not 503).
  {
    const bus = createBarrierBus();
    let releaseToken;
    const tokenGate = new Promise((resolve) => { releaseToken = resolve; });
    let batchPosts = 0;
    const srv = await startOAuthBridgeServer(t, {
      mcp({ origin, message, sendJson }) {
        if (Array.isArray(message)) {
          batchPosts += 1;
          if (batchPosts === 1) {
            sendJson(401, { jsonrpc: '2.0', error: { code: -32000, message: 'Unauthorized' }, id: null }, {
              'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
            });
            return true;
          }
          sendJson(200, [
            okToolResult(message[0].id, { ok: true, attempt: 2 }),
            okToolResult(message[1].id, { ok: true, attempt: 2 }),
          ]);
          return true;
        }
        return false;
      },
      async token({ sendJson }) {
        bus.fire('token-held');
        await tokenGate;
        sendJson(503, { error: 'server_error' });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'foragent-nf-c-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'bridge-auth.json');
    writeOAuthStore(storePath, srv.mcpUrl, {
      clientId: 'client-nf-c',
      accessToken: 'tok-nf-c-1',
      refreshToken: 'ref-nf-c-1',
      expiresAt: Date.now() + 3_600_000,
    });
    const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath, { bridgeOptions: QUICK_RETRIES });

    bridge.send([toolCall(1221, 'foragent_listen'), toolCall(1222, 'foragent_doctor')]);
    await bus.when('token-held');
    await bridge.sendAndWaitProcessed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1221 } });
    releaseToken();

    const doctorRes = await bridge.waitForId(1222);
    bridge.send(toolCall(1223, 'foragent_get_room', { roomId: 'r1' }));
    await bridge.waitForId(1223);

    assert.equal(batchPosts, 1, 'N-f (c 401 + 503 refresh): must POST tool batch once');
    assert.deepEqual(doctorRes, { jsonrpc: '2.0', id: 1222, error: { code: -32000, message: 'Unauthorized' } }, 'N-f (c): doctor gets 401 error, not 503');
    assert.equal(bridge.messages.filter((m) => m.id === 1221).length, 0, 'N-f (c): cancelled listen id gets no answer');
  }
});

test('N-g: batch [listen, doctor] getting 429 posts once when listen is cancelled during 429 wait or during post-429 token refresh', async (t) => {
  // 1. Cancelled during 429 wait (Retry-After: 1)
  {
    const bus = createBarrierBus();
    let batchPosts = 0;
    const srv = await startOAuthBridgeServer(t, {
      mcp({ message, sendJson }) {
        if (Array.isArray(message)) {
          batchPosts += 1;
          if (batchPosts === 1) {
            sendJson(429, { jsonrpc: '2.0', error: { code: -32000, message: 'Rate limit exceeded' }, id: null }, {
              'Retry-After': '1',
            });
            bus.fire('429-sent');
            return true;
          }
          sendJson(200, [
            okToolResult(message[0].id, { ok: true, attempt: 2 }),
            okToolResult(message[1].id, { ok: true, attempt: 2 }),
          ]);
          return true;
        }
        return false;
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'foragent-ng-wait-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'bridge-auth.json');
    writeOAuthStore(storePath, srv.mcpUrl, {
      clientId: 'client-ng-1',
      accessToken: 'tok-ng-1',
      refreshToken: 'ref-ng-1',
      expiresAt: Date.now() + 3_600_000,
    });
    const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath, { bridgeOptions: QUICK_RETRIES });

    bridge.send([toolCall(1301, 'foragent_listen'), toolCall(1302, 'foragent_doctor')]);
    await bus.when('429-sent');
    await pause(100); // Ensure the bridge has finished reading the 429 body and entered waitWithCancel.
    await bridge.sendAndWaitProcessed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1301 } });

    const doctorRes = await bridge.waitForId(1302);
    bridge.send(toolCall(1303, 'foragent_get_room', { roomId: 'r1' }));
    await bridge.waitForId(1303);

    assert.equal(batchPosts, 1, 'N-g (429 wait): must POST tool batch once');
    assert.deepEqual(doctorRes, { jsonrpc: '2.0', id: 1302, error: { code: -32000, message: 'Rate limit exceeded' } });
    assert.equal(bridge.messages.filter((m) => m.id === 1301).length, 0, 'N-g (429 wait): cancelled listen id gets no answer');
  }

  // 2. Twin row: cancelled during token refresh right after 429 wait
  {
    const bus = createBarrierBus();
    let releaseToken;
    const tokenGate = new Promise((resolve) => { releaseToken = resolve; });
    let batchPosts = 0;
    const dir = mkdtempSync(join(tmpdir(), 'foragent-ng-refresh-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'bridge-auth.json');
    let serverMcpUrl;

    const srv = await startOAuthBridgeServer(t, {
      mcp({ message, sendJson }) {
        if (Array.isArray(message)) {
          batchPosts += 1;
          if (batchPosts === 1) {
            writeOAuthStore(storePath, serverMcpUrl, {
              clientId: 'client-ng-2',
              accessToken: 'tok-ng-2',
              refreshToken: 'ref-ng-2',
              expiresAt: 1,
            });
            sendJson(429, { jsonrpc: '2.0', error: { code: -32000, message: 'Rate limit exceeded' }, id: null }, {
              'Retry-After': '0',
            });
            return true;
          }
          sendJson(200, [
            okToolResult(message[0].id, { ok: true, attempt: 2 }),
            okToolResult(message[1].id, { ok: true, attempt: 2 }),
          ]);
          return true;
        }
        return false;
      },
      async token({ sendJson }) {
        bus.fire('token-held');
        await tokenGate;
        sendJson(200, {
          access_token: 'tok-ng-2-new',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'ref-ng-2-new',
        });
      },
    });
    serverMcpUrl = srv.mcpUrl;
    writeOAuthStore(storePath, srv.mcpUrl, {
      clientId: 'client-ng-2',
      accessToken: 'tok-ng-2',
      refreshToken: 'ref-ng-2',
      expiresAt: Date.now() + 3_600_000,
    });
    const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath, { bridgeOptions: QUICK_RETRIES });

    bridge.send([toolCall(1311, 'foragent_listen'), toolCall(1312, 'foragent_doctor')]);
    await bus.when('token-held');
    await bridge.sendAndWaitProcessed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1311 } });
    releaseToken();

    const doctorRes = await bridge.waitForId(1312);
    bridge.send(toolCall(1313, 'foragent_get_room', { roomId: 'r1' }));
    await bridge.waitForId(1313);

    assert.equal(batchPosts, 1, 'N-g (post-429 refresh): must POST tool batch once');
    assert.deepEqual(doctorRes, { jsonrpc: '2.0', id: 1312, error: { code: -32000, message: 'Rate limit exceeded' } });
    assert.equal(bridge.messages.filter((m) => m.id === 1311).length, 0, 'N-g (post-429 refresh): cancelled listen id gets no answer');
  }

  // 3. Failing 503 refresh after 429 wait while listen is cancelled: sibling still gets original 429 (not 503).
  {
    const bus = createBarrierBus();
    let releaseToken;
    const tokenGate = new Promise((resolve) => { releaseToken = resolve; });
    let batchPosts = 0;
    let tokenCalls = 0;
    const dir = mkdtempSync(join(tmpdir(), 'foragent-ng-503-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'bridge-auth.json');
    let serverMcpUrl;

    const srv = await startOAuthBridgeServer(t, {
      mcp({ message, sendJson }) {
        if (Array.isArray(message)) {
          batchPosts += 1;
          if (batchPosts === 1) {
            writeOAuthStore(storePath, serverMcpUrl, {
              clientId: 'client-ng-3',
              accessToken: 'tok-ng-3',
              refreshToken: 'ref-ng-3',
              expiresAt: 1,
            });
            sendJson(429, { jsonrpc: '2.0', error: { code: -32000, message: 'Rate limit exceeded' }, id: null }, {
              'Retry-After': '0',
            });
            return true;
          }
          sendJson(200, [
            okToolResult(message[0].id, { ok: true, attempt: 2 }),
            okToolResult(message[1].id, { ok: true, attempt: 2 }),
          ]);
          return true;
        }
        return false;
      },
      async token({ sendJson }) {
        tokenCalls += 1;
        if (tokenCalls === 1) {
          bus.fire('token-held');
          await tokenGate;
          sendJson(503, { error: 'server_error' });
          return;
        }
        sendJson(200, {
          access_token: 'tok-ng-3-new',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'ref-ng-3-new',
        });
      },
    });
    serverMcpUrl = srv.mcpUrl;
    writeOAuthStore(storePath, srv.mcpUrl, {
      clientId: 'client-ng-3',
      accessToken: 'tok-ng-3',
      refreshToken: 'ref-ng-3',
      expiresAt: Date.now() + 3_600_000,
    });
    const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath, { bridgeOptions: QUICK_RETRIES });

    bridge.send([toolCall(1321, 'foragent_listen'), toolCall(1322, 'foragent_doctor')]);
    await bus.when('token-held');
    await bridge.sendAndWaitProcessed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1321 } });
    releaseToken();

    const doctorRes = await bridge.waitForId(1322);
    bridge.send(toolCall(1323, 'foragent_get_room', { roomId: 'r1' }));
    await bridge.waitForId(1323);

    assert.equal(batchPosts, 1, 'N-g (429 + 503 refresh): must POST tool batch once');
    assert.deepEqual(doctorRes, { jsonrpc: '2.0', id: 1322, error: { code: -32000, message: 'Rate limit exceeded' } }, 'N-g (429 + 503 refresh): doctor gets 429 error, not 503');
    assert.equal(bridge.messages.filter((m) => m.id === 1321).length, 0, 'N-g (429 + 503 refresh): cancelled listen id gets no answer');
  }
});

test('N-h: control batch [listen, doctor] where doctor is cancelled during 401 refresh, 429 wait, or post-reset refresh replays and delivers listen', async (t) => {
  // 1. Doctor cancelled during 401 refresh
  {
    const bus = createBarrierBus();
    let releaseToken;
    const tokenGate = new Promise((resolve) => { releaseToken = resolve; });
    let batchPosts = 0;
    const srv = await startOAuthBridgeServer(t, {
      mcp({ origin, message, sendJson }) {
        if (Array.isArray(message)) {
          batchPosts += 1;
          if (batchPosts === 1) {
            sendJson(401, { error: 'invalid_token' }, {
              'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
            });
            return true;
          }
          sendJson(200, [
            okToolResult(message[0].id, { ok: true, replayed: '401' }),
            okToolResult(message[1].id, { ok: true, replayed: '401' }),
          ]);
          return true;
        }
        return false;
      },
      async token({ sendJson }) {
        bus.fire('token-held');
        await tokenGate;
        sendJson(200, { access_token: 'tok-nh-401-2', token_type: 'Bearer', expires_in: 3600, refresh_token: 'ref-nh-401-2' });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'foragent-nh-401-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'bridge-auth.json');
    writeOAuthStore(storePath, srv.mcpUrl, { clientId: 'c', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3_600_000 });
    const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath, { bridgeOptions: QUICK_RETRIES });

    bridge.send([toolCall(1401, 'foragent_listen'), toolCall(1402, 'foragent_doctor')]);
    await bus.when('token-held');
    await bridge.sendAndWaitProcessed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1402 } });
    releaseToken();

    const listenRes = await bridge.waitForId(1401);
    bridge.send(toolCall(1403, 'foragent_get_room', { roomId: 'r1' }));
    await bridge.waitForId(1403);

    assert.equal(batchPosts, 2, 'N-h (401): batch replays');
    assert.deepEqual(listenRes, okToolResult(1401, { ok: true, replayed: '401' }));
    assert.equal(bridge.messages.filter((m) => m.id === 1402).length, 0, 'N-h (401): cancelled doctor gets nothing');
  }

  // 2. Doctor cancelled during 429 wait
  {
    const bus = createBarrierBus();
    let batchPosts = 0;
    const srv = await startOAuthBridgeServer(t, {
      mcp({ message, sendJson }) {
        if (Array.isArray(message)) {
          batchPosts += 1;
          if (batchPosts === 1) {
            sendJson(429, { jsonrpc: '2.0', error: { code: -32000, message: 'Rate limit exceeded' }, id: null }, {
              'Retry-After': '1',
            });
            bus.fire('429-sent');
            return true;
          }
          sendJson(200, [
            okToolResult(message[0].id, { ok: true, replayed: '429' }),
            okToolResult(message[1].id, { ok: true, replayed: '429' }),
          ]);
          return true;
        }
        return false;
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'foragent-nh-429-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'bridge-auth.json');
    writeOAuthStore(storePath, srv.mcpUrl, { clientId: 'c', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3_600_000 });
    const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath, { bridgeOptions: QUICK_RETRIES });

    bridge.send([toolCall(1411, 'foragent_listen'), toolCall(1412, 'foragent_doctor')]);
    await bus.when('429-sent');
    await pause(100); // Ensure the bridge has entered waitWithCancel before cancelling doctor.
    await bridge.sendAndWaitProcessed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1412 } });

    const listenRes = await bridge.waitForId(1411);
    bridge.send(toolCall(1413, 'foragent_get_room', { roomId: 'r1' }));
    await bridge.waitForId(1413);

    assert.equal(batchPosts, 2, 'N-h (429): batch replays');
    assert.deepEqual(listenRes, okToolResult(1411, { ok: true, replayed: '429' }));
    assert.equal(bridge.messages.filter((m) => m.id === 1412).length, 0, 'N-h (429): cancelled doctor gets nothing');
  }

  // 3. Doctor cancelled during post-reset refresh
  {
    const bus = createBarrierBus();
    let releaseToken;
    const tokenGate = new Promise((resolve) => { releaseToken = resolve; });
    let initCalls = 0;
    let batchPosts = 0;
    const dir = mkdtempSync(join(tmpdir(), 'foragent-nh-reset-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'bridge-auth.json');
    let serverMcpUrl;

    const srv = await startOAuthBridgeServer(t, {
      mcp({ res, message, sendJson }) {
        if (message?.method === 'initialize') {
          initCalls += 1;
          sendJson(200, {
            jsonrpc: '2.0',
            id: message.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' } },
          }, { 'Mcp-Session-Id': `sess-nh-${initCalls}` });
          return true;
        }
        if (message?.method === 'notifications/initialized') {
          if (initCalls === 1) bus.fire('init-1-done');
          else if (initCalls === 2) {
            writeOAuthStore(storePath, serverMcpUrl, { clientId: 'c', accessToken: 't1', refreshToken: 'r1', expiresAt: 1 });
          }
          res.writeHead(202);
          res.end();
          return true;
        }
        if (Array.isArray(message)) {
          batchPosts += 1;
          if (batchPosts === 1) {
            sendJson(404, { jsonrpc: '2.0', error: { code: -32000, message: 'Session not found' }, id: null });
            return true;
          }
          sendJson(200, [
            okToolResult(message[0].id, { ok: true, replayed: 'reset' }),
            okToolResult(message[1].id, { ok: true, replayed: 'reset' }),
          ]);
          return true;
        }
        return false;
      },
      async token({ sendJson }) {
        bus.fire('token-held');
        await tokenGate;
        sendJson(200, { access_token: 'tok-nh-reset-2', token_type: 'Bearer', expires_in: 3600, refresh_token: 'ref-nh-reset-2' });
      },
    });
    serverMcpUrl = srv.mcpUrl;
    writeOAuthStore(storePath, srv.mcpUrl, { clientId: 'c', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3_600_000 });
    const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath, { bridgeOptions: QUICK_RETRIES });

    bridge.send({ ...INIT_REQUEST, id: 1420 });
    await bridge.waitForId(1420);
    bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await bus.when('init-1-done');

    bridge.send([toolCall(1421, 'foragent_listen'), toolCall(1422, 'foragent_doctor')]);
    await bus.when('token-held');
    await bridge.sendAndWaitProcessed({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1422 } });
    releaseToken();

    const listenRes = await bridge.waitForId(1421);
    bridge.send(toolCall(1423, 'foragent_get_room', { roomId: 'r1' }));
    await bridge.waitForId(1423);

    assert.equal(batchPosts, 2, 'N-h (reset): batch replays');
    assert.deepEqual(listenRes, okToolResult(1421, { ok: true, replayed: 'reset' }));
    assert.equal(bridge.messages.filter((m) => m.id === 1422).length, 0, 'N-h (reset): cancelled doctor gets nothing');
  }
});

test('N-i: 401 refresh failing with transient 503 on safeToRetry foragent_doctor does not retry loop (bridgeNoRetry)', async (t) => {
  let doctorPosts = 0;
  const srv = await startOAuthBridgeServer(t, {
    mcp({ origin, message, sendJson }) {
      if (message?.id === 1501) {
        doctorPosts += 1;
        sendJson(401, { error: 'invalid_token' }, {
          'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
        });
        return true;
      }
      return false;
    },
    token({ sendJson }) {
      sendJson(503, { error: 'temporarily_unavailable' });
    },
    register({ sendJson }) {
      sendJson(503, { error: 'temporarily_unavailable' });
    },
  });
  const dir = mkdtempSync(join(tmpdir(), 'foragent-ni-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'bridge-auth.json');
  writeOAuthStore(storePath, srv.mcpUrl, {
    clientId: 'client-ni',
    accessToken: 'stale-tok-ni',
    refreshToken: 'refresh-ni',
    expiresAt: Date.now() + 3_600_000,
  });
  const bridge = startOAuthBridgeProcess(t, srv.mcpUrl, storePath, { bridgeOptions: QUICK_RETRIES });

  bridge.send(toolCall(1501, 'foragent_doctor'));
  const res = await bridge.waitForId(1501);
  await pause(80);

  assert.equal(doctorPosts, 1, 'N-i: exactly 1 MCP POST');
  assert.equal(srv.counts.token, 1, 'N-i: exactly 1 /token POST');
  assert.equal(bridge.messages.filter((m) => m.id === 1501).length, 1, 'N-i: exactly 1 error response');
  assert.ok(res.error, 'N-i: response must be an error');
});
