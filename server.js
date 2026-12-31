// AgendaNaHora — micro-SaaS de agendamento para barbearias/salões.
// Node.js puro (sem dependências) + SQLite. Rode com: npm start
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./src/db');
const { hashPassword, verifyPassword, createSession, shopFromRequest, destroySession, sessionCookie } = require('./src/auth');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const RESERVED = new Set(['api', 'painel', 'entrar', 'criar-conta', 'sair', 'favicon.ico', 'robots.txt']);
// Intervalos que o dono pode escolher para a grade de horários de início.
const SLOT_INTERVALS = [10, 15, 20, 30, 60];
const slotInterval = (shop) => (SLOT_INTERVALS.includes(shop.slot_interval_min) ? shop.slot_interval_min : 30);
// Formas de pagamento que a barbearia aceita do cliente final; o dono marca
// uma, duas ou as três no painel (pelo menos uma é obrigatória).
const PAYMENT_METHODS = ['dinheiro', 'cartao', 'pix'];
const PAYMENT_LABELS = { dinheiro: 'dinheiro', cartao: 'cartão', pix: 'Pix' };
// Lê a configuração guardada ("dinheiro,pix"); valor vazio/inválido cai no
// padrão de aceitar as três, para não mudar quem já existia.
function paymentMethods(shop) {
  const chosen = String(shop.payment_methods || '').split(',')
    .map((m) => m.trim().toLowerCase()).filter((m) => PAYMENT_METHODS.includes(m));
  return chosen.length ? PAYMENT_METHODS.filter((m) => chosen.includes(m)) : [...PAYMENT_METHODS];
}
// Normaliza o que o dono enviou (lista ou texto separado por vírgula).
// Retorna a lista na ordem fixa, ou null se vazia/com forma desconhecida.
function normalizePaymentMethods(value) {
  const list = (Array.isArray(value) ? value : String(value ?? '').split(','))
    .map((m) => String(m).trim().toLowerCase()).filter(Boolean);
  if (!list.length || list.some((m) => !PAYMENT_METHODS.includes(m))) return null;
  return PAYMENT_METHODS.filter((m) => list.includes(m));
}
// Paletas de cores de fundo que o dono escolhe na aba Apresentação.
// 'marinho' é o fundo escuro atual (padrão); as outras são opções do dono.
const THEMES = ['marinho', 'creme', 'grafite', 'verde', 'vinho', 'ceu'];
const shopTheme = (shop) => (THEMES.includes(shop.theme) ? shop.theme : 'marinho');

// "Agora" no fuso da barbearia (America/Sao_Paulo), independente do fuso do
// servidor — antes os horários de hoje eram cortados em UTC e de manhã o
// cliente não conseguia marcar para a manhã do mesmo dia.
const TZ = 'America/Sao_Paulo';
function nowInShopTz() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const v = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return { date: `${v.year}-${v.month}-${v.day}`, minutes: Number(v.hour) * 60 + Number(v.minute) };
}
const todayInShopTz = () => nowInShopTz().date;
const paymentMethodsLabel = (shop) => {
  const labels = paymentMethods(shop).map((m) => PAYMENT_LABELS[m]);
  return labels.length > 1
    ? `${labels.slice(0, -1).join(', ')} e ${labels[labels.length - 1]}`
    : labels[0];
};

// ---------- utilidades ----------
const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const overlaps = (aStart, aEnd, bStart, bEnd) => aStart < bEnd && bStart < aEnd;
const slugify = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(body);
}
function sendFile(res, file) {
  const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
  fs.readFile(path.join(PUBLIC, file), (err, data) => {
    if (err) { res.writeHead(404); return res.end('Não encontrado'); }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let tooBig = false;
    // limite folgado para caber a logo (1 MB de imagem ≈ 1,4 MB em base64)
    req.on('data', (c) => {
      if (tooBig) return;
      data += c;
      if (data.length > 2.5e6) {
        tooBig = true;
        const err = new Error('Arquivo muito grande. Envie uma imagem de até 1 MB.');
        err.statusCode = 413;
        reject(err);
      }
    });
    req.on('end', () => {
      if (tooBig) return;
      try { resolve(data ? JSON.parse(data) : {}); }
      catch { const err = new Error('JSON inválido'); err.statusCode = 400; reject(err); }
    });
    req.on('error', reject);
  });
}

// ---------- apresentação da barbearia (logo, descrição, endereço, redes) ----------
const LOGO_MAX_BYTES = 1024 * 1024; // 1 MB
// Aceita "@usuario", "usuario" ou a URL completa; guarda só o usuário.
function normalizeInstagram(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const fromUrl = raw.match(/instagram\.com\/([^/?#\s]+)/i);
  const user = (fromUrl ? fromUrl[1] : raw).replace(/^@/, '').replace(/\/+$/, '');
  if (!/^[A-Za-z0-9._]{1,30}$/.test(user)) return undefined; // inválido
  return user;
}
// Aceita "(62) 99999-1234", "62999991234" ou já com 55; guarda só dígitos com 55.
function normalizeWhatsapp(value) {
  const digits = String(value ?? '').replace(/\D/g, '').replace(/^0+/, '');
  if (!digits) return null;
  if (digits.length === 10 || digits.length === 11) return '55' + digits;
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) return digits;
  return undefined; // inválido
}
// "(62) 99999-1234" para exibir; o banco guarda só dígitos com 55.
function formatWhatsapp(digits) {
  const d = String(digits || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return digits || null;
}
const instagramUrl = (shop) => (shop.instagram ? `https://instagram.com/${shop.instagram}` : null);
const whatsappUrl = (shop) => (shop.whatsapp ? `https://wa.me/${shop.whatsapp}` : null);
// Rota até o endereço cadastrado pelo dono, sem chave de API do Google Maps.
const mapsUrl = (shop) => (shop.address && shop.address.trim()
  ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(shop.address.trim())}`
  : null);
function shopProfile(shop) {
  return {
    logo: shop.logo || null,
    description: shop.description || null,
    address: shop.address || null,
    instagram: shop.instagram || null,
    whatsapp: shop.whatsapp || null,
    whatsapp_display: formatWhatsapp(shop.whatsapp),
    theme: shopTheme(shop),
    lunch_start: shop.lunch_start || null,
    lunch_end: shop.lunch_end || null,
    instagram_url: instagramUrl(shop),
    whatsapp_url: whatsappUrl(shop),
    maps_url: mapsUrl(shop),
  };
}
// Valida a logo enviada como data URL: tipo declarado precisa bater com os
// bytes reais (PNG/JPG/WebP) e o tamanho decodificado é no máximo 1 MB.
// Retorna { logo } normalizado ou { error, status }.
function validateLogo(value) {
  if (value === null || value === '') return { logo: null };
  const match = String(value).match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return { error: 'Envie uma imagem PNG, JPG ou WebP.', status: 400 };
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length > LOGO_MAX_BYTES)
    return { error: 'A logo passou de 1 MB. Envie uma imagem menor.', status: 413 };
  const isPng = buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isWebp = buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  const detected = isPng ? 'png' : isJpeg ? 'jpeg' : isWebp ? 'webp' : null;
  if (!detected || detected !== match[1])
    return { error: 'Arquivo inválido: envie uma imagem PNG, JPG ou WebP de verdade.', status: 400 };
  return { logo: `data:image/${detected};base64,${buf.toString('base64')}` };
}

// Assinatura: trial de 14 dias; depois precisa estar 'ativo' e dentro do paid_until.
// A cobrança automática (Mercado Pago/Asaas) entra aqui depois — ver README.
function subscriptionActive(shop) {
  const today = todayInShopTz();
  if (shop.plan_status === 'trial') return !shop.trial_ends_at || shop.trial_ends_at >= today;
  if (shop.plan_status === 'ativo') return !shop.paid_until || shop.paid_until >= today;
  return false;
}

function seedShopDefaults(shopId) {
  const svc = db.prepare('INSERT INTO services (shop_id, name, price_cents, duration_min, description) VALUES (?, ?, ?, ?, ?)');
  svc.run(shopId, 'Corte', 4000, 30, 'Tesoura ou máquina, acabamento na navalha.');
  svc.run(shopId, 'Barba', 3000, 30, 'Toalha quente, navalha e óleo finalizador.');
  svc.run(shopId, 'Corte + Barba', 6000, 60, 'O combo completo, com desconto.');
  db.prepare('INSERT INTO professionals (shop_id, name, role) VALUES (?, ?, ?)').run(shopId, 'Profissional 1', 'Barbeiro');
  const wh = db.prepare('INSERT INTO working_hours (shop_id, weekday, open_time, close_time, closed) VALUES (?, ?, ?, ?, ?)');
  for (let d = 0; d <= 6; d++) wh.run(shopId, d, '09:00', '19:00', d === 0 ? 1 : 0); // domingo fechado
}

// Serviços ativos da loja a partir de uma lista de ids (sem duplicados).
// Retorna null se algum id não existir/estiver inativo ou a lista for vazia.
function pickServices(shopId, ids) {
  const unique = [...new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!unique.length) return null;
  const stmt = db.prepare('SELECT * FROM services WHERE id = ? AND shop_id = ? AND active = 1');
  const services = unique.map((id) => stmt.get(id, shopId));
  return services.every(Boolean) ? services : null;
}
const sumBy = (list, key) => list.reduce((s, x) => s + x[key], 0);

// Grade de horários de início de um profissional num dia, para uma duração
// total (min). Retorna TODOS os horários da grade configurada pelo dono
// (slot_interval_min, ancorada na abertura), cada um com available true/false:
// ocupado, bloqueado, pausa de almoço ou já passado (no fuso da barbearia)
// aparece riscado na página, igual ao espaço — não some da lista.
// excludeAppointmentId: ao remarcar, o próprio agendamento não se bloqueia.
function slotGrid(shop, professionalId, durationMin, date, excludeAppointmentId = null) {
  const shopId = shop.id;
  const weekday = new Date(date + 'T12:00:00').getDay();
  const wh = db.prepare('SELECT * FROM working_hours WHERE shop_id = ? AND weekday = ?').get(shopId, weekday);
  if (!wh || wh.closed) return { closed: true, grid: [] };
  const appts = db.prepare(
    `SELECT id, start_time, end_time FROM appointments
     WHERE shop_id = ? AND professional_id = ? AND date = ? AND status NOT IN ('cancelado', 'faltou')`
  ).all(shopId, professionalId, date).filter((a) => a.id !== excludeAppointmentId);
  const blocks = db.prepare(
    `SELECT start_time, end_time FROM blocks
     WHERE shop_id = ? AND date = ? AND (professional_id IS NULL OR professional_id = ?)`
  ).all(shopId, date, professionalId);
  const busy = [...appts, ...blocks].map((b) => [toMin(b.start_time), toMin(b.end_time)]);
  if (shop.lunch_start && shop.lunch_end && shop.lunch_end > shop.lunch_start)
    busy.push([toMin(shop.lunch_start), toMin(shop.lunch_end)]);
  const now = nowInShopTz();
  const isPastDay = date < now.date;
  const isToday = date === now.date;
  const grid = [];
  for (let start = toMin(wh.open_time); start + durationMin <= toMin(wh.close_time); start += slotInterval(shop)) {
    const end = start + durationMin;
    const available = !isPastDay && !(isToday && start <= now.minutes)
      && !busy.some(([bs, be]) => overlaps(start, end, bs, be));
    grid.push({ time: toHHMM(start), available });
  }
  return { closed: false, grid };
}
const freeSlots = (shop, professionalId, durationMin, date, excludeAppointmentId = null) =>
  slotGrid(shop, professionalId, durationMin, date, excludeAppointmentId)
    .grid.filter((g) => g.available).map((g) => g.time);

// ---------- rotas ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    // arquivos estáticos
    if (p === '/style.css' || p === '/app.js') return sendFile(res, p.slice(1));

    // páginas
    if (req.method === 'GET' && p === '/') return sendFile(res, 'index.html');
    if (req.method === 'GET' && p === '/criar-conta') return sendFile(res, 'criar-conta.html');
    if (req.method === 'GET' && p === '/entrar') return sendFile(res, 'entrar.html');
    if (req.method === 'GET' && p === '/painel') return sendFile(res, 'painel.html');

    // ----- API pública -----
    if (req.method === 'POST' && p === '/api/signup') {
      const { name, email, password, slug, whatsapp } = await readBody(req);
      if (!name || !email || !password || password.length < 6)
        return sendJson(res, 400, { error: 'Preencha nome, e-mail e uma senha com pelo menos 6 caracteres.' });
      const finalSlug = slugify(slug || name);
      if (!finalSlug || RESERVED.has(finalSlug)) return sendJson(res, 400, { error: 'Endereço inválido, escolha outro.' });
      if (db.prepare('SELECT id FROM shops WHERE slug = ?').get(finalSlug))
        return sendJson(res, 409, { error: `O endereço agendanahora.online/${finalSlug} já está em uso.` });
      if (db.prepare('SELECT id FROM shops WHERE email = ?').get(email.toLowerCase()))
        return sendJson(res, 409, { error: 'Já existe uma conta com esse e-mail.' });
      const trialEnds = new Date(Date.now() + 14 * 24 * 3600 * 1000).toLocaleDateString('en-CA', { timeZone: TZ });
      const shopWhatsapp = normalizeWhatsapp(whatsapp);
      const info = db.prepare(
        'INSERT INTO shops (name, slug, email, password_hash, plan_status, trial_ends_at, whatsapp) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(name, finalSlug, email.toLowerCase(), hashPassword(password), 'trial', trialEnds,
            shopWhatsapp === undefined ? null : shopWhatsapp);
      seedShopDefaults(info.lastInsertRowid);
      const token = createSession(info.lastInsertRowid);
      return sendJson(res, 201, { ok: true, slug: finalSlug }, { 'Set-Cookie': sessionCookie(token) });
    }

    if (req.method === 'POST' && p === '/api/login') {
      const { email, password } = await readBody(req);
      const shop = db.prepare('SELECT * FROM shops WHERE email = ?').get(String(email || '').toLowerCase());
      if (!shop || !verifyPassword(String(password || ''), shop.password_hash))
        return sendJson(res, 401, { error: 'E-mail ou senha incorretos.' });
      const token = createSession(shop.id);
      return sendJson(res, 200, { ok: true, slug: shop.slug }, { 'Set-Cookie': sessionCookie(token) });
    }

    if (req.method === 'POST' && p === '/api/logout') {
      destroySession(req);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'mh_session=; HttpOnly; Path=/; Max-Age=0' });
    }

    // dados públicos de uma barbearia + horários livres
    const shopMatch = p.match(/^\/api\/shop\/([a-z0-9-]+)(\/slots|\/book)?$/);
    if (shopMatch) {
      const shop = db.prepare('SELECT * FROM shops WHERE slug = ?').get(shopMatch[1]);
      if (!shop) return sendJson(res, 404, { error: 'Barbearia não encontrada.' });
      if (req.method === 'GET' && !shopMatch[2]) {
        return sendJson(res, 200, {
          name: shop.name, slug: shop.slug, active: subscriptionActive(shop),
          ...shopProfile(shop),
          slot_interval_min: slotInterval(shop),
          payment_methods: paymentMethods(shop),
          payment_methods_label: paymentMethodsLabel(shop),
          services: db.prepare('SELECT id, name, price_cents, duration_min, description FROM services WHERE shop_id = ? AND active = 1').all(shop.id),
          professionals: db.prepare('SELECT id, name, role FROM professionals WHERE shop_id = ? AND active = 1').all(shop.id),
          working_hours: db.prepare('SELECT weekday, open_time, close_time, closed FROM working_hours WHERE shop_id = ? ORDER BY weekday').all(shop.id),
        });
      }
      if (req.method === 'GET' && shopMatch[2] === '/slots') {
        // service_ids=1,2 (vários serviços) ou service_id=1 (compatibilidade)
        const idsParam = url.searchParams.get('service_ids') || url.searchParams.get('service_id') || '';
        const services = pickServices(shop.id, idsParam.split(','));
        const professionalId = Number(url.searchParams.get('professional_id'));
        const date = url.searchParams.get('date');
        if (!services || !professionalId || !/^\d{4}-\d{2}-\d{2}$/.test(date || ''))
          return sendJson(res, 400, { error: 'Parâmetros inválidos.' });
        const totalDuration = sumBy(services, 'duration_min');
        const { closed, grid } = slotGrid(shop, professionalId, totalDuration, date);
        return sendJson(res, 200, {
          closed, grid,
          slots: grid.filter((g) => g.available).map((g) => g.time),
          slot_interval_min: slotInterval(shop),
          total_price_cents: sumBy(services, 'price_cents'),
          total_duration_min: totalDuration,
        });
      }
      if (req.method === 'POST' && shopMatch[2] === '/book') {
        if (!subscriptionActive(shop))
          return sendJson(res, 403, { error: 'Esta barbearia está com a assinatura vencida no AgendaNaHora.' });
        const { service_id, service_ids, professional_id, date, start_time, client_name, client_whatsapp, notes, observacao } = await readBody(req);
        // observação opcional do cliente (aceita "notes" ou "observacao"), até 300 caracteres
        const clientNotes = String(notes ?? observacao ?? '').trim();
        if (clientNotes.length > 300)
          return sendJson(res, 400, { error: 'Observação muito longa (máximo 300 caracteres).' });
        // service_ids: [1, 2] (vários serviços) ou service_id: 1 (compatibilidade)
        const services = pickServices(shop.id, Array.isArray(service_ids) ? service_ids : [service_id]);
        const professional = db.prepare('SELECT * FROM professionals WHERE id = ? AND shop_id = ? AND active = 1').get(professional_id, shop.id);
        if (!services || !professional || !/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !/^\d{2}:\d{2}$/.test(start_time || '')
            || !client_name || !client_whatsapp)
          return sendJson(res, 400, { error: 'Preencha todos os campos do agendamento.' });
        const totalPrice = sumBy(services, 'price_cents');
        const totalDuration = sumBy(services, 'duration_min');
        // validação no servidor: o horário precisa estar na grade configurada
        // pelo dono e o intervalo inteiro (duração somada) precisa estar livre
        if (!freeSlots(shop, professional.id, totalDuration, date).includes(start_time))
          return sendJson(res, 409, { error: 'Esse horário acabou de ser ocupado. Escolha outro, por favor.' });
        const end = toHHMM(toMin(start_time) + totalDuration);
        let info;
        db.exec('BEGIN');
        try {
          info = db.prepare(
            `INSERT INTO appointments (shop_id, service_id, professional_id, client_name, client_whatsapp, date, start_time, end_time, total_price_cents, total_duration_min, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(shop.id, services[0].id, professional.id, client_name, client_whatsapp, date, start_time, end, totalPrice, totalDuration, clientNotes || null);
          const insSvc = db.prepare(
            'INSERT INTO appointment_services (appointment_id, service_id, name, price_cents, duration_min) VALUES (?, ?, ?, ?, ?)');
          for (const s of services) insSvc.run(info.lastInsertRowid, s.id, s.name, s.price_cents, s.duration_min);
          db.exec('COMMIT');
        } catch (err) { db.exec('ROLLBACK'); throw err; }
        return sendJson(res, 201, {
          ok: true, id: info.lastInsertRowid, date, start_time, end_time: end,
          services: services.map((s) => ({ id: s.id, name: s.name, price_cents: s.price_cents, duration_min: s.duration_min })),
          total_price_cents: totalPrice, total_duration_min: totalDuration,
          payment_methods: paymentMethods(shop),
          payment_methods_label: paymentMethodsLabel(shop),
          address: shop.address || null,
          maps_url: mapsUrl(shop),
          notes: clientNotes || null,
          shop_name: shop.name,
          professional_name: professional.name,
          client_name,
          whatsapp_url: whatsappUrl(shop),
          whatsapp_display: formatWhatsapp(shop.whatsapp),
        });
      }
    }

    // ----- API do dono (exige login) -----
    if (p.startsWith('/api/painel')) {
      const shop = shopFromRequest(req);
      if (!shop) return sendJson(res, 401, { error: 'Faça login para continuar.' });

      if (req.method === 'GET' && p === '/api/painel/me') {
        return sendJson(res, 200, {
          name: shop.name, slug: shop.slug, email: shop.email,
          plan: shop.plan, plan_status: shop.plan_status,
          trial_ends_at: shop.trial_ends_at, paid_until: shop.paid_until,
          subscription_active: subscriptionActive(shop),
          ...shopProfile(shop),
          slot_interval_min: slotInterval(shop),
          payment_methods: paymentMethods(shop),
          payment_methods_label: paymentMethodsLabel(shop),
          services: db.prepare('SELECT * FROM services WHERE shop_id = ? AND deleted = 0 ORDER BY id').all(shop.id),
          professionals: db.prepare('SELECT * FROM professionals WHERE shop_id = ? AND deleted = 0 ORDER BY id').all(shop.id),
          working_hours: db.prepare('SELECT * FROM working_hours WHERE shop_id = ? ORDER BY weekday').all(shop.id),
          blocks: db.prepare('SELECT * FROM blocks WHERE shop_id = ? AND date >= ? ORDER BY date, start_time').all(shop.id, todayInShopTz()),
        });
      }
      if (req.method === 'GET' && p === '/api/painel/agenda') {
        const from = url.searchParams.get('from') || todayInShopTz();
        const to = url.searchParams.get('to') || from;
        const rows = db.prepare(
          `SELECT a.*, pr.name AS professional_name
           FROM appointments a JOIN professionals pr ON pr.id = a.professional_id
           WHERE a.shop_id = ? AND a.date BETWEEN ? AND ? ORDER BY a.date, a.start_time`
        ).all(shop.id, from, to);
        const svcStmt = db.prepare(
          'SELECT service_id, name, price_cents, duration_min FROM appointment_services WHERE appointment_id = ? ORDER BY rowid');
        for (const a of rows) {
          a.services = svcStmt.all(a.id);
          // compatibilidade com o front antigo: nome(s) e valor total
          a.service_name = a.services.map((s) => s.name).join(' + ');
          a.price_cents = a.total_price_cents;
        }
        return sendJson(res, 200, { appointments: rows });
      }
      if (req.method === 'GET' && p === '/api/painel/slots') {
        const professionalId = Number(url.searchParams.get('professional_id'));
        const date = url.searchParams.get('date');
        const duration = Number(url.searchParams.get('duration_min'));
        const excludeId = Number(url.searchParams.get('exclude_id')) || null;
        if (!professionalId || !/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !duration)
          return sendJson(res, 400, { error: 'Parâmetros inválidos.' });
        const { closed, grid } = slotGrid(shop, professionalId, duration, date, excludeId);
        return sendJson(res, 200, { closed, grid, slots: grid.filter((g) => g.available).map((g) => g.time) });
      }
      const apptMatch = p.match(/^\/api\/painel\/appointments\/(\d+)$/);
      if (req.method === 'PATCH' && apptMatch) {
        const appt = db.prepare('SELECT * FROM appointments WHERE id = ? AND shop_id = ?').get(apptMatch[1], shop.id);
        if (!appt) return sendJson(res, 404, { error: 'Agendamento não encontrado.' });
        const { status, date, start_time, professional_id, notes } = await readBody(req);
        if (status && ['agendado', 'concluido', 'cancelado', 'faltou'].includes(status)) {
          db.prepare('UPDATE appointments SET status = ? WHERE id = ?').run(status, appt.id);
        }
        if (notes !== undefined) { // observação editável pelo dono, no card do cliente
          const text = String(notes ?? '').trim();
          if (text.length > 300)
            return sendJson(res, 400, { error: 'Observação muito longa (máximo 300 caracteres).' });
          db.prepare('UPDATE appointments SET notes = ? WHERE id = ?').run(text || null, appt.id);
        }
        if (date && start_time) { // remarcar (pode trocar o profissional), validando horário livre
          const duration = appt.total_duration_min || (toMin(appt.end_time) - toMin(appt.start_time));
          const targetPro = professional_id ? Number(professional_id) : appt.professional_id;
          const pro = db.prepare('SELECT id FROM professionals WHERE id = ? AND shop_id = ? AND deleted = 0').get(targetPro, shop.id);
          if (!pro) return sendJson(res, 400, { error: 'Profissional inválido.' });
          if (!freeSlots(shop, targetPro, duration, date, appt.id).includes(start_time))
            return sendJson(res, 409, { error: 'Horário de destino ocupado.' });
          db.prepare('UPDATE appointments SET date = ?, start_time = ?, end_time = ?, professional_id = ?, status = \'agendado\' WHERE id = ?')
            .run(date, start_time, toHHMM(toMin(start_time) + duration), targetPro, appt.id);
        }
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && p === '/api/painel/services') {
        const { name, price_cents, duration_min, description, active } = await readBody(req);
        if (!name || String(name).trim().length < 2) return sendJson(res, 400, { error: 'Informe o nome do serviço.' });
        const info = db.prepare('INSERT INTO services (shop_id, name, price_cents, duration_min, description, active) VALUES (?, ?, ?, ?, ?, ?)')
          .run(shop.id, String(name).trim(), Number(price_cents) || 0, Number(duration_min) || 30,
               description ? String(description).trim().slice(0, 160) : null, active === 0 || active === false ? 0 : 1);
        return sendJson(res, 201, { ok: true, id: info.lastInsertRowid });
      }
      const svcMatch = p.match(/^\/api\/painel\/services\/(\d+)$/);
      if (svcMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
        const svc = db.prepare('SELECT * FROM services WHERE id = ? AND shop_id = ?').get(svcMatch[1], shop.id);
        if (!svc) return sendJson(res, 404, { error: 'Serviço não encontrado.' });
        if (req.method === 'DELETE') db.prepare('UPDATE services SET deleted = 1, active = 0 WHERE id = ?').run(svc.id);
        else {
          const b = await readBody(req);
          db.prepare('UPDATE services SET name = ?, price_cents = ?, duration_min = ?, description = ?, active = ? WHERE id = ?')
            .run(b.name ?? svc.name, b.price_cents ?? svc.price_cents, b.duration_min ?? svc.duration_min,
                 b.description !== undefined ? (String(b.description).trim().slice(0, 160) || null) : svc.description,
                 b.active ?? svc.active, svc.id);
        }
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && p === '/api/painel/professionals') {
        const { name, role, active } = await readBody(req);
        if (!name || String(name).trim().length < 2) return sendJson(res, 400, { error: 'Informe o nome do profissional.' });
        const info = db.prepare('INSERT INTO professionals (shop_id, name, role, active) VALUES (?, ?, ?, ?)')
          .run(shop.id, String(name).trim(), role ? String(role).trim().slice(0, 60) : null,
               active === 0 || active === false ? 0 : 1);
        return sendJson(res, 201, { ok: true, id: info.lastInsertRowid });
      }
      const proMatch = p.match(/^\/api\/painel\/professionals\/(\d+)$/);
      if (proMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
        const pro = db.prepare('SELECT * FROM professionals WHERE id = ? AND shop_id = ?').get(proMatch[1], shop.id);
        if (!pro) return sendJson(res, 404, { error: 'Profissional não encontrado.' });
        if (req.method === 'DELETE') db.prepare('UPDATE professionals SET deleted = 1, active = 0 WHERE id = ?').run(pro.id);
        else {
          const b = await readBody(req);
          db.prepare('UPDATE professionals SET name = ?, role = ?, active = ? WHERE id = ?')
            .run(b.name ?? pro.name,
                 b.role !== undefined ? (String(b.role).trim().slice(0, 60) || null) : pro.role,
                 b.active ?? pro.active, pro.id);
        }
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'PUT' && p === '/api/painel/working-hours') {
        const { hours } = await readBody(req);
        const stmt = db.prepare(
          `INSERT INTO working_hours (shop_id, weekday, open_time, close_time, closed) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(shop_id, weekday) DO UPDATE SET open_time = excluded.open_time,
             close_time = excluded.close_time, closed = excluded.closed`);
        for (const h of hours || []) stmt.run(shop.id, h.weekday, h.open_time, h.close_time, h.closed ? 1 : 0);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'PUT' && p === '/api/painel/settings') {
        // Configurações da loja: intervalo da grade, formas de pagamento,
        // paleta de cores de fundo e funcionamento (nome, abre/fecha,
        // dias fechados e pausa de almoço) — cada campo é opcional.
        const b = await readBody(req);
        const known = ['slot_interval_min', 'payment_methods', 'theme', 'name',
          'open_time', 'close_time', 'closed_weekdays', 'lunch_start', 'lunch_end'];
        if (!known.some((k) => k in b))
          return sendJson(res, 400, { error: 'Nada para salvar.' });
        let interval = slotInterval(shop);
        let methods = paymentMethods(shop);
        let theme = shopTheme(shop);
        let name = shop.name;
        let lunchStart = shop.lunch_start || null;
        let lunchEnd = shop.lunch_end || null;
        if ('slot_interval_min' in b) {
          if (!SLOT_INTERVALS.includes(Number(b.slot_interval_min)))
            return sendJson(res, 400, { error: `Intervalo inválido. Escolha um de: ${SLOT_INTERVALS.join(', ')} minutos.` });
          interval = Number(b.slot_interval_min);
        }
        if ('payment_methods' in b) {
          const normalized = normalizePaymentMethods(b.payment_methods);
          if (!normalized)
            return sendJson(res, 400, { error: 'Escolha pelo menos uma forma de pagamento: dinheiro, cartão ou Pix.' });
          methods = normalized;
        }
        if ('theme' in b) {
          if (!THEMES.includes(b.theme))
            return sendJson(res, 400, { error: 'Paleta de cores inválida.' });
          theme = b.theme;
        }
        if ('name' in b) {
          name = String(b.name || '').trim();
          if (name.length < 2)
            return sendJson(res, 400, { error: 'Informe o nome da barbearia.' });
        }
        const timeOk = (t) => /^\d{2}:\d{2}$/.test(t || '');
        if ('lunch_start' in b || 'lunch_end' in b) {
          lunchStart = b.lunch_start || null;
          lunchEnd = b.lunch_end || null;
          if ((lunchStart && !timeOk(lunchStart)) || (lunchEnd && !timeOk(lunchEnd))
              || (!!lunchStart !== !!lunchEnd) || (lunchStart && lunchEnd <= lunchStart))
            return sendJson(res, 400, { error: 'Pausa de almoço inválida: informe começo e fim, com o fim depois do começo.' });
        }
        db.prepare('UPDATE shops SET slot_interval_min = ?, payment_methods = ?, theme = ?, name = ?, lunch_start = ?, lunch_end = ? WHERE id = ?')
          .run(interval, methods.join(','), theme, name, lunchStart, lunchEnd, shop.id);
        // funcionamento: abre/fecha valem para os dias abertos; dias fechados são os chips marcados
        if ('open_time' in b || 'close_time' in b || 'closed_weekdays' in b) {
          const closedDays = Array.isArray(b.closed_weekdays)
            ? b.closed_weekdays.map(Number).filter((d) => d >= 0 && d <= 6) : null;
          const rows = db.prepare('SELECT * FROM working_hours WHERE shop_id = ?').all(shop.id);
          const upd = db.prepare('UPDATE working_hours SET open_time = ?, close_time = ?, closed = ? WHERE shop_id = ? AND weekday = ?');
          for (const h of rows) {
            const open = timeOk(b.open_time) ? b.open_time : h.open_time;
            const close = timeOk(b.close_time) ? b.close_time : h.close_time;
            if (close <= open)
              return sendJson(res, 400, { error: 'O horário de fechar precisa ser depois do de abrir.' });
            upd.run(open, close, closedDays ? (closedDays.includes(h.weekday) ? 1 : 0) : h.closed, shop.id, h.weekday);
          }
        }
        const updated = db.prepare('SELECT * FROM shops WHERE id = ?').get(shop.id);
        return sendJson(res, 200, {
          ok: true, slot_interval_min: interval, theme, name,
          lunch_start: lunchStart, lunch_end: lunchEnd,
          payment_methods: methods, payment_methods_label: paymentMethodsLabel(updated),
          working_hours: db.prepare('SELECT * FROM working_hours WHERE shop_id = ? ORDER BY weekday').all(shop.id),
        });
      }
      if (req.method === 'PUT' && p === '/api/painel/profile') {
        // apresentação da página pública: só logo, descrição, endereço,
        // Instagram e WhatsApp do estabelecimento
        const b = await readBody(req);
        const description = String(b.description ?? '').trim();
        const address = String(b.address ?? '').trim();
        if (description.length > 300)
          return sendJson(res, 400, { error: 'Descrição muito longa (máximo 300 caracteres).' });
        if (address.length > 200)
          return sendJson(res, 400, { error: 'Endereço muito longo (máximo 200 caracteres).' });
        const instagram = normalizeInstagram(b.instagram);
        if (instagram === undefined)
          return sendJson(res, 400, { error: 'Instagram inválido. Informe o @ do estabelecimento, ex.: @barbeariadoze — ou cole o link do perfil.' });
        const whatsapp = normalizeWhatsapp(b.whatsapp);
        if (whatsapp === undefined)
          return sendJson(res, 400, { error: 'WhatsApp inválido. Informe o número com DDD, ex.: 62 99999-1234.' });
        // logo: ausente = mantém a atual; null/vazio = remove; data URL = troca
        let logo = shop.logo || null;
        if ('logo' in b) {
          const checked = validateLogo(b.logo);
          if (checked.error) return sendJson(res, checked.status, { error: checked.error });
          logo = checked.logo;
        }
        db.prepare('UPDATE shops SET logo = ?, description = ?, address = ?, instagram = ?, whatsapp = ? WHERE id = ?')
          .run(logo, description || null, address || null, instagram, whatsapp, shop.id);
        const updated = db.prepare('SELECT * FROM shops WHERE id = ?').get(shop.id);
        return sendJson(res, 200, { ok: true, ...shopProfile(updated) });
      }
      if (req.method === 'POST' && p === '/api/painel/blocks') {
        const { professional_id, date, start_time, end_time, reason } = await readBody(req);
        if (!date || !start_time || !end_time || end_time <= start_time)
          return sendJson(res, 400, { error: 'Informe data e intervalo válido do bloqueio.' });
        const info = db.prepare(
          'INSERT INTO blocks (shop_id, professional_id, date, start_time, end_time, reason) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(shop.id, professional_id || null, date, start_time, end_time, reason || null);
        return sendJson(res, 201, { ok: true, id: info.lastInsertRowid });
      }
      const blockMatch = p.match(/^\/api\/painel\/blocks\/(\d+)$/);
      if (req.method === 'DELETE' && blockMatch) {
        db.prepare('DELETE FROM blocks WHERE id = ? AND shop_id = ?').run(blockMatch[1], shop.id);
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 404, { error: 'Rota não encontrada.' });
    }

    // página pública da barbearia: /<slug>
    if (req.method === 'GET' && /^\/[a-z0-9-]+$/.test(p) && !RESERVED.has(p.slice(1))) {
      return sendFile(res, 'agendar.html');
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Página não encontrada');
  } catch (err) {
    if (err.statusCode) return sendJson(res, err.statusCode, { error: err.message });
    console.error(err);
    sendJson(res, 500, { error: 'Erro interno. Tente novamente.' });
  }
});

server.listen(PORT, () => console.log(`AgendaNaHora rodando em http://localhost:${PORT}`));
