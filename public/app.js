// Utilidades compartilhadas do front do AgendaNaHora.
async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Algo deu errado. Tente novamente.');
  return data;
}
// "R$ 40,00" sempre com espaço depois do R$
const brl = (cents) => 'R$ ' + (cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function showError(el, err) { el.textContent = err.message || err; el.style.display = 'block'; }
function hideError(el) { el.textContent = ''; el.style.display = 'none'; }

// Paleta de cores de fundo escolhida pelo dono (aba Apresentação).
// Aplica trocando as variáveis CSS via data-theme no <html>.
const THEMES = ['marinho', 'creme', 'grafite', 'verde', 'vinho', 'ceu'];
function applyTheme(theme) {
  document.documentElement.dataset.theme = THEMES.includes(theme) ? theme : 'marinho';
}

// Datas no fuso da barbearia (America/Sao_Paulo), igual ao servidor.
const DOW = ['DOM', 'SEG', 'TER', 'QUA', 'QUI', 'SEX', 'SÁB'];
const DOW_FULL = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const isoOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (isoDate, n) => {
  const d = new Date(isoDate + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return isoOf(d);
};
const todayIso = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const longDate = (isoDate) => {
  const d = new Date(isoDate + 'T12:00:00');
  const dow = DOW_FULL[d.getDay()];
  return `${dow[0].toUpperCase() + dow.slice(1)}, ${d.getDate()} de ${MONTHS[d.getMonth()]}`;
};
const fmtDate = (isoDate) => (isoDate ? isoDate.split('-').reverse().join('/') : '');
const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

// WhatsApp com máscara para exibir: "(62) 99999-1234"
function formatWhatsapp(value) {
  const d = String(value || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return value || '';
}
const whatsappDigits = (value) => {
  const d = String(value || '').replace(/\D/g, '');
  return d.length === 10 || d.length === 11 ? '55' + d : d;
};

// Validação igual à do servidor, para a prévia do painel não mostrar botão
// quebrado: retorna o valor normalizado, null se vazio, undefined se inválido.
function normalizeInstagramClient(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const fromUrl = raw.match(/instagram\.com\/([^/?#\s]+)/i);
  const user = (fromUrl ? fromUrl[1] : raw).replace(/^@/, '').replace(/\/+$/, '');
  if (!/^[A-Za-z0-9._]{1,30}$/.test(user)) return undefined;
  return user;
}
function normalizeWhatsappClient(value) {
  const digits = String(value ?? '').replace(/\D/g, '').replace(/^0+/, '');
  if (!digits) return null;
  if (digits.length === 10 || digits.length === 11) return '55' + digits;
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) return digits;
  return undefined;
}

// "dinheiro, cartão e Pix" / "só Pix" a partir da lista de formas aceitas
function paymentLabel(methods) {
  const labels = { dinheiro: 'dinheiro', cartao: 'cartão', pix: 'Pix' };
  const list = (methods && methods.length ? methods : ['dinheiro', 'cartao', 'pix'])
    .map((m) => labels[m] || m);
  if (list.length === 1) return `só ${list[0]}`;
  return `${list.slice(0, -1).join(', ')} e ${list[list.length - 1]}`;
}
