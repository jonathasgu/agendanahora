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

## Planos e assinatura (estado atual)

A tabela `shops` já guarda `plan`, `plan_status` (`trial` | `ativo` | `vencido` |
`cancelado`), `trial_ends_at` (14 dias grátis no cadastro) e `paid_until`.
Se a assinatura vence, a página pública para de aceitar agendamentos novos
(o painel continua acessível para o dono regularizar).

**Cobrança automática ainda não está integrada.** Ponto de integração: quando o
pagamento confirmar, atualizar a loja para `plan_status='ativo'` e
`paid_until = hoje + 30 dias`. Caminhos recomendados no Brasil:

- **Asaas** — Pix e cartão recorrente, API simples, feito para SaaS brasileiro.
- **Mercado Pago** — assinaturas via API de preapproval; o Jonathas já tem conta.

Fluxo: criar assinatura no provedor → webhook de pagamento confirmado →
`UPDATE shops SET plan_status='ativo', paid_until=... WHERE id=?` →
webhook de cancelamento/atraso → `plan_status='vencido'`.
As chaves do provedor vão em variáveis de ambiente (ver `.env.example`), nunca no código.

Enquanto não integra: dá para cobrar no Pix manual e ativar na mão com um `UPDATE`
no SQLite — suficiente para os primeiros clientes.

## Próximos passos sugeridos

1. Registrar o domínio e subir numa VPS/serviço com disco persistente.
2. Cobrança automática (Asaas ou Mercado Pago) + página de pagamento no painel.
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
