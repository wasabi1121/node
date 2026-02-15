const http = require('http');
const path = require('path');
const fs = require('fs/promises');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3030);
const DATA_DIR = path.join(__dirname, 'data');
const STORE_FILE = path.join(DATA_DIR, 'sources.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const REFRESH_INTERVAL_MS = Number(process.env.REFRESH_INTERVAL_MS || 60000);
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 30000);
const FETCH_TIMEOUT_MS = Number(process.env.FETCH_TIMEOUT_MS || 12000);
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS || 12 * 60 * 60 * 1000);
const SESSION_COOKIE = 'na_sid';
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

const state = {
  store: {
    token: '',
    sources: [],
    manualNodes: [],
    auth: {
      username: '',
      passwordSalt: '',
      passwordHash: '',
      updatedAt: null
    },
    meta: {
      lastRefreshAt: null,
      lastSuccessAt: null,
      lastError: null,
      lastNodeCount: 0
    }
  },
  cache: {
    merged: '',
    updatedAt: 0
  },
  refreshing: false,
  sessions: new Map(),
  bootstrapAuthMessage: null
};

function createId() {
  return crypto.randomBytes(8).toString('hex');
}

function nowISO() {
  return new Date().toISOString();
}

function securityHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...extra
  };
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, securityHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text)
  }));
  res.end(text);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, securityHeaders({
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text)
  }));
  res.end(text);
}

function redirect(res, location) {
  res.writeHead(302, securityHeaders({ Location: location }));
  res.end();
}

function getBaseUrl(req) {
  const host = req.headers.host || `localhost:${PORT}`;
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${host}`;
}

async function readBodyJson(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }

  if (!chunks.length) {
    return {};
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }

  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('JSON body 无效');
  }
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function createAuthRecord(username, password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    username,
    passwordSalt: salt,
    passwordHash: hashPassword(password, salt),
    updatedAt: nowISO()
  };
}

function validAuthRecord(auth) {
  return Boolean(
    auth &&
      typeof auth.username === 'string' &&
      auth.username &&
      typeof auth.passwordSalt === 'string' &&
      auth.passwordSalt &&
      typeof auth.passwordHash === 'string' &&
      auth.passwordHash
  );
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const item = part.trim();
    if (!item) continue;
    const idx = item.indexOf('=');
    if (idx === -1) continue;
    const key = item.slice(0, idx).trim();
    const value = item.slice(idx + 1).trim();
    if (key) {
      out[key] = value;
    }
  }
  return out;
}

function setSessionCookie(res, sid) {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  const securePart = COOKIE_SECURE ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${securePart}`);
}

function clearSessionCookie(res) {
  const securePart = COOKIE_SECURE ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${securePart}`);
}

function createSession(username) {
  const sid = crypto.randomBytes(24).toString('hex');
  state.sessions.set(sid, {
    username,
    expiresAt: Date.now() + SESSION_TTL_MS
  });
  return sid;
}

function getSession(req) {
  const cookies = parseCookies(req);
  const sid = cookies[SESSION_COOKIE];
  if (!sid) {
    return null;
  }

  const sess = state.sessions.get(sid);
  if (!sess) {
    return null;
  }

  if (sess.expiresAt <= Date.now()) {
    state.sessions.delete(sid);
    return null;
  }

  return { sid, username: sess.username };
}

function isAuthenticated(req) {
  return Boolean(getSession(req));
}

function pruneExpiredSessions() {
  const now = Date.now();
  for (const [sid, sess] of state.sessions.entries()) {
    if (!sess || sess.expiresAt <= now) {
      state.sessions.delete(sid);
    }
  }
}

async function ensureStore() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  try {
    const raw = await fs.readFile(STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const loadedAuth = parsed.auth;
    const auth = validAuthRecord(loadedAuth) ? loadedAuth : null;
    let fallbackAuth = null;

    if (!auth) {
      const username = String(process.env.ADMIN_USER || 'admin');
      const fromEnv = typeof process.env.ADMIN_PASS === 'string' && process.env.ADMIN_PASS.length > 0;
      const password = String(process.env.ADMIN_PASS || crypto.randomBytes(12).toString('base64url'));
      fallbackAuth = createAuthRecord(username, password);
      state.bootstrapAuthMessage = fromEnv
        ? `初始管理账号: ${username}（密码来自 ADMIN_PASS 环境变量）`
        : `初始管理账号: ${username}  初始密码: ${password}`;
    }

    state.store = {
      token: parsed.token || crypto.randomBytes(16).toString('hex'),
      sources: Array.isArray(parsed.sources) ? parsed.sources : [],
      manualNodes: Array.isArray(parsed.manualNodes) ? parsed.manualNodes : [],
      auth: auth || fallbackAuth,
      meta: {
        lastRefreshAt: parsed.meta?.lastRefreshAt || null,
        lastSuccessAt: parsed.meta?.lastSuccessAt || null,
        lastError: parsed.meta?.lastError || null,
        lastNodeCount: Number(parsed.meta?.lastNodeCount || 0)
      }
    };
    if (!auth) {
      await persistStore();
    }
  } catch {
    const username = String(process.env.ADMIN_USER || 'admin');
    const fromEnv = typeof process.env.ADMIN_PASS === 'string' && process.env.ADMIN_PASS.length > 0;
    const password = String(process.env.ADMIN_PASS || crypto.randomBytes(12).toString('base64url'));
    state.bootstrapAuthMessage = fromEnv
      ? `初始管理账号: ${username}（密码来自 ADMIN_PASS 环境变量）`
      : `初始管理账号: ${username}  初始密码: ${password}`;
    state.store = {
      token: crypto.randomBytes(16).toString('hex'),
      sources: [],
      manualNodes: [],
      auth: createAuthRecord(username, password),
      meta: {
        lastRefreshAt: null,
        lastSuccessAt: null,
        lastError: null,
        lastNodeCount: 0
      }
    };
    await persistStore();
  }
}

async function persistStore() {
  await fs.writeFile(STORE_FILE, JSON.stringify(state.store, null, 2), 'utf8');
}

function maybeDecodeBase64(text) {
  const clean = text.replace(/\s+/g, '');
  if (!clean) {
    return '';
  }

  const looksLikeBase64 = /^[A-Za-z0-9+/=]+$/.test(clean) && clean.length % 4 === 0;
  if (!looksLikeBase64) {
    return text;
  }

  try {
    const decoded = Buffer.from(clean, 'base64').toString('utf8');
    if (!decoded.trim()) {
      return text;
    }

    if (/(vmess|vless|trojan|ss|ssr|hysteria|hy2|tuic):\/\//i.test(decoded)) {
      return decoded;
    }

    return text;
  } catch {
    return text;
  }
}

function extractNodes(text) {
  const decoded = maybeDecodeBase64(text);
  return decoded
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

async function fetchSource(source) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const fetchUrl = normalizeSourceUrl(source.url);

  try {
    if (!validateUrl(fetchUrl)) {
      throw new Error('仅支持 http/https 或可解析为 http/https 的 sub:// 订阅地址');
    }

    const resp = await fetch(fetchUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'NodeAggregator/1.0'
      }
    });

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }

    const text = await resp.text();
    const nodes = extractNodes(text);

    return {
      ok: true,
      id: source.id,
      nodes,
      fetchedAt: nowISO(),
      error: null
    };
  } catch (error) {
    return {
      ok: false,
      id: source.id,
      nodes: [],
      fetchedAt: nowISO(),
      error: String(error.message || error)
    };
  } finally {
    clearTimeout(timer);
  }
}

async function refreshMerged(force = false) {
  if (state.refreshing) {
    return state.cache.merged;
  }

  const stale = Date.now() - state.cache.updatedAt > CACHE_TTL_MS;
  if (!force && !stale && state.cache.merged) {
    return state.cache.merged;
  }

  state.refreshing = true;
  state.store.meta.lastRefreshAt = nowISO();

  try {
    const enabledSources = state.store.sources.filter((s) => s.enabled !== false);
    const results = await Promise.all(enabledSources.map((source) => fetchSource(source)));
    const enabledManualNodes = state.store.manualNodes.filter((n) => n.enabled !== false);

    const nodeSet = new Set();
    for (const r of results) {
      for (const node of r.nodes) {
        nodeSet.add(node);
      }

      const source = state.store.sources.find((s) => s.id === r.id);
      if (source) {
        source.lastFetchAt = r.fetchedAt;
        source.lastError = r.error;
        source.lastNodeCount = r.nodes.length;
      }
    }

    for (const item of enabledManualNodes) {
      const line = String(item.node || '').trim();
      if (line) {
        nodeSet.add(line);
      }
    }

    state.cache.merged = Array.from(nodeSet).join('\n');
    state.cache.updatedAt = Date.now();
    state.store.meta.lastSuccessAt = nowISO();
    state.store.meta.lastError = null;
    state.store.meta.lastNodeCount = nodeSet.size;
    await persistStore();
    return state.cache.merged;
  } catch (error) {
    state.store.meta.lastError = String(error.message || error);
    await persistStore();
    return state.cache.merged;
  } finally {
    state.refreshing = false;
  }
}

function sourcePayload(source) {
  return {
    id: source.id,
    name: source.name,
    url: source.url,
    enabled: source.enabled !== false,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
    lastFetchAt: source.lastFetchAt || null,
    lastError: source.lastError || null,
    lastNodeCount: Number(source.lastNodeCount || 0)
  };
}

function validateUrl(url) {
  try {
    const u = new URL(url);
    return ['http:', 'https:'].includes(u.protocol);
  } catch {
    return false;
  }
}

function decodeURIComponentSafe(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function decodeBase64Safe(text) {
  const raw = String(text || '').trim();
  if (!raw) {
    return '';
  }

  const clean = raw.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/=]+$/.test(clean)) {
    return '';
  }

  const padLen = (4 - (clean.length % 4 || 4)) % 4;
  const padded = clean + '='.repeat(padLen);
  try {
    return Buffer.from(padded, 'base64').toString('utf8').trim();
  } catch {
    return '';
  }
}

function pickHttpUrl(candidates) {
  for (const item of candidates) {
    const value = String(item || '').trim();
    if (/^https?:\/\//i.test(value) && validateUrl(value)) {
      return value;
    }
  }
  return '';
}

function normalizeSourceUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) {
    return '';
  }

  if (!/^sub:\/\//i.test(raw)) {
    return raw;
  }

  const noFrag = raw.split('#')[0];
  const payload = noFrag.slice('sub://'.length).trim();
  const firstPass = [payload, decodeURIComponentSafe(payload), decodeBase64Safe(payload)];
  const direct = pickHttpUrl(firstPass);
  if (direct) {
    return direct;
  }

  // Example: sub://install-config?url=<encoded or base64>
  try {
    const parsed = new URL(noFrag.replace(/^sub:\/\//i, 'http://sub.local/'));
    const qUrl = parsed.searchParams.get('url');
    const secondPass = [qUrl, decodeURIComponentSafe(qUrl), decodeBase64Safe(qUrl)];
    const fromQuery = pickHttpUrl(secondPass);
    if (fromQuery) {
      return fromQuery;
    }
  } catch {
    // Ignore invalid sub:// structure
  }

  return raw;
}

function validateNodeLine(node) {
  if (!node || node.includes('\n') || node.includes('\r')) {
    return false;
  }
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(node);
}

function manualNodePayload(item) {
  return {
    id: item.id,
    name: item.name,
    node: item.node,
    enabled: item.enabled !== false,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt
  };
}

async function handleApi(req, res, pathname) {
  const method = req.method || 'GET';

  if (method === 'GET' && pathname === '/api/auth/status') {
    const session = getSession(req);
    return sendJson(res, 200, {
      ok: true,
      loggedIn: Boolean(session),
      username: session?.username || null
    });
  }

  if (method === 'POST' && pathname === '/api/auth/login') {
    try {
      const body = await readBodyJson(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');

      if (!username || !password) {
        return sendJson(res, 400, { ok: false, error: '用户名和密码不能为空' });
      }

      const matchedUser = username === state.store.auth.username;
      const matchedPass = matchedUser && hashPassword(password, state.store.auth.passwordSalt) === state.store.auth.passwordHash;
      if (!matchedPass) {
        return sendJson(res, 401, { ok: false, error: '用户名或密码错误' });
      }

      const sid = createSession(username);
      setSessionCookie(res, sid);
      return sendJson(res, 200, { ok: true, username });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: String(error.message || error) });
    }
  }

  if (method === 'POST' && pathname === '/api/auth/logout') {
    const session = getSession(req);
    if (session) {
      state.sessions.delete(session.sid);
    }
    clearSessionCookie(res);
    return sendJson(res, 200, { ok: true });
  }

  if (!isAuthenticated(req)) {
    return sendJson(res, 401, { ok: false, error: '未登录或会话已失效' });
  }

  if (method === 'GET' && pathname === '/api/status') {
    await refreshMerged(false);
    const baseUrl = getBaseUrl(req);
    const token = state.store.token;

    return sendJson(res, 200, {
      ok: true,
      token,
      subRaw: `${baseUrl}/sub/${token}/raw`,
      subBase64: `${baseUrl}/sub/${token}/base64`,
      cacheUpdatedAt: state.cache.updatedAt ? new Date(state.cache.updatedAt).toISOString() : null,
      sourceCount: state.store.sources.length,
      enabledCount: state.store.sources.filter((s) => s.enabled !== false).length,
      manualCount: state.store.manualNodes.length,
      enabledManualCount: state.store.manualNodes.filter((n) => n.enabled !== false).length,
      meta: state.store.meta
    });
  }

  if (method === 'POST' && pathname === '/api/token/rotate') {
    state.store.token = crypto.randomBytes(16).toString('hex');
    await persistStore();
    const baseUrl = getBaseUrl(req);
    return sendJson(res, 200, {
      ok: true,
      token: state.store.token,
      subRaw: `${baseUrl}/sub/${state.store.token}/raw`,
      subBase64: `${baseUrl}/sub/${state.store.token}/base64`
    });
  }

  if (method === 'GET' && pathname === '/api/sources') {
    return sendJson(res, 200, {
      ok: true,
      sources: state.store.sources.map(sourcePayload)
    });
  }

  if (method === 'POST' && pathname === '/api/sources') {
    try {
      const body = await readBodyJson(req);
      const name = String(body.name || '').trim();
      const url = normalizeSourceUrl(String(body.url || '').trim());
      const enabled = body.enabled !== false;

      if (!name || !url) {
        return sendJson(res, 400, { ok: false, error: 'name 和 url 不能为空' });
      }

      if (!validateUrl(url)) {
        return sendJson(res, 400, { ok: false, error: '仅支持 http/https 或可解析为 http/https 的 sub:// 订阅地址' });
      }

      const item = {
        id: createId(),
        name,
        url,
        enabled,
        createdAt: nowISO(),
        updatedAt: nowISO(),
        lastFetchAt: null,
        lastError: null,
        lastNodeCount: 0
      };

      state.store.sources.push(item);
      await persistStore();
      await refreshMerged(true);

      return sendJson(res, 201, { ok: true, source: sourcePayload(item) });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: String(error.message || error) });
    }
  }

  if (method === 'GET' && pathname === '/api/nodes') {
    return sendJson(res, 200, {
      ok: true,
      nodes: state.store.manualNodes.map(manualNodePayload)
    });
  }

  if (method === 'POST' && pathname === '/api/nodes') {
    try {
      const body = await readBodyJson(req);
      const name = String(body.name || '').trim() || `手动节点-${state.store.manualNodes.length + 1}`;
      const node = String(body.node || '').trim();
      const enabled = body.enabled !== false;

      if (!validateNodeLine(node)) {
        return sendJson(res, 400, { ok: false, error: '节点格式无效，请输入单行协议链接' });
      }

      const item = {
        id: createId(),
        name,
        node,
        enabled,
        createdAt: nowISO(),
        updatedAt: nowISO()
      };

      state.store.manualNodes.push(item);
      await persistStore();
      await refreshMerged(true);

      return sendJson(res, 201, { ok: true, node: manualNodePayload(item) });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: String(error.message || error) });
    }
  }

  if (method === 'POST' && pathname === '/api/refresh') {
    await refreshMerged(true);
    return sendJson(res, 200, {
      ok: true,
      nodeCount: state.store.meta.lastNodeCount,
      refreshedAt: state.store.meta.lastSuccessAt,
      error: state.store.meta.lastError
    });
  }

  if (method === 'GET' && pathname === '/api/preview') {
    const merged = await refreshMerged(false);
    const nodes = merged ? merged.split(/\r?\n/).filter(Boolean) : [];

    return sendJson(res, 200, {
      ok: true,
      count: nodes.length,
      preview: nodes.slice(0, 30)
    });
  }

  const patchOrDelete = pathname.match(/^\/api\/sources\/([a-f0-9]{16})$/);
  if (patchOrDelete) {
    const id = patchOrDelete[1];
    const idx = state.store.sources.findIndex((s) => s.id === id);

    if (idx === -1) {
      return sendJson(res, 404, { ok: false, error: 'source 不存在' });
    }

    if (method === 'DELETE') {
      state.store.sources.splice(idx, 1);
      await persistStore();
      await refreshMerged(true);
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'PATCH') {
      try {
        const body = await readBodyJson(req);
        const source = state.store.sources[idx];

        if (typeof body.name === 'string' && body.name.trim()) {
          source.name = body.name.trim();
        }

        if (typeof body.url === 'string' && body.url.trim()) {
          const nextUrl = normalizeSourceUrl(body.url.trim());
          if (!validateUrl(nextUrl)) {
            return sendJson(res, 400, { ok: false, error: '仅支持 http/https 或可解析为 http/https 的 sub:// 订阅地址' });
          }
          source.url = nextUrl;
        }

        if (typeof body.enabled === 'boolean') {
          source.enabled = body.enabled;
        }

        source.updatedAt = nowISO();
        await persistStore();
        await refreshMerged(true);

        return sendJson(res, 200, { ok: true, source: sourcePayload(source) });
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: String(error.message || error) });
      }
    }
  }

  const nodePatchOrDelete = pathname.match(/^\/api\/nodes\/([a-f0-9]{16})$/);
  if (nodePatchOrDelete) {
    const id = nodePatchOrDelete[1];
    const idx = state.store.manualNodes.findIndex((n) => n.id === id);

    if (idx === -1) {
      return sendJson(res, 404, { ok: false, error: 'node 不存在' });
    }

    if (method === 'DELETE') {
      state.store.manualNodes.splice(idx, 1);
      await persistStore();
      await refreshMerged(true);
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'PATCH') {
      try {
        const body = await readBodyJson(req);
        const item = state.store.manualNodes[idx];

        if (typeof body.name === 'string' && body.name.trim()) {
          item.name = body.name.trim();
        }

        if (typeof body.node === 'string') {
          const nextNode = body.node.trim();
          if (!validateNodeLine(nextNode)) {
            return sendJson(res, 400, { ok: false, error: '节点格式无效，请输入单行协议链接' });
          }
          item.node = nextNode;
        }

        if (typeof body.enabled === 'boolean') {
          item.enabled = body.enabled;
        }

        item.updatedAt = nowISO();
        await persistStore();
        await refreshMerged(true);

        return sendJson(res, 200, { ok: true, node: manualNodePayload(item) });
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: String(error.message || error) });
      }
    }
  }

  return sendJson(res, 404, { ok: false, error: 'API not found' });
}

async function handleSubscription(req, res, pathname) {
  const rawMatch = pathname.match(/^\/sub\/([a-f0-9]{32})\/(raw|base64)$/);
  if (!rawMatch) {
    return false;
  }

  const token = rawMatch[1];
  const mode = rawMatch[2];

  if (token !== state.store.token) {
    sendText(res, 403, 'invalid token');
    return true;
  }

  const merged = await refreshMerged(false);

  if (mode === 'raw') {
    sendText(res, 200, merged, 'text/plain; charset=utf-8');
    return true;
  }

  const encoded = Buffer.from(merged, 'utf8').toString('base64');
  sendText(res, 200, encoded, 'text/plain; charset=utf-8');
  return true;
}

async function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;

  try {
    rel = decodeURIComponent(rel);
  } catch {
    sendText(res, 400, 'Bad Request');
    return;
  }

  const target = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!target.startsWith(PUBLIC_DIR)) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  try {
    const stat = await fs.stat(target);
    if (stat.isDirectory()) {
      const indexPath = path.join(target, 'index.html');
      const html = await fs.readFile(indexPath);
      sendText(res, 200, html.toString('utf8'), MIME['.html']);
      return;
    }

    const content = await fs.readFile(target);
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, securityHeaders({ 'Content-Type': MIME[ext] || 'application/octet-stream' }));
    res.end(content);
  } catch {
    const html = await fs.readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    sendText(res, 200, html, MIME['.html']);
  }
}

async function handleRequest(req, res) {
  pruneExpiredSessions();
  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || `localhost:${PORT}`}`);
  const pathname = reqUrl.pathname;

  if (pathname.startsWith('/api/')) {
    await handleApi(req, res, pathname);
    return;
  }

  const subHandled = await handleSubscription(req, res, pathname);
  if (subHandled) {
    return;
  }

  if (pathname === '/login' || pathname === '/login.html') {
    if (isAuthenticated(req)) {
      redirect(res, '/');
      return;
    }
    await serveStatic(req, res, '/login.html');
    return;
  }

  if (!isAuthenticated(req)) {
    redirect(res, '/login');
    return;
  }

  await serveStatic(req, res, pathname);
}

async function bootstrap() {
  await ensureStore();
  await refreshMerged(true);

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      sendJson(res, 500, { ok: false, error: String(error.message || error) });
    });
  });

  server.listen(PORT, () => {
    console.log(`Node Aggregator running on http://localhost:${PORT}`);
    if (state.bootstrapAuthMessage) {
      console.log(state.bootstrapAuthMessage);
      console.log('请尽快在安全环境下修改管理员密码并妥善保存。');
    }
  });

  setInterval(() => {
    refreshMerged(false).catch(() => {});
  }, REFRESH_INTERVAL_MS);
}

bootstrap().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
