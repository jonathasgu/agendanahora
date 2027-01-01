// Pagamento da assinatura do AgendaNaHora (a mensalidade que a barbearia
// paga para o dono do SaaS).
//
// Provedor principal: Mercado Pago (escolhido pelo dono em 2027-01-01).
// Desenho: cartão salvo no Mercado Pago (Card on File) + o motor de
// cobrança do próprio AgendaNaHora (server.js), que reproduz exatamente o
// fluxo combinado:
//   1. teste grátis de 14 dias SÓ com cartão cadastrado, R$ 0 no cadastro;
//   2. fim do teste sem cancelar -> primeira cobrança automática no cartão
//      (recorrente MIT, credential on file); recusada -> página pausada e
//      trocar o cartão tenta de novo;
//   3. depois da primeira paga, pode trocar para cobrança Pix gerada
//      (QR Code + copia e cola na aba Assinatura; NÃO é Pix Automático);
//   4. cancelar a qualquer momento, sem nova cobrança.
// Não usamos a assinatura pronta do Mercado Pago (/preapproval) porque ela
// cobraria sozinha em paralelo ao nosso motor (risco de cobrança dupla) e
// complicaria trocar de plano, trocar para Pix e o teste-uma-vez.
//
// O número do cartão NUNCA passa pelo nosso servidor no Mercado Pago: o
// formulário usa os campos seguros do MercadoPago.js (iframes do próprio
// MP) e manda só um token de uso único. Guardamos apenas: id do cliente e
// do cartão salvo no provedor, bandeira, 4 últimos dígitos, nome do
// titular, CPF do titular (exigido pelo MP para gerar a cobrança Pix) e os
// identificadores da cadeia de cobranças recorrentes (reference/network).
//
// O Asaas continua disponível como alternativa selecionável
// (PAYMENT_PROVIDER=asaas), com o mesmo fluxo.
//
// Sem credenciais completas, tudo roda em MODO SIMULADO: as telas
// funcionam de verdade, mas nenhuma cobrança real acontece. Cartão de
// teste terminando em 0002 é recusado na cobrança (ex.: 4000 0000 0000
// 0002); qualquer outro cartão válido no Luhn é aprovado. O QR Code/copia
// e cola simulados são marcados como simulação. Para ligar o pagamento de
// verdade, ver o README, seção "Ligar o Mercado Pago de verdade".
//
// Variáveis de ambiente:
//   PAYMENT_PROVIDER=mercadopago     (ou asaas)
//   PAYMENT_ACCESS_TOKEN=...         (Access Token do Mercado Pago; também
//                                     aceita PAYMENT_API_KEY)
//   PAYMENT_PUBLIC_KEY=...           (Public Key do Mercado Pago, usada no
//                                     navegador para tokenizar o cartão)
//   PAYMENT_WEBHOOK_SECRET=...       (segredo do webhook: no MP é a
//                                     "assinatura secreta" de Suas
//                                     integrações > Webhooks)
//   PAYMENT_ENV=test|production      (só rótulo no MP — quem manda é a
//                                     credencial de teste/produção usada;
//                                     no Asaas, sandbox|production)
//   APP_BASE_URL=https://...         (opcional: monta a notification_url
//                                     das cobranças Pix)

const crypto = require('node:crypto');

const PROVIDER_RAW = String(process.env.PAYMENT_PROVIDER || '').trim().toLowerCase();
const PROVIDER = ['mercadopago', 'mercado_pago', 'mercado-pago', 'mp'].includes(PROVIDER_RAW)
  ? 'mercadopago'
  : PROVIDER_RAW === 'asaas' ? 'asaas' : PROVIDER_RAW;
const ACCESS_TOKEN = String(process.env.PAYMENT_ACCESS_TOKEN || process.env.PAYMENT_API_KEY || '').trim();
const PUBLIC_KEY = String(process.env.PAYMENT_PUBLIC_KEY || '').trim();
const WEBHOOK_SECRET = String(process.env.PAYMENT_WEBHOOK_SECRET || '').trim();
const ENV_RAW = String(process.env.PAYMENT_ENV || 'production').trim().toLowerCase();
const ENV = ['test', 'teste', 'sandbox'].includes(ENV_RAW) ? 'test' : 'production';
const APP_BASE_URL = String(process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');

// Pagamento real só com provedor conhecido + credenciais completas.
// Sem isso: simulado (e o motivo fica em config_error, sem expor segredo).
const missing = [];
if (PROVIDER === 'mercadopago') {
  if (!ACCESS_TOKEN) missing.push('PAYMENT_ACCESS_TOKEN');
  if (!PUBLIC_KEY) missing.push('PAYMENT_PUBLIC_KEY');
} else if (PROVIDER === 'asaas') {
  if (!ACCESS_TOKEN) missing.push('PAYMENT_API_KEY');
}
const simulated = !(PROVIDER && ['mercadopago', 'asaas'].includes(PROVIDER) && missing.length === 0);
const configError = simulated && PROVIDER
  ? (!['mercadopago', 'asaas'].includes(PROVIDER)
      ? `PAYMENT_PROVIDER="${PROVIDER_RAW}" desconhecido (use mercadopago ou asaas). Rodando em modo simulado.`
      : `Faltam variáveis para ligar o pagamento real: ${missing.join(', ')}. Rodando em modo simulado.`)
  : null;
if (configError) console.warn('[pagamento]', configError);

function paymentConfig() {
  const real = !simulated;
  return {
    provider: simulated ? 'simulado' : PROVIDER,
    provider_label: simulated ? 'Simulado' : PROVIDER === 'mercadopago' ? 'Mercado Pago' : 'Asaas',
    simulated,
    payment_env: ENV,
    config_error: configError,
    // Public Key pode ir para o navegador (é a chave pública do MP, usada
    // pelos campos seguros de cartão). Access Token NUNCA sai do servidor.
    public_key: real && PROVIDER === 'mercadopago' ? PUBLIC_KEY : null,
    // Mercado Pago: CPF do titular (tokenização + cobrança Pix), sem CEP.
    // Asaas: CPF e CEP. Simulado: opcionais, para facilitar o teste.
    requires_holder_cpf: real,
    requires_holder_postal_code: real && PROVIDER === 'asaas',
    requires_holder_info: real,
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
// No Mercado Pago real, o formulário manda um TOKEN (o número fica nos
// campos seguros do MP e nunca chega aqui). No simulado/Asaas, o número só
// existe em memória para validar/tokenizar — nunca é salvo nem vai a log.
function validateCard(input, todayIso) {
  const raw = input || {};
  const holderName = String(raw.holder_name || raw.holderName || '').trim();
  const cpf = String(raw.cpf || '').replace(/\D/g, '');

  if (!simulated && PROVIDER === 'mercadopago') {
    const token = String(raw.token || raw.card_token || '').trim();
    if (!token)
      return { error: 'Cadastre um cartão de crédito para começar o teste grátis. Sem cartão, sem teste — e nada é cobrado agora.' };
    if (holderName.length < 3)
      return { error: 'Informe o nome impresso no cartão.' };
    if (!cpf || !cpfOk(cpf))
      return { error: 'Informe um CPF válido do titular do cartão.' };
    const last4 = String(raw.last4 || '').replace(/\D/g, '').slice(-4);
    return {
      card: {
        token, holderName, cpf,
        last4: last4.length === 4 ? last4 : null,
        brand: String(raw.brand || '').trim().slice(0, 30) || null,
      },
    };
  }

  const number = String(raw.number || '').replace(/\D/g, '');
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
  const postalCode = String(raw.postal_code || raw.postalCode || '').replace(/\D/g, '');
  if (cpf && !cpfOk(cpf))
    return { error: 'CPF do titular inválido.' };
  if (postalCode && postalCode.length !== 8)
    return { error: 'CEP inválido: informe os 8 dígitos.' };
  if (!simulated && PROVIDER === 'asaas' && (!cpf || !postalCode))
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

// ---------- Mercado Pago (API real) ----------
const MP_BASE = 'https://api.mercadopago.com';
async function mercadopago(pathname, { method = 'GET', body, idempotencyKey, headers = {} } = {}) {
  const res = await fetch(MP_BASE + pathname, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${ACCESS_TOKEN}`,
      ...(idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const cause = Array.isArray(data.cause) ? data.cause[0] : null;
    const detail = (cause && cause.description) || data.message || data.error
      || `Mercado Pago respondeu HTTP ${res.status}.`;
    const err = new Error(detail);
    err.statusCode = 502;
    err.providerStatus = res.status;
    err.providerData = data;
    throw err;
  }
  return data;
}
function findCustomerIdInError(err) {
  const data = err && err.providerData;
  if (!data) return null;
  if (data.customer_id) return String(data.customer_id);
  const causes = Array.isArray(data.cause) ? data.cause : [];
  for (const c of causes) {
    if (c && c.customer_id) return String(c.customer_id);
    if (c && c.data && c.data.customer_id) return String(c.data.customer_id);
  }
  return null;
}
async function mpEnsureCustomer(shop, card) {
  // Só reaproveita o cliente guardado se ele é do Mercado Pago mesmo.
  if (shop.provider_customer_id && shop.payment_provider === 'mercadopago')
    return shop.provider_customer_id;
  const phoneDigits = String(shop.owner_phone || shop.whatsapp || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  const body = {
    email: shop.email,
    first_name: shop.name,
    description: `AgendaNaHora ${shop.slug || ''}`.trim(),
  };
  if (phoneDigits.length >= 10)
    body.phone = { area_code: phoneDigits.slice(0, 2), number: phoneDigits.slice(2) };
  if (card && card.cpf)
    body.identification = { type: 'CPF', number: card.cpf };
  try {
    const customer = await mercadopago('/v1/customers', { method: 'POST', body });
    return String(customer.id);
  } catch (err) {
    // Cliente com esse e-mail já existe: a API responde 400 (código 101)
    // com o customer_id existente — reaproveita em vez de falhar.
    const existing = findCustomerIdInError(err);
    if (existing) return existing;
    if (err.providerStatus === 400 || err.providerStatus === 423) {
      try {
        const found = await mercadopago(
          `/v1/customers/search?email=${encodeURIComponent(shop.email)}`);
        const first = found && Array.isArray(found.results) && found.results[0];
        if (first && first.id) return String(first.id);
      } catch { /* cai no erro original abaixo */ }
    }
    throw err;
  }
}
const MP_BRANDS = {
  visa: 'Visa', master: 'Mastercard', amex: 'American Express', elo: 'Elo',
  hipercard: 'Hipercard', diners: 'Diners', discover: 'Discover',
  cabal: 'Cabal', naranja: 'Naranja',
};
const mpBrandLabel = (paymentMethod, fallback) => {
  if (paymentMethod && paymentMethod.name) return paymentMethod.name;
  if (paymentMethod && paymentMethod.id)
    return MP_BRANDS[paymentMethod.id] || paymentMethod.id;
  return fallback || 'Cartão';
};
const mpStatus = (status) => status === 'approved' ? 'pago'
  : ['pending', 'in_process', 'in_mediation', 'authorized'].includes(status) ? 'pendente'
  : 'recusado'; // rejected, cancelled, refunded, charged_back...
function mpReferenceFields(payment) {
  const ref = payment && payment.expanded && payment.expanded.gateway
    && payment.expanded.gateway.reference;
  return {
    provider_reference_id: payment && payment.status === 'approved' && payment.id
      ? String(payment.id) : null,
    provider_network_transaction_id: ref && ref.network_transaction_id
      ? String(ref.network_transaction_id) : null,
    provider_network_link_id: ref && ref.network_transaction_link_id
      ? String(ref.network_transaction_link_id) : null,
  };
}

// ---------- Asaas (alternativa selecionável) ----------
const ASAAS_BASE = ENV === 'test'
  ? 'https://api-sandbox.asaas.com/v3'
  : 'https://api.asaas.com/v3';
async function asaas(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(ASAAS_BASE + pathname, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'AgendaNaHora',
      access_token: ACCESS_TOKEN,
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
  if (shop.provider_customer_id && shop.payment_provider === 'asaas')
    return shop.provider_customer_id;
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

// Cartão guardado de outro provedor (ex.: cadastrou no simulado e depois o
// pagamento real foi ligado): não dá para cobrar — a pessoa troca o cartão
// na aba Assinatura e aí sim fica no provedor atual.
function providerMismatch(shop) {
  return !simulated && shop.payment_provider && shop.payment_provider !== PROVIDER;
}

// ---------- operações usadas pelo servidor ----------
// Cadastra o cartão e devolve só o que pode ser guardado. Nunca o número.
// Trocar de cartão zera os identificadores da cadeia recorrente (cartão
// novo = cadeia nova).
async function registerCard(shop, card) {
  if (simulated) {
    return {
      payment_provider: 'simulado',
      provider_customer_id: shop.provider_customer_id || `sim_cus_${shop.id || shop.slug}`,
      card_token: `sim_tok_${card.last4}`,
      provider_card_id: null,
      card_payment_method_id: null,
      card_brand: card.brand,
      card_last4: card.last4,
      card_holder_name: card.holderName,
      payer_cpf: null,
      provider_reference_id: null,
      provider_network_transaction_id: null,
      provider_network_link_id: null,
    };
  }
  if (PROVIDER === 'mercadopago') {
    const customerId = await mpEnsureCustomer(shop, card);
    const saved = await mercadopago(
      `/v1/customers/${encodeURIComponent(customerId)}/cards`,
      { method: 'POST', body: { token: card.token } });
    return {
      payment_provider: 'mercadopago',
      provider_customer_id: customerId,
      card_token: String(saved.id),
      provider_card_id: String(saved.id),
      card_payment_method_id: saved.payment_method && saved.payment_method.id
        ? saved.payment_method.id : null,
      card_brand: mpBrandLabel(saved.payment_method, card.brand),
      card_last4: saved.last_four_digits || card.last4,
      card_holder_name: (saved.cardholder && saved.cardholder.name) || card.holderName,
      payer_cpf: card.cpf || null,
      provider_reference_id: null,
      provider_network_transaction_id: null,
      provider_network_link_id: null,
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
    payment_provider: 'asaas',
    provider_customer_id: customerId,
    card_token: tokenized.creditCardToken,
    provider_card_id: null,
    card_payment_method_id: null,
    card_brand: tokenized.creditCardBrand || card.brand,
    card_last4: tokenized.creditCardNumber || card.last4,
    card_holder_name: card.holderName,
    payer_cpf: card.cpf || null,
    provider_reference_id: null,
    provider_network_transaction_id: null,
    provider_network_link_id: null,
  };
}

// Cobra o cartão cadastrado. Retorna { status: 'pago'|'recusado'|'pendente',
// provider_charge_id, detail, ...identificadores da cadeia }.
// No simulado, cartão terminando em 0002 recusa.
async function chargeCard(shop, { amountCents, dueDate, description, chargeId, plan, sequence }) {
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
  if (providerMismatch(shop)) {
    return {
      status: 'recusado', provider_charge_id: null,
      detail: 'Cartão cadastrado em outro provedor de pagamento. Troque o cartão na aba Assinatura para cobrar.',
    };
  }
  if (PROVIDER === 'mercadopago') {
    const customerId = shop.provider_customer_id;
    const cardId = shop.provider_card_id || shop.card_token;
    if (!customerId || !cardId) {
      return {
        status: 'recusado', provider_charge_id: null,
        detail: 'Sem cartão salvo no Mercado Pago. Cadastre o cartão na aba Assinatura.',
      };
    }
    try {
      // Token novo a partir do cartão salvo (sem CVV: cobrança recorrente
      // iniciada pelo lojista, MIT).
      const tokenResp = await mercadopago('/v1/card_tokens', {
        method: 'POST', body: { card_id: cardId },
      });
      let paymentMethodId = shop.card_payment_method_id || tokenResp.payment_method_id || null;
      if (!paymentMethodId) {
        const saved = await mercadopago(
          `/v1/customers/${encodeURIComponent(customerId)}/cards/${encodeURIComponent(cardId)}`);
        paymentMethodId = saved.payment_method && saved.payment_method.id;
      }
      const transactionData = {
        first_transaction: false,
        storage: 'stored',
        transaction_initiator: 'merchant',
        subscription_id: `agendanahora-${shop.id || shop.slug}`,
        subscription_sequence: { number: sequence || 1, total: null },
        invoice_period: { period: 1, type: plan === 'anual' ? 'yearly' : 'monthly' },
        billing_date: dueDate,
      };
      // Identificadores da cadeia (primeira cobrança aprovada): enviar
      // sempre que tiver, melhora a aprovação das próximas.
      if (shop.provider_reference_id)
        transactionData.reference = { id: String(shop.provider_reference_id) };
      if (shop.provider_network_transaction_id || shop.provider_network_link_id) {
        transactionData.network_data = {};
        if (shop.provider_network_transaction_id)
          transactionData.network_data.transaction_id = shop.provider_network_transaction_id;
        if (shop.provider_network_link_id)
          transactionData.network_data.transaction_link_id = shop.provider_network_link_id;
      }
      const payment = await mercadopago('/v1/payments', {
        method: 'POST',
        // Uma chave por cobrança nossa: repetir a requisição não cobra 2x.
        idempotencyKey: `agendanahora-charge-${chargeId || `${shop.slug}-${dueDate}-${amountCents}`}`,
        headers: { 'X-Expand-Response-Nodes': 'gateway.reference' },
        body: {
          transaction_amount: amountCents / 100,
          token: tokenResp.id,
          description,
          installments: 1,
          payment_method_id: paymentMethodId,
          external_reference: `agendanahora-${shop.slug}-charge-${chargeId || dueDate}`,
          statement_descriptor: 'AGENDANAHORA',
          payer: { id: customerId, type: 'customer', email: shop.email },
          point_of_interaction: {
            type: 'CREDENTIAL_ON_FILE',
            sub_type: 'recurring',
            transaction_data: transactionData,
          },
          ...(APP_BASE_URL
            ? { notification_url: `${APP_BASE_URL}/api/webhooks/pagamento` } : {}),
        },
      });
      return {
        status: mpStatus(payment.status),
        provider_charge_id: String(payment.id),
        detail: `Mercado Pago: ${payment.status}${payment.status_detail ? ` (${payment.status_detail})` : ''}`,
        ...mpReferenceFields(payment),
      };
    } catch (err) {
      // Recusa/erro da API: a assinatura pausa e a pessoa troca o cartão no
      // painel. Fica registrado na cobrança para investigar.
      return { status: 'recusado', provider_charge_id: null, detail: err.message };
    }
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
    return { status: 'recusado', provider_charge_id: null, detail: err.message };
  }
}

// Gera a cobrança Pix da mensalidade (QR Code + copia e cola). A pessoa paga
// no app do banco; a confirmação chega pelo webhook (ou, no simulado, pelo
// endpoint de simulação). Retorna { provider_charge_id, pix_payload,
// pix_qr_image } — pix_qr_image é data URL PNG ou null.
// NÃO é Pix Automático: cada cobrança é gerada e paga na mão.
async function createPixCharge(shop, { amountCents, dueDate, description, chargeId }) {
  if (simulated) {
    const code = `simulacao-agendanahora-${shop.slug}-${dueDate}-${amountCents}`;
    return {
      provider_charge_id: `sim_pix_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      pix_payload: `00020126SIMULACAO-${code}520400005303986540${(amountCents / 100).toFixed(2)}5802BR5913AgendaNaHora6009SAO PAULO62070503***6304SIMU`,
      pix_qr_image: null, // o front mostra o código copia e cola
      simulated: true,
    };
  }
  if (PROVIDER === 'mercadopago') {
    const nameParts = String(shop.card_holder_name || shop.name || '').trim().split(/\s+/);
    const payer = { email: shop.email };
    if (nameParts[0]) payer.first_name = nameParts[0];
    if (nameParts.length > 1) payer.last_name = nameParts.slice(1).join(' ');
    // A documentação do Pix pede e-mail + tipo/número do documento.
    if (shop.payer_cpf) payer.identification = { type: 'CPF', number: shop.payer_cpf };
    const payment = await mercadopago('/v1/payments', {
      method: 'POST',
      idempotencyKey: `agendanahora-pix-${chargeId || `${shop.slug}-${dueDate}-${amountCents}`}`,
      body: {
        transaction_amount: amountCents / 100,
        description,
        payment_method_id: 'pix',
        external_reference: `agendanahora-${shop.slug}-charge-${chargeId || dueDate}`,
        // Vence no fim do dia do vencimento (horário de Brasília).
        date_of_expiration: `${dueDate}T23:59:59.000-03:00`,
        payer,
        ...(APP_BASE_URL
          ? { notification_url: `${APP_BASE_URL}/api/webhooks/pagamento` } : {}),
      },
    });
    const txData = payment.point_of_interaction
      && payment.point_of_interaction.transaction_data;
    if (!txData || !txData.qr_code)
      throw new Error('Mercado Pago não retornou o QR Code do Pix. Tente gerar de novo.');
    return {
      provider_charge_id: String(payment.id),
      pix_payload: txData.qr_code,
      pix_qr_image: txData.qr_code_base64
        ? `data:image/png;base64,${txData.qr_code_base64}` : null,
      simulated: false,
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

// ---------- webhook ----------
// Mercado Pago: cabeçalho x-signature "ts=...,v1=..." — HMAC-SHA256 do
// manifesto "id:<data.id>;request-id:<x-request-id>;ts:<ts>;" com a
// assinatura secreta da aplicação (Suas integrações > Webhooks). O
// data.id vem na query da URL de notificação (em minúsculas se
// alfanumérico). Par sem valor sai do manifesto.
// Asaas: token configurado no painel deles, no cabeçalho
// "asaas-access-token".
// Sem segredo configurado no modo real, recusamos: ninguém ativa
// assinatura fingindo ser o provedor.
function verifyWebhook(req, query) {
  if (simulated) return true;
  if (!WEBHOOK_SECRET) return false;
  if (PROVIDER === 'asaas')
    return req.headers['asaas-access-token'] === WEBHOOK_SECRET;
  const signature = String(req.headers['x-signature'] || '');
  const parts = {};
  for (const pair of signature.split(',')) {
    const idx = pair.indexOf('=');
    if (idx > 0) parts[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  if (!parts.ts || !parts.v1) return false;
  const dataId = query && query.get ? query.get('data.id') : null;
  const requestId = req.headers['x-request-id'];
  let manifest = '';
  if (dataId) manifest += `id:${String(dataId).toLowerCase()};`;
  if (requestId) manifest += `request-id:${requestId};`;
  manifest += `ts:${parts.ts};`;
  const expected = crypto.createHmac('sha256', WEBHOOK_SECRET)
    .update(manifest).digest('hex');
  const a = Buffer.from(parts.v1, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// Traduz o evento do provedor para { provider_charge_id, status } ou null.
// No Mercado Pago o corpo só traz o id do pagamento: o status de verdade é
// buscado na API (nunca confiamos só no aviso) — por isso é assíncrono.
async function resolveWebhookEvent(body, query) {
  if (!body || typeof body !== 'object') return null;
  if (simulated) {
    // endpoint de simulação: { provider_charge_id, status: 'pago'|'recusado'|'vencido' }
    if (body.provider_charge_id && ['pago', 'recusado', 'vencido'].includes(body.status))
      return { provider_charge_id: body.provider_charge_id, status: body.status };
    return null;
  }
  if (PROVIDER === 'mercadopago') {
    const type = body.type || (query && query.get ? query.get('type') : null);
    if (type && type !== 'payment') return null; // só pagamentos interessam
    const paymentId = (body.data && body.data.id)
      || (query && query.get ? query.get('data.id') : null);
    if (!paymentId) return null;
    const payment = await mercadopago(`/v1/payments/${encodeURIComponent(paymentId)}`, {
      headers: { 'X-Expand-Response-Nodes': 'gateway.reference' },
    });
    const status = mpStatus(payment.status);
    // Pendente não muda nada aqui (a cobrança já está pendente); vencido de
    // Pix quem marca é o motor, pela data.
    if (status === 'pendente') return null;
    return {
      provider_charge_id: String(payment.id),
      status,
      detail: `Mercado Pago: ${payment.status}${payment.status_detail ? ` (${payment.status_detail})` : ''}`,
      ...mpReferenceFields(payment),
    };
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
// Compatibilidade com o nome antigo (síncrono só faz sentido no simulado).
function parseWebhookEvent(body) {
  if (simulated) {
    if (body && body.provider_charge_id && ['pago', 'recusado', 'vencido'].includes(body.status))
      return { provider_charge_id: body.provider_charge_id, status: body.status };
    return null;
  }
  return null;
}

module.exports = {
  paymentConfig, validateCard, registerCard, chargeCard, createPixCharge,
  verifyWebhook, parseWebhookEvent, resolveWebhookEvent,
};
