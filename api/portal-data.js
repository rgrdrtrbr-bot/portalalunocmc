const crypto = require('node:crypto');
const { makeOffer } = require('./offer-validation');

const OFFERS_KEY = 'cmc_portal_2027_book_offers';
const MURAL_KEY = 'cmc_portal_2027_mural_items';
const USERS_KEY = 'cmc_portal_2027_users';
const SESSION_COOKIE = '__Host-cmc-book-admin';
const USER_SESSION_COOKIE = '__Host-cmc-book-user';
const MAX_REQUEST_BYTES = 20_000;
const USER_ACCOUNTS_ENABLED = process.env.BOOK_OFFERS_USER_ACCOUNTS_ENABLED === 'true';

function writesAllowed() {
  return process.env.VERCEL_ENV === 'production' || process.env.BOOK_OFFERS_NONPRODUCTION_WRITES === 'true';
}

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
    replacement.ownerUserId = item.ownerUserId
    replacement.status = item.status
    replacement.soldAt = item.soldAt
    items[i] = replacement
    redis.call('SET', KEYS[1], cjson.encode(items))
    return 1
  end
end
return 0
`;

const UPDATE_OWN_OFFER = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local items = cjson.decode(raw)
for i, item in ipairs(items) do
  if tostring(item.id) == ARGV[1] and tostring(item.ownerUserId or '') == ARGV[2] then
    if item.status == 'sold' or item.status == 'deleted' then return 2 end
    local replacement = cjson.decode(ARGV[3])
    replacement.id = item.id
    replacement.ownerUserId = item.ownerUserId
    replacement.createdAt = item.createdAt
    replacement.updatedAt = ARGV[4]
    replacement.status = item.status
    replacement.soldAt = item.soldAt
    items[i] = replacement
    redis.call('SET', KEYS[1], cjson.encode(items))
    return 1
  end
end
return 0
`;

const REGISTER_USER = `
local raw = redis.call('GET', KEYS[1])
local users = raw and cjson.decode(raw) or {}
for _, user in ipairs(users) do
  if user.phone == ARGV[1] then return 0 end
  if ARGV[3] ~= '' and user.email == ARGV[3] then return -1 end
end
table.insert(users, cjson.decode(ARGV[2]))
redis.call('SET', KEYS[1], cjson.encode(users))
return 1
`;

const REQUEST_USER_PASSWORD_RESET = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local users = cjson.decode(raw)
for i, user in ipairs(users) do
  if user.phone == ARGV[1] and user.status ~= 'disabled' then
    user.lastPasswordResetRequestedAt = ARGV[2]
    if not user.passwordResetRequestedAt then
      user.passwordResetRequestedAt = ARGV[2]
    end
    users[i] = user
    redis.call('SET', KEYS[1], cjson.encode(users))
    return 1
  end
end
return 0
`;

const UPDATE_USER_PROFILE = `
local raw = redis.call('GET', KEYS[1])
if not raw then return -1 end
local users = cjson.decode(raw)
local email = ARGV[4] or ''
for _, user in ipairs(users) do
  if user.phone == ARGV[3] and tostring(user.id) ~= ARGV[1] then return -2 end
  if email ~= '' and email ~= '__KEEP__' and string.lower(tostring(user.email or '')) == string.lower(email) and tostring(user.id) ~= ARGV[1] then return -3 end
end
for i, user in ipairs(users) do
  if tostring(user.id) == ARGV[1] then
    user.fullName = ARGV[2]
    user.phone = ARGV[3]
    if email ~= '__KEEP__' then user.email = email ~= '' and email or nil end
    user.updatedAt = ARGV[5]
    users[i] = user
    redis.call('SET', KEYS[1], cjson.encode(users))
    return 1
  end
end
return 0
`;

const SET_USER_STATUS = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local users = cjson.decode(raw)
for i, user in ipairs(users) do
  if tostring(user.id) == ARGV[1] then
    user.status = ARGV[2]
    user.updatedAt = ARGV[3]
    users[i] = user
    redis.call('SET', KEYS[1], cjson.encode(users))
    return 1
  end
end
return 0
`;

const RESET_USER_PASSWORD = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local users = cjson.decode(raw)
for i, user in ipairs(users) do
  if tostring(user.id) == ARGV[1] then
    if user.status == 'disabled' then return -1 end
    if user.passwordResetRequestedAt then user.lastPasswordResetRequestedAt = user.passwordResetRequestedAt end
    user.passwordSalt = ARGV[2]
    user.passwordHash = ARGV[3]
    user.mustChangePassword = true
    user.authVersion = (tonumber(user.authVersion) or 0) + 1
    user.passwordResetAt = ARGV[4]
    user.passwordResetRequestedAt = nil
    user.updatedAt = ARGV[4]
    users[i] = user
    redis.call('SET', KEYS[1], cjson.encode(users))
    return user.authVersion
  end
end
return 0
`;

const CHANGE_USER_PASSWORD = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local users = cjson.decode(raw)
for i, user in ipairs(users) do
  if tostring(user.id) == ARGV[1] then
    if user.status == 'disabled' then return -1 end
    if tostring(tonumber(user.authVersion) or 0) ~= ARGV[4] then return -2 end
    user.passwordSalt = ARGV[2]
    user.passwordHash = ARGV[3]
    user.mustChangePassword = false
    user.updatedAt = ARGV[5]
    users[i] = user
    redis.call('SET', KEYS[1], cjson.encode(users))
    return 1
  end
end
return 0
`;

const SET_USER_ROLE = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local users = cjson.decode(raw)
for i, user in ipairs(users) do
  if tostring(user.id) == ARGV[1] then
    user.role = ARGV[2]
    user.updatedAt = ARGV[3]
    users[i] = user
    redis.call('SET', KEYS[1], cjson.encode(users))
    return 1
  end
end
return 0
`;

const DELETE_USER_AND_OWN_OFFERS = `
local usersRaw = redis.call('GET', KEYS[1])
if not usersRaw then return 0 end
local users = cjson.decode(usersRaw)
local found = false
for i = #users, 1, -1 do
  if tostring(users[i].id) == ARGV[1] then
    table.remove(users, i)
    found = true
    break
  end
end
if not found then return 0 end
local offersRaw = redis.call('GET', KEYS[2])
local offers = offersRaw and cjson.decode(offersRaw) or {}
local removedOffers = 0
for i = #offers, 1, -1 do
  if tostring(offers[i].ownerUserId or '') == ARGV[1] then
    table.remove(offers, i)
    removedOffers = removedOffers + 1
  end
end
redis.call('SET', KEYS[1], #users == 0 and '[]' or cjson.encode(users))
redis.call('SET', KEYS[2], #offers == 0 and '[]' or cjson.encode(offers))
return removedOffers + 1
`;

const CHANGE_OWN_OFFER_STATUS = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local items = cjson.decode(raw)
for i, item in ipairs(items) do
  if tostring(item.id) == ARGV[1] and tostring(item.ownerUserId or '') == ARGV[2] then
    if item.status == 'deleted' then return 0 end
    if ARGV[3] == 'sold' and item.status == 'sold' then return 2 end
    local currentStatus = item.status or 'active'
    if ARGV[3] == 'paused' and currentStatus ~= 'active' then return 0 end
    if ARGV[3] == 'active' and currentStatus ~= 'paused' then return 0 end
    if ARGV[3] ~= 'sold' and ARGV[3] ~= 'deleted' and ARGV[3] ~= 'paused' and ARGV[3] ~= 'active' then return 0 end
    item.status = ARGV[3]
    item.updatedAt = ARGV[4]
    if ARGV[3] == 'sold' then item.soldAt = ARGV[4] end
    if ARGV[3] == 'active' then item.soldAt = nil end
    items[i] = item
    redis.call('SET', KEYS[1], cjson.encode(items))
    return 1
  end
end
return 0
`;

const CHANGE_ADMIN_OFFER_STATUS = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local items = cjson.decode(raw)
for i, item in ipairs(items) do
  if tostring(item.id) == ARGV[1] then
    local currentStatus = item.status or 'active'
    if currentStatus == 'sold' or currentStatus == 'deleted' then return 2 end
    if ARGV[2] == 'paused' and currentStatus ~= 'active' then return 0 end
    if ARGV[2] == 'active' and currentStatus ~= 'paused' then return 0 end
    if ARGV[2] ~= 'paused' and ARGV[2] ~= 'active' then return 0 end
    item.status = ARGV[2]
    item.updatedAt = ARGV[3]
    items[i] = item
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
  const referer = req.headers.referer;
  const host = req.headers.host;
  if (!host) return false;
  const normalizedHost = String(host).toLowerCase();
  const isLocalHost = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(normalizedHost);

  // Browsers commonly omit Origin on same-origin GET requests. Use Referer
  // when present, while still requiring an exact host match.
  if (!origin && !referer) {
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    return fetchSite === 'same-origin' && (forwardedProto === 'https' || (forwardedProto === 'http' && isLocalHost));
  }

  try {
    const parsed = new URL(origin || referer);
    if (parsed.host.toLowerCase() !== normalizedHost) return false;
    return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocalHost);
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

function userSessionSignature(userId, expiresAt) {
  const secret = process.env.BOOK_OFFERS_SESSION_SECRET;
  if (!secret || secret.length < 32) throw new Error('session_not_configured');
  return crypto.createHmac('sha256', secret).update(`user:${userId}:${expiresAt}`).digest('base64url');
}

function versionedUserSessionSignature(userId, authVersion, expiresAt) {
  const secret = process.env.BOOK_OFFERS_SESSION_SECRET;
  if (!secret || secret.length < 32) throw new Error('session_not_configured');
  return crypto.createHmac('sha256', secret).update(`user:${userId}:${authVersion}:${expiresAt}`).digest('base64url');
}

function isMasterAdmin(req) {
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

async function isAdmin(req) {
  if (isMasterAdmin(req)) return true;
  if (!USER_ACCOUNTS_ENABLED) return false;
  const session = currentUserSession(req);
  if (!session) return false;
  const users = await readList(USERS_KEY);
  const user = users.find((item) => item.id === session.id);
  return Boolean(user && user.status !== 'disabled' && user.role === 'admin' && !user.mustChangePassword && (Number(user.authVersion) || 0) === session.authVersion);
}

function createAdminCookie() {
  const expiresAt = Date.now() + 8 * 60 * 60 * 1000;
  return `${SESSION_COOKIE}=${expiresAt}.${sessionSignature(expiresAt)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=28800`;
}

function currentUserSession(req) {
  try {
    const value = parseCookies(req)[USER_SESSION_COOKIE];
    if (!value) return null;
    const parts = value.split('.');
    const legacy = parts.length === 3;
    const [userId, versionOrExpiry, expiryOrSignature, signature] = parts;
    const authVersion = legacy ? 0 : Number(versionOrExpiry);
    const expiryText = legacy ? versionOrExpiry : expiryOrSignature;
    const providedSignature = legacy ? expiryOrSignature : signature;
    const expiresAt = Number(expiryText);
    if (!userId || !Number.isSafeInteger(authVersion) || authVersion < 0 || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || !providedSignature) return null;
    const expected = Buffer.from(legacy ? userSessionSignature(userId, expiresAt) : versionedUserSessionSignature(userId, authVersion, expiresAt));
    const actual = Buffer.from(providedSignature);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual) ? { id: userId, authVersion } : null;
  } catch {
    return null;
  }
}

function createUserCookie(userId, authVersion = 0) {
  const expiresAt = Date.now() + 8 * 60 * 60 * 1000;
  return `${USER_SESSION_COOKIE}=${userId}.${authVersion}.${expiresAt}.${versionedUserSessionSignature(userId, authVersion, expiresAt)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=28800`;
}

function normalizePhone(value) {
  const phone = cleanText(value, 30).replace(/\D/g, '');
  return phone.length >= 10 && phone.length <= 15 ? phone : '';
}

function normalizeEmail(value) {
  const email = cleanText(value, 254).toLowerCase();
  if (!email) return '';
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}

function verifyPassword(password, salt, storedHash) {
  try {
    const expected = Buffer.from(storedHash, 'hex');
    const actual = crypto.scryptSync(password, salt, 64);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

async function findCurrentUser(req) {
  const session = currentUserSession(req);
  if (!session) return null;
  const users = await readList(USERS_KEY);
  const user = users.find((item) => item.id === session.id);
  return user && user.status !== 'disabled'
    && (Number(user.authVersion) || 0) === session.authVersion
    ? { id: user.id, fullName: user.fullName, phone: user.phone, email: user.email || '', createdAt: user.createdAt || null, updatedAt: user.updatedAt || null, role: user.role === 'admin' ? 'admin' : 'basic', mustChangePassword: user.mustChangePassword === true }
    : null;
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
  const configuredUsername = process.env.BOOK_OFFERS_ADMIN_USERNAME || 'master';
  const sessionSecret = process.env.BOOK_OFFERS_SESSION_SECRET;
  if (!configuredPassword || configuredPassword.length < 16 || !sessionSecret || sessionSecret.length < 32) {
    return send(res, 503, { error: 'A autenticação administrativa ainda não foi configurada.' });
  }
  if (!(await rateLimit(req, 'admin-login', 10, 15 * 60))) {
    return send(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.' });
  }
  const suppliedUsername = typeof body?.username === 'string' ? body.username.trim() : '';
  const supplied = typeof body?.password === 'string' ? body.password : '';
  const expectedUsernameBuffer = Buffer.from(configuredUsername);
  const suppliedUsernameBuffer = Buffer.from(suppliedUsername);
  const expectedBuffer = Buffer.from(configuredPassword);
  const suppliedBuffer = Buffer.from(supplied);
  const validUsername = suppliedUsernameBuffer.length === expectedUsernameBuffer.length && crypto.timingSafeEqual(suppliedUsernameBuffer, expectedUsernameBuffer);
  const validPassword = suppliedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
  const valid = validUsername && validPassword;
  if (!valid) return send(res, 401, { error: 'Usuário ou senha administrativa inválidos.' });
  res.setHeader('Set-Cookie', createAdminCookie());
  return send(res, 200, { ok: true });
}

async function handleCreate(req, res, body) {
  if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
  if (!writesAllowed()) return send(res, 503, { error: 'Publicações estão desativadas neste ambiente de prévia.' });
  const user = USER_ACCOUNTS_ENABLED ? await findCurrentUser(req) : null;
  if (USER_ACCOUNTS_ENABLED && !user) return send(res, 401, { error: 'Entre ou crie uma conta para publicar um anúncio.' });
  if (user?.mustChangePassword) return send(res, 403, { error: 'Troque sua senha temporária antes de publicar ou gerenciar anúncios.' });
  if (!(await rateLimit(req, 'create-offer', 8, 60 * 60))) {
    return send(res, 429, { error: 'Limite de anúncios atingido. Tente novamente mais tarde.' });
  }
  const offer = makeOffer(user ? { ...(body || {}), parentName: user.fullName, whatsapp: user.phone } : (body || {}));
  if (!offer) return send(res, 400, { error: 'Confira os campos do anúncio e tente novamente.' });
  const now = new Date().toISOString();
  const stored = {
    id: crypto.randomUUID(),
    ...offer,
    ...(user ? { parentName: user.fullName, whatsapp: user.phone, ownerUserId: user.id } : {}),
    status: 'active',
    createdAt: now,
    updatedAt: now
  };
  await redisCommand(['EVAL', APPEND_JSON_ITEM, '1', OFFERS_KEY, JSON.stringify(stored)]);
  const { ownerUserId, ...publicOffer } = stored;
  return send(res, 201, { ok: true, offer: publicOffer });
}

async function handleUserRegister(req, res, body) {
  if (!writesAllowed()) return send(res, 503, { error: 'Cadastros estão desativados neste ambiente de prévia.' });
  if (!USER_ACCOUNTS_ENABLED) return send(res, 503, { error: 'O cadastro de usuários ainda está desativado.' });
  if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
  if (!(await rateLimit(req, 'user-register', 5, 60 * 60))) return send(res, 429, { error: 'Muitas tentativas de cadastro. Tente novamente mais tarde.' });
  const fullName = cleanText(body?.fullName, 100);
  const phone = normalizePhone(body?.phone);
  const email = normalizeEmail(body?.email);
  const password = typeof body?.password === 'string' ? body.password : '';
  if (fullName.length < 3 || !phone || email === null || password.length < 12 || password.length > 128 || body?.consent !== true) {
    return send(res, 400, { error: 'Confira nome, telefone, e-mail, senha de pelo menos 12 caracteres e aceite o aviso de contato público.' });
  }
  const { salt, hash } = hashPassword(password);
  const now = new Date().toISOString();
  const user = { id: crypto.randomUUID(), fullName, phone, ...(email ? { email } : {}), passwordSalt: salt, passwordHash: hash, status: 'active', role: 'basic', consentAt: now, createdAt: now };
  const created = Number(await redisCommand(['EVAL', REGISTER_USER, '1', USERS_KEY, phone, JSON.stringify(user), email]));
  if (created === 0) return send(res, 409, { error: 'Já existe uma conta com esse telefone.' });
  if (created === -1) return send(res, 409, { error: 'Esse e-mail já está associado a outra conta.' });
  res.setHeader('Set-Cookie', createUserCookie(user.id));
  return send(res, 201, { ok: true, user: { id: user.id, fullName, phone } });
}

async function handleUserLogin(req, res, body) {
  if (!writesAllowed()) return send(res, 503, { error: 'A autenticação está desativada neste ambiente de prévia.' });
  if (!USER_ACCOUNTS_ENABLED) return send(res, 503, { error: 'O acesso por conta ainda está desativado.' });
  if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
  if (!(await rateLimit(req, 'user-login', 10, 15 * 60))) return send(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.' });
  const rawIdentifier = cleanText(body?.identifier ?? body?.phone, 254);
  const isEmail = rawIdentifier.includes('@');
  const email = isEmail ? normalizeEmail(rawIdentifier) : '';
  const phone = isEmail ? '' : normalizePhone(rawIdentifier);
  const password = typeof body?.password === 'string' ? body.password : '';
  const users = await readList(USERS_KEY);
  const matches = isEmail
    ? (email ? users.filter((item) => normalizeEmail(item.email) === email) : [])
    : (phone ? users.filter((item) => item.phone === phone) : []);
  const user = matches.length === 1 ? matches[0] : null;
  if (!user || user.status === 'disabled' || !verifyPassword(password, user.passwordSalt, user.passwordHash)) return send(res, 401, { error: 'E-mail, telefone ou senha inválidos.' });
  const authVersion = Number(user.authVersion) || 0;
  res.setHeader('Set-Cookie', createUserCookie(user.id, authVersion));
  return send(res, 200, { ok: true, user: { id: user.id, fullName: user.fullName, phone: user.phone, email: user.email || '', createdAt: user.createdAt || null, updatedAt: user.updatedAt || null, role: user.role === 'admin' ? 'admin' : 'basic', mustChangePassword: user.mustChangePassword === true } });
}

async function handleUserPasswordChange(req, res, body) {
  if (!writesAllowed()) return send(res, 503, { error: 'A troca de senha está desativada neste ambiente de prévia.' });
  if (!USER_ACCOUNTS_ENABLED) return send(res, 503, { error: 'O acesso por conta ainda está desativado.' });
  if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
  if (!(await rateLimit(req, 'user-password-change', 8, 15 * 60))) return send(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos.' });

  const session = currentUserSession(req);
  if (!session) return send(res, 401, { error: 'Sua sessão expirou. Entre novamente.' });
  const currentPassword = typeof body?.currentPassword === 'string' ? body.currentPassword : '';
  const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : '';
  const confirmation = typeof body?.confirmation === 'string' ? body.confirmation : '';
  if (newPassword.length < 12 || newPassword.length > 128 || newPassword !== confirmation) {
    return send(res, 400, { error: 'A nova senha deve ter de 12 a 128 caracteres e as duas digitações precisam ser iguais.' });
  }

  const users = await readList(USERS_KEY);
  const user = users.find((item) => item.id === session.id && item.status !== 'disabled');
  if (!user || (Number(user.authVersion) || 0) !== session.authVersion) return send(res, 401, { error: 'Sua sessão expirou. Entre novamente.' });
  if (!verifyPassword(currentPassword, user.passwordSalt, user.passwordHash)) return send(res, 401, { error: 'Senha temporária ou atual incorreta.' });

  const { salt, hash } = hashPassword(newPassword);
  const result = Number(await redisCommand(['EVAL', CHANGE_USER_PASSWORD, '1', USERS_KEY, user.id, salt, hash, String(session.authVersion), new Date().toISOString()]));
  if (result !== 1) return send(res, 409, { error: 'A senha não foi alterada. Entre novamente e tente outra vez.' });
  return send(res, 200, { ok: true });
}

async function handleUserPasswordResetRequest(req, res, body) {
  if (!writesAllowed()) return send(res, 503, { error: 'Solicitações de reset estão desativadas neste ambiente de prévia.' });
  if (!USER_ACCOUNTS_ENABLED) return send(res, 503, { error: 'O acesso por conta ainda está desativado.' });
  if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
  if (!(await rateLimit(req, 'user-password-reset-request', 5, 60 * 60))) return send(res, 429, { error: 'Muitas solicitações. Tente novamente mais tarde.' });
  const phone = normalizePhone(body?.phone);
  if (!phone) return send(res, 400, { error: 'Informe o telefone cadastrado, com DDD.' });
  await redisCommand(['EVAL', REQUEST_USER_PASSWORD_RESET, '1', USERS_KEY, phone, new Date().toISOString()]);
  // Deliberately return the same response whether the phone exists or not.
  return send(res, 200, { ok: true });
}

async function requireAdmin(req, res) {
  if (!sameOrigin(req)) { send(res, 403, { error: 'Origem inválida.' }); return false; }
  if (!writesAllowed()) { send(res, 503, { error: 'Administração desativada neste ambiente de prévia.' }); return false; }
  if (!await isAdmin(req)) { send(res, 401, { error: 'Acesso administrativo necessário.' }); return false; }
  return true;
}

function requireMasterAdmin(req, res) {
  if (!sameOrigin(req)) { send(res, 403, { error: 'Origem inválida.' }); return false; }
  if (!writesAllowed()) { send(res, 503, { error: 'Administração desativada neste ambiente de prévia.' }); return false; }
  if (!isMasterAdmin(req)) { send(res, 401, { error: 'Somente o administrador master pode delegar ou revogar administradores.' }); return false; }
  return true;
}

async function handleAdminUserCreate(req, res, body) {
  if (!await requireAdmin(req, res)) return;
  if (!(await rateLimit(req, 'admin-user-create', 10, 60 * 60))) return send(res, 429, { error: 'Limite de criação de contas atingido. Tente mais tarde.' });
  const fullName = cleanText(body?.fullName, 100);
  const phone = normalizePhone(body?.phone);
  const email = normalizeEmail(body?.email);
  const password = typeof body?.password === 'string' ? body.password : '';
  if (fullName.length < 3 || !phone || email === null || password.length < 12 || password.length > 128) {
    return send(res, 400, { error: 'Informe nome, telefone, e-mail válido e senha inicial de 12 a 128 caracteres.' });
  }
  const { salt, hash } = hashPassword(password);
  const now = new Date().toISOString();
  const user = { id: crypto.randomUUID(), fullName, phone, ...(email ? { email } : {}), passwordSalt: salt, passwordHash: hash, status: 'active', consentAt: null, createdAt: now, createdByAdmin: true };
  const created = Number(await redisCommand(['EVAL', REGISTER_USER, '1', USERS_KEY, phone, JSON.stringify(user), email]));
  if (created === 0) return send(res, 409, { error: 'Já existe uma conta com esse telefone.' });
  if (created === -1) return send(res, 409, { error: 'Esse e-mail já está associado a outra conta.' });
  return send(res, 201, { ok: true, user: { id: user.id, fullName, phone, status: 'active', createdAt: now } });
}

async function handleAdminUserUpdate(req, res, body) {
  if (!await requireAdmin(req, res)) return;
  const id = cleanText(body?.id, 100);
  const fullName = cleanText(body?.fullName, 100);
  const phone = normalizePhone(body?.phone);
  const hasEmail = Object.prototype.hasOwnProperty.call(body || {}, 'email');
  if (hasEmail && !isMasterAdmin(req)) return send(res, 403, { error: 'Somente o administrador master pode alterar o e-mail da conta.' });
  const email = hasEmail ? normalizeEmail(body?.email) : '__KEEP__';
  if (!id || fullName.length < 3 || !phone || email === null) return send(res, 400, { error: 'Confira nome, telefone e e-mail.' });
  const result = Number(await redisCommand(['EVAL', UPDATE_USER_PROFILE, '1', USERS_KEY, id, fullName, phone, email, new Date().toISOString()]));
  if (result === -2) return send(res, 409, { error: 'Esse telefone já pertence a outra conta.' });
  if (result === -3) return send(res, 409, { error: 'Esse e-mail já está associado a outra conta.' });
  if (result !== 1) return send(res, 404, { error: 'Conta não encontrada.' });
  return send(res, 200, { ok: true });
}

async function handleUserProfileUpdate(req, res, body) {
  if (!writesAllowed()) return send(res, 503, { error: 'A atualização de dados está desativada neste ambiente de prévia.' });
  if (!USER_ACCOUNTS_ENABLED) return send(res, 503, { error: 'O acesso por conta ainda está desativado.' });
  if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
  if (!(await rateLimit(req, 'user-profile-update', 10, 60 * 60))) return send(res, 429, { error: 'Muitas atualizações. Tente novamente mais tarde.' });
  const session = currentUserSession(req);
  if (!session) return send(res, 401, { error: 'Sua sessão expirou. Entre novamente.' });
  const fullName = cleanText(body?.fullName, 100);
  const phone = normalizePhone(body?.phone);
  const email = normalizeEmail(body?.email);
  if (fullName.length < 3 || !phone || !email) return send(res, 400, { error: 'Informe nome completo, telefone com DDD e um e-mail válido.' });
  const users = await readList(USERS_KEY);
  const user = users.find((item) => item.id === session.id && item.status !== 'disabled');
  if (!user || (Number(user.authVersion) || 0) !== session.authVersion) return send(res, 401, { error: 'Sua sessão expirou. Entre novamente.' });
  const updatedAt = new Date().toISOString();
  const result = Number(await redisCommand(['EVAL', UPDATE_USER_PROFILE, '1', USERS_KEY, user.id, fullName, phone, email, updatedAt]));
  if (result === -2) return send(res, 409, { error: 'Esse telefone já pertence a outra conta.' });
  if (result === -3) return send(res, 409, { error: 'Esse e-mail já está associado a outra conta.' });
  if (result !== 1) return send(res, 404, { error: 'Conta não encontrada.' });
  return send(res, 200, { ok: true, user: { id: user.id, fullName, phone, email, createdAt: user.createdAt || null, updatedAt, role: user.role === 'admin' ? 'admin' : 'basic' } });
}

async function handleAdminUserPasswordReset(req, res, body) {
  if (!requireMasterAdmin(req, res)) return;
  if (!(await rateLimit(req, 'admin-user-password-reset', 10, 60 * 60))) {
    return send(res, 429, { error: 'Muitos resets de senha. Tente novamente mais tarde.' });
  }
  const id = cleanText(body?.id, 100);
  if (!id) return send(res, 400, { error: 'Conta inválida.' });

  const temporaryPassword = crypto.randomBytes(18).toString('base64url');
  const { salt, hash } = hashPassword(temporaryPassword);
  const now = new Date().toISOString();
  const version = Number(await redisCommand(['EVAL', RESET_USER_PASSWORD, '1', USERS_KEY, id, salt, hash, now]));
  if (version === -1) return send(res, 409, { error: 'Reative a conta antes de redefinir a senha.' });
  if (!version) return send(res, 404, { error: 'Conta não encontrada.' });
  return send(res, 200, { ok: true, temporaryPassword, mustChangePassword: true });
}

async function handleAdminUserStatus(req, res, body) {
  if (!await requireAdmin(req, res)) return;
  const id = cleanText(body?.id, 100);
  const status = body?.status === 'disabled' ? 'disabled' : body?.status === 'active' ? 'active' : '';
  if (!id || !status) return send(res, 400, { error: 'Conta ou situação inválida.' });
  const result = Number(await redisCommand(['EVAL', SET_USER_STATUS, '1', USERS_KEY, id, status, new Date().toISOString()]));
  if (result !== 1) return send(res, 404, { error: 'Conta não encontrada.' });
  return send(res, 200, { ok: true, status });
}

async function handleAdminUserDelete(req, res, body) {
  if (!await requireAdmin(req, res)) return;
  const id = cleanText(body?.id, 100);
  if (!id) return send(res, 400, { error: 'Identificador da conta inválido.' });
  const result = Number(await redisCommand(['EVAL', DELETE_USER_AND_OWN_OFFERS, '2', USERS_KEY, OFFERS_KEY, id]));
  if (result < 1) return send(res, 404, { error: 'Conta não encontrada.' });
  return send(res, 200, { ok: true, deletedOffers: result - 1 });
}

async function handleAdminUserRole(req, res, body) {
  if (!requireMasterAdmin(req, res)) return;
  if (!USER_ACCOUNTS_ENABLED) return send(res, 503, { error: 'O gerenciamento de contas está desativado neste ambiente.' });
  const id = cleanText(body?.id, 100);
  const role = body?.role === 'admin' ? 'admin' : body?.role === 'basic' ? 'basic' : '';
  if (!id || !role) return send(res, 400, { error: 'Conta ou nível de acesso inválido.' });
  const result = Number(await redisCommand(['EVAL', SET_USER_ROLE, '1', USERS_KEY, id, role, new Date().toISOString()]));
  if (result !== 1) return send(res, 404, { error: 'Conta não encontrada.' });
  return send(res, 200, { ok: true, role });
}

async function handleAdminOfferStatus(req, res, body) {
  if (!await requireAdmin(req, res)) return;
  const id = cleanText(body?.id, 100);
  const status = body?.status === 'paused' ? 'paused' : body?.status === 'active' ? 'active' : '';
  if (!id || !status) return send(res, 400, { error: 'Anúncio ou situação inválida.' });
  const result = Number(await redisCommand(['EVAL', CHANGE_ADMIN_OFFER_STATUS, '1', OFFERS_KEY, id, status, new Date().toISOString()]));
  if (result !== 1) return send(res, result === 2 ? 409 : 404, { error: result === 2 ? 'Anúncios vendidos ou excluídos não podem ser pausados ou reativados.' : 'Anúncio não encontrado ou ação indisponível para a situação atual.' });
  return send(res, 200, { ok: true, status });
}

async function handleOwnOfferStatus(req, res, body, status) {
  if (!writesAllowed()) return send(res, 503, { error: 'O gerenciamento está desativado neste ambiente de prévia.' });
  if (!USER_ACCOUNTS_ENABLED) return send(res, 503, { error: 'O gerenciamento de anúncios por conta ainda está desativado.' });
  if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
  const user = await findCurrentUser(req);
  if (!user) return send(res, 401, { error: 'Entre na sua conta para gerenciar seus anúncios.' });
  if (user.mustChangePassword) return send(res, 403, { error: 'Troque sua senha temporária antes de gerenciar anúncios.' });
  const id = cleanText(body?.id, 100);
  if (!id) return send(res, 400, { error: 'Identificador do anúncio inválido.' });
  const updatedAt = new Date().toISOString();
  const result = Number(await redisCommand(['EVAL', CHANGE_OWN_OFFER_STATUS, '1', OFFERS_KEY, id, user.id, status, updatedAt]));
  if (result !== 1) return send(res, result === 2 ? 409 : 404, { error: result === 2 ? 'Este anúncio já foi marcado como vendido.' : 'Ação indisponível: confira o status do anúncio.' });
  return send(res, 200, { ok: true, status });
}

async function handleOwnOfferUpdate(req, res, body) {
  if (!writesAllowed()) return send(res, 503, { error: 'O gerenciamento está desativado neste ambiente de prévia.' });
  if (!USER_ACCOUNTS_ENABLED) return send(res, 503, { error: 'O gerenciamento de anúncios por conta ainda está desativado.' });
  if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
  const user = await findCurrentUser(req);
  if (!user) return send(res, 401, { error: 'Entre na sua conta para editar seus anúncios.' });
  if (user.mustChangePassword) return send(res, 403, { error: 'Troque sua senha temporária antes de editar anúncios.' });
  const id = cleanText(body?.id, 100);
  const offer = makeOffer({ ...(body?.offer || {}), parentName: user.fullName, whatsapp: user.phone });
  if (!id || !offer) return send(res, 400, { error: 'Confira os dados do anúncio.' });
  const updatedAt = new Date().toISOString();
  const result = Number(await redisCommand(['EVAL', UPDATE_OWN_OFFER, '1', OFFERS_KEY, id, user.id, JSON.stringify(offer), updatedAt]));
  if (result !== 1) return send(res, result === 2 ? 409 : 404, { error: result === 2 ? 'Anúncios concluídos não podem ser editados.' : 'Anúncio não encontrado ou não pertence à sua conta.' });
  return send(res, 200, { ok: true });
}

async function handleMuralCreate(req, res, body) {
  if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
  if (!writesAllowed()) return send(res, 503, { error: 'Publicações estão desativadas neste ambiente de prévia.' });
  if (!await isAdmin(req)) return send(res, 401, { error: 'Acesso administrativo necessário para publicar no mural.' });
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
      if (type === 'offer') {
        const id = cleanText(queryValue(req, 'id'), 100);
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
          return send(res, 404, { error: 'Este anúncio não está disponível.' });
        }
        const offer = (await readList(OFFERS_KEY)).find((item) => item.id === id && item.status === 'active');
        if (!offer) return send(res, 404, { error: 'Este anúncio não está mais disponível.' });
        const { ownerUserId, ...publicOffer } = offer;
        return send(res, 200, { offer: publicOffer });
      }
      if (type === 'offers') {
        const admin = await isAdmin(req);
        const user = USER_ACCOUNTS_ENABLED ? await findCurrentUser(req) : null;
        const allOffers = await readList(OFFERS_KEY);
        const visibleOffers = allOffers.filter((offer) => !['sold', 'deleted', 'paused'].includes(offer.status));
        const items = admin ? allOffers : visibleOffers;
        return send(res, 200, {
          items: items.map(({ ownerUserId, ...offer }) => offer),
          isAdmin: admin,
          isMasterAdmin: isMasterAdmin(req),
          currentUser: user,
          accountsEnabled: USER_ACCOUNTS_ENABLED
        });
      }
      if (type === 'my-offers') {
        if (!USER_ACCOUNTS_ENABLED) return send(res, 503, { error: 'O gerenciamento de anúncios por conta ainda está desativado.' });
        const user = await findCurrentUser(req);
        if (!user) return send(res, 401, { error: 'Entre na sua conta para consultar seus anúncios.' });
        if (user.mustChangePassword) return send(res, 403, { error: 'Troque sua senha temporária antes de consultar seus anúncios.' });
        const items = (await readList(OFFERS_KEY))
          .filter((offer) => offer.ownerUserId === user.id && offer.status !== 'deleted')
          .map(({ ownerUserId, ...offer }) => offer);
        return send(res, 200, { items });
      }
      if (type === 'admin-users') {
        if (!await requireAdmin(req, res)) return;
        const users = await readList(USERS_KEY);
        const masterAdmin = isMasterAdmin(req);
        return send(res, 200, {
          isMasterAdmin: masterAdmin,
          items: users.map(({ id, fullName, phone, email, status, role, createdAt, updatedAt, createdByAdmin, mustChangePassword, passwordResetAt, passwordResetRequestedAt, lastPasswordResetRequestedAt }) => ({
            id, fullName, phone, ...(masterAdmin ? { email: email || '', passwordResetAt: passwordResetAt || null, passwordResetRequestedAt: passwordResetRequestedAt || null, lastPasswordResetRequestedAt: lastPasswordResetRequestedAt || passwordResetRequestedAt || null } : {}), status: status === 'disabled' ? 'disabled' : 'active', role: role === 'admin' ? 'admin' : 'basic', createdAt, updatedAt, createdByAdmin: createdByAdmin === true, mustChangePassword: mustChangePassword === true
          }))
        });
      }
      if (type === 'admin-summary') {
        if (!await requireAdmin(req, res)) return;
        const [users, offers] = await Promise.all([readList(USERS_KEY), readList(OFFERS_KEY)]);
        const now = Date.now();
        const recentCutoff = now - 30 * 24 * 60 * 60 * 1000;
        const createdRecently = (item) => {
          const createdAt = Date.parse(item.createdAt || '');
          return Number.isFinite(createdAt) && createdAt >= recentCutoff && createdAt <= now;
        };
        const activeUser = (user) => user.status !== 'disabled';
        const activeOffer = (offer) => !['sold', 'deleted', 'paused'].includes(offer.status);
        const activeCount = (predicate) => offers.filter((offer) => activeOffer(offer) && predicate(offer)).length;
        return send(res, 200, {
          snapshotAt: new Date(now).toISOString(),
          users: {
            total: users.length,
            active: users.filter(activeUser).length,
            disabled: users.filter((user) => user.status === 'disabled').length,
            basic: users.filter((user) => user.role !== 'admin').length,
            admins: users.filter((user) => user.role === 'admin' && activeUser(user)).length,
            createdLast30Days: users.filter(createdRecently).length
          },
          offers: {
            total: offers.length,
            active: offers.filter(activeOffer).length,
            paused: offers.filter((offer) => offer.status === 'paused').length,
            sold: offers.filter((offer) => offer.status === 'sold').length,
            deleted: offers.filter((offer) => offer.status === 'deleted').length,
            books: activeCount((offer) => offer.category !== 'uniform'),
            uniforms: activeCount((offer) => offer.category === 'uniform'),
            createdLast30Days: offers.filter(createdRecently).length
          }
        });
      }
      if (type === 'admin-password-reset-requests') {
        if (!requireMasterAdmin(req, res)) return;
        const users = await readList(USERS_KEY);
        const items = users
          .filter((user) => user.status !== 'disabled' && Boolean(user.passwordResetRequestedAt))
          .map(({ id, fullName, phone, email, passwordResetRequestedAt }) => ({ id, fullName, phone, email: email || '', requestedAt: passwordResetRequestedAt }));
        return send(res, 200, { items });
      }
      if (type === 'mural') return send(res, 200, { items: await readList(MURAL_KEY) });
      return send(res, 400, { error: 'Tipo de consulta inválido.' });
    }

    const body = parseBody(req);
    if (!body) return send(res, 400, { error: 'Corpo da solicitação inválido.' });

    if (req.method === 'POST' && body.action === 'admin-login') return await handleAdminLogin(req, res, body);
    if (req.method === 'POST' && body.action === 'admin-user-create') return await handleAdminUserCreate(req, res, body);
    if (req.method === 'POST' && body.action === 'admin-user-update') return await handleAdminUserUpdate(req, res, body);
    if (req.method === 'POST' && body.action === 'admin-user-status') return await handleAdminUserStatus(req, res, body);
    if (req.method === 'POST' && body.action === 'admin-user-role') return await handleAdminUserRole(req, res, body);
    if (req.method === 'POST' && body.action === 'admin-user-delete') return await handleAdminUserDelete(req, res, body);
    if (req.method === 'POST' && body.action === 'admin-offer-status') return await handleAdminOfferStatus(req, res, body);
    if (req.method === 'POST' && body.action === 'admin-logout') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
      res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && body.action === 'user-register') return await handleUserRegister(req, res, body);
    if (req.method === 'POST' && body.action === 'user-login') return await handleUserLogin(req, res, body);
    if (req.method === 'POST' && body.action === 'user-password-change') return await handleUserPasswordChange(req, res, body);
    if (req.method === 'POST' && body.action === 'user-profile-update') return await handleUserProfileUpdate(req, res, body);
    if (req.method === 'POST' && body.action === 'user-password-reset-request') return await handleUserPasswordResetRequest(req, res, body);
    if (req.method === 'POST' && body.action === 'admin-user-password-reset') return await handleAdminUserPasswordReset(req, res, body);
    if (req.method === 'POST' && body.action === 'user-logout') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
      res.setHeader('Set-Cookie', `${USER_SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && body.action === 'offer-sold') return await handleOwnOfferStatus(req, res, body, 'sold');
    if (req.method === 'POST' && body.action === 'offer-delete-own') return await handleOwnOfferStatus(req, res, body, 'deleted');
    if (req.method === 'POST' && body.action === 'offer-pause') return await handleOwnOfferStatus(req, res, body, 'paused');
    if (req.method === 'POST' && body.action === 'offer-reactivate') return await handleOwnOfferStatus(req, res, body, 'active');
    if (req.method === 'POST' && body.action === 'offer-update-own') return await handleOwnOfferUpdate(req, res, body);
    if (req.method === 'POST' && body.type === 'offer') return await handleCreate(req, res, body.offer);
    if (req.method === 'POST' && body.type === 'mural') return await handleMuralCreate(req, res, body.item);

    if (req.method === 'PUT') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
      if (!writesAllowed()) return send(res, 503, { error: 'Alterações estão desativadas neste ambiente de prévia.' });
      if (!await isAdmin(req)) return send(res, 401, { error: 'Acesso administrativo necessário.' });
      const id = cleanText(queryValue(req, 'id'), 100);
      const offer = makeOffer(body.offer || {});
      if (!id || !offer) return send(res, 400, { error: 'Confira os dados do anúncio.' });
      const result = await redisCommand(['EVAL', UPDATE_JSON_ITEM, '1', OFFERS_KEY, id, JSON.stringify(offer), new Date().toISOString()]);
      if (Number(result) !== 1) return send(res, 404, { error: 'Anúncio não encontrado.' });
      return send(res, 200, { ok: true });
    }

    if (req.method === 'DELETE') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'Origem inválida.' });
      if (!writesAllowed()) return send(res, 503, { error: 'Exclusões estão desativadas neste ambiente de prévia.' });
      if (!await isAdmin(req)) return send(res, 401, { error: 'Acesso administrativo necessário.' });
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
