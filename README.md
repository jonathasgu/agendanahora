# AgendaNaHora 💈

Micro-SaaS de agendamento para barbearias e salões. Cada cliente (barbearia) tem sua
página pública em **agendanahora.online/&lt;slug&gt;**, onde o cliente final escolhe um ou
mais serviços (preço e duração somados), profissional, dia e horário e confirma com nome,
WhatsApp e uma observação opcional (ex.: "sou do plano mensal"), que o dono vê na agenda
do painel junto do cliente. O dono gerencia tudo num painel, incluindo o intervalo da grade de horários
(10, 15, 20, 30 ou 60 min — grade menor aproveita melhor a agenda quando os serviços
somados terminam fora da grade de 30 min), as formas de pagamento aceitas do cliente
(dinheiro, cartão e/ou Pix — pelo menos uma; aparecem no resumo final do agendamento,
junto do tempo e do valor total) e a apresentação da página pública (aba
**Apresentação**: logo PNG/JPG/WebP de até 1 MB, descrição curta, endereço clicável
com rota no Google Maps (gerada do endereço cadastrado, sem chave de API; o dono
confere pelo link de teste no painel; o link da rota aparece também na tela de
confirmação do agendamento) e botões para o Instagram e o WhatsApp do
estabelecimento, com as logos de verdade desenhadas em SVG inline (Instagram,
WhatsApp e Google Maps, sem depender de internet/CDN); campo vazio não aparece
na página).

**Stack:** Node.js puro (sem dependências, sem build) + SQLite em arquivo local +
HTML/CSS/JS. Barato de hospedar: roda numa VPS pequena ou serviço gratuito.

## Estrutura

```
agendanahora/
├── server.js          # servidor HTTP + todas as rotas/API
├── src/
│   ├── db.js          # SQLite (tabelas: shops, sessions, services, professionals,
│   │                  #  working_hours, blocks, appointments)
│   └── auth.js        # senha com scrypt + sessão por cookie HttpOnly
├── public/
│   ├── index.html     # landing de vendas (planos)
│   ├── criar-conta.html
│   ├── entrar.html
│   ├── agendar.html   # página pública da barbearia (/<slug>)
│   ├── painel.html    # painel do dono
│   ├── admin.html     # painel do administrador do SaaS (/admin)
│   ├── style.css
│   └── app.js
├── test.sh            # teste de ponta a ponta (npm test)
├── .env.example
└── data/              # banco SQLite criado aqui (não versionar)
```

## Rodar localmente

Pré-requisito: **Node.js 22.5 ou mais novo** (usa o `node:sqlite` nativo).

```bash
cd agendanahora
npm start            # sobe em http://localhost:3000
```

Abra http://localhost:3000, crie uma conta de teste e agende pela página pública
(ex.: http://localhost:3000/barbearia-do-ze).

Testes automatizados (cria barbearia, agenda, tenta duplicar horário, confere painel):

```bash
npm test
```

## Variáveis de ambiente

| Variável   | Padrão                    | Para quê |
|------------|---------------------------|----------|
| `PORT`     | `3000`                    | Porta do servidor |
| `NODE_ENV` | —                         | `production` ativa cookie `Secure` (HTTPS) |
| `DB_PATH`  | `./data/agendanahora.db`     | Caminho do arquivo SQLite |
| `ADMIN_PASSWORD` | —                   | Senha do painel do administrador (`/admin`), mínimo 8 caracteres. Sem ela, o painel fica desabilitado |
| `PLAN_PRICE_MONTHLY_CENTS` | `3900`    | Preço mensal sugerido, em centavos (também editável no `/admin`) |
| `PLAN_PRICE_ANNUAL_CENTS` | `35900` | Preço anual sugerido (R$ 359,00), em centavos (também editável no `/admin`) |
| `RENEW_WHATSAPP` | —                   | WhatsApp de contato exibido ao dono da barbearia (também editável no `/admin`) |
| `PAYMENT_PROVIDER` | —                 | `asaas` liga o pagamento real; sem ele, modo simulado |
| `PAYMENT_API_KEY` | —                  | Chave de API do Asaas (nunca no código) |
| `PAYMENT_WEBHOOK_SECRET` | —           | Token do webhook configurado no Asaas |
| `PAYMENT_ENV` | `production`           | `sandbox` para testar no ambiente de testes do Asaas |

Veja `.env.example`. **Nunca** coloque chaves reais no código nem versione o `.env`.

## Subir num servidor (ir ao ar)

Opções baratas para começar (escolha uma, todas no seu nome):

1. **VPS** (ex.: Hostinger, Contabo, Hetzner — a partir de ~R$ 20–30/mês): você controla tudo.
2. **Serviço de app** (ex.: Railway, Render, Fly.io): deploy mais fácil, plano inicial
   gratuito ou barato. Atenção: o banco é um arquivo SQLite, então o serviço precisa de
   **disco persistente** (volume) — sem isso, os dados somem a cada deploy.

Passo a passo numa VPS Ubuntu:

```bash
# 1. Instalar Node 22+ (ex.: via NodeSource) e enviar o projeto
scp -r agendanahora usuario@SEU_SERVIDOR:/opt/agendanahora
ssh usuario@SEU_SERVIDOR
cd /opt/agendanahora

# 2. Rodar como serviço (systemd) para não cair
sudo tee /etc/systemd/system/agendanahora.service <<'EOF'
[Unit]
Description=AgendaNaHora
After=network.target
[Service]
WorkingDirectory=/opt/agendanahora
Environment=PORT=3000
Environment=NODE_ENV=production
Environment=DB_PATH=/var/lib/agendanahora/agendanahora.db
ExecStart=/usr/bin/node server.js
Restart=always
User=www-data
[Install]
WantedBy=multi-user.target
EOF
sudo mkdir -p /var/lib/agendanahora && sudo chown www-data /var/lib/agendanahora
sudo systemctl enable --now agendanahora
```

### Conectar o domínio agendanahora.online

1. Registre o domínio **agendanahora.online** no seu nome (Registro.br para `.br`;
   para `.online`, registradores como Hostinger, Cloudflare Registrar, Namecheap —
   costuma sair barato no primeiro ano; confira a renovação).
2. No painel de DNS do domínio, crie um registro **A** apontando `@` (e `www`)
   para o IP do servidor.
3. Coloque um proxy reverso com HTTPS na frente (o **Caddy** é o mais simples:
   ele emite o certificado Let's Encrypt sozinho):

```
# /etc/caddy/Caddyfile
agendanahora.online, www.agendanahora.online {
    reverse_proxy localhost:3000
}
```

Com isso, `https://agendanahora.online/barbearia-do-ze` já funciona para cada cliente.

**Backup:** o banco inteiro é um arquivo. Agende uma cópia diária, ex.:
`cp /var/lib/agendanahora/agendanahora.db /backup/agendanahora-$(date +%F).db` via cron,
de preferência para fora do servidor.

## Planos, assinatura e painel do administrador

A tabela `shops` guarda `plan_status` (`trial` | `ativo` | `vencido` |
`cancelado`), `trial_ends_at` e `paid_until`. Se a assinatura vence, a página
pública para de aceitar agendamentos novos (o painel continua acessível para
o dono regularizar, na aba **Assinatura**).

### Como a barbearia paga (fluxo da assinatura)

1. **Teste grátis de 14 dias só com cartão de crédito cadastrado.** No
   cadastro a pessoa escolhe o plano (**Mensal R$ 39,00** ou **Anual
   R$ 359,00**, editáveis no `/admin`) e cadastra o cartão. Sem cartão, sem
   teste. **Nada é cobrado no cadastro (R$ 0 hoje)** — o aviso na tela diz
   isso com todas as letras.
2. **Durante o teste**, o painel do dono mostra a faixa "Teste grátis até
   [data] — faltam X dias", com o cartão mascarado (final 1234) e a data da
   primeira cobrança. Na aba **Assinatura** ele troca de plano (mensal/anual,
   vale para a próxima cobrança), troca o cartão e **cancela quando quiser,
   sem pagar nada**.
3. **Fim do teste sem cancelar:** a primeira cobrança cai **automática no
   cartão cadastrado**. Aprovada → assinatura ativa. Recusada → página
   pausada, aviso no painel, e ele troca o cartão na aba Assinatura para
   tentar de novo (a troca já tenta cobrar na hora).
4. **Depois da primeira mensalidade paga**, ele pode trocar as próximas para
   **cobrança Pix**: chegou o dia, o sistema gera a cobrança com **QR Code +
   Pix copia e cola** dentro da aba Assinatura, ele paga no app do banco e a
   assinatura renova sozinha quando o pagamento confirma (webhook). **Não é
   Pix Automático/débito direto** — cada cobrança é gerada e paga na mão.
   Venceu sem pagar → página pausada até regularizar, com botão de gerar
   nova cobrança.
5. **Cancelar** vale a qualquer momento: no teste, nada é cobrado; assinante
   ativo usa até o fim do período já pago e não há nova cobrança.

Quem guarda e cobra o cartão é o **provedor de pagamento (Asaas)**. O
AgendaNaHora **nunca guarda número de cartão** — só o token do provedor, a
bandeira e os 4 últimos dígitos. Cada cobrança fica na tabela `charges` e o
pagamento confirmado também entra no histórico do `/admin` (`payments`).

### Modo simulado (sem chaves) e como ligar o pagamento de verdade

Sem `PAYMENT_PROVIDER`/`PAYMENT_API_KEY`, tudo roda em **modo simulado**: as
telas funcionam de verdade, mas nenhuma cobrança real acontece. Cartão de
teste terminado em **0002** é recusado na cobrança (ex.: `4000 0000 0000
0002`); qualquer outro cartão válido é aprovado. O copia e cola do Pix
simulado é marcado como simulação, e confirmar um Pix de teste é pelo
endpoint de simulação `POST /api/webhooks/pagamento` com
`{"provider_charge_id": "...", "status": "pago"}`.

Para ligar o pagamento real (passo a passo):

1. Crie sua conta no **Asaas** (asaas.com) no seu nome/CPF ou CNPJ e complete
   a verificação da conta — é para ela que as mensalidades vão cair.
2. No painel do Asaas, pegue a **chave de API**: *Configurações → Integrações
   → Chave de API*. Para testar antes sem dinheiro real, use o ambiente
   **sandbox** (sandbox.asaas.com), que tem chave própria.
3. No servidor (Railway: projeto → serviço → *Variables*), defina:
   - `PAYMENT_PROVIDER=asaas`
   - `PAYMENT_API_KEY=` a chave do passo 2
   - `PAYMENT_ENV=sandbox` enquanto testa; depois troque para `production`
     **e** para a chave de produção.
4. Configure o **webhook** no Asaas (*Configurações → Integrações →
   Webhooks*): URL `https://SEU-DOMINIO/api/webhooks/pagamento`, eventos de
   pagamento (confirmado/recebido/vencido), e defina um **token de
   autenticação** — o mesmo valor vai na variável
   `PAYMENT_WEBHOOK_SECRET` do servidor. É o webhook que avisa "Pix pago" e
   renova a assinatura sozinho; sem o segredo, o servidor recusa o aviso.
5. Reinicie o serviço e faça um cadastro de teste: no modo real o formulário
   passa a pedir também **CPF e CEP do titular** (exigência do Asaas para
   cadastrar o cartão). Confira no painel do Asaas se o cliente e a cobrança
   apareceram.

O que muda do simulado para o real: só as variáveis acima. Telas, regras de
teste/cancelamento/Pix e o `/admin` são os mesmos.

### Painel do administrador (`/admin`)

A ativação manual continua existindo como reserva (ex.: a barbearia pagou por
fora e você ativa na mão):

1. Defina a senha do administrador na variável de ambiente **`ADMIN_PASSWORD`**
   (mínimo 8 caracteres; nunca no código). Sem ela, o `/admin` fica desabilitado
   e mostra as instruções na tela.
   - **No Railway:** projeto → serviço *agendanahora* → aba *Variables* →
     *New Variable* → nome `ADMIN_PASSWORD`, valor = sua senha → salvar
     (o Railway reinicia sozinho).
   - **Local:** `ADMIN_PASSWORD=sua-senha node server.js` e abra
     `http://localhost:3000/admin`.
2. Entre em `/admin` com essa senha. Lá você vê todas as barbearias (nome,
   link, e-mail e WhatsApp do dono, cadastro, status, vencimento, plano e
   forma de pagamento, agendamentos), com busca e filtro por status, e o
   resumo: total, em teste, ativas pagantes, vencidas, receita mensal
   estimada (ativas × preço mensal) e recebido no mês.
3. **Ativar 30 dias** (mensal) ou **Ativar 365 dias** (anual) na mão, com o
   valor recebido editável. Os dias somam a partir de hoje ou do vencimento
   atual, o que for maior — quem paga adiantado não perde dias. Cada
   ativação (manual ou automática) fica no **histórico de pagamentos**.
4. Também dá para **estender o teste** (+7/+14 dias), **marcar
   vencido/cancelar** (pausa a página pública sem apagar dados), **reativar**,
   **ver o painel da barbearia em modo suporte somente leitura** e
   **excluir** a conta de vez (digitando o nome exato; o histórico fica).
5. Em **Configurações de cobrança** você define os preços mensal/anual e o
   seu WhatsApp de contato, que aparece como botão na faixa de aviso do
   painel do dono (a faixa sempre aponta para a aba Assinatura dele).

Segurança do `/admin`: sessão própria em cookie HttpOnly (12h), senha comparada
em tempo constante e trava após 5 senhas erradas (5 minutos por endereço).

**Cadastro sem duplicar e teste grátis uma vez só:** criar conta exige e-mail
e WhatsApp do dono (com DDD). Se a conta já existe, e-mail repetido é recusado
com "Este e-mail já está cadastrado." e telefone repetido — com ou sem
máscara/`55`, é o mesmo número — com "Este telefone já está cadastrado.",
orientando a entrar na conta existente e renovar. E o teste grátis é uma vez
por e-mail/telefone **para sempre**: quem já usou fica registrado só como
hash com sal próprio (tabela `trial_registry`, sem dado pessoal legível),
sobrevivendo à exclusão ou cancelamento da conta. Se a pessoa criar conta de
novo com o mesmo e-mail ou telefone, ela **não ganha outro teste**: a
primeira cobrança cai já no cadastro, no cartão cadastrado (aprovada, a
assinatura já nasce ativa; recusada, nasce vencida até trocar o cartão na aba
Assinatura). O telefone do dono (`owner_phone`) é separado do WhatsApp de
apresentação da barbearia, que o dono pode trocar na aba Apresentação sem
afetar o cadastro.

## Próximos passos sugeridos

1. Registrar o domínio e subir numa VPS/serviço com disco persistente.
2. Ligar o pagamento real: conta no Asaas + variáveis `PAYMENT_*` + webhook (ver "Modo simulado" acima).
3. Lembrete no WhatsApp para o cliente (API oficial do WhatsApp Business ou
   provedor como Z-API/Twilio) — reduz falta sem avisar.
4. E-mail de recuperação de senha (hoje, se esquecer, só reset manual no banco).
5. Link "agendar" para bio do Instagram (a logo/apresentação já está no painel).
6. Quando passar de ~100 barbearias: migrar SQLite → PostgreSQL e separar o front.

## Visual e paleta de cores de fundo

Visual igual ao espaço de teste "Agendamento Barbearia": fontes Archivo (texto) e
Bebas Neue (títulos, nome da loja, preços e horários grandes), botões em pílula,
cards arredondados e faixa diagonal de barbearia no topo dos blocos principais.

**O fundo padrão continua o escuro azul-marinho atual** — e o dono escolhe a
**paleta de cores de fundo** da página dele na aba **Apresentação** do painel:
Marinho escuro (padrão), Creme terracota (igual ao espaço), Grafite, Verde
escuro, Vinho ou Céu claro. Clicou, já vale na página pública e na tela de
confirmação, com prévia ao vivo no painel. A escolha fica salva no banco
(coluna `shops.theme`) e todo o resto do visual se adapta via variáveis CSS,
mantendo o contraste em qualquer paleta.

Página do cliente: logo AgendaNaHora centralizada no topo e sem clique (não
leva o cliente para a landing), cabeçalho em bloco escuro com faixa (logo ou
tesoura, nome grande, descrição, chip de horário com almoço, botão azul com o
endereço que o dono colocou abrindo a rota no Google Maps e botões de
Instagram/WhatsApp com as logos SVG), passos 1–4 numerados (serviços em
cards multi-seleção com barra de total, profissionais em pílulas com inicial,
grade de 14 dias + horários com ocupados/bloqueados/passados **riscados** e
legenda, "Seus dados" com resumo completo e formas de pagamento uma vez só) e
tela de confirmação com caixa-resumo, valor, formas de pagamento, botão azul
com o endereço abrindo a rota e link de WhatsApp para remarcar ("Marcar outro
horário" limpa nome e WhatsApp do cliente anterior).

Painel do dono: título "Painel do dono" e sub-abas em pílula (Agenda, Serviços,
Equipe, Horários, Apresentação). Agenda com Dia/Semana, setas ‹ Hoje ›, "Ir
para", três cartões de resumo e cards de cliente (horário grande, status
Confirmado/Concluído/Cancelado/Faltou, chips de serviço + total, WhatsApp
clicável, observação editável no card, ações Concluir/Remarcar/Faltou/Cancelar
em dois tempos/Reativar; remarcar abre dentro do card com dia, profissional e
grade de horários livres/riscados). Serviços/Equipe com botão "+ Novo" no topo,
cards com preço grande/inicial, Editar/Excluir em pílula (excluir em dois
tempos e sem apagar o histórico) e formulário inline com o checkbox "Aparecer
na página de agendamento". Horários com nome, abre/fecha, intervalo da grade
com prévia, dias fechados em chips, pausa de almoço e bloqueios. Apresentação
com logo (enviar/trocar/remover), campos que salvam automaticamente ao digitar,
paleta de fundo, formas de pagamento em chips salvando na hora e prévia do topo
da página atualizando ao vivo.

Toda edição abre no lugar do clique, sem janela do navegador; confirmações de
salvamento aparecem num aviso embaixo que some sozinho em poucos segundos. A
agenda do painel **atualiza sozinha** (a cada 25 segundos e ao voltar o foco
para a aba): agendamento novo feito pela página pública aparece sem F5, com
aviso "Novo agendamento: {cliente} às {hora}", sem fechar edição aberta nem
perder a data/semana selecionada. Instagram/WhatsApp inválidos na Apresentação
não salvam nem mostram botão quebrado na prévia (WhatsApp precisa de DDD), e
serviço com preço zero pede confirmação ("serviço grátis?").

**Fuso horário:** todos os cálculos de "agora" (horários de hoje já passados,
assinatura, bloqueios) usam o fuso da barbearia, **America/Sao_Paulo**,
independente do fuso do servidor.
