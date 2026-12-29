// Сервер бота «Мій ритм» (раніше «Моя тарілка») для Cloudflare Workers.
// Потрібно: секрет BOT_TOKEN, сховище KV з назвою DB, розклад (Cron) "* * * * *".
// Що робить: дає й забирає доступ, приймає запити на доступ, надсилає нагадування.
const ADMIN = 8528713263;
const SITE = 'https://kovalchukdaryna.github.io';
const APP = SITE + '/moya-tarilka/';
const KINDS = {
  water: 'Час випити склянку води 💧',
  meal: 'Час поїсти. Не забудьте записати прийом у трекер 🍽',
  train: 'Час тренування. Почніть із розминки 5 хвилин 💪',
  weigh: 'Доброго ранку! Час зважитися ⚖️',
};
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
async function hmac(key, text) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(text));
}
// Telegram підписує дані відкриття застосунку. Перевіряємо підпис, щоб ніхто не видав себе за іншу людину.
export async function verify(initData, token, now = Date.now()) {
  const p = new URLSearchParams(String(initData || '')), hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const text = [...p].map(([k, v]) => k + '=' + v).sort().join('\n');
  if (hex(await hmac(await hmac('WebAppData', token), text)) !== hash) return null;
  if (now / 1000 - Number(p.get('auth_date')) > 86400) return null;
  try { const u = JSON.parse(p.get('user')); return Number.isInteger(u.id) ? u : null; } catch { return null; }
}
const tg = (env, method, body) => fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
const get = async (env, key, def) => (await env.DB.get(key, 'json')) ?? def;
const put = (env, key, v, o) => env.DB.put(key, JSON.stringify(v), o);
const nameOf = u => ([u.first_name, u.last_name].filter(Boolean).join(' ') || 'Без імені').slice(0, 60) + (u.username ? ' @' + u.username : '');
const people = env => get(env, 'people', {});
const allowed = async (env, id) => id === ADMIN || !!(await people(env))[id];

async function grant(env, id, name) {
  const p = await people(env); p[id] = { name, at: new Date().toISOString().slice(0, 10) };
  await put(env, 'people', p); await env.DB.delete('ask:' + id);
  return tg(env, 'sendMessage', { chat_id: id, text: 'Доступ до «Мого ритму» відкрито. Натисніть кнопку, щоб почати.', reply_markup: openBtn });
}
async function revoke(env, id) {
  const p = await people(env), name = p[id]?.name; delete p[id]; await put(env, 'people', p);
  const r = await get(env, 'rem', {}); if (r[id]) { delete r[id]; await put(env, 'rem', r); }
  return name;
}
// Людина виходить сама: прибираємо доступ і нагадування, власниці приходить повідомлення.
async function leave(env, u) {
  await env.DB.delete('ask:' + u.id);
  if (await revoke(env, u.id)) await tg(env, 'sendMessage', { chat_id: ADMIN, text: `${nameOf(u)} — вихід із «Мого ритму». Доступ прибрано.` });
}
const leaveBtn = [{ text: 'Вийти й видалити мої дані', web_app: { url: APP + '?leave=1' } }];
const openBtn = { inline_keyboard: [[{ text: 'Відкрити «Мій ритм»', web_app: { url: APP } }]] };
const adminKb = { resize_keyboard: true, keyboard: [
  [{ text: '➕ Додати людину', request_users: { request_id: 1, user_is_bot: false, max_quantity: 10, request_name: true, request_username: true } }],
  [{ text: '👥 Хто має доступ' }]] };
async function sendPeople(env, edit) {
  const e = Object.entries(await people(env));
  const body = { chat_id: ADMIN, text: e.length ? `Доступ мають: ${e.length}. Натисніть на людину, щоб прибрати доступ.` : 'Поки доступ маєте лише ви.',
    reply_markup: { inline_keyboard: e.slice(0, 90).map(([id, u]) => [{ text: '✕ ' + u.name, callback_data: 'del:' + id }]) } };
  return edit ? tg(env, 'editMessageText', { ...body, message_id: edit }) : tg(env, 'sendMessage', body);
}
async function askAccess(env, u) {
  if (await allowed(env, u.id)) return 'ok';
  if (await env.DB.get('ask:' + u.id)) return 'wait';
  await put(env, 'ask:' + u.id, { name: nameOf(u) }, { expirationTtl: 86400 });
  await tg(env, 'sendMessage', { chat_id: ADMIN, text: `${nameOf(u)} просить доступ до «Мого ритму».\nID: ${u.id}`,
    reply_markup: { inline_keyboard: [[{ text: '✓ Дати доступ', callback_data: 'yes:' + u.id }, { text: '✕ Відмовити', callback_data: 'no:' + u.id }]] } });
  return 'sent';
}
async function update(env, up) {
  const mc = up.my_chat_member; // людина видалила або заблокувала бота
  if (mc) { if (mc.chat?.type === 'private' && mc.new_chat_member?.status === 'kicked' && mc.from.id !== ADMIN) await leave(env, mc.from); return; }
  const cb = up.callback_query;
  if (cb) {
    const [act, idS] = String(cb.data || '').split(':'), id = Number(idS), msg = cb.message?.message_id;
    const done = text => tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text });
    if (act === 'ask') { const r = await askAccess(env, cb.from); return done(r === 'ok' ? 'Доступ уже є' : r === 'wait' ? 'Запит уже надіслано' : 'Запит надіслано'); }
    if (cb.from.id !== ADMIN) return done('Це може зробити лише власниця');
    if (act === 'back') { await done(''); return sendPeople(env, msg); }
    if (!Number.isInteger(id) || id === ADMIN) return done('');
    if (act === 'yes') { const a = await get(env, 'ask:' + id, null); await grant(env, id, a?.name || 'ID ' + id); await done('Доступ надано'); return tg(env, 'editMessageText', { chat_id: ADMIN, message_id: msg, text: `Доступ надано: ${a?.name || id}` }); }
    if (act === 'no') { await done('Відмовлено'); return tg(env, 'editMessageText', { chat_id: ADMIN, message_id: msg, text: 'У доступі відмовлено.' }); }
    if (act === 'del') { const p = await people(env); await done(''); if (!p[id]) return sendPeople(env, msg);
      return tg(env, 'editMessageText', { chat_id: ADMIN, message_id: msg, text: `Прибрати доступ: ${p[id].name}?`, reply_markup: { inline_keyboard: [[{ text: 'Так, прибрати', callback_data: 'rm:' + id }, { text: 'Ні', callback_data: 'back:0' }]] } }); }
    if (act === 'rm') { await revoke(env, id); await done('Доступ прибрано'); return sendPeople(env, msg); }
    return done('');
  }
  const m = up.message;
  if (!m?.from || m.chat?.type !== 'private') return;
  const say = (text, reply_markup) => tg(env, 'sendMessage', { chat_id: m.chat.id, text, reply_markup });
  if (m.from.id === ADMIN) {
    if (m.users_shared) {
      const bad = [];
      for (const u of m.users_shared.users || []) if (u.user_id !== ADMIN) { const n = nameOf(u), r = await grant(env, u.user_id, n); if (!r?.ok) bad.push(n); }
      return say('Доступ надано.' + (bad.length ? `\n\nБот не може написати першим: ${bad.join(', ')}. Надішліть їм посилання https://t.me/moya_tarilka_bot` : ''), adminKb);
    }
    if (/^\/people|Хто має доступ/.test(m.text || '')) return sendPeople(env);
    await say('Тут ви керуєте доступом до трекера.', adminKb);
    return say('А це сам трекер:', openBtn);
  }
  if (/^\/leave/.test(m.text || '')) return say('Щоб видалити свої записи, доступ і нагадування, натисніть кнопку й підтвердьте.', { inline_keyboard: [leaveBtn] });
  if (await allowed(env, m.from.id)) return say('Вітаємо в «Моєму ритмі»!', { inline_keyboard: [...openBtn.inline_keyboard, leaveBtn] });
  return say('Це закритий трекер. Можна попросити доступ у власниці.', { inline_keyboard: [[{ text: 'Попросити доступ', callback_data: 'ask:0' }]] });
}
export function cleanRem(r) {
  const o = {};
  for (const k of Object.keys(KINDS)) { const x = r?.[k]; if (!x) continue;
    const t = String(x.t || '').split(/[,;\s]+/).filter(v => /^([01]\d|2[0-3]):[0-5]\d$/.test(v)).slice(0, 12); o[k] = { on: !!x.on && t.length > 0, t: t.join(', ') }; }
  return o;
}
export function due(all, when) {
  const out = [];
  for (const [id, { rem, tz }] of Object.entries(all)) {
    let p; try { p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(when).map(x => [x.type, x.value])); } catch { continue; }
    const now = p.hour + ':' + p.minute;
    for (const k of Object.keys(KINDS)) if (rem[k]?.on && !(k === 'train' && p.weekday === 'Sun') && rem[k].t.split(', ').includes(now)) out.push([Number(id), KINDS[k]]);
  }
  return out;
}
// Фото й опис бота. Щоб змінити: оновити текст тут або telegram/avatar.jpg і збільшити LOOK.
const LOOK = 3;
const NAME = "Мій ритм";
const ABOUT = "Привіт! Це «Мій ритм» 🌙\n\nТут легко бачити, що ти їси за день і чого бракує.\n\n🥗 записуй їжу, воду й вагу\n🍳 дивись, чи вистачає овочів і білка\n🍲 бери ідеї для вечері разом із рецептом\n🔔 став нагадування, щоб не забути поїсти чи попити води\n\nБез складних таблиць: трекер сам підкаже, що додати, а чого взяти менше.\n\nТрекер закритий, тож спершу попроси доступ. Натисни «Старт», і почнемо 👇";
const SHORT = "Їжа, вода й вага в одному місці. Трекер підкаже, чого бракує у твоїй тарілці 🥗";
async function look(env) {
  if ((await env.DB.get('look')) === String(LOOK)) return '';
  const bad = [], ok = (n, r) => { if (!r?.ok) bad.push(n + ': ' + (r?.description || 'помилка')); };
  ok('імʼя', await tg(env, 'setMyName', { name: NAME }));
  ok('кнопка меню', await tg(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: NAME, web_app: { url: APP } } }));
  ok('опис', await tg(env, 'setMyDescription', { description: ABOUT }));
  ok('короткий опис', await tg(env, 'setMyShortDescription', { short_description: SHORT }));
  const img = await fetch(APP + 'telegram/avatar.jpg?v=' + LOOK);
  if (!img.ok) bad.push('фото: не знайдено на сайті');
  else {
    const f = new FormData(); f.set('photo', JSON.stringify({ type: 'static', photo: 'attach://a' })); f.set('a', new Blob([await img.arrayBuffer()], { type: 'image/jpeg' }), 'avatar.jpg');
    ok('фото', await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setMyProfilePhoto`, { method: 'POST', body: f }).then(r => r.json()));
  }
  if (!bad.length) await env.DB.put('look', String(LOOK));
  return bad.length ? ' Не оновлено: ' + bad.join('; ') : ' Імʼя, фото й опис оновлено.';
}
// Підключає бота до цього сервера один раз, при першому зверненні.
async function hook(env, origin) {
  if ((await env.DB.get('hook')) === origin + '#2') return true;
  const r = await tg(env, 'setWebhook', { url: origin + '/tg', secret_token: hex(await hmac(env.BOT_TOKEN, 'hook')), allowed_updates: ['message', 'callback_query', 'my_chat_member'] });
  if (!r.ok) return false;
  await tg(env, 'setMyCommands', { commands: [{ command: 'start', description: 'Відкрити трекер' }, { command: 'leave', description: 'Вийти й видалити мої дані' }] });
  await tg(env, 'setMyCommands', { commands: [{ command: 'start', description: 'Меню' }, { command: 'people', description: 'Хто має доступ' }], scope: { type: 'chat', chat_id: ADMIN } });
  await env.DB.put('hook', origin + '#2'); return true;
}
export default {
  async fetch(req, env) {
    const url = new URL(req.url), cors = { 'Access-Control-Allow-Origin': SITE, 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST' };
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', ...cors } });
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (!env.BOT_TOKEN || !env.DB) return new Response('Ще не налаштовано: потрібні BOT_TOKEN і сховище DB.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    if (url.pathname === '/tg' && req.method === 'POST') {
      if (req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== hex(await hmac(env.BOT_TOKEN, 'hook'))) return new Response('', { status: 403 });
      try { await update(env, await req.json()); } catch (e) { console.log('update', e.message); }
      return new Response('ok');
    }
    if (req.method === 'POST' && ['/check', '/ask', '/rem', '/leave'].includes(url.pathname)) {
      const b = await req.json().catch(() => null), u = b && await verify(b.initData, env.BOT_TOKEN);
      if (!u) return json({ ok: false }, 401);
      if (url.pathname === '/ask') return json({ ok: true, state: await askAccess(env, u) });
      if (url.pathname === '/leave') { if (u.id !== ADMIN) await leave(env, u); return json({ ok: true }); }
      const ok = await allowed(env, u.id);
      if (url.pathname === '/check') return json(ok ? { ok, rem: (await get(env, 'rem', {}))[u.id]?.rem || {} } : { ok });
      if (!ok) return json({ ok: false }, 403);
      let tz = String(b.tz || ''); try { new Intl.DateTimeFormat('en', { timeZone: tz || 'x' }); } catch { tz = 'Europe/Kiev'; }
      const all = await get(env, 'rem', {}); all[u.id] = { rem: cleanRem(b.rem), tz }; await put(env, 'rem', all);
      return json({ ok: true });
    }
    if (url.pathname === '/') return new Response(await hook(env, url.origin) ? 'Готово! Бот підключено. Напишіть боту /start.' + await look(env) : 'Telegram не прийняв токен. Перевірте BOT_TOKEN.', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    return new Response('', { status: 404 });
  },
  async scheduled(ev, env) {
    for (const [chat_id, text] of due(await get(env, 'rem', {}), new Date(ev.scheduledTime))) {
      const r = await tg(env, 'sendMessage', { chat_id, text, reply_markup: openBtn });
      if (!r.ok && r.error_code !== 403) console.log('send', r.description);
    }
  },
};
