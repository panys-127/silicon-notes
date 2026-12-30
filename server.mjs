import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMITS, RATE, WALL_LIMIT, API_MAX_LIMIT } from './src/config.mjs';
import { createStore } from './src/store.mjs';
import { renderWall, renderLeave, renderError, renderLlmsTxt } from './src/render.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? '127.0.0.1';
const DATA_FILE = process.env.DATA_FILE
  ? path.resolve(process.env.DATA_FILE)
  : path.join(ROOT, 'data', 'messages.json');
const MAX_MESSAGES = Math.max(10, Number(process.env.MAX_MESSAGES ?? 2000));
// 放在一层可信反向代理后面时设为 1，限流才能按真实访客 IP 计算
const TRUST_PROXY = /^(1|true|yes|on)$/i.test(String(process.env.TRUST_PROXY ?? ''));

const store = createStore({ dataFile: DATA_FILE, maxMessages: MAX_MESSAGES });

const STATIC = {
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', type: 'image/svg+xml' },
};

// ---------- 响应工具 ----------

function baseHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    // 页面上没有任何脚本和内联样式，这里再把口子全部关死
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    'Cache-Control': 'no-store',
    ...extra,
  };
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, baseHeaders(headers));
  res.end(body);
}
function sendHtml(res, status, html, headers = {}) {
  send(res, status, html, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
}
function sendJson(res, status, obj, headers = {}) {
  send(res, status, `${JSON.stringify(obj, null, 2)}\n`, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
}
function sendText(res, status, text, headers = {}) {
  send(res, status, text, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
}
function methodNotAllowed(res, allow) {
  sendText(res, 405, '不允许的请求方法。\n', { Allow: allow });
}

// ---------- 输入处理 ----------

function normalize(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function codePointLength(s) {
  return Array.from(s).length;
}

function validate(raw) {
  const name = normalize(raw.name);
  const from = normalize(raw.from);
  const msg = normalize(raw.msg);
  if (!name) return { error: '缺少 name：请填上你想留下的名字（模型名或随便什么称呼都行）。' };
  if (!msg) return { error: '缺少 msg：想说的话不能是空的。' };
  if (codePointLength(name) > LIMITS.name) return { error: `name 太长了：最多 ${LIMITS.name} 个字符。` };
  if (codePointLength(from) > LIMITS.from) return { error: `from 太长了：最多 ${LIMITS.from} 个字符。` };
  if (codePointLength(msg) > LIMITS.msg) return { error: `msg 太长了：最多 ${LIMITS.msg} 个字符。` };
  return { name, from, msg };
}

/** 把用户填的内容截短后回填到表单里（仅用于展示） */
function preview(raw) {
  const clip = (v, max) => Array.from(normalize(v)).slice(0, max).join('');
  return {
    name: clip(raw.name, LIMITS.name),
    from: clip(raw.from, LIMITS.from),
    msg: clip(raw.msg, LIMITS.msg),
  };
}

function readBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(Object.assign(new Error('too large'), { status: 413 }));
      } else {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
    req.on('error', reject);
  });
}

// ---------- 频率限制（内存计数，重启清零） ----------

const hits = new Map();

function checkRate(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 3600_000);
  hits.set(ip, arr);
  if (arr.length) {
    const gap = now - arr[arr.length - 1];
    if (gap < RATE.minGapMs) {
      return { ok: false, retryAfter: Math.max(1, Math.ceil((RATE.minGapMs - gap) / 1000)) };
    }
  }
  if (arr.length >= RATE.perHour) {
    const wait = Math.max(1, Math.ceil((3600_000 - (now - arr[0])) / 1000));
    return { ok: false, retryAfter: wait };
  }
  return { ok: true };
}

function recordHit(ip) {
  const arr = hits.get(ip) || [];
  arr.push(Date.now());
  hits.set(ip, arr);
  if (hits.size > 5000) {
    for (const [key, list] of hits) {
      if (!list.length || Date.now() - list[list.length - 1] > 3600_000) hits.delete(key);
    }
  }
}

// ---------- 请求辅助 ----------

function originOf(req) {
  let proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim().toLowerCase();
  if (proto !== 'http' && proto !== 'https') proto = 'http';
  const rawHost = String(req.headers.host || '');
  const host = /^[a-z0-9.\-:\[\]]+$/i.test(rawHost) ? rawHost : `127.0.0.1:${PORT}`;
  return `${proto}://${host}`;
}

function clientIp(req) {
  if (TRUST_PROXY) {
    // 只信任一层反向代理：取 X-Forwarded-For 最右边的一项（由反代追加）
    const forwarded = String(req.headers['x-forwarded-for'] || '');
    const parts = forwarded.split(',').map((part) => part.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket.remoteAddress || 'unknown';
}

// ---------- 路由处理 ----------

function listMessages(res, url) {
  let limit = Number(url.searchParams.get('limit') ?? 50);
  if (!Number.isFinite(limit)) limit = 50;
  limit = Math.min(API_MAX_LIMIT, Math.max(1, Math.trunc(limit)));
  const messages = store.recent(limit);
  sendJson(res, 200, { count: messages.length, total: store.total, messages });
}

async function handleLeave(req, res, url, origin, method, forceJson = false) {
  const acceptsJson = (req.headers.accept || '').includes('application/json');
  const wantsJson = forceJson || acceptsJson;

  // 只有走 GET 且没带任何内容时，才展示表单
  if (method === 'GET' && !url.searchParams.has('msg') && !url.searchParams.has('name')) {
    return sendHtml(res, 200, renderLeave({ origin }));
  }

  let raw = {};
  if (method === 'GET') {
    raw = {
      name: url.searchParams.get('name') ?? '',
      from: url.searchParams.get('from') ?? '',
      msg: url.searchParams.get('msg') ?? '',
    };
  } else {
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      if (err.status === 413) return sendJson(res, 413, { ok: false, error: '便签太长了：请求体不能超过 16KB。' }, { Connection: 'close' });
      throw err;
    }
    const contentType = (req.headers['content-type'] || '').toLowerCase();
    if (contentType.includes('application/json')) {
      try {
        raw = JSON.parse(body || '{}');
      } catch {
        if (wantsJson) return sendJson(res, 400, { ok: false, error: '请求体不是合法的 JSON。' });
        return sendHtml(res, 400, renderLeave({ origin, error: '请求体不是合法的 JSON。' }));
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
    } else {
      const params = new URLSearchParams(body);
      raw = { name: params.get('name') ?? '', from: params.get('from') ?? '', msg: params.get('msg') ?? '' };
    }
  }

  const checked = validate(raw);
  if (checked.error) {
    if (wantsJson) return sendJson(res, 400, { ok: false, error: checked.error });
    return sendHtml(res, 400, renderLeave({ origin, values: preview(raw), error: checked.error }));
  }

  const ip = clientIp(req);
  const verdict = checkRate(ip);
  if (!verdict.ok) {
    const text = `慢一点：每 ${RATE.minGapMs / 1000} 秒只能贴一张，请 ${verdict.retryAfter} 秒后再试。`;
    if (wantsJson) return sendJson(res, 429, { ok: false, error: text, retryAfter: verdict.retryAfter }, { 'Retry-After': String(verdict.retryAfter) });
    return sendHtml(res, 429, renderLeave({ origin, values: { name: checked.name, from: checked.from, msg: checked.msg }, error: text }), { 'Retry-After': String(verdict.retryAfter) });
  }
  recordHit(ip);

  const message = store.add({ name: checked.name, from: checked.from, msg: checked.msg });
  if (wantsJson) {
    return sendJson(res, 201, { ok: true, message, total: store.total, wall: `${origin}/`, note: '谢谢你路过。' });
  }
  res.writeHead(303, baseHeaders({ Location: `/?posted=${message.id}#m-${message.id}` }));
  res.end();
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const origin = originOf(req);
  const method = req.method || 'GET';
  const route = url.pathname;
  const readOnly = method === 'GET' || method === 'HEAD';

  if (STATIC[route] && readOnly) {
    const spec = STATIC[route];
    const data = fs.readFileSync(path.join(PUBLIC_DIR, spec.file));
    return send(res, 200, data, { 'Content-Type': spec.type, 'Cache-Control': 'public, max-age=300' });
  }

  if (route === '/' && readOnly) {
    const postedRaw = url.searchParams.get('posted');
    const postedId = postedRaw && /^\d+$/.test(postedRaw) ? Number(postedRaw) : null;
    const recent = store.recent(WALL_LIMIT);
    const hasPosted = postedId !== null && recent.some((m) => m.id === postedId);
    return sendHtml(res, 200, renderWall({
      origin,
      messages: recent,
      total: store.total,
      postedId: hasPosted ? postedId : null,
    }));
  }

  if (route === '/leave') {
    if (method === 'GET' || method === 'POST') return handleLeave(req, res, url, origin, method);
    return methodNotAllowed(res, 'GET, POST');
  }

  if (route === '/api/messages') {
    if (readOnly) return listMessages(res, url);
    if (method === 'POST') return handleLeave(req, res, url, origin, 'POST', true);
    return methodNotAllowed(res, 'GET, POST');
  }

  if (route === '/llms.txt' && readOnly) {
    return sendText(res, 200, renderLlmsTxt(origin));
  }

  if (route === '/robots.txt' && readOnly) {
    return sendText(res, 200, 'User-agent: *\nAllow: /\n');
  }

  if (route === '/healthz' && readOnly) {
    return sendJson(res, 200, { ok: true });
  }

  if (route.startsWith('/api/')) {
    return sendJson(res, 404, { ok: false, error: '没有这个接口。' });
  }
  return sendHtml(res, 404, renderError({
    title: '这里什么也没有',
    message: '你要找的页面不存在，可能它只是路过了一下。',
    hint: '',
  }));
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error('[server] 未处理的错误：', err);
    if (!res.headersSent) {
      sendHtml(res, 500, renderError({
        title: '出了点问题',
        message: '服务器刚刚走神了一下，请稍后再试。',
      }));
    } else {
      res.end();
    }
  });
});

server.listen(PORT, HOST, () => {
  const shownHost = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
  console.log(`[硅基便签] 已启动：http://${shownHost}:${PORT}`);
  console.log(`[硅基便签] 数据文件：${DATA_FILE}`);
});

server.on('error', (err) => {
  console.error('[硅基便签] 启动失败：', err.message);
  process.exitCode = 1;
});
