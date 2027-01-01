// Banco de dados do AgendaNaHora — SQLite em arquivo local (node:sqlite, sem dependências).
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'agendanahora.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS shops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'pro',
  plan_status TEXT NOT NULL DEFAULT 'trial', -- trial | ativo | vencido | cancelado
  slot_interval_min INTEGER NOT NULL DEFAULT 30, -- intervalo da grade de horários (10|15|20|30|60)
  payment_methods TEXT NOT NULL DEFAULT 'dinheiro,cartao,pix', -- formas aceitas, separadas por vírgula
  logo TEXT,        -- data URL da imagem (PNG/JPG/WebP, até 1 MB) ou NULL
  description TEXT, -- apresentação curta da barbearia
  address TEXT,     -- endereço do estabelecimento
  instagram TEXT,   -- usuário do Instagram, sem @ (ex.: barbearia.do.ze)
  whatsapp TEXT,    -- WhatsApp de apresentação, só dígitos com 55 (ex.: 5562999991234)
  owner_phone TEXT, -- WhatsApp do dono da conta (anti-duplicado, único)
  theme TEXT NOT NULL DEFAULT 'marinho', -- paleta de cores de fundo escolhida pelo dono
  lunch_start TEXT, -- pausa de almoço (HH:MM) ou NULL = sem pausa
  lunch_end TEXT,
  trial_ends_at TEXT,
  paid_until TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL DEFAULT 0,
  duration_min INTEGER NOT NULL DEFAULT 30,
  description TEXT, -- descrição curta exibida no card do serviço
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS professionals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT, -- função exibida na página pública (ex.: Barbeiro e dono)
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS working_hours (
  shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  weekday INTEGER NOT NULL, -- 0=domingo ... 6=sábado
  open_time TEXT NOT NULL DEFAULT '09:00',
  close_time TEXT NOT NULL DEFAULT '19:00',
  closed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (shop_id, weekday)
);
CREATE TABLE IF NOT EXISTS blocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  professional_id INTEGER REFERENCES professionals(id) ON DELETE CASCADE, -- NULL = loja toda
  date TEXT NOT NULL,       -- YYYY-MM-DD
  start_time TEXT NOT NULL, -- HH:MM
  end_time TEXT NOT NULL,
  reason TEXT
);
CREATE TABLE IF NOT EXISTS appointments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  service_id INTEGER NOT NULL REFERENCES services(id), -- primeiro serviço (compatibilidade)
  professional_id INTEGER NOT NULL REFERENCES professionals(id),
  client_name TEXT NOT NULL,
  client_whatsapp TEXT NOT NULL,
  date TEXT NOT NULL,       -- YYYY-MM-DD
  start_time TEXT NOT NULL, -- HH:MM
  end_time TEXT NOT NULL,
  total_price_cents INTEGER NOT NULL DEFAULT 0,   -- soma dos serviços escolhidos
  total_duration_min INTEGER NOT NULL DEFAULT 0,  -- soma das durações (end_time - start_time)
  notes TEXT, -- observação opcional do cliente ao agendar (ex.: "sou do plano mensal")
  status TEXT NOT NULL DEFAULT 'agendado', -- agendado | concluido | cancelado | faltou
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Um agendamento pode ter vários serviços; guardamos nome/preço/duração da época
-- da marcação para o histórico não mudar se o serviço for editado depois.
CREATE TABLE IF NOT EXISTS appointment_services (
  appointment_id INTEGER NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  service_id INTEGER NOT NULL REFERENCES services(id),
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL DEFAULT 0,
  duration_min INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (appointment_id, service_id)
);
CREATE INDEX IF NOT EXISTS idx_appt_shop_date ON appointments(shop_id, date, status);
-- Painel de administrador (dono do SaaS): sessão separada da das barbearias,
-- histórico de pagamentos/ativações manuais e configurações de cobrança.
CREATE TABLE IF NOT EXISTS admin_sessions (
  token TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER,          -- NULL se a barbearia foi excluída (histórico fica)
  shop_name TEXT,           -- nome/slug da época, para o histórico não se perder
  shop_slug TEXT,
  kind TEXT NOT NULL,       -- mensal | anual | teste | ajuste
  days INTEGER NOT NULL DEFAULT 0,
  amount_cents INTEGER,     -- valor recebido (NULL em ajustes sem pagamento)
  note TEXT,
  paid_until_after TEXT,    -- vencimento resultante da ativação
  created_at TEXT NOT NULL  -- data/hora America/Sao_Paulo (preenchido pelo servidor)
);
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
-- Quem já usou o teste grátis (e-mail e telefone do dono), só como hash com
-- sal próprio: sobrevive à exclusão/cancelamento da barbearia para a mesma
-- pessoa não ganhar outro teste criando conta nova. Sem dado pessoal legível.
CREATE TABLE IF NOT EXISTS trial_registry (
  kind TEXT NOT NULL,       -- email | phone
  hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (kind, hash)
);
`);

// Migração para bancos criados antes do intervalo configurável da grade:
// adiciona slot_interval_min (padrão 30 min, como era a grade fixa).
const shopCols = db.prepare('PRAGMA table_info(shops)').all().map((c) => c.name);
if (!shopCols.includes('slot_interval_min'))
  db.exec('ALTER TABLE shops ADD COLUMN slot_interval_min INTEGER NOT NULL DEFAULT 30');

// Migração para bancos criados antes das formas de pagamento aceitas:
// padrão é aceitar as três (dinheiro, cartão e Pix), como já era.
if (!shopCols.includes('payment_methods'))
  db.exec("ALTER TABLE shops ADD COLUMN payment_methods TEXT NOT NULL DEFAULT 'dinheiro,cartao,pix'");

// Migração para bancos criados antes da apresentação da barbearia:
// logo/descrição/endereço/Instagram/WhatsApp editáveis pelo dono.
for (const col of ['logo', 'description', 'address', 'instagram', 'whatsapp'])
  if (!shopCols.includes(col)) db.exec(`ALTER TABLE shops ADD COLUMN ${col} TEXT`);

// Migração para bancos criados antes dos múltiplos serviços: adiciona as
// colunas de total e preenche appointment_services/totais dos agendamentos
// antigos (que tinham um único service_id).
const apptCols = db.prepare('PRAGMA table_info(appointments)').all().map((c) => c.name);
if (!apptCols.includes('total_price_cents'))
  db.exec('ALTER TABLE appointments ADD COLUMN total_price_cents INTEGER NOT NULL DEFAULT 0');
if (!apptCols.includes('total_duration_min'))
  db.exec('ALTER TABLE appointments ADD COLUMN total_duration_min INTEGER NOT NULL DEFAULT 0');

// Migração para bancos criados antes da observação do cliente no agendamento.
if (!apptCols.includes('notes'))
  db.exec('ALTER TABLE appointments ADD COLUMN notes TEXT');

// Migração: descrição curta do serviço e função do profissional (cards da página pública).
const svcCols = db.prepare('PRAGMA table_info(services)').all().map((c) => c.name);
if (!svcCols.includes('description'))
  db.exec('ALTER TABLE services ADD COLUMN description TEXT');
const proCols = db.prepare('PRAGMA table_info(professionals)').all().map((c) => c.name);
if (!proCols.includes('role'))
  db.exec('ALTER TABLE professionals ADD COLUMN role TEXT');

// Migração: paleta de cores de fundo + pausa de almoço (escolhas do dono).
// Fundo padrão continua o escuro atual ('marinho'); almoço começa desligado.
if (!shopCols.includes('theme'))
  db.exec("ALTER TABLE shops ADD COLUMN theme TEXT NOT NULL DEFAULT 'marinho'");
if (!shopCols.includes('lunch_start'))
  db.exec('ALTER TABLE shops ADD COLUMN lunch_start TEXT');
if (!shopCols.includes('lunch_end'))
  db.exec('ALTER TABLE shops ADD COLUMN lunch_end TEXT');

// Migração: "Excluir" serviço/profissional é exclusão suave (deleted=1):
// some do painel e da página, mas o histórico de agendamentos continua íntegro.
// É diferente de "desligado" (active=0), que só esconde da página do cliente.
if (!svcCols.includes('deleted'))
  db.exec('ALTER TABLE services ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');
if (!proCols.includes('deleted'))
  db.exec('ALTER TABLE professionals ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');

// Migração: telefone/WhatsApp do DONO da conta (owner_phone), chave
// anti-cadastro-duplicado junto do e-mail. É separado do WhatsApp de
// apresentação da barbearia (shops.whatsapp), que o dono troca no painel.
// Contas antigas: aproveita o WhatsApp já cadastrado quando ele é único;
// se já houver duplicados antigos, eles ficam sem owner_phone (não quebra a
// migração) e a checagem do cadastro continua barrando o número pelo
// WhatsApp de apresentação dessas contas.
if (!shopCols.includes('owner_phone'))
  db.exec('ALTER TABLE shops ADD COLUMN owner_phone TEXT');
db.exec(`
  UPDATE shops SET owner_phone = whatsapp
  WHERE owner_phone IS NULL AND whatsapp IS NOT NULL
    AND (SELECT COUNT(*) FROM shops s2 WHERE s2.whatsapp = shops.whatsapp) = 1
`);
try {
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_shops_owner_phone
           ON shops(owner_phone) WHERE owner_phone IS NOT NULL`);
} catch (err) {
  console.error('Aviso: índice único de owner_phone não criado (duplicados antigos?):', err.message);
}
try {
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_shops_email ON shops(email)');
} catch (err) {
  console.error('Aviso: índice único de e-mail não criado (duplicados antigos?):', err.message);
}

// Registro de quem já usou o teste grátis. O sal fica no próprio banco
// (app_settings), gerado uma única vez; guardamos só HMAC do e-mail/telefone
// normalizados, nada legível. Contas que já existiam entram no registro na
// migração, para também não ganharem outro teste se forem excluídas.
function trialRegistrySalt() {
  const row = db.prepare("SELECT value FROM app_settings WHERE key = 'trial_registry_salt'").get();
  if (row && row.value) return row.value;
  const salt = crypto.randomBytes(32).toString('hex');
  db.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('trial_registry_salt', ?)")
    .run(salt);
  return db.prepare("SELECT value FROM app_settings WHERE key = 'trial_registry_salt'").get().value;
}
const TRIAL_SALT = trialRegistrySalt();
function trialHash(kind, normalizedValue) {
  return crypto.createHmac('sha256', TRIAL_SALT).update(`${kind}:${normalizedValue}`).digest('hex');
}
function registerTrialUse(email, ownerPhone) {
  const ins = db.prepare('INSERT OR IGNORE INTO trial_registry (kind, hash) VALUES (?, ?)');
  if (email) ins.run('email', trialHash('email', String(email).trim().toLowerCase()));
  if (ownerPhone) ins.run('phone', trialHash('phone', String(ownerPhone).replace(/\D/g, '')));
}
function trialAlreadyUsed(email, ownerPhone) {
  const find = db.prepare('SELECT 1 FROM trial_registry WHERE kind = ? AND hash = ?');
  const byEmail = email
    ? !!find.get('email', trialHash('email', String(email).trim().toLowerCase())) : false;
  const byPhone = ownerPhone
    ? !!find.get('phone', trialHash('phone', String(ownerPhone).replace(/\D/g, ''))) : false;
  return { byEmail, byPhone, used: byEmail || byPhone };
}
for (const shop of db.prepare('SELECT email, owner_phone, whatsapp FROM shops').all())
  registerTrialUse(shop.email, shop.owner_phone || shop.whatsapp);
db.registerTrialUse = registerTrialUse;
db.trialAlreadyUsed = trialAlreadyUsed;

// Migração: assinatura paga com cartão + cobrança Pix (ver src/payments.js).
// O teste grátis de 14 dias exige cartão cadastrado; a primeira cobrança cai
// automática no cartão no fim do teste e, depois da primeira mensalidade
// paga, a pessoa pode trocar as próximas para cobrança Pix (QR Code +
// copia e cola gerados a cada vencimento — NÃO é Pix Automático).
// NUNCA guardamos número de cartão: só token do provedor, bandeira e final.
for (const [col, ddl] of [
  ['billing_plan', "TEXT NOT NULL DEFAULT 'mensal'"], // mensal | anual (escolhido no cadastro)
  ['billing_method', "TEXT NOT NULL DEFAULT 'cartao'"], // cartao | pix (pix só após a 1ª paga)
  ['card_token', 'TEXT'],          // referência do cartão no provedor (MP: id do cartão salvo; Asaas: token) ou simulado
  ['card_brand', 'TEXT'],          // bandeira (Visa, Mastercard...)
  ['card_last4', 'TEXT'],          // só os 4 últimos dígitos, para exibir mascarado
  ['card_holder_name', 'TEXT'],
  ['provider_customer_id', 'TEXT'],
  // Mercado Pago (provedor principal): de qual provedor é o cartão guardado,
  // id do cartão salvo, bandeira p/ cobrança e identificadores da cadeia de
  // cobranças recorrentes (reference/network). payer_cpf é o CPF do titular,
  // exigido pelo MP para gerar a cobrança Pix. Número de cartão: NUNCA.
  ['payment_provider', 'TEXT'],    // mercadopago | asaas | simulado
  ['provider_card_id', 'TEXT'],
  ['card_payment_method_id', 'TEXT'],
  ['payer_cpf', 'TEXT'],
  ['provider_reference_id', 'TEXT'],
  ['provider_network_transaction_id', 'TEXT'],
  ['provider_network_link_id', 'TEXT'],
  ['subscription_cancelled_at', 'TEXT'], // cancelou: não cobra mais; vale até o fim do período
  ['first_payment_at', 'TEXT'],    // quando a primeira mensalidade foi paga
])
  if (!shopCols.includes(col)) db.exec(`ALTER TABLE shops ADD COLUMN ${col} ${ddl}`);

// Cobranças da assinatura (cartão automático ou Pix gerado), uma por ciclo.
// O pagamento confirmado também entra em `payments` (histórico do /admin).
db.exec(`
CREATE TABLE IF NOT EXISTS charges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,            -- cartao | pix
  plan TEXT NOT NULL,            -- mensal | anual
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendente', -- pendente | pago | recusado | vencido | cancelado
  provider_charge_id TEXT,
  pix_payload TEXT,              -- Pix copia e cola (só kind = 'pix')
  pix_qr_image TEXT,             -- data URL do QR Code, quando o provedor manda
  due_date TEXT NOT NULL,        -- YYYY-MM-DD
  paid_at TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_charges_shop ON charges(shop_id, id DESC);
`);

// Migração: sessão de suporte do administrador (somente leitura no painel da
// barbearia). Sessões normais do dono têm support = 0.
const sessionCols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
if (!sessionCols.includes('support'))
  db.exec('ALTER TABLE sessions ADD COLUMN support INTEGER NOT NULL DEFAULT 0');

const semServicos = db.prepare(
  `SELECT a.id, a.service_id, a.start_time, a.end_time, s.name, s.price_cents
   FROM appointments a JOIN services s ON s.id = a.service_id
   WHERE NOT EXISTS (SELECT 1 FROM appointment_services x WHERE x.appointment_id = a.id)`
).all();
if (semServicos.length) {
  const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
  const ins = db.prepare(
    'INSERT INTO appointment_services (appointment_id, service_id, name, price_cents, duration_min) VALUES (?, ?, ?, ?, ?)');
  const upd = db.prepare('UPDATE appointments SET total_price_cents = ?, total_duration_min = ? WHERE id = ?');
  db.exec('BEGIN');
  try {
    for (const a of semServicos) {
      const dur = Math.max(0, toMin(a.end_time) - toMin(a.start_time));
      ins.run(a.id, a.service_id, a.name, a.price_cents, dur);
      upd.run(a.price_cents, dur, a.id);
    }
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
}

// Caminho do arquivo do banco (usado pelo backup diário no server.js).
db.dbPath = DB_PATH;
module.exports = db;
