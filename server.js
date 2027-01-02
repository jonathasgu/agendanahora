// AgendaNaHora — micro-SaaS de agendamento para barbearias/salões.
// Node.js puro (sem dependências) + SQLite. Rode com: npm start
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./src/db');
const {
  hashPassword, verifyPassword, createSession, shopFromRequest, destroySession, sessionCookie,
  adminEnabled, verifyAdminPassword, createAdminSession, isAdminRequest,
  destroyAdminSession, adminCookie,
} = require('./src/auth');
const payments = require('./src/payments');
const { msUntilNextBackup, backupTimePassedToday } = require('./src/backup-schedule');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const RESERVED = new Set(['api', 'painel', 'admin', 'entrar', 'criar-conta', 'sair', 'favicon.ico', 'robots.txt']);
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

// Assinatura: teste grátis de 14 dias SOMENTE com cartão de crédito
// cadastrado (sem cartão, sem teste; nada é cobrado no cadastro). Se a
// pessoa não cancelar durante o teste, a primeira cobrança cai automática
// no cartão no fim do teste. Depois da primeira mensalidade paga, ela pode
// trocar as próximas para cobrança Pix gerada (QR Code + copia e cola a
// cada vencimento — não é Pix Automático/débito direto). Quem guarda e
// cobra o cartão é o provedor (Mercado Pago; Asaas é alternativa);
// sem credenciais, roda em modo simulado.
// Ver src/payments.js e o README.
function subscriptionActive(shop) {
  const status = effectivePlanStatus(shop);
  return status === 'trial' || status === 'ativo';
}

// ---------- plano, cobrança manual e painel do administrador ----------
const addDaysIso = (isoDate, n) => {
  const d = new Date(isoDate + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const daysBetweenIso = (from, to) =>
  Math.round((new Date(to + 'T12:00:00Z') - new Date(from + 'T12:00:00Z')) / 86400000);
function nowTimestampShopTz() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const v = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${v.year}-${v.month}-${v.day} ${v.hour}:${v.minute}:${v.second}`;
}
// Status que vale de verdade hoje: 'ativo'/'trial' com a data passada já é
// 'vencido', mesmo que ninguém tenha mexido no cadastro.
function effectivePlanStatus(shop) {
  const today = todayInShopTz();
  if (shop.plan_status === 'cancelado') return 'cancelado';
  const vigente = shop.plan_status === 'ativo'
    ? (!shop.paid_until || shop.paid_until >= today)
    : shop.plan_status === 'trial'
      ? (!shop.trial_ends_at || shop.trial_ends_at >= today)
      : false;
  if (vigente) return shop.plan_status;
  // cancelou e o período já acabou: cancelado (não cobra mais nada)
  return shop.subscription_cancelled_at ? 'cancelado' : 'vencido';
}
const planEndsAt = (shop) =>
  (shop.plan_status === 'ativo' ? shop.paid_until : shop.trial_ends_at) || shop.paid_until || shop.trial_ends_at || null;

// Configurações de cobrança editáveis no /admin (preços e contato de
// renovação). Sem nada salvo, valem as variáveis de ambiente / padrão da
// landing (R$ 39,00/mês). Nenhum número de WhatsApp é inventado: sem o
// contato configurado, o aviso do dono não mostra botão de WhatsApp.
function billingSettings() {
  const saved = Object.fromEntries(
    db.prepare('SELECT key, value FROM app_settings').all().map((r) => [r.key, r.value]));
  const cents = (value, fallback) => {
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 ? n : fallback;
  };
  const monthly = cents(saved.price_monthly_cents,
    cents(process.env.PLAN_PRICE_MONTHLY_CENTS, 3900));
  const annual = cents(saved.price_annual_cents,
    cents(process.env.PLAN_PRICE_ANNUAL_CENTS, 35900)); // R$ 359,00/ano
  const renewWhatsappRaw = saved.renew_whatsapp ?? process.env.RENEW_WHATSAPP ?? '';
  const renewWhatsapp = normalizeWhatsapp(renewWhatsappRaw);
  return {
    price_monthly_cents: monthly,
    price_annual_cents: annual,
    renew_whatsapp: renewWhatsapp === undefined ? null : renewWhatsapp,
    renew_whatsapp_display: formatWhatsapp(renewWhatsapp === undefined ? null : renewWhatsapp),
    renew_text: (saved.renew_text || '').trim()
      || 'Regularize na aba Assinatura do painel para reativar sua página.',
  };
}
const brlText = (cents) => 'R$ ' + (cents / 100).toLocaleString('pt-BR', {
  minimumFractionDigits: 2, maximumFractionDigits: 2,
});
// ---------- assinatura: cartão no teste, cobrança automática, Pix depois ----------
// Planos da assinatura: mensal R$ 39,00 (30 dias) e anual R$ 359,00 (365
// dias) por padrão, editáveis no /admin. O plano é escolhido no cadastro.
const BILLING_PLANS = {
  mensal: { days: 30, label: 'Mensal', priceKey: 'price_monthly_cents' },
  anual: { days: 365, label: 'Anual', priceKey: 'price_annual_cents' },
};
const billingPlan = (shop) => (BILLING_PLANS[shop.billing_plan] ? shop.billing_plan : 'mensal');
const billingMethod = (shop) => (shop.billing_method === 'pix' ? 'pix' : 'cartao');
const planPriceCents = (shop) => billingSettings()[BILLING_PLANS[billingPlan(shop)].priceKey];
const cardLabel = (shop) => (shop.card_last4
  ? `${shop.card_brand || 'Cartão'} final ${shop.card_last4}` : null);
// Próxima cobrança: dia seguinte ao fim do teste / do período pago.
function nextChargeAt(shop) {
  const status = effectivePlanStatus(shop);
  if (shop.subscription_cancelled_at) return null;
  if (status === 'trial' && shop.trial_ends_at) return addDaysIso(shop.trial_ends_at, 1);
  if (status === 'ativo' && shop.paid_until) return addDaysIso(shop.paid_until, 1);
  return null;
}
function billingInfo(shop) {
  return {
    plan: billingPlan(shop),
    plan_label: BILLING_PLANS[billingPlan(shop)].label,
    method: billingMethod(shop),
    card_brand: shop.card_brand || null,
    card_last4: shop.card_last4 || null,
    card_holder_name: shop.card_holder_name || null,
    card_label: cardLabel(shop),
    cancelled: !!shop.subscription_cancelled_at,
    first_payment_at: shop.first_payment_at || null,
    // Pix só depois da primeira mensalidade paga no cartão
    can_switch_to_pix: !!shop.first_payment_at,
    next_charge_at: nextChargeAt(shop),
    next_charge_amount_cents: planPriceCents(shop),
    simulated: payments.paymentConfig().simulated,
  };
}

// Aviso de plano para o painel do dono da barbearia, já no fluxo novo:
// faixa do teste grátis com o cartão cadastrado, cobrança automática no
// fim do teste, página pausada quando a cobrança falha/vence.
function planBanner(shop) {
  const status = effectivePlanStatus(shop);
  const endsAt = planEndsAt(shop);
  const daysLeft = endsAt ? daysBetweenIso(todayInShopTz(), endsAt) : null;
  const settings = billingSettings();
  const renewWhatsappUrl = settings.renew_whatsapp
    ? `https://wa.me/${settings.renew_whatsapp}?text=${encodeURIComponent(
        `Olá! Sou da ${shop.name} (${shop.slug}) e quero falar da minha assinatura do AgendaNaHora.`)}`
    : null;
  const fmt = (iso) => (iso ? iso.split('-').reverse().join('/') : '');
  const amount = brlText(planPriceCents(shop));
  const card = cardLabel(shop);
  let banner = null;
  if (status === 'trial') {
    if (shop.subscription_cancelled_at) {
      banner = {
        level: 'warn',
        title: `Assinatura cancelada — teste grátis até ${fmt(endsAt)}`,
        text: 'Nada será cobrado no seu cartão. Sua página funciona até o fim do teste e depois pausa. '
          + 'Se mudar de ideia, reative na aba Assinatura.',
      };
    } else {
      banner = {
        level: daysLeft !== null && daysLeft <= 3 ? 'warn' : 'info',
        title: daysLeft !== null && daysLeft <= 0 ? 'Seu teste grátis acaba hoje'
          : `Teste grátis até ${fmt(endsAt)} — faltam ${daysLeft} ${daysLeft === 1 ? 'dia' : 'dias'}`,
        text: card
          ? `Nada foi cobrado ainda. Se você não cancelar, a primeira cobrança de ${amount} `
            + `(${BILLING_PLANS[billingPlan(shop)].label.toLowerCase()}) cai automática no ${card} `
            + `em ${fmt(addDaysIso(endsAt, 1))}. Cancele quando quiser na aba Assinatura, sem pagar nada.`
          : 'Cadastre um cartão de crédito na aba Assinatura para a assinatura continuar '
            + 'depois do teste. Cancele quando quiser, sem pagar nada.',
      };
    }
  } else if (status === 'ativo') {
    if (shop.subscription_cancelled_at) {
      banner = {
        level: 'warn',
        title: `Assinatura cancelada — ativa até ${fmt(endsAt)}`,
        text: 'Não haverá nova cobrança. Depois dessa data a página pública pausa. '
          + 'Se mudar de ideia, reative na aba Assinatura.',
      };
    } else if (daysLeft !== null && daysLeft <= 5) {
      banner = {
        level: 'warn',
        title: daysLeft !== null && daysLeft <= 0 ? 'Sua mensalidade vence hoje'
          : `Sua assinatura renova em ${daysLeft} ${daysLeft === 1 ? 'dia' : 'dias'} (${fmt(addDaysIso(endsAt, 1))})`,
        text: billingMethod(shop) === 'pix'
          ? `A cobrança Pix de ${amount} (QR Code + copia e cola) fica na aba Assinatura para você pagar.`
          : `A cobrança de ${amount} cai automática no ${card || 'cartão cadastrado'}. `
            + 'Para trocar de cartão ou pagar via Pix, abra a aba Assinatura.',
      };
    }
  } else if (status === 'vencido' || status === 'cancelado') {
    banner = {
      level: 'danger',
      title: status === 'cancelado' ? 'Sua assinatura está cancelada' : 'Sua assinatura venceu',
      text: 'Sua página pública está pausada e não aceita agendamentos novos. '
        + (billingMethod(shop) === 'pix' && shop.first_payment_at
          ? 'Pague a cobrança Pix (QR Code + copia e cola) na aba Assinatura para reativar na hora.'
          : 'Confira o cartão na aba Assinatura e tente a cobrança de novo para reativar na hora.'),
    };
  }
  if (!banner) return null;
  return { ...banner, whatsapp_url: renewWhatsappUrl };
}
function planInfo(shop) {
  const endsAt = planEndsAt(shop);
  const settings = billingSettings();
  return {
    effective_status: effectivePlanStatus(shop),
    ends_at: endsAt,
    days_left: endsAt ? daysBetweenIso(todayInShopTz(), endsAt) : null,
    price_monthly_cents: settings.price_monthly_cents,
    price_annual_cents: settings.price_annual_cents,
    billing: billingInfo(shop),
    banner: planBanner(shop),
  };
}

// Motor de cobrança: roda ao abrir o painel/página pública e de hora em
// hora. Fim do teste sem cancelar → cobra o cartão. Mensalidade vencida no
// cartão → cobra o cartão. No Pix (só depois da 1ª paga) → gera a cobrança
// Pix do ciclo e marca como vencida a que passar do vencimento sem pagar.
const billingInFlight = new Set();
function recordChargePayment(shop, charge, paidUntilAfter) {
  db.prepare(
    `INSERT INTO payments (shop_id, shop_name, shop_slug, kind, days, amount_cents, note, paid_until_after, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(shop.id, shop.name, shop.slug, charge.plan, BILLING_PLANS[charge.plan].days,
        charge.amount_cents,
        charge.kind === 'pix' ? 'Cobrança Pix paga' : 'Cartão de crédito (automático)',
        paidUntilAfter, nowTimestampShopTz());
}
// Pagamento confirmado (cartão aprovado ou Pix pago via webhook): ativa a
// assinatura pelo período do plano, sem perder dias de quem paga no prazo.
function applyPaidCharge(shop, charge) {
  const today = todayInShopTz();
  const currentEnd = planEndsAt(shop);
  // base = fim do período anterior quando a cobrança é no prazo; se pagou
  // muito atrasado, o período novo começa hoje.
  const base = currentEnd && currentEnd > addDaysIso(today, -7) ? currentEnd : today;
  const paidUntil = addDaysIso(base, BILLING_PLANS[charge.plan].days);
  db.prepare(
    `UPDATE shops SET plan_status = 'ativo', paid_until = ?,
       first_payment_at = COALESCE(first_payment_at, ?) WHERE id = ?`
  ).run(paidUntil, nowTimestampShopTz(), shop.id);
  db.prepare("UPDATE charges SET status = 'pago', paid_at = ? WHERE id = ?")
    .run(nowTimestampShopTz(), charge.id);
  recordChargePayment(shop, charge, paidUntil);
  return paidUntil;
}
async function attemptCardCharge(shop, { automatic = false } = {}) {
  // Cobrança automática não duplica: se já há uma cobrança de cartão
  // pendente (ex.: Mercado Pago processando), espera o webhook resolver.
  // Tentativa manual (botão/troca de cartão) continua podendo tentar.
  if (automatic) {
    const pending = db.prepare(
      "SELECT * FROM charges WHERE shop_id = ? AND kind = 'cartao' AND status = 'pendente' ORDER BY id DESC"
    ).get(shop.id);
    if (pending) return pending;
  }
  const plan = billingPlan(shop);
  const amount = planPriceCents(shop);
  const dueDate = nextChargeAt(shop) || todayInShopTz();
  const info = db.prepare(
    `INSERT INTO charges (shop_id, kind, plan, amount_cents, status, due_date, created_at)
     VALUES (?, 'cartao', ?, ?, 'pendente', ?, ?)`
  ).run(shop.id, plan, amount, dueDate, nowTimestampShopTz());
  const charge = db.prepare('SELECT * FROM charges WHERE id = ?').get(info.lastInsertRowid);
  if (!shop.card_token && !shop.provider_card_id) {
    db.prepare("UPDATE charges SET status = 'recusado', detail = ? WHERE id = ?")
      .run('Sem cartão cadastrado para cobrar.', charge.id);
    db.prepare("UPDATE shops SET plan_status = 'vencido' WHERE id = ?").run(shop.id);
    return { ...charge, status: 'recusado' };
  }
  const sequence = db.prepare(
    "SELECT COUNT(*) AS n FROM charges WHERE shop_id = ? AND kind = 'cartao' AND status = 'pago'"
  ).get(shop.id).n + 1;
  const result = await payments.chargeCard(shop, {
    amountCents: amount,
    dueDate,
    description: `AgendaNaHora — assinatura ${BILLING_PLANS[plan].label.toLowerCase()} (${shop.slug})`,
    chargeId: charge.id,
    plan,
    sequence,
  });
  // Identificadores da cadeia recorrente (Mercado Pago): guarda os da
  // primeira cobrança aprovada e mantém nas próximas.
  if (result.provider_reference_id || result.provider_network_transaction_id
      || result.provider_network_link_id) {
    db.prepare(
      `UPDATE shops SET
         provider_reference_id = COALESCE(provider_reference_id, ?),
         provider_network_transaction_id = COALESCE(provider_network_transaction_id, ?),
         provider_network_link_id = COALESCE(provider_network_link_id, ?)
       WHERE id = ?`
    ).run(result.provider_reference_id || null,
          result.provider_network_transaction_id || null,
          result.provider_network_link_id || null, shop.id);
  }
  db.prepare('UPDATE charges SET status = ?, provider_charge_id = ?, detail = ? WHERE id = ?')
    .run(result.status, result.provider_charge_id, result.detail || null, charge.id);
  const updated = { ...charge, status: result.status, provider_charge_id: result.provider_charge_id };
  if (result.status === 'pago') applyPaidCharge(shop, updated);
  else if (result.status === 'recusado')
    db.prepare("UPDATE shops SET plan_status = 'vencido' WHERE id = ?").run(shop.id);
  return updated;
}
async function generatePixCharge(shop) {
  const plan = billingPlan(shop);
  const amount = planPriceCents(shop);
  // vencimento = dia seguinte ao fim do período pago; se já atrasou, dá
  // até amanhã para pagar a nova cobrança gerada
  const cycleDue = shop.paid_until ? addDaysIso(shop.paid_until, 1) : todayInShopTz();
  const tomorrow = addDaysIso(todayInShopTz(), 1);
  const dueDate = cycleDue > tomorrow ? cycleDue : tomorrow;
  const info = db.prepare(
    `INSERT INTO charges (shop_id, kind, plan, amount_cents, status, due_date, created_at)
     VALUES (?, 'pix', ?, ?, 'pendente', ?, ?)`
  ).run(shop.id, plan, amount, dueDate, nowTimestampShopTz());
  const chargeId = info.lastInsertRowid;
  let result;
  try {
    result = await payments.createPixCharge(shop, {
      amountCents: amount,
      dueDate,
      description: `AgendaNaHora — assinatura ${BILLING_PLANS[plan].label.toLowerCase()} (${shop.slug})`,
      chargeId,
    });
  } catch (err) {
    db.prepare("UPDATE charges SET status = 'recusado', detail = ? WHERE id = ?")
      .run(`Não foi possível gerar a cobrança Pix: ${err.message}`, chargeId);
    throw err;
  }
  db.prepare(
    `UPDATE charges SET provider_charge_id = ?, pix_payload = ?, pix_qr_image = ?, detail = ?
     WHERE id = ?`
  ).run(result.provider_charge_id, result.pix_payload, result.pix_qr_image,
        result.simulated ? 'Cobrança Pix de simulação (sem pagamento real).' : null,
        chargeId);
  return db.prepare('SELECT * FROM charges WHERE id = ?').get(chargeId);
}
async function processBilling(shop) {
  if (!shop || billingInFlight.has(shop.id)) return shop;
  billingInFlight.add(shop.id);
  try {
    const today = todayInShopTz();
    const fresh = db.prepare('SELECT * FROM shops WHERE id = ?').get(shop.id) || shop;
    // cobrança Pix pendente que passou do vencimento sem pagar: vencida
    db.prepare(
      "UPDATE charges SET status = 'vencido' WHERE shop_id = ? AND kind = 'pix' AND status = 'pendente' AND due_date < ?"
    ).run(fresh.id, today);
    if (fresh.subscription_cancelled_at) {
      const endsAt = planEndsAt(fresh);
      if (endsAt && endsAt < today && fresh.plan_status !== 'cancelado')
        db.prepare("UPDATE shops SET plan_status = 'cancelado' WHERE id = ?").run(fresh.id);
      return db.prepare('SELECT * FROM shops WHERE id = ?').get(fresh.id);
    }
    const trialEnded = fresh.plan_status === 'trial'
      && fresh.trial_ends_at && fresh.trial_ends_at < today;
    const renewalDue = fresh.plan_status === 'ativo'
      && fresh.paid_until && fresh.paid_until < today;
    if (trialEnded || (renewalDue && billingMethod(fresh) === 'cartao')) {
      await attemptCardCharge(fresh, { automatic: true });
    } else if (fresh.plan_status === 'ativo' && billingMethod(fresh) === 'pix'
        && fresh.paid_until && fresh.paid_until <= today) {
      // chegou o dia: gera a cobrança Pix do ciclo (se ainda não houver uma
      // pendente para ele). Venceu sem pagar, a página pausa sozinha porque
      // o paid_until já passou; gerar outra é pelo botão na aba Assinatura.
      const pending = db.prepare(
        "SELECT id FROM charges WHERE shop_id = ? AND kind = 'pix' AND status = 'pendente' AND due_date > ?"
      ).get(fresh.id, fresh.paid_until);
      const alreadyBilled = db.prepare(
        "SELECT id FROM charges WHERE shop_id = ? AND kind = 'pix' AND due_date = ?"
      ).get(fresh.id, addDaysIso(fresh.paid_until, 1));
      if (!pending && !alreadyBilled) await generatePixCharge(fresh);
    }
    return db.prepare('SELECT * FROM shops WHERE id = ?').get(fresh.id);
  } catch (err) {
    console.error('Erro no motor de cobrança:', err.message);
    return shop;
  } finally {
    billingInFlight.delete(shop.id);
  }
}
async function processBillingAll() {
  const shops = db.prepare(
    "SELECT * FROM shops WHERE plan_status IN ('trial', 'ativo')"
  ).all();
  for (const shop of shops) await processBilling(shop);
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
  const stmt = db.prepare('SELECT * FROM services WHERE id = ? AND shop_id = ? AND active = 1 AND deleted = 0');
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

// ---------- backup diário do banco ----------
// Cópia consistente do SQLite (VACUUM INTO) numa pasta "backups" ao lado do
// arquivo do banco — em produção, /data/backups/. Um arquivo por dia
// (agendanahora-AAAA-MM-DD.db, data no fuso da loja), mantendo os últimos 14.
// Roda todo dia às 23:00 em America/Sao_Paulo (src/backup-schedule.js calcula
// o próximo horário sem depender do fuso do servidor, que é UTC no Railway).
// Ao subir, se já passou das 23:00 e o backup de hoje não existe, gera na hora
// para um restart à noite não deixar o dia sem cópia. Erro só loga, nunca derruba.
const BACKUP_KEEP = 14;
const backupDir = () => path.join(path.dirname(db.dbPath), 'backups');
const backupName = (date) => `agendanahora-${date}.db`;
function listBackups() {
  try {
    return fs.readdirSync(backupDir())
      .filter((name) => /^agendanahora-\d{4}-\d{2}-\d{2}\.db$/.test(name))
      .sort()
      .reverse() // mais recente primeiro (o nome começa com a data)
      .map((name) => {
        const file = path.join(backupDir(), name);
        const stat = fs.statSync(file);
        return { name, file, date: name.slice(13, 23), size_bytes: stat.size, modified_at: stat.mtime.toISOString() };
      });
  } catch { return []; }
}
function pruneBackups() {
  for (const old of listBackups().slice(BACKUP_KEEP)) {
    try { fs.unlinkSync(old.file); } catch (err) { console.error('Erro ao apagar backup antigo:', err.message); }
  }
}
// Garante o backup de hoje (não refaz se já existir) e devolve o mais recente.
function ensureDailyBackup() {
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, backupName(todayInShopTz()));
  if (!fs.existsSync(dest)) {
    // VACUUM INTO não sobrescreve: grava num temporário e renomeia, para um
    // backup interrompido no meio nunca passar por backup válido do dia.
    const tmp = `${dest}.tmp-${process.pid}`;
    try { fs.unlinkSync(tmp); } catch { /* não existia */ }
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    fs.renameSync(tmp, dest);
    console.log(`Backup do banco criado: ${dest}`);
  }
  pruneBackups();
  return listBackups()[0] || null;
}
function runDailyBackup() {
  try { ensureDailyBackup(); }
  catch (err) { console.error('Erro no backup diário do banco:', err.message); }
}
// Agenda o backup para as 23:00 de hoje (ou de amanhã, se já passou) e
// reagenda a cada dia. Na subida (catchUp), se já passou das 23:00, garante
// o backup de hoje na hora — ensureDailyBackup não refaz se já existir.
function scheduleDailyBackup(catchUp = false) {
  if (catchUp && backupTimePassedToday()) runDailyBackup();
  const delay = msUntilNextBackup();
  setTimeout(() => {
    runDailyBackup();
    scheduleDailyBackup();
  }, delay).unref();
}

// ---------- rotas ----------
// Tentativas de login do administrador por endereço (proteção força bruta).
const adminLoginAttempts = new Map();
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
    if (req.method === 'GET' && p === '/admin') return sendFile(res, 'admin.html');

    // ----- API do administrador (dono do SaaS, rota /admin) -----
    // Senha só via variável de ambiente ADMIN_PASSWORD. Sem ela, o painel
    // fica desabilitado (503) com a instrução de como ativar.
    if (p.startsWith('/api/admin')) {
      const disabled = () => sendJson(res, 503, {
        error: 'Painel do administrador desabilitado: defina a variável de ambiente '
          + 'ADMIN_PASSWORD (senha com pelo menos 8 caracteres) no servidor e reinicie. '
          + 'No Railway: projeto → serviço → Variables → New Variable.',
        admin_disabled: true,
      });
      if (!adminEnabled()) return disabled();

      if (req.method === 'POST' && p === '/api/admin/login') {
        // proteção básica contra força bruta: 5 senhas erradas travam o
        // endereço por 5 minutos, e cada erro responde com atraso.
        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
          .split(',')[0].trim();
        const now = Date.now();
        const attempt = adminLoginAttempts.get(ip) || { fails: 0, lockedUntil: 0 };
        if (attempt.lockedUntil > now)
          return sendJson(res, 429, {
            error: 'Muitas tentativas erradas. Aguarde alguns minutos e tente de novo.',
          });
        const { password } = await readBody(req);
        if (!verifyAdminPassword(password)) {
          attempt.fails += 1;
          if (attempt.fails >= 5) { attempt.lockedUntil = now + 5 * 60 * 1000; attempt.fails = 0; }
          adminLoginAttempts.set(ip, attempt);
          await new Promise((r) => setTimeout(r, 500));
          return sendJson(res, 401, { error: 'Senha do administrador incorreta.' });
        }
        adminLoginAttempts.delete(ip);
        const token = createAdminSession();
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': adminCookie(token) });
      }
      if (req.method === 'POST' && p === '/api/admin/logout') {
        destroyAdminSession(req);
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'mh_admin=; HttpOnly; Path=/; Max-Age=0' });
      }
      if (!isAdminRequest(req))
        return sendJson(res, 401, { error: 'Faça login como administrador para continuar.' });

      if (req.method === 'GET' && p === '/api/admin/overview') {
        const today = todayInShopTz();
        const monthStart = today.slice(0, 7) + '-01';
        const shops = db.prepare('SELECT * FROM shops ORDER BY created_at DESC, id DESC').all();
        const apptCount = db.prepare(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN date >= ? THEN 1 ELSE 0 END) AS month
           FROM appointments WHERE shop_id = ? AND status != 'cancelado'`);
        const list = shops.map((shop) => {
          const counts = apptCount.get(monthStart, shop.id);
          const endsAt = planEndsAt(shop);
          return {
            id: shop.id, name: shop.name, slug: shop.slug, email: shop.email,
            owner_whatsapp: shop.owner_phone || shop.whatsapp || null,
            owner_whatsapp_display: formatWhatsapp(shop.owner_phone || shop.whatsapp),
            owner_whatsapp_url: (shop.owner_phone || shop.whatsapp)
              ? `https://wa.me/${shop.owner_phone || shop.whatsapp}` : null,
            whatsapp: shop.whatsapp || null,
            whatsapp_display: formatWhatsapp(shop.whatsapp),
            whatsapp_url: whatsappUrl(shop),
            created_at: shop.created_at,
            plan_status: shop.plan_status,
            effective_status: effectivePlanStatus(shop),
            trial_ends_at: shop.trial_ends_at, paid_until: shop.paid_until,
            ends_at: endsAt,
            days_left: endsAt ? daysBetweenIso(today, endsAt) : null,
            billing_plan: billingPlan(shop), billing_method: billingMethod(shop),
            card_label: cardLabel(shop),
            subscription_cancelled: !!shop.subscription_cancelled_at,
            first_payment_at: shop.first_payment_at || null,
            appointments_total: counts.total || 0,
            appointments_month: counts.month || 0,
          };
        });
        const settings = billingSettings();
        const byStatus = (s) => list.filter((x) => x.effective_status === s).length;
        const receivedMonth = db.prepare(
          `SELECT COALESCE(SUM(amount_cents), 0) AS total FROM payments
           WHERE amount_cents IS NOT NULL AND substr(created_at, 1, 7) = ?`
        ).get(today.slice(0, 7)).total;
        const receivedTotal = db.prepare(
          'SELECT COALESCE(SUM(amount_cents), 0) AS total FROM payments WHERE amount_cents IS NOT NULL'
        ).get().total;
        return sendJson(res, 200, {
          summary: {
            total_shops: list.length,
            trial: byStatus('trial'),
            active: byStatus('ativo'),
            overdue: byStatus('vencido'),
            cancelled: byStatus('cancelado'),
            monthly_revenue_estimate_cents: byStatus('ativo') * settings.price_monthly_cents,
            received_month_cents: receivedMonth,
            received_total_cents: receivedTotal,
          },
          settings,
          shops: list,
          payments: db.prepare('SELECT * FROM payments ORDER BY id DESC LIMIT 50').all(),
        });
      }

      // Backup do banco: informações do último backup diário e download do
      // arquivo .db mais recente (gera o de hoje na hora se ainda não houver
      // nenhum). Só com sessão de administrador, como o resto desta API.
      if (req.method === 'GET' && p === '/api/admin/backup') {
        const backups = listBackups();
        const latest = backups[0] || null;
        return sendJson(res, 200, {
          keep: BACKUP_KEEP,
          count: backups.length,
          latest: latest
            ? { name: latest.name, date: latest.date, size_bytes: latest.size_bytes, modified_at: latest.modified_at }
            : null,
        });
      }
      if (req.method === 'GET' && p === '/api/admin/backup/download') {
        let latest = listBackups()[0] || null;
        if (!latest) {
          try { latest = ensureDailyBackup(); }
          catch (err) {
            console.error('Erro ao gerar backup para download:', err.message);
            return sendJson(res, 500, { error: 'Não foi possível gerar o backup agora. Tente de novo.' });
          }
        }
        if (!latest) return sendJson(res, 500, { error: 'Nenhum backup disponível.' });
        res.writeHead(200, {
          'Content-Type': 'application/vnd.sqlite3',
          'Content-Length': latest.size_bytes,
          'Content-Disposition': `attachment; filename="${latest.name}"`,
        });
        return fs.createReadStream(latest.file).pipe(res);
      }

      if (req.method === 'PUT' && p === '/api/admin/settings') {
        const b = await readBody(req);
        const save = db.prepare(
          `INSERT INTO app_settings (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
        for (const key of ['price_monthly_cents', 'price_annual_cents']) {
          if (key in b) {
            const n = Number(b[key]);
            if (!Number.isInteger(n) || n < 0 || n > 100000000)
              return sendJson(res, 400, { error: 'Preço inválido.' });
            save.run(key, String(n));
          }
        }
        if ('renew_whatsapp' in b) {
          const normalized = normalizeWhatsapp(b.renew_whatsapp);
          if (normalized === undefined)
            return sendJson(res, 400, { error: 'WhatsApp de renovação inválido. Informe o número com DDD, ex.: 62 99999-1234.' });
          save.run('renew_whatsapp', normalized || '');
        }
        if ('renew_text' in b) {
          const text = String(b.renew_text || '').trim();
          if (text.length > 300)
            return sendJson(res, 400, { error: 'Texto de renovação muito longo (máximo 300 caracteres).' });
          save.run('renew_text', text);
        }
        return sendJson(res, 200, { ok: true, settings: billingSettings() });
      }

      // Lojas de demonstração para prospecção: cria em lote, sem cartão e já
      // ativas com validade longa (studio-teste-6 ... studio-teste-50).
      // Idempotente: slug que já existe é pulado sem tocar na loja atual —
      // as demonstrações já enviadas nunca são alteradas por aqui.
      if (req.method === 'POST' && p === '/api/admin/demo-shops') {
        const b = await readBody(req);
        const from = Number(b.from ?? 6);
        const to = Number(b.to ?? 50);
        if (!Number.isInteger(from) || !Number.isInteger(to)
            || from < 1 || to < from || to - from > 99)
          return sendJson(res, 400, { error: 'Intervalo inválido (máximo de 100 lojas por vez).' });
        const today = todayInShopTz();
        const paidUntil = addDaysIso(today, 730);
        const created = [];
        const skipped = [];
        const conflicts = [];
        for (let n = from; n <= to; n++) {
          const nn = String(n).padStart(2, '0');
          const slug = `studio-teste-${n}`;
          const email = `test_user_202701${nn}@testuser.com`;
          const phone = normalizeWhatsapp(`11 99999-01${nn}`);
          if (db.prepare('SELECT id FROM shops WHERE slug = ?').get(slug)) {
            skipped.push(slug);
            continue;
          }
          const taken = db.prepare(
            `SELECT slug FROM shops WHERE email = ? OR owner_phone = ?
             OR (owner_phone IS NULL AND whatsapp = ?)`).get(email, phone, phone);
          if (taken) {
            conflicts.push({ slug, taken_by: taken.slug });
            continue;
          }
          let shopId;
          db.exec('BEGIN');
          try {
            const info = db.prepare(
              `INSERT INTO shops (name, slug, email, password_hash, plan_status,
                 paid_until, whatsapp, owner_phone, billing_plan, billing_method)
               VALUES (?, ?, ?, ?, 'ativo', ?, ?, ?, 'mensal', 'pix')`
            ).run(`Studio Teste ${n}`, slug, email, hashPassword('Teste@2027'),
                  paidUntil, phone, phone);
            shopId = info.lastInsertRowid;
            db.prepare('INSERT INTO services (shop_id, name, price_cents, duration_min) VALUES (?, ?, 0, 30)')
              .run(shopId, 'Serviço');
            db.prepare('INSERT INTO professionals (shop_id, name, role) VALUES (?, ?, ?)')
              .run(shopId, 'Profissional', 'Profissional');
            const wh = db.prepare(
              'INSERT INTO working_hours (shop_id, weekday, open_time, close_time, closed) VALUES (?, ?, ?, ?, ?)');
            for (let d = 0; d <= 6; d++)
              wh.run(shopId, d, '09:00', '19:00', d === 0 || d === 6 ? 1 : 0); // seg–sex
            db.prepare(
              `INSERT INTO payments (shop_id, shop_name, shop_slug, kind, days,
                 amount_cents, note, paid_until_after, created_at)
               VALUES (?, ?, ?, 'ajuste', 730, 0, 'Loja de demonstração (prospecção)', ?, ?)`
            ).run(shopId, `Studio Teste ${n}`, slug, paidUntil, nowTimestampShopTz());
            db.exec('COMMIT');
          } catch (err) {
            db.exec('ROLLBACK');
            conflicts.push({ slug, error: err.message });
            continue;
          }
          db.registerTrialUse(email, phone);
          created.push(slug);
        }
        return sendJson(res, 200, {
          ok: true, created, skipped, conflicts, paid_until: paidUntil,
        });
      }

      const supportMatch = p.match(/^\/api\/admin\/shops\/(\d+)\/support$/);
      if (req.method === 'POST' && supportMatch) {
        // Abre o painel da barbearia como suporte, SOMENTE LEITURA: a sessão
        // de suporte é curta e o servidor recusa qualquer alteração nela.
        const shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(supportMatch[1]);
        if (!shop) return sendJson(res, 404, { error: 'Barbearia não encontrada.' });
        const token = createSession(shop.id, { hours: 2, support: true });
        return sendJson(res, 200, { ok: true, redirect: '/painel' },
          { 'Set-Cookie': sessionCookie(token, 2 * 3600) });
      }

      const actionMatch = p.match(/^\/api\/admin\/shops\/(\d+)\/action$/);
      if (req.method === 'POST' && actionMatch) {
        const shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(actionMatch[1]);
        if (!shop) return sendJson(res, 404, { error: 'Barbearia não encontrada.' });
        const b = await readBody(req);
        const action = String(b.action || '');
        const note = b.note ? String(b.note).trim().slice(0, 200) : null;
        const today = todayInShopTz();
        const settings = billingSettings();
        const record = (kind, days, amountCents, paidUntilAfter) => db.prepare(
          `INSERT INTO payments (shop_id, shop_name, shop_slug, kind, days, amount_cents, note, paid_until_after, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(shop.id, shop.name, shop.slug, kind, days, amountCents, note, paidUntilAfter, nowTimestampShopTz());
        const amountOr = (fallback) => {
          if (b.amount_cents === undefined || b.amount_cents === null || b.amount_cents === '')
            return fallback;
          const n = Number(b.amount_cents);
          return Number.isInteger(n) && n >= 0 && n <= 100000000 ? n : undefined;
        };

        if (action === 'ativar_30' || action === 'ativar_365') {
          const days = action === 'ativar_30' ? 30 : 365;
          const amount = amountOr(days === 30 ? settings.price_monthly_cents : settings.price_annual_cents);
          if (amount === undefined)
            return sendJson(res, 400, { error: 'Valor recebido inválido.' });
          // soma a partir de hoje ou do vencimento atual, o que for maior:
          // quem paga adiantado (ou ainda no teste) não perde dias.
          const currentEnd = planEndsAt(shop);
          const base = currentEnd && currentEnd > today ? currentEnd : today;
          const paidUntil = addDaysIso(base, days);
          db.prepare("UPDATE shops SET plan_status = 'ativo', paid_until = ? WHERE id = ?")
            .run(paidUntil, shop.id);
          record(days === 30 ? 'mensal' : 'anual', days, amount, paidUntil);
          return sendJson(res, 200, { ok: true, plan_status: 'ativo', paid_until: paidUntil });
        }
        if (action === 'estender_teste_7' || action === 'estender_teste_14') {
          if (effectivePlanStatus(shop) === 'ativo')
            return sendJson(res, 400, {
              error: 'Esta barbearia já está com o plano ativo. Para dar mais tempo, use "Ativar 30 dias".',
            });
          const days = action === 'estender_teste_7' ? 7 : 14;
          const base = shop.trial_ends_at && shop.trial_ends_at > today ? shop.trial_ends_at : today;
          const trialEnds = addDaysIso(base, days);
          db.prepare("UPDATE shops SET plan_status = 'trial', trial_ends_at = ? WHERE id = ?")
            .run(trialEnds, shop.id);
          record('teste', days, 0, trialEnds);
          return sendJson(res, 200, { ok: true, plan_status: 'trial', trial_ends_at: trialEnds });
        }
        if (action === 'marcar_vencido' || action === 'cancelar') {
          const status = action === 'cancelar' ? 'cancelado' : 'vencido';
          db.prepare('UPDATE shops SET plan_status = ? WHERE id = ?').run(status, shop.id);
          record('ajuste', 0, null, planEndsAt(shop));
          return sendJson(res, 200, { ok: true, plan_status: status });
        }
        if (action === 'reativar') {
          let status = null;
          if (shop.paid_until && shop.paid_until >= today) status = 'ativo';
          else if (shop.trial_ends_at && shop.trial_ends_at >= today) status = 'trial';
          if (!status)
            return sendJson(res, 400, {
              error: 'Não há período vigente para reativar. Ative um plano (30/365 dias) ou estenda o teste.',
            });
          db.prepare('UPDATE shops SET plan_status = ? WHERE id = ?').run(status, shop.id);
          record('ajuste', 0, null, planEndsAt(shop));
          return sendJson(res, 200, { ok: true, plan_status: status });
        }
        if (action === 'trocar_slug') {
          const newSlug = slugify(String(b.slug || ''));
          if (!newSlug || newSlug.length < 3 || newSlug.length > 40 || RESERVED.has(newSlug))
            return sendJson(res, 400, { error: 'Endereço inválido. Use letras minúsculas, números e hífens (3 a 40 caracteres).' });
          if (newSlug === shop.slug)
            return sendJson(res, 200, { ok: true, slug: shop.slug, unchanged: true });
          const taken = db.prepare('SELECT id FROM shops WHERE slug = ? AND id != ?').get(newSlug, shop.id);
          if (taken)
            return sendJson(res, 409, { error: `O endereço agendanahora.online/${newSlug} já está em uso por outra loja.` });
          db.prepare('UPDATE shops SET slug = ? WHERE id = ?').run(newSlug, shop.id);
          return sendJson(res, 200, { ok: true, slug: newSlug, previous_slug: shop.slug });
        }
        if (action === 'excluir') {
          if (String(b.confirm_name || '').trim() !== shop.name)
            return sendJson(res, 400, {
              error: 'Para excluir de vez, digite o nome exato da barbearia.',
            });
          db.exec('BEGIN');
          try {
            // histórico de pagamentos fica, sem o vínculo com a conta excluída
            db.prepare('UPDATE payments SET shop_id = NULL WHERE shop_id = ?').run(shop.id);
            db.prepare(
              `DELETE FROM appointment_services WHERE appointment_id IN
               (SELECT id FROM appointments WHERE shop_id = ?)`).run(shop.id);
            for (const table of ['charges', 'appointments', 'blocks', 'sessions', 'working_hours', 'professionals', 'services'])
              db.prepare(`DELETE FROM ${table} WHERE shop_id = ?`).run(shop.id);
            db.prepare('DELETE FROM shops WHERE id = ?').run(shop.id);
            db.exec('COMMIT');
          } catch (err) { db.exec('ROLLBACK'); throw err; }
          return sendJson(res, 200, { ok: true, deleted: true });
        }
        return sendJson(res, 400, { error: 'Ação desconhecida.' });
      }
      return sendJson(res, 404, { error: 'Rota não encontrada.' });
    }

    // ----- cobrança da assinatura: configuração pública e webhook -----
    if (req.method === 'GET' && p === '/api/billing/config') {
      const settings = billingSettings();
      return sendJson(res, 200, {
        ...payments.paymentConfig(),
        price_monthly_cents: settings.price_monthly_cents,
        price_annual_cents: settings.price_annual_cents,
        trial_days: 14,
      });
    }
    // O provedor avisa aqui quando a cobrança Pix é paga (ou o cartão é
    // confirmado/recusado). No modo simulado, este é o endpoint de simulação:
    // POST { provider_charge_id, status: 'pago' } confirma um Pix de teste.
    if (req.method === 'POST' && p === '/api/webhooks/pagamento') {
      if (!payments.verifyWebhook(req, url.searchParams))
        return sendJson(res, 401, { error: 'Webhook não autorizado.' });
      const event = await payments.resolveWebhookEvent(await readBody(req), url.searchParams);
      if (!event) return sendJson(res, 200, { ok: true, ignored: true });
      const charge = db.prepare('SELECT * FROM charges WHERE provider_charge_id = ?')
        .get(event.provider_charge_id);
      if (!charge) return sendJson(res, 200, { ok: true, ignored: true });
      if (charge.status === 'pago') return sendJson(res, 200, { ok: true, already_paid: true });
      const shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(charge.shop_id);
      if (!shop) return sendJson(res, 200, { ok: true, ignored: true });
      if (event.provider_reference_id || event.provider_network_transaction_id
          || event.provider_network_link_id) {
        db.prepare(
          `UPDATE shops SET
             provider_reference_id = COALESCE(provider_reference_id, ?),
             provider_network_transaction_id = COALESCE(provider_network_transaction_id, ?),
             provider_network_link_id = COALESCE(provider_network_link_id, ?)
           WHERE id = ?`
        ).run(event.provider_reference_id || null,
              event.provider_network_transaction_id || null,
              event.provider_network_link_id || null, shop.id);
      }
      if (event.status === 'pago') {
        const paidUntil = applyPaidCharge(shop, charge);
        return sendJson(res, 200, { ok: true, paid_until: paidUntil });
      }
      db.prepare('UPDATE charges SET status = ?, detail = COALESCE(?, detail) WHERE id = ?')
        .run(event.status, event.detail || null, charge.id);
      if (event.status === 'recusado' && charge.kind === 'cartao')
        db.prepare("UPDATE shops SET plan_status = 'vencido' WHERE id = ?").run(shop.id);
      return sendJson(res, 200, { ok: true });
    }

    // ----- API pública -----
    if (req.method === 'POST' && p === '/api/signup') {
      const b = await readBody(req);
      const { name, email, password, slug, whatsapp, owner_phone, telefone } = b;
      if (!name || !email || !password || password.length < 6)
        return sendJson(res, 400, { error: 'Preencha nome, e-mail e uma senha com pelo menos 6 caracteres.' });
      const cleanEmail = String(email).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail))
        return sendJson(res, 400, { error: 'Informe um e-mail válido.' });
      // WhatsApp do dono é obrigatório: é a chave anti-cadastro-duplicado,
      // junto do e-mail. Separado do WhatsApp de apresentação da barbearia
      // (começa igual, mas o dono pode trocar o de apresentação no painel).
      const ownerPhone = normalizeWhatsapp(owner_phone ?? telefone ?? whatsapp);
      if (!ownerPhone)
        return sendJson(res, 400, {
          error: 'Informe seu WhatsApp com DDD, ex.: 62 99999-1234. É uma conta por e-mail e telefone.',
        });
      const finalSlug = slugify(slug || name);
      if (!finalSlug || RESERVED.has(finalSlug)) return sendJson(res, 400, { error: 'Endereço inválido, escolha outro.' });
      if (db.prepare('SELECT id FROM shops WHERE slug = ?').get(finalSlug))
        return sendJson(res, 409, { error: `O endereço agendanahora.online/${finalSlug} já está em uso.` });
      // Conta já existente: não cria outra — orienta entrar e renovar.
      if (db.prepare('SELECT id FROM shops WHERE email = ?').get(cleanEmail))
        return sendJson(res, 409, {
          error: 'Este e-mail já está cadastrado. Entre na sua conta e renove o plano para continuar.',
        });
      const phoneTaken = db.prepare(
        `SELECT id FROM shops
         WHERE owner_phone = ? OR (owner_phone IS NULL AND whatsapp = ?)`
      ).get(ownerPhone, ownerPhone);
      if (phoneTaken)
        return sendJson(res, 409, {
          error: 'Este telefone já está cadastrado. Entre na sua conta e renove o plano para continuar.',
        });
      // Plano escolhido no cadastro: mensal (R$ 39) ou anual (R$ 359).
      const plan = b.plan === undefined || b.plan === '' ? 'mensal' : String(b.plan).toLowerCase();
      if (!BILLING_PLANS[plan])
        return sendJson(res, 400, { error: 'Plano inválido. Escolha mensal ou anual.' });
      // Teste grátis de 14 dias SOMENTE com cartão de crédito cadastrado:
      // sem cartão, sem teste. Nada é cobrado no cadastro (R$ 0 hoje); a
      // primeira cobrança só cai no fim do teste, se a pessoa não cancelar.
      const checked = payments.validateCard(b.card, todayInShopTz());
      if (checked.error) return sendJson(res, 400, { error: checked.error });
      // Tokeniza no provedor ANTES de criar a conta: se o cartão for
      // recusado no cadastro, nenhuma conta é criada. Só guardamos token,
      // bandeira e final mascarado — nunca o número do cartão.
      let registered;
      try {
        registered = await payments.registerCard({
          name, slug: finalSlug, email: cleanEmail,
          owner_phone: ownerPhone, whatsapp: ownerPhone,
          _remote_ip: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
            .split(',')[0].trim() || undefined,
        }, checked.card);
      } catch (err) {
        return sendJson(res, 502, {
          error: `Não foi possível cadastrar o cartão: ${err.message} Confira os dados ou tente outro cartão.`,
        });
      }
      // Teste grátis é uma vez por e-mail/telefone, para sempre: o registro
      // (só hash) sobrevive à exclusão/cancelamento da conta. Quem já usou
      // não ganha outro teste: a primeira cobrança cai já no cadastro.
      const trial = db.trialAlreadyUsed(cleanEmail, ownerPhone);
      const today = todayInShopTz();
      const planStatus = trial.used ? 'vencido' : 'trial';
      const trialEnds = trial.used ? addDaysIso(today, -1) : addDaysIso(today, 14);
      let info;
      try {
        info = db.prepare(
          `INSERT INTO shops (name, slug, email, password_hash, plan_status, trial_ends_at,
             whatsapp, owner_phone, billing_plan, billing_method, card_token, card_brand,
             card_last4, card_holder_name, provider_customer_id, payment_provider,
             provider_card_id, card_payment_method_id, payer_cpf)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'cartao', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(name, finalSlug, cleanEmail, hashPassword(password), planStatus, trialEnds,
              ownerPhone, ownerPhone, plan, registered.card_token, registered.card_brand,
              registered.card_last4, registered.card_holder_name, registered.provider_customer_id,
              registered.payment_provider, registered.provider_card_id,
              registered.card_payment_method_id, registered.payer_cpf);
      } catch (err) {
        // corrida entre a checagem e o índice único do banco
        if (/owner_phone/.test(err.message))
          return sendJson(res, 409, {
            error: 'Este telefone já está cadastrado. Entre na sua conta e renove o plano para continuar.',
          });
        if (/email/.test(err.message))
          return sendJson(res, 409, {
            error: 'Este e-mail já está cadastrado. Entre na sua conta e renove o plano para continuar.',
          });
        throw err;
      }
      db.registerTrialUse(cleanEmail, ownerPhone);
      seedShopDefaults(info.lastInsertRowid);
      let shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(info.lastInsertRowid);
      let message = null;
      if (trial.used) {
        // já usou o teste: sem novo teste, a primeira cobrança é agora
        const charge = await attemptCardCharge(shop);
        shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(shop.id);
        message = `${trial.byEmail ? 'Este e-mail' : 'Este telefone'} já usou o teste grátis. `
          + (charge.status === 'pago'
            ? 'Sua assinatura foi ativada com a primeira cobrança no cartão cadastrado.'
            : 'Sua conta foi criada sem teste e a cobrança no cartão foi recusada: '
              + 'troque o cartão na aba Assinatura para ativar.');
      }
      const token = createSession(shop.id);
      return sendJson(res, 201, {
        ok: true, slug: finalSlug, plan_status: shop.plan_status, trial_used: trial.used,
        message,
        billing: billingInfo(shop),
      }, { 'Set-Cookie': sessionCookie(token) });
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
      let shop = db.prepare('SELECT * FROM shops WHERE slug = ?').get(shopMatch[1]);
      if (shop) shop = await processBilling(shop);
      if (!shop) return sendJson(res, 404, { error: 'Barbearia não encontrada.' });
      if (req.method === 'GET' && !shopMatch[2]) {
        return sendJson(res, 200, {
          name: shop.name, slug: shop.slug, active: subscriptionActive(shop),
          ...shopProfile(shop),
          slot_interval_min: slotInterval(shop),
          payment_methods: paymentMethods(shop),
          payment_methods_label: paymentMethodsLabel(shop),
          services: db.prepare('SELECT id, name, price_cents, duration_min, description FROM services WHERE shop_id = ? AND active = 1 AND deleted = 0').all(shop.id),
          professionals: db.prepare('SELECT id, name, role FROM professionals WHERE shop_id = ? AND active = 1 AND deleted = 0').all(shop.id),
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
        const professional = db.prepare('SELECT * FROM professionals WHERE id = ? AND shop_id = ? AND active = 1 AND deleted = 0').get(professional_id, shop.id);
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
      let shop = shopFromRequest(req);
      if (!shop) return sendJson(res, 401, { error: 'Faça login para continuar.' });
      // fim do teste / mensalidade vencida: cobra o cartão ou gera a
      // cobrança Pix antes de responder (o intervalo de hora em hora cobre
      // quem não abre o painel; ver processBillingAll no fim do arquivo)
      if (req.method === 'GET') {
        const support = shop._support;
        shop = await processBilling(shop);
        shop._support = support;
      }
      // sessão de suporte do administrador: só leitura, nenhuma alteração
      if (shop._support && req.method !== 'GET')
        return sendJson(res, 403, {
          error: 'Modo suporte: somente leitura. Nenhuma alteração é salva nesta sessão.',
        });

      if (req.method === 'GET' && p === '/api/painel/me') {
        return sendJson(res, 200, {
          name: shop.name, slug: shop.slug, email: shop.email,
          plan: shop.plan, plan_status: shop.plan_status,
          trial_ends_at: shop.trial_ends_at, paid_until: shop.paid_until,
          subscription_active: subscriptionActive(shop),
          support: !!shop._support,
          plan_info: planInfo(shop),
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
      // ----- aba Assinatura: plano, cartão, cobrança Pix, cancelar -----
      if (req.method === 'GET' && p === '/api/painel/assinatura') {
        const charges = db.prepare(
          'SELECT * FROM charges WHERE shop_id = ? ORDER BY id DESC LIMIT 24'
        ).all(shop.id);
        return sendJson(res, 200, {
          plan_status: shop.plan_status,
          effective_status: effectivePlanStatus(shop),
          trial_ends_at: shop.trial_ends_at,
          paid_until: shop.paid_until,
          plan_info: planInfo(shop),
          billing: billingInfo(shop),
          pending_pix: charges.find((c) => c.kind === 'pix' && c.status === 'pendente') || null,
          charges,
        });
      }
      if (req.method === 'POST' && p === '/api/painel/assinatura/trocar-cartao') {
        const b = await readBody(req);
        const checked = payments.validateCard(b.card, todayInShopTz());
        if (checked.error) return sendJson(res, 400, { error: checked.error });
        let registered;
        try {
          registered = await payments.registerCard({
            ...shop,
            _remote_ip: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
              .split(',')[0].trim() || undefined,
          }, checked.card);
        } catch (err) {
          return sendJson(res, 502, {
            error: `Não foi possível cadastrar o cartão: ${err.message} Confira os dados ou tente outro cartão.`,
          });
        }
        db.prepare(
          `UPDATE shops SET card_token = ?, card_brand = ?, card_last4 = ?,
             card_holder_name = ?, provider_customer_id = ?, payment_provider = ?,
             provider_card_id = ?, card_payment_method_id = ?, payer_cpf = ?,
             provider_reference_id = NULL, provider_network_transaction_id = NULL,
             provider_network_link_id = NULL
           WHERE id = ?`
        ).run(registered.card_token, registered.card_brand, registered.card_last4,
              registered.card_holder_name, registered.provider_customer_id,
              registered.payment_provider, registered.provider_card_id,
              registered.card_payment_method_id, registered.payer_cpf, shop.id);
        shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(shop.id);
        // assinatura vencida pagando no cartão: já tenta cobrar com o novo
        let charge = null;
        if (effectivePlanStatus(shop) === 'vencido' && billingMethod(shop) === 'cartao'
            && !shop.subscription_cancelled_at) {
          charge = await attemptCardCharge(shop);
          shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(shop.id);
        }
        return sendJson(res, 200, {
          ok: true, billing: billingInfo(shop),
          effective_status: effectivePlanStatus(shop), paid_until: shop.paid_until,
          charge_status: charge ? charge.status : null,
        });
      }
      if (req.method === 'POST' && p === '/api/painel/assinatura/plano') {
        // trocar mensal <-> anual na aba Assinatura: vale para a próxima
        // cobrança (no teste, para a primeira); sem cobrança na hora
        const { plan } = await readBody(req);
        if (!BILLING_PLANS[plan])
          return sendJson(res, 400, { error: 'Plano inválido. Escolha mensal ou anual.' });
        db.prepare('UPDATE shops SET billing_plan = ? WHERE id = ?').run(plan, shop.id);
        shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(shop.id);
        return sendJson(res, 200, { ok: true, billing: billingInfo(shop) });
      }
      if (req.method === 'POST' && p === '/api/painel/assinatura/metodo') {
        const { method } = await readBody(req);
        if (!['cartao', 'pix'].includes(method))
          return sendJson(res, 400, { error: 'Forma de pagamento inválida: escolha cartão ou Pix.' });
        if (method === 'pix' && !shop.first_payment_at)
          return sendJson(res, 400, {
            error: 'O Pix fica disponível depois da primeira mensalidade paga no cartão. '
              + 'O teste grátis e a primeira cobrança são só no cartão de crédito.',
          });
        db.prepare('UPDATE shops SET billing_method = ? WHERE id = ?').run(method, shop.id);
        shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(shop.id);
        shop = await processBilling(shop); // já gera a cobrança Pix se estiver no dia
        return sendJson(res, 200, { ok: true, billing: billingInfo(shop) });
      }
      if (req.method === 'POST' && p === '/api/painel/assinatura/gerar-pix') {
        if (!shop.first_payment_at)
          return sendJson(res, 400, {
            error: 'O Pix fica disponível depois da primeira mensalidade paga no cartão.',
          });
        if (billingMethod(shop) !== 'pix')
          return sendJson(res, 400, {
            error: 'Sua forma de pagamento atual é o cartão. Troque para Pix na aba Assinatura primeiro.',
          });
        const pending = db.prepare(
          "SELECT * FROM charges WHERE shop_id = ? AND kind = 'pix' AND status = 'pendente' AND due_date >= ? ORDER BY id DESC"
        ).get(shop.id, todayInShopTz());
        const charge = pending || await generatePixCharge(shop);
        return sendJson(res, 200, { ok: true, charge, billing: billingInfo(shop) });
      }
      if (req.method === 'POST' && p === '/api/painel/assinatura/pagar') {
        if (shop.subscription_cancelled_at)
          return sendJson(res, 400, {
            error: 'Sua assinatura está cancelada. Reative na aba Assinatura para voltar a pagar.',
          });
        if (effectivePlanStatus(shop) === 'trial')
          return sendJson(res, 400, {
            error: 'Você ainda está no teste grátis: nada para pagar agora. '
              + 'A primeira cobrança cai automática no cartão no fim do teste, se você não cancelar.',
          });
        if (effectivePlanStatus(shop) === 'ativo')
          return sendJson(res, 400, { error: 'Sua assinatura já está ativa e em dia.' });
        if (billingMethod(shop) === 'pix' && shop.first_payment_at) {
          const pending = db.prepare(
            "SELECT * FROM charges WHERE shop_id = ? AND kind = 'pix' AND status = 'pendente' AND due_date >= ? ORDER BY id DESC"
          ).get(shop.id);
          const charge = pending || await generatePixCharge(shop);
          return sendJson(res, 200, { ok: true, charge, billing: billingInfo(shop) });
        }
        const charge = await attemptCardCharge(shop);
        shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(shop.id);
        return sendJson(res, 200, {
          ok: true, charge_status: charge.status,
          effective_status: effectivePlanStatus(shop), paid_until: shop.paid_until,
          billing: billingInfo(shop),
        });
      }
      if (req.method === 'POST' && p === '/api/painel/assinatura/cancelar') {
        // cancela quando quiser: no teste, nada é cobrado; assinante ativo
        // usa até o fim do período já pago e não há nova cobrança
        db.prepare('UPDATE shops SET subscription_cancelled_at = ? WHERE id = ?')
          .run(nowTimestampShopTz(), shop.id);
        shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(shop.id);
        shop = await processBilling(shop);
        return sendJson(res, 200, {
          ok: true, billing: billingInfo(shop),
          effective_status: effectivePlanStatus(shop),
          message: effectivePlanStatus(shop) === 'trial'
            ? 'Assinatura cancelada. Nada será cobrado no seu cartão; a página funciona até o fim do teste.'
            : 'Assinatura cancelada. Não haverá nova cobrança.',
        });
      }
      if (req.method === 'POST' && p === '/api/painel/assinatura/reativar') {
        db.prepare('UPDATE shops SET subscription_cancelled_at = NULL WHERE id = ?').run(shop.id);
        shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(shop.id);
        if (shop.plan_status === 'cancelado') {
          const today = todayInShopTz();
          const status = shop.paid_until && shop.paid_until >= today ? 'ativo'
            : shop.trial_ends_at && shop.trial_ends_at >= today ? 'trial' : 'vencido';
          db.prepare('UPDATE shops SET plan_status = ? WHERE id = ?').run(status, shop.id);
          shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(shop.id);
        }
        return sendJson(res, 200, {
          ok: true, billing: billingInfo(shop),
          effective_status: effectivePlanStatus(shop),
        });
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

server.listen(PORT, () => {
  console.log(`AgendaNaHora rodando em http://localhost:${PORT}`);
  // cobrança da assinatura: confere ao subir e de hora em hora quem saiu do
  // teste / venceu a mensalidade (cartão cobra automático; Pix gera a cobrança)
  processBillingAll().catch((err) => console.error('Erro no motor de cobrança:', err.message));
  setInterval(() => {
    processBillingAll().catch((err) => console.error('Erro no motor de cobrança:', err.message));
  }, 60 * 60 * 1000).unref();
  // backup diário do banco: todo dia às 23:00 (America/Sao_Paulo); se subir
  // depois das 23:00 sem o backup de hoje, gera na hora e agenda o de amanhã
  scheduleDailyBackup(true);
});
