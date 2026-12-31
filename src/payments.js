// Pagamento da assinatura do AgendaNaHora (a mensalidade que a barbearia
// paga para o dono do SaaS).
//
// Provedor escolhido: Asaas. Ele tokeniza o cartão de crédito (a gente NUNCA
// guarda número de cartão no banco — só o token, a bandeira e os 4 últimos
// dígitos), cobra o token quando o teste acaba / a mensalidade vence e gera
// cobrança Pix com QR Code + copia e cola para quem preferir Pix depois da
// primeira mensalidade paga. NÃO é Pix Automático/débito direto: cada
// cobrança Pix é gerada e a pessoa paga escaneando o QR Code ou colando o
// código no app do banco.
//
// Sem as chaves configuradas, tudo roda em MODO SIMULADO: as telas funcionam
// de verdade, mas nenhuma cobrança real acontece. Cartão de teste terminando
// em 0002 é recusado na cobrança (ex.: 4000 0000 0000 0002); qualquer outro
// cartão válido no Luhn é aprovado. O QR Code/copia e cola simulados são
// marcados como simulação. Para ligar o pagamento de verdade, ver o README,
// seção "Pagamento da assinatura (cartão + cobrança Pix)".
//
// Variáveis de ambiente:
//   PAYMENT_PROVIDER=asaas            (único provedor por enquanto)
//   PAYMENT_API_KEY=...               (chave de API do Asaas)
//   PAYMENT_WEBHOOK_SECRET=...        (token que o Asaas manda no webhook)
//   PAYMENT_ENV=sandbox|production    (padrão: production)

const PROVIDER = String(process.env.PAYMENT_PROVIDER || '').trim().toLowerCase();
const API_KEY = String(process.env.PAYMENT_API_KEY || '').trim();
const WEBHOOK_SECRET = String(process.env.PAYMENT_WEBHOOK_SECRET || '').trim();
const ENV = String(process.env.PAYMENT_ENV || 'production').trim().toLowerCase();

// Pagamento real só com provedor conhecido + chave. Sem isso: simulado.
const simulated = !(PROVIDER === 'asaas' && API_KEY);

function paymentConfig() {
  return {
    provider: simulated ? 'simulado' : PROVIDER,
    simulated,
    // No Asaas, tokenizar o cartão pede CPF e CEP do titular; no simulado
    // esses campos são opcionais para facilitar o teste.
    requires_holder_info: !simulated,
  };
}

// ---------- validação do cartão (antes de mandar para o provedor) ----------
function luhnOk(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (double) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    double = !double;
  }
  return digits.length >= 13 && sum % 10 === 0;
}
function cardBrand(digits) {
  if (/^4/.test(digits)) return 'Visa';
  if (/^(5[1-5]|2[2-7])/.test(digits)) return 'Mastercard';
  if (/^3[47]/.test(digits)) return 'American Express';
  if (/^(4011|4312|4389|4514|4576|5041|5066|5067|5090|6277|6362|6363|6504|6505|6516|6550)/.test(digits)) return 'Elo';
  if (/^(606282|3841)/.test(digits)) return 'Hipercard';
  return 'Cartão';
}
function cpfOk(value) {
  const d = String(value || '').replace(/\D/g, '');
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  for (const len of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(d[i]) * (len + 1 - i);
    const check = (sum * 10) % 11 % 10;
    if (check !== Number(d[len])) return false;
  }
  return true;
}
// Recebe o que veio do formulário; retorna { card } normalizado ou { error }.
// O número completo só existe aqui, em memória, para validar/tokenizar —
// nunca é salvo no banco nem em log.
function validateCard(input, todayIso) {
  const raw = input || {};
  const number = String(raw.number || '').replace(/\D/g, '');
  const holderName = String(raw.holder_name || raw.holderName || '').trim();
  const expiry = String(raw.expiry || '').trim();
  const cvv = String(raw.cvv || '').replace(/\D/g, '');
  if (!number)
    return { error: 'Cadastre um cartão de crédito para começar o teste grátis. Sem cartão, sem teste — e nada é cobrado agora.' };
  if (!luhnOk(number))
    return { error: 'Número do cartão inválido. Confira e tente de novo.' };
  if (holderName.length < 3)
    return { error: 'Informe o nome impresso no cartão.' };
  const expiryMatch = expiry.match(/^(\d{2})\s*\/\s*(\d{2}|\d{4})$/);
  if (!expiryMatch)
    return { error: 'Validade do cartão inválida. Use o formato MM/AA.' };
  const expMonth = Number(expiryMatch[1]);
  const expYear = expiryMatch[2].length === 2 ? 2000 + Number(expiryMatch[2]) : Number(expiryMatch[2]);
  const [todayYear, todayMonth] = String(todayIso).split('-').map(Number);
  if (expMonth < 1 || expMonth > 12 || expYear < todayYear
      || (expYear === todayYear && expMonth < todayMonth))
    return { error: 'Este cartão está vencido. Cadastre um cartão válido.' };
  if (!/^\d{3,4}$/.test(cvv))
    return { error: 'CVV inválido: são os 3 dígitos atrás do cartão.' };
  const cpf = String(raw.cpf || '').replace(/\D/g, '');
  const postalCode = String(raw.postal_code || raw.postalCode || '').replace(/\D/g, '');
  if (cpf && !cpfOk(cpf))
    return { error: 'CPF do titular inválido.' };
  if (postalCode && postalCode.length !== 8)
    return { error: 'CEP inválido: informe os 8 dígitos.' };
  if (!simulated && (!cpf || !postalCode))
    return { error: 'Informe o CPF e o CEP do titular do cartão para cadastrar.' };
  return {
    card: {
      number, holderName, expMonth, expYear, cvv, cpf, postalCode,
      addressNumber: String(raw.address_number || raw.addressNumber || '').trim() || 'S/N',
      brand: cardBrand(number),
      last4: number.slice(-4),
    },
  };
}

// ---------- Asaas (API real) ----------
const ASAAS_BASE = ENV === 'sandbox'
  ? 'https://api-sandbox.asaas.com/v3'
  : 'https://api.asaas.com/v3';
async function asaas(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(ASAAS_BASE + pathname, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'AgendaNaHora',
      access_token: API_KEY,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data.errors && data.errors[0] && data.errors[0].description;
    const err = new Error(detail || `Asaas respondeu HTTP ${res.status}.`);
    err.statusCode = 502;
    throw err;
  }
  return data;
}
async function asaasEnsureCustomer(shop) {
  if (shop.provider_customer_id) return shop.provider_customer_id;
  const customer = await asaas('/customers', {
    method: 'POST',
    body: {
      name: shop.name,
      email: shop.email,
      mobilePhone: String(shop.owner_phone || shop.whatsapp || '').replace(/^55/, ''),
      externalReference: shop.slug,
    },
  });
  return customer.id;
}

// ---------- operações usadas pelo servidor ----------
// Cadastra o cartão e devolve só o que pode ser guardado: token do provedor,
// bandeira e final mascarado. Nunca o número.
async function registerCard(shop, card) {
  if (simulated) {
    return {
      provider_customer_id: shop.provider_customer_id || `sim_cus_${shop.id || shop.slug}`,
      card_token: `sim_tok_${card.last4}`,
      card_brand: card.brand,
      card_last4: card.last4,
      card_holder_name: card.holderName,
    };
  }
  const customerId = await asaasEnsureCustomer(shop);
  const tokenized = await asaas('/creditCard/tokenizeCreditCard', {
    method: 'POST',
    body: {
      customer: customerId,
      creditCard: {
        holderName: card.holderName,
        number: card.number,
        expiryMonth: String(card.expMonth).padStart(2, '0'),
        expiryYear: String(card.expYear),
        ccv: card.cvv,
      },
      creditCardHolderInfo: {
        name: card.holderName,
        email: shop.email,
        cpfCnpj: card.cpf,
        postalCode: card.postalCode,
        addressNumber: card.addressNumber,
        phone: String(shop.owner_phone || shop.whatsapp || '').replace(/^55/, ''),
      },
      remoteIp: shop._remote_ip || undefined,
    },
  });
  return {
    provider_customer_id: customerId,
    card_token: tokenized.creditCardToken,
    card_brand: tokenized.creditCardBrand || card.brand,
    card_last4: tokenized.creditCardNumber || card.last4,
    card_holder_name: card.holderName,
  };
}

// Cobra o cartão cadastrado. Retorna { status: 'pago'|'recusado'|'pendente',
// provider_charge_id, detail }. No simulado, cartão terminando em 0002 recusa.
async function chargeCard(shop, { amountCents, dueDate, description }) {
  if (simulated) {
    const declined = String(shop.card_last4 || '').endsWith('0002');
    return {
      status: declined ? 'recusado' : 'pago',
      provider_charge_id: `sim_pay_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      detail: declined
        ? 'Cartão recusado (simulação: cartão terminado em 0002 sempre recusa).'
        : 'Cobrança aprovada (simulação).',
    };
  }
  const customerId = await asaasEnsureCustomer(shop);
  try {
    const payment = await asaas('/payments', {
      method: 'POST',
      body: {
        customer: customerId,
        billingType: 'CREDIT_CARD',
        value: amountCents / 100,
        dueDate,
        description,
        creditCardToken: shop.card_token,
        remoteIp: shop._remote_ip || undefined,
      },
    });
    const status = ['CONFIRMED', 'RECEIVED'].includes(payment.status) ? 'pago'
      : payment.status === 'PENDING' ? 'pendente' : 'recusado';
    return { status, provider_charge_id: payment.id, detail: `Asaas: ${payment.status}` };
  } catch (err) {
    // Recusa do cartão vem como erro da API: a assinatura pausa e a pessoa
    // troca o cartão no painel. Erro de rede/configuração também cai aqui —
    // fica registrado na cobrança para o administrador investigar.
    return { status: 'recusado', provider_charge_id: null, detail: err.message };
  }
}

// Gera a cobrança Pix da mensalidade (QR Code + copia e cola). A pessoa paga
// no app do banco; a confirmação chega pelo webhook (ou, no simulado, pelo
// endpoint de simulação). Retorna { provider_charge_id, pix_payload,
// pix_qr_image } — pix_qr_image é data URL PNG ou null.
async function createPixCharge(shop, { amountCents, dueDate, description }) {
  if (simulated) {
    const code = `simulacao-agendanahora-${shop.slug}-${dueDate}-${amountCents}`;
    return {
      provider_charge_id: `sim_pix_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      pix_payload: `00020126SIMULACAO-${code}520400005303986540${(amountCents / 100).toFixed(2)}5802BR5913AgendaNaHora6009SAO PAULO62070503***6304SIMU`,
      pix_qr_image: null, // o front desenha o QR do copia e cola / mostra o código
      simulated: true,
    };
  }
  const customerId = await asaasEnsureCustomer(shop);
  const payment = await asaas('/payments', {
    method: 'POST',
    body: {
      customer: customerId,
      billingType: 'PIX',
      value: amountCents / 100,
      dueDate,
      description,
    },
  });
  const qr = await asaas(`/payments/${payment.id}/pixQrCode`);
  return {
    provider_charge_id: payment.id,
    pix_payload: qr.payload,
    pix_qr_image: qr.encodedImage ? `data:image/png;base64,${qr.encodedImage}` : null,
    simulated: false,
  };
}

// Confere o webhook do provedor. No Asaas, o token configurado no painel
// deles vem no cabeçalho "asaas-access-token". Sem segredo configurado no
// modo real, recusamos: ninguém ativa assinatura fingindo ser o provedor.
function verifyWebhook(req) {
  if (simulated) return true;
  if (!WEBHOOK_SECRET) return false;
  return req.headers['asaas-access-token'] === WEBHOOK_SECRET;
}
// Traduz o evento do provedor para { provider_charge_id, status } ou null.
function parseWebhookEvent(body) {
  if (!body || typeof body !== 'object') return null;
  if (simulated) {
    // endpoint de simulação: { provider_charge_id, status: 'pago'|'recusado'|'vencido' }
    if (body.provider_charge_id && ['pago', 'recusado', 'vencido'].includes(body.status))
      return { provider_charge_id: body.provider_charge_id, status: body.status };
    return null;
  }
  const payment = body.payment || {};
  if (!payment.id) return null;
  if (['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'].includes(body.event))
    return { provider_charge_id: payment.id, status: 'pago' };
  if (body.event === 'PAYMENT_OVERDUE')
    return { provider_charge_id: payment.id, status: 'vencido' };
  if (['PAYMENT_REFUNDED', 'PAYMENT_DELETED', 'PAYMENT_REPROVED_BY_RISK_ANALYSIS'].includes(body.event))
    return { provider_charge_id: payment.id, status: 'recusado' };
  return null;
}

module.exports = {
  paymentConfig, validateCard, registerCard, chargeCard, createPixCharge,
  verifyWebhook, parseWebhookEvent,
};
