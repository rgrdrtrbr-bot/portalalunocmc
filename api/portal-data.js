const crypto = require('node:crypto');

const OFFERS_KEY = 'cmc_portal_2027_book_offers';
const MURAL_KEY = 'cmc_portal_2027_mural_items';
const SESSION_COOKIE = '__Host-cmc-book-admin';
const MAX_REQUEST_BYTES = 20_000;

const APPEND_JSON_ITEM = `
local raw = redis.call('GET', KEYS[1])
local items = raw and cjson.decode(raw) or {}
table.insert(items, cjson.decode(ARGV[1]))
redis.call('SET', KEYS[1], cjson.encode(items))
return #items
`;

const UPDATE_JSON_ITEM = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local items = cjson.decode(raw)
for i, item in ipairs(items) do
  if tostring(item.id) == ARGV[1] then
    local replacement = cjson.decode(ARGV[2])
    replacement.id = item.id
    replacement.createdAt = item.createdAt
    replacement.updatedAt = ARGV[3]
    items[i] = replacement
    redis.call('SET', KEYS[1], cjson.encode(items))
    return 1
  end
end
return 0
`;

const DELETE_JSON_ITEM = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local items = cjson.decode(raw)
for i, item in ipairs(items) do
  if tostring(item.id) == ARGV[1] then
    table.remove(items, i)
    local encoded = #items == 0 and '[]' or cjson.encode(items)
    redis.call('SET', KEYS[1], encoded)
    return 1
  end
end
return 0
`;

const INCREMENT_WITH_TTL = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return count
`;

function send(res, status, body) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  return res.status(status).json(body);
}

function parseBody(req) {
  if (req.body && typeof req.body === 'object') {
    try {
      return Buffer.byteLength(JSON.stringify(req.body)) <= MAX_REQUEST_BYTES ? req.body : null;
    } catch {
      return null;
    }
  }
  if (typeof req.body === 'string' && Buffer.byteLength(req.body) <= MAX_REQUEST_BYTES) {
    try { return JSON.parse(req.body); } catch { return null; }
  }
  return null;
}

function queryValue(req, key) {
  const value = req.query?.[key];
  return Array.isArray(value) ? value[0] : value;
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || !host) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.host !== host) return false;
    return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host));
  } catch {
    return false;
  }
}

function parseCookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map((part) => {
    const index = part.indexOf('=');
    if (index < 0) return ['', ''];
    return [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
  }).filter(([key]) => key));
}

function sessionSignature(expiresAt) {
  const secret = process.env.BOOK_OFFERS_SESSION_SECRET;
  if (!secret || secret.length < 32) throw new Error('session_not_configured');
  return crypto.createHmac('sha256', secret).update(`admin:${expiresAt}`).digest('base64url');
}

function isAdmin(req) {
  try {
    const value = parseCookies(req)[SESSION_COOKIE];
    if (!value) return false;
    const [expiryText, providedSignature] = value.split('.');
    const expiresAt = Number(expiryText);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || !providedSignature) return false;
    const expected = Buffer.from(sessionSignature(expiresAt));
    const actual = Buffer.from(providedSignature);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function createAdminCookie() {
  const expiresAt = Date.now() + 8 * 60 * 60 * 1000;
  return `${SESSION_COOKIE}=${expiresAt}.${sessionSignature(expiresAt)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=28800`;
}

function clientAddress(req) {
  const forwarded = req.headers['x-vercel-forwarded-for'] || req.headers['x-forwarded-for'];
  const candidate = typeof forwarded === 'string' ? forwarded.split(',').pop().trim() : req.headers['x-real-ip'];
  return typeof candidate === 'string' && candidate.length < 100 ? candidate : 'unknown';
}

async function rateLimit(req, bucket, limit, ttlSeconds) {
  const addressHash = crypto.createHash('sha256').update(clientAddress(req)).digest('hex').slice(0, 32);
  const key = `cmc_portal_2027_rate:${bucket}:${addressHash}`;
  const count = Number(await redisCommand(['EVAL', INCREMENT_WITH_TTL, '1', key, String(ttlSeconds)]));
  return Number.isFinite(count) && count <= limit;
}

async function redisCommand(command) {
  // Vercel Marketplace integrations may expose KV_REST_API_* instead of the
  // UPSTASH_REDIS_REST_* names used by manual Upstash configuration.
  const hasManualUpstashCredentials = Boolean(
    process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
  );
  const url = hasManualUpstashCredentials ? process.env.UPSTASH_REDIS_REST_URL : process.env.KV_REST_API_URL;
  const token = hasManualUpstashCredentials ? process.env.UPSTASH_REDIS_REST_TOKEN : process.env.KV_REST_API_TOKEN;
  let endpoint;
  try { endpoint = new URL(url); } catch { throw new Error('database_not_configured'); }
  if (!token || endpoint.protocol !== 'https:') throw new Error('database_not_configured');
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(command)
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || payload.error) throw new Error('database_request_failed');
  return payload.result;
}

async function readList(key) {
  const raw = await redisCommand(['GET', key]);
  if (raw == null) return [];
  const items = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!Array.isArray(items)) throw new Error('invalid_database_record');
  return items;
}

function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function makeOffer(input) {
  const offerType = cleanText(input.offerType, 20);
  const offer = {
    bookId: cleanText(input.bookId, 100),
    offerType,
    price: cleanText(input.price, 60),
    condition: cleanText(input.condition, 80),
    location: cleanText(input.location, 120),
    parentName: cleanText(input.parentName, 100),
    whatsapp: cleanText(input.whatsapp, 15).replace(/\D/g, ''),
    notes: cleanText(input.notes, 300)
  };
  if (!offer.bookId || !['Venda', 'Troca', 'Doação'].includes(offer.offerType)) return null;
  if (!offer.condition || !offer.location || !offer.parentName) return null;
  if (offer.whatsapp.length < 10 || offer.whatsapp.length > 15) return null;
  if (offer.offerType === 'Doação') offer.price = 'Gratuito';
  else if (!offer.price) offer.price = offer.offerType === 'Troca' ? 'A combinar (Troca)' : 'A combinar';
  return offer;
}

function makeMuralItem(input) {
  const item = {
    category: cleanText(input.category, 20),
    title: cleanText(input.title, 120),
    meta: cleanText(input.meta, 120),
    desc: cleanText(input.desc, 500)
  };
  if (!['qdt', 'birthday'].includes(item.category) || !item.title || !item.meta || !item.desc) return null;
  return item;
}

async function handleAdminLogin(req, res, body) {
  if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
  const configuredPassword = process.env.BOOK_OFFERS_ADMIN_PASSWORD;
  const sessionSecret = process.env.BOOK_OFFERS_SESSION_SECRET;
  if (!configuredPassword || configuredPassword.length < 16 || !sessionSecret || sessionSecret.length < 32) {
    return send(res, 503, { error: 'A autenticação administrativa ainda não foi configurada.' });
  }
  if (!(await rateLimit(req, 'admin-login', 10, 15 * 60))) {
    return send(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.' });
  }
  const supplied = typeof body?.password === 'string' ? body.password : '';
  const expectedBuffer = Buffer.from(configuredPassword);
  const suppliedBuffer = Buffer.from(supplied);
  const valid = suppliedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
  if (!valid) return send(res, 401, { error: 'Senha administrativa inválida.' });
  res.setHeader('Set-Cookie', createAdminCookie());
  return send(res, 200, { ok: true });
}

async function handleCreate(req, res, body) {
  if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
  if (!(await rateLimit(req, 'create-offer', 8, 60 * 60))) {
    return send(res, 429, { error: 'Limite de anúncios atingido. Tente novamente mais tarde.' });
  }
  const offer = makeOffer(body || {});
  if (!offer) return send(res, 400, { error: 'Confira os campos do anúncio e tente novamente.' });
  const now = new Date().toISOString();
  const stored = { id: crypto.randomUUID(), ...offer, createdAt: now, updatedAt: now };
  await redisCommand(['EVAL', APPEND_JSON_ITEM, '1', OFFERS_KEY, JSON.stringify(stored)]);
  return send(res, 201, { ok: true, offer: stored });
}

async function handleMuralCreate(req, res, body) {
  if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
  if (!isAdmin(req)) return send(res, 401, { error: 'Acesso administrativo necessário para publicar no mural.' });
  if (!(await rateLimit(req, 'create-mural', 8, 60 * 60))) {
    return send(res, 429, { error: 'Limite de publicações atingido. Tente novamente mais tarde.' });
  }
  const item = makeMuralItem(body || {});
  if (!item) return send(res, 400, { error: 'Confira os campos do aviso e tente novamente.' });
  const stored = { id: crypto.randomUUID(), ...item, createdAt: new Date().toISOString() };
  await redisCommand(['EVAL', APPEND_JSON_ITEM, '1', MURAL_KEY, JSON.stringify(stored)]);
  return send(res, 201, { ok: true, item: stored });
}

module.exports = async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const type = queryValue(req, 'type');
      if (type === 'offers') return send(res, 200, { items: await readList(OFFERS_KEY), isAdmin: isAdmin(req) });
      if (type === 'mural') return send(res, 200, { items: await readList(MURAL_KEY) });
      return send(res, 400, { error: 'Tipo de consulta inválido.' });
    }

    const body = parseBody(req);
    if (!body) return send(res, 400, { error: 'Corpo da solicitação inválido.' });

    if (req.method === 'POST' && body.action === 'admin-login') return await handleAdminLogin(req, res, body);
    if (req.method === 'POST' && body.action === 'admin-logout') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
      res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && body.type === 'offer') return await handleCreate(req, res, body.offer);
    if (req.method === 'POST' && body.type === 'mural') return await handleMuralCreate(req, res, body.item);

    if (req.method === 'PUT') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
      if (!isAdmin(req)) return send(res, 401, { error: 'Acesso administrativo necessário.' });
      const id = cleanText(queryValue(req, 'id'), 100);
      const offer = makeOffer(body.offer || {});
      if (!id || !offer) return send(res, 400, { error: 'Confira os dados do anúncio.' });
      const result = await redisCommand(['EVAL', UPDATE_JSON_ITEM, '1', OFFERS_KEY, id, JSON.stringify(offer), new Date().toISOString()]);
      if (Number(result) !== 1) return send(res, 404, { error: 'Anúncio não encontrado.' });
      return send(res, 200, { ok: true });
    }

    if (req.method === 'DELETE') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
      if (!isAdmin(req)) return send(res, 401, { error: 'Acesso administrativo necessário.' });
      const id = cleanText(queryValue(req, 'id'), 100);
      if (!id) return send(res, 400, { error: 'Identificador do anúncio inválido.' });
      const result = await redisCommand(['EVAL', DELETE_JSON_ITEM, '1', OFFERS_KEY, id]);
      if (Number(result) !== 1) return send(res, 404, { error: 'Anúncio não encontrado.' });
      return send(res, 200, { ok: true });
    }

    res.setHeader('Allow', 'GET, POST, PUT, DELETE');
    return send(res, 405, { error: 'Método não permitido.' });
  } catch (error) {
    const code = error?.message === 'database_not_configured' ? 'database_not_configured' : 'request_failed';
    console.error('portal_data_request_failed', { method: req.method, code });
    return send(res, code === 'database_not_configured' ? 503 : 500, {
      error: code === 'database_not_configured' ? 'Banco de dados não configurado no servidor.' : 'Não foi possível concluir a operação. Tente novamente.'
    });
  }
};
