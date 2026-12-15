const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { TextDecoder } = require('node:util');
const { requestMx } = require('./mx-runtime.cjs');
const { recognizePhoto } = require('./ocr-runtime.cjs');
const { getPhotoAlnumStyle } = require('./photo-alnum-style.cjs');

const host = '127.0.0.1';
const port = 18767;
const authority = `${host}:${port}`;
const origin = `http://${authority}`;
const page = path.resolve(__dirname, '../../outputs/手写笔记网页.html');
const limits = new Map([
  ['/api/mx-glyphs', 4096],
  ['/api/ink-profiles/list', 128],
  ['/api/ink-profiles/alnum-style', 128],
  ['/api/ink-profiles/save', 1_048_576],
  ['/api/photo-ocr', 2_850_000],
]);
const offlinePage = '/?offline-test=1';
const han = /^(?:\p{Unified_Ideograph}|[〇\uF900-\uFA6D\uFA70-\uFAD9\u{2F800}-\u{2FA1D}])$/u;
const offlinePolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; font-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const common = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Cross-Origin-Resource-Policy': 'same-origin' };
const profileId = /^(?:default|[0-9a-f]{64})$/;
const b64 = /^[A-Za-z0-9+/]+={0,2}$/;
const encoded = (value, limit) => typeof value === 'string' && value.length <= limit && value.length % 4 === 0 && b64.test(value);
const isHan = value => typeof value === 'string' && [...value].length === 1 && han.test(value);
const errorStatuses = new Map([
  ['input', 400], ['samples', 400], ['image', 400], ['invalid-image', 400], ['profile', 404], ['size', 413],
  ['profile-limit', 409], ['timeout', 504], ['ocr-unavailable', 503], ['paddle-missing', 503], ['paddle-failed', 503], ['worker', 503],
]);
let active = false;
let recent = [];

function json(response, status, value) {
  if (response.destroyed) return;
  response.writeHead(status, { ...common, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

function validObject(body, fields) {
  return body !== null && typeof body === 'object' && !Array.isArray(body) &&
    Object.keys(body).length === fields.length && fields.every(field => Object.hasOwn(body, field));
}

async function operation(route, body) {
  if (route === '/api/mx-glyphs') {
    const hasProfile = body && Object.hasOwn(body, 'profileId');
    if (!validObject(body, hasProfile ? ['chars', 'profileId'] : ['chars']) ||
        !Array.isArray(body.chars) || !body.chars.length || body.chars.length > 128 || !body.chars.every(isHan) ||
        (hasProfile && (typeof body.profileId !== 'string' || !profileId.test(body.profileId)))) return { error: 'input' };
    return requestMx({ op: 'generate', chars: [...new Set(body.chars)], profileId: body.profileId ?? 'default' });
  }
  if (route === '/api/ink-profiles/alnum-style') {
    if (!validObject(body, ['profileId'])) return { error: 'input' };
    return getPhotoAlnumStyle(body.profileId);
  }
  if (route === '/api/ink-profiles/list') {
    if (!validObject(body, [])) return { error: 'input' };
    return requestMx({ op: 'list' });
  }
  if (route === '/api/ink-profiles/save') {
    if (!validObject(body, ['name', 'samples']) || typeof body.name !== 'string' ||
        !body.name.trim() || [...body.name.trim()].length > 40 || /\p{Cc}/u.test(body.name) ||
        !Array.isArray(body.samples) || body.samples.length < 4 || body.samples.length > 48 ||
        !body.samples.every(item => validObject(item, ['char', 'png']) && isHan(item.char) && encoded(item.png, 36_000)) ||
        new Set(body.samples.map(item => item.char)).size !== body.samples.length) return { error: 'samples' };
    return requestMx({ op: 'save', name: body.name.trim(), samples: body.samples });
  }
  const hasEngine = body && Object.hasOwn(body, 'engine');
  if (!validObject(body, hasEngine ? ['image', 'width', 'height', 'engine'] : ['image', 'width', 'height']) ||
      (hasEngine && body.engine !== 'paddle' && body.engine !== 'windows') || !encoded(body.image, 2_800_000) ||
      ![body.width, body.height].every(value => Number.isInteger(value) && value >= 24 && value <= 1600)) return { error: 'image' };
  return recognizePhoto(body);
}

async function post(request, response) {
  if (request.method !== 'POST') return json(response, 405, { error: 'method' });
  if (request.headers.origin !== origin ||
      (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')) {
    return json(response, 403, { error: 'origin' });
  }
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] || '')) {
    return json(response, 415, { error: 'content-type' });
  }
  const maxBytes = limits.get(request.url);
  if (Number(request.headers['content-length']) > maxBytes) return json(response, 413, { error: 'size' });
  if (active) return json(response, 429, { error: 'busy' });
  const now = Date.now();
  recent = recent.filter(time => now - time < 60_000);
  if (recent.length >= 60) return json(response, 429, { error: 'rate' });
  recent.push(now);
  active = true;
  try {
    const data = [];
    let length = 0;
    for await (const chunk of request) {
      length += chunk.length;
      if (length > maxBytes) return json(response, 413, { error: 'size' });
      data.push(chunk);
    }
    let body;
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(data)));
    } catch {
      return json(response, 400, { error: 'input' });
    }
    const result = await operation(request.url, body);
    if (result?.error && errorStatuses.has(result.error)) {
      return json(response, errorStatuses.get(result.error), {
        error: result.error,
        ...(result.error === 'samples' && Number.isInteger(result.index) ? { index: result.index } : {}),
      });
    }
    if (!result || result.error) return json(response, 503, { error: 'worker' });
    return json(response, 200, result);
  } catch {
    return json(response, 503, { error: 'worker' });
  } finally {
    active = false;
  }
}

const server = http.createServer({ maxHeaderSize: 8192, requestTimeout: 12_000, headersTimeout: 5000, connectionsCheckingInterval: 1500 }, (request, response) => {
  if (request.headers.host !== authority || request.socket.remoteAddress !== host) {
    return json(response, 403, { error: 'host' });
  }
  if (limits.has(request.url)) return void post(request, response);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  if (request.url === '/health') {
    response.writeHead(200, { ...common, 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', 'X-Handnote-Version': 'mx-photo-v4' });
    response.end('handnote-local');
    return;
  }

  if (request.url !== '/' && request.url !== offlinePage) {
    response.writeHead(404).end();
    return;
  }

  fs.readFile(page, (error, html) => {
    if (error) {
      response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('找不到手写笔记网页文件。');
      return;
    }

    response.writeHead(200, {
      ...common,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': html.length,
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': offlinePolicy,
    });
    response.end(request.method === 'HEAD' ? undefined : html);
  });
});

server.maxConnections = 24;
server.keepAliveTimeout = 3000;
server.listen(port, host, () => console.log(`http://${host}:${port}/`));
