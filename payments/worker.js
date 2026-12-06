// ============================================================
// 💳 Оплата зимової риболовлі через plata by mono
// Cloudflare Worker: створює рахунок у monobank і приймає webhook про оплату.
//
// Секрети (Cloudflare → Worker → Settings → Variables and Secrets):
//   MONO_TOKEN       — X-Token еквайрингу (спершу тестовий з api.monobank.ua)
//   FIREBASE_SECRET  — Database secret (Firebase → Project settings → Service accounts)
//   TG_BOT_TOKEN     — токен Telegram-бота
//   TG_ADMIN_IDS     — chat id адмінів через кому
// Звичайні змінні (див. wrangler.toml):
//   FIREBASE_DB_URL  — https://....firebasedatabase.app
//   SITE_URL         — https://ozero.didyliv.... (куди повертати клієнта після оплати)
//   ALLOWED_ORIGINS  — домени, яким можна звертатися до воркера, через кому
//
// Маршрути:
//   POST /pay      {date, id}  → {pageUrl}       створити рахунок і отримати посилання на оплату
//   GET  /status?date=&id=     → {paid, status}  стан оплати (для екрана повернення)
//   POST /cancel   {date, id}  → {ok}            скасувати неоплачене бронювання (рахунок анулюється)
//   POST /webhook              ← monobank        підтвердження оплати (підпис x-sign перевіряється)
//   cron (кожні 5 хв)                               видаляє неоплачені бронювання, у яких минув час на оплату
//                                                   (Cloudflare → Worker → Settings → Trigger Events → Cron: */5 * * * *)
//
// Telegram адмінам надсилається лише після оплати: неоплачені заявки їх не турбують.
// ============================================================

// ⚠️ Ціни — такі самі, як у WINTER в winter.html / admin.html.
// Сума рахунку рахується тут, а не береться з браузера.
const PRICES = { rodPrice: 400, comboRodPrice: 200, zPrice: 100, zMax: 5 };
const TYPE_NAMES = { peaceful: 'Мирна риба', predator: 'Хижак', none: 'Жерлиці' };
// ⏱ Скільки тримаємо неоплачене бронювання (від createdAt). Таке саме число — WINTER.payHoldMin у winter.html.
// Рахунок mono діє рівно до кінця цього часу; прострочені бронювання прибирає cron (scheduled нижче).
const HOLD_MIN = 30;
const MIN_INVOICE_SEC = 5 * 60;         // якщо до кінця лишилось менше — даємо 5 хв, щоб встигнути оплатити
const MONO = 'https://api.monobank.ua';

function calcPrice(type, z) {
  z = Math.max(0, Math.min(PRICES.zMax, Number(z) || 0));
  const hasRod = type === 'peaceful' || type === 'predator';
  const combo = hasRod && z >= PRICES.zMax;
  const rod = hasRod ? (combo ? PRICES.comboRodPrice : PRICES.rodPrice) : 0;
  return rod + z * PRICES.zPrice;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      if (url.pathname === '/webhook' && req.method === 'POST') return await handleWebhook(req, env);
      if (url.pathname === '/pay' && req.method === 'POST')     return json(await handlePay(req, env, url), 200, cors);
      if (url.pathname === '/cancel' && req.method === 'POST')  return json(await handleCancel(req, env), 200, cors);
      if (url.pathname === '/status' && req.method === 'GET')   return json(await handleStatus(url, env), 200, cors);
      return json({ error: 'not found' }, 404, cors);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error(e);
      return json({ error: e.message }, status, cors);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(cleanupExpired(env));
  },
};

/* ---------- Час на оплату ---------- */
function holdUntil(b) {
  const created = Math.min(Date.parse(b.createdAt) || Date.now(), Date.now());   // createdAt з майбутнього не продовжує час
  return created + HOLD_MIN * 60 * 1000;
}
const needsPayment = b => !b.payment && b.source !== 'admin' && !b.createdBy;

// Звільнити неоплачене бронювання: спершу анулювати рахунок mono, потім видалити.
// Повертає 'deleted' | 'paid' | 'processing' | 'error'.
async function releaseBooking(env, key, b) {
  if (b.payment) return 'paid';
  if (b.mono?.invoiceId) {
    const st = await monoGet(env, `/api/merchant/invoice/status?invoiceId=${encodeURIComponent(b.mono.invoiceId)}`);
    if (['success', 'processing', 'hold'].includes(st.status)) {
      await applyInvoice(env, st);
      return st.status === 'success' ? 'paid' : 'processing';
    }
    if (st.status !== 'expired') {
      try { await mono(env, '/api/merchant/invoice/remove', { invoiceId: b.mono.invoiceId }); }
      catch (e) { if (st.status !== 'failure') return 'error'; }
    }
  }
  await fbDelete(env, `winterBookings/${key}`);
  return 'deleted';
}

// Якщо час на оплату минув — звільняємо. true, якщо бронювання видалено.
async function expireIfOverdue(env, key, b) {
  if (!needsPayment(b) || Date.now() < holdUntil(b)) return false;
  return (await releaseBooking(env, key, b)) === 'deleted';
}

async function cleanupExpired(env) {
  const today = kyivToday();
  const all = await fbGet(env, 'winterBookings', { orderBy: '"$key"', startAt: `"${today}"` }) || {};
  let n = 0;
  for (const [date, day] of Object.entries(all)) {
    for (const [id, b] of Object.entries(day || {})) {
      try { if (await expireIfOverdue(env, `${date}/${id}`, b)) n++; }
      catch (e) { console.error('cleanup', date, id, e.message); }
    }
  }
  if (n) console.log(`cleanup: видалено ${n} неоплачених бронювань`);
}

/* ---------- /pay ---------- */
async function handlePay(req, env, url) {
  const { date, id } = await req.json().catch(() => ({}));
  const key = checkKey(date, id);
  const b = await fbGet(env, `winterBookings/${key}`);
  if (!b) throw httpError(404, 'Бронювання не знайдено');
  if (b.payment) throw httpError(409, 'Бронювання вже оплачено');
  if (date < kyivToday()) throw httpError(410, 'Цей день уже минув');
  if (await expireIfOverdue(env, key, b)) throw httpError(410, 'Час на оплату минув, бронювання скасовано');
  const until = holdUntil(b);

  const amount = calcPrice(b.type, b.zherlytsi);
  if (amount <= 0) throw httpError(400, 'Нульова сума');

  // Якщо є ще живий рахунок на ту саму суму — віддаємо його, а не плодимо нові
  if (b.mono?.pageUrl && b.mono.status === 'created' && b.mono.amount === amount &&
      Date.now() < Date.parse(b.mono.expiresAt || 0) - 60 * 1000) {
    return { pageUrl: b.mono.pageUrl };
  }

  // Призначення платежу (КВЕД 93.19): «Оплата послуг спортивної риболовлі 12.12.2026»
  const destination = `Оплата послуг спортивної риболовлі ${date.split('-').reverse().join('.')}`;
  const self = `${url.protocol}//${url.host}`;
  const back = new URL('winter', env.SITE_URL.replace(/\/?$/, '/'));
  back.searchParams.set('paid', `${date}~${id}`);

  // Рахунок живе до кінця часу на оплату (але не менше 5 хв)
  const validity = Math.max(MIN_INVOICE_SEC, Math.ceil((until - Date.now()) / 1000));
  const inv = await mono(env, '/api/merchant/invoice/create', {
    amount: amount * 100,
    ccy: 980,
    merchantPaymInfo: {
      reference: key,
      destination,
    },
    redirectUrl: back.toString(),
    webHookUrl: `${self}/webhook`,
    validity: validity,
  });

  await fbPatch(env, `winterBookings/${key}/mono`, {
    invoiceId: inv.invoiceId, pageUrl: inv.pageUrl, amount, status: 'created',
    expiresAt: new Date(Date.now() + validity * 1000).toISOString(),
    modifiedDate: null,
  });
  return { pageUrl: inv.pageUrl, holdUntil: new Date(until).toISOString() };
}

/* ---------- /status ---------- */
async function handleStatus(url, env) {
  const date = url.searchParams.get('date'), id = url.searchParams.get('id');
  const key = checkKey(date, id);
  let b = await fbGet(env, `winterBookings/${key}`);
  if (!b) throw httpError(404, 'Бронювання не знайдено');
  // Webhook міг ще не дійти — питаємо monobank напряму
  if (!b.payment && b.mono?.invoiceId) {
    const st = await monoGet(env, `/api/merchant/invoice/status?invoiceId=${encodeURIComponent(b.mono.invoiceId)}`);
    if (st.reference === key) b = (await applyInvoice(env, st)) || b;
  }
  if (!b.payment && await expireIfOverdue(env, key, b)) throw httpError(410, 'Час на оплату минув, бронювання скасовано');
  return {
    paid: !!b.payment,
    status: b.payment ? 'success' : (b.mono?.status || 'none'),
    amount: b.price,
    date: b.date, type: b.type, zherlytsi: b.zherlytsi || 0,
    holdUntil: needsPayment(b) ? new Date(holdUntil(b)).toISOString() : null,
  };
}

/* ---------- /cancel ---------- */
async function handleCancel(req, env) {
  const { date, id } = await req.json().catch(() => ({}));
  const key = checkKey(date, id);
  const b = await fbGet(env, `winterBookings/${key}`);
  if (!b) return { ok: true };                                  // уже немає
  if (b.source === 'admin' || b.createdBy) throw httpError(403, 'Це бронювання може скасувати лише адміністратор');
  const res = await releaseBooking(env, key, b);
  if (res === 'paid')       throw httpError(409, 'Бронювання вже оплачено');
  if (res === 'processing') throw httpError(409, 'Оплата вже обробляється');
  if (res === 'error')      throw httpError(502, 'Не вдалося скасувати рахунок. Спробуйте ще раз.');
  return { ok: true };
}

/* ---------- /webhook ---------- */
async function handleWebhook(req, env) {
  const raw = new Uint8Array(await req.arrayBuffer());
  const sign = req.headers.get('x-sign') || '';
  if (!(await verifySign(env, raw, sign))) return new Response('bad signature', { status: 400 });
  const data = JSON.parse(new TextDecoder().decode(raw));
  await applyInvoice(env, data);
  return new Response('ok');   // 200, інакше monobank повторить ще до 3 разів
}

// Застосувати стан рахунку (з webhook або /status) до бронювання.
async function applyInvoice(env, inv) {
  const ref = String(inv.reference || '');
  const [date, id] = ref.split('/');
  let key;
  try { key = checkKey(date, id); } catch { return null; }
  const b = await fbGet(env, `winterBookings/${key}`);
  if (!b) {
    if (inv.status === 'success')   // оплата прийшла, а бронювання вже видалене — треба повернути гроші
      await tg(env, `⚠️ Оплата за видалене бронювання!\n\n📅 ${fmtDate(date)}\n💰 ${(inv.finalAmount ?? inv.amount ?? 0) / 100} грн\n🧾 ${inv.invoiceId}\n\nЗнайдіть платіж у web.monobank.ua і зробіть повернення.`);
    return null;
  }
  // Рахунок не від цього бронювання (наприклад, старий) — ігноруємо, якщо він не оплачений
  if (b.mono?.invoiceId && b.mono.invoiceId !== inv.invoiceId && inv.status !== 'success') return b;
  // Webhook-и можуть приходити не по черзі: актуальний той, у кого більший modifiedDate
  if (b.mono?.modifiedDate && inv.modifiedDate && Date.parse(inv.modifiedDate) < Date.parse(b.mono.modifiedDate)) return b;

  const patch = {
    'mono/status': inv.status,
    'mono/modifiedDate': inv.modifiedDate || null,
  };
  if (inv.invoiceId) patch['mono/invoiceId'] = inv.invoiceId;
  if (inv.failureReason) patch['mono/failureReason'] = inv.failureReason;

  let justPaid = false;
  const paidUah = (inv.finalAmount ?? inv.amount ?? 0) / 100;
  if (inv.status === 'success' && !b.payment) {
    patch.payment = 'mono';
    patch.paidAt = inv.modifiedDate || new Date().toISOString();
    patch.paidAmount = paidUah;
    justPaid = true;
  }
  if (inv.status === 'reversed' && b.payment === 'mono') {
    patch['mono/refundedAt'] = inv.modifiedDate || new Date().toISOString();
  }
  await fbPatch(env, `winterBookings/${key}`, patch);
  const fresh = { ...b, payment: patch.payment || b.payment, mono: { ...(b.mono || {}), status: inv.status } };

  if (justPaid) {
    const mismatch = paidUah !== b.price ? `\n⚠️ Сума в бронюванні: ${b.price} грн` : '';
    await tg(env,
      `❄️ Нове зимове бронювання — оплачено ✅\n\n📅 ${fmtDate(date)}\n` +
      `${b.type !== 'none' ? (b.type === 'predator' ? '🎣 ' : '🐟 ') + TYPE_NAMES[b.type] + '\n' : ''}` +
      `${b.zherlytsi ? `🚩 Жерлиці: ${b.zherlytsi} (друге озеро)\n` : ''}` +
      `💰 ${paidUah} грн${b.combo ? ' (комбо)' : ''} · 💳 mono${mismatch}\n` +
      `👤 ${b.name}\n📞 ${b.phone}`);
  }
  if (inv.status === 'reversed' && b.payment === 'mono') {
    await tg(env, `↩️ Повернення коштів (mono)\n\n📅 ${fmtDate(date)}\n👤 ${b.name}\n💰 ${paidUah} грн`);
  }
  return fresh;
}

/* ---------- Підпис webhook (ECDSA P-256 / SHA-256, підпис у DER, base64) ---------- */
let pubKeyCache = null;
async function getPubKey(env, refresh) {
  if (pubKeyCache && !refresh) return pubKeyCache;
  const r = await monoGet(env, '/api/merchant/pubkey');
  const b64 = typeof r === 'string' ? r : r.key;
  pubKeyCache = await importPemKey(atob(b64));
  return pubKeyCache;
}
async function importPemKey(pem) {
  const der = b64ToBytes(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
  return crypto.subtle.importKey('spki', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
}
async function verifySign(env, body, signB64) {
  if (!signB64) return false;
  let sig;
  try { sig = derToRaw(b64ToBytes(signB64)); } catch { return false; }
  const check = key => crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, body);
  if (await check(await getPubKey(env))) return true;
  return check(await getPubKey(env, true));      // ключ міг змінитися
}
// WebCrypto чекає підпис як r||s (64 байти), а monobank дає ASN.1 DER
function derToRaw(der) {
  let i = 0;
  if (der[i++] !== 0x30) throw new Error('bad DER');
  if (der[i] & 0x80) i += (der[i] & 0x7f) + 1; else i++;
  const part = () => {
    if (der[i++] !== 0x02) throw new Error('bad DER');
    const len = der[i++];
    let v = der.slice(i, i + len); i += len;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    const out = new Uint8Array(32); out.set(v, 32 - v.length);
    return out;
  };
  const r = part(), s = part();
  const raw = new Uint8Array(64); raw.set(r, 0); raw.set(s, 32);
  return raw;
}
function b64ToBytes(b64) { return Uint8Array.from(atob(b64), c => c.charCodeAt(0)); }

/* ---------- monobank ---------- */
async function mono(env, path, body) {
  const r = await fetch(MONO + path, {
    method: 'POST',
    headers: { 'X-Token': env.MONO_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const t = await r.text();
  if (!r.ok) { console.error('mono', path, r.status, t); throw httpError(502, 'monobank: ' + (safeJson(t)?.errText || r.status)); }
  return safeJson(t) ?? {};
}
async function monoGet(env, path) {
  const r = await fetch(MONO + path, { headers: { 'X-Token': env.MONO_TOKEN } });
  const t = await r.text();
  if (!r.ok) { console.error('mono', path, r.status, t); throw httpError(502, 'monobank: ' + (safeJson(t)?.errText || r.status)); }
  return safeJson(t) ?? t;
}

/* ---------- Firebase REST ---------- */
function fbUrl(env, path, query) {
  const q = new URLSearchParams({ auth: env.FIREBASE_SECRET, ...(query || {}) });
  return `${env.FIREBASE_DB_URL.replace(/\/$/, '')}/${path}.json?${q}`;
}
async function fbGet(env, path, query) {
  const r = await fetch(fbUrl(env, path, query));
  if (!r.ok) throw new Error('firebase get ' + r.status);
  return r.json();
}
async function fbPatch(env, path, data) {
  const r = await fetch(fbUrl(env, path), { method: 'PATCH', body: JSON.stringify(data) });
  if (!r.ok) throw new Error('firebase patch ' + r.status + ' ' + await r.text());
}

async function fbDelete(env, path) {
  const r = await fetch(fbUrl(env, path), { method: 'DELETE' });
  if (!r.ok) throw new Error('firebase delete ' + r.status);
}

/* ---------- Telegram ---------- */
async function tg(env, text) {
  if (!env.TG_BOT_TOKEN) return;
  await Promise.all(String(env.TG_ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean).map(chat_id =>
    fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id, text }),
    }).catch(() => {})));
}

/* ---------- Дрібниці ---------- */
function checkKey(date, id) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !/^[A-Za-z0-9_-]{4,40}$/.test(id || ''))
    throw httpError(400, 'Невірний номер бронювання');
  return `${date}/${id}`;
}
function kyivToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(new Date());
}
const MONTHS = ['січня','лютого','березня','квітня','травня','червня','липня','серпня','вересня','жовтня','листопада','грудня'];
function fmtDate(d) { const [y, m, dd] = d.split('-').map(Number); return `${dd} ${MONTHS[m - 1]} ${y}`; }
function httpError(status, message) { return Object.assign(new Error(message), { status }); }
function safeJson(t) { try { return JSON.parse(t); } catch { return null; } }
function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status, headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' } });
}
function corsHeaders(req, env) {
  const origin = req.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const ok = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return ok ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin' } : { 'Vary': 'Origin' };
}
