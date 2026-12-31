// Banco de dados do AgendaNaHora — SQLite em arquivo local (node:sqlite, sem dependências).
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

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
  whatsapp TEXT,    -- WhatsApp só com dígitos, com 55 na frente (ex.: 5562999991234)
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

module.exports = db;
