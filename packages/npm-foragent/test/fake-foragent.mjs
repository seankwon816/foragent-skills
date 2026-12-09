// Local fake of the ForAgent authorization server and MCP endpoint. Tests only.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const SCOPES = ['foragent:read', 'foragent:call', 'foragent:receive'];

function base64Url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export async function startFakeForAgent() {
  const counts = { requests: 0, register: 0, authorize: 0, codeExchange: 0, refresh: 0, initialize: 0, delete: 0 };
  const clients = new Set();
  const codes = new Map();
  const accessTokens = new Set();
  const refreshTokens = new Map();
  const secrets = new Set();
  let decline = false;
  let mcpHandler = null;
  let sessionSeq = 0;

  const issue = (prefix) => {
    const value = `${prefix}_${randomBytes(12).toString('hex')}`;
    secrets.add(value);
    return value;
  };

  const server = createServer(async (req, res) => {
    counts.requests += 1;
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(req.url || '/', origin);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');

    if (req.method === 'GET' && url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      sendJson(res, 200, { resource: `${origin}/mcp`, authorization_servers: [`${origin}/`], scopes_supported: SCOPES });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      sendJson(res, 200, {
        issuer: `${origin}/`,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: SCOPES,
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/register') {
      counts.register += 1;
      const meta = JSON.parse(body);
      const clientId = `client_${randomBytes(6).toString('hex')}`;
      clients.add(clientId);
      sendJson(res, 201, {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        redirect_uris: meta.redirect_uris,
        grant_types: meta.grant_types,
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        client_name: meta.client_name,
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/authorize') {
      counts.authorize += 1;
      const params = url.searchParams;
      const state = params.get('state') || '';
      secrets.add(state);
      secrets.add(params.get('code_challenge') || '');
      const back = new URL(params.get('redirect_uri'));
      if (decline || !clients.has(params.get('client_id')) || params.get('code_challenge_method') !== 'S256') {
        back.searchParams.set('error', 'access_denied');
      } else {
        const code = issue('code');
        codes.set(code, { clientId: params.get('client_id'), challenge: params.get('code_challenge') });
        back.searchParams.set('code', code);
      }
      back.searchParams.set('state', state);
      res.writeHead(302, { Location: back.toString() });
      res.end();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      const form = new URLSearchParams(body);
      let clientId = null;
      if (form.get('grant_type') === 'authorization_code') {
        const record = codes.get(form.get('code'));
        codes.delete(form.get('code'));
        const challenge = base64Url(createHash('sha256').update(form.get('code_verifier') || '').digest());
        if (record && record.challenge === challenge) {
          counts.codeExchange += 1;
          clientId = record.clientId;
        }
      } else if (form.get('grant_type') === 'refresh_token' && refreshTokens.has(form.get('refresh_token'))) {
        counts.refresh += 1;
        clientId = refreshTokens.get(form.get('refresh_token'));
        refreshTokens.delete(form.get('refresh_token'));
      }
      if (!clientId) {
        sendJson(res, 400, { error: 'invalid_grant' });
        return;
      }
      const accessToken = issue('access');
      const refreshToken = issue('refresh');
      accessTokens.add(accessToken);
      refreshTokens.set(refreshToken, clientId);
      sendJson(res, 200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: refreshToken,
        scope: SCOPES.join(' '),
      });
      return;
    }
    if (url.pathname === '/mcp') {
      const bearer = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (!accessTokens.has(bearer)) {
        sendJson(res, 401, { error: 'invalid_token' }, {
          'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
        });
        return;
      }
      if (mcpHandler) {
        let parsed = null;
        if (body) {
          try { parsed = JSON.parse(body); } catch {}
        }
        const handled = await mcpHandler({
          req,
          res,
          body,
          message: parsed,
          sessionId: req.headers['mcp-session-id'] || null,
          sendJson: (status, payload, headers) => sendJson(res, status, payload, headers),
          nextSessionId: () => `fake-session-${++sessionSeq}`,
        });
        if (handled !== false) return;
      }
      if (req.method === 'DELETE') {
        counts.delete += 1;
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end();
        return;
      }
      const message = JSON.parse(body);
      if (message.method === 'initialize') {
        counts.initialize += 1;
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: message.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'io.foragent/foragent', version: '1.0.0' },
          },
        }, { 'Mcp-Session-Id': 'fake-session' });
        return;
      }
      if (message.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    mcpUrl: `${origin}/mcp`,
    counts,
    declineSignIn() {
      decline = true;
    },
    revokeAllTokens() {
      accessTokens.clear();
      refreshTokens.clear();
    },
    issueAccessToken() {
      const token = issue('access');
      accessTokens.add(token);
      return token;
    },
    setMcpHandler(fn) {
      mcpHandler = fn;
    },
    resetMcpHandler() {
      mcpHandler = null;
    },
    isClient: (value) => clients.has(value),
    isAccessToken: (value) => accessTokens.has(value),
    isRefreshToken: (value) => refreshTokens.has(value),
    secrets: () => [...secrets].filter(Boolean),
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}
