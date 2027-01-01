#!/usr/bin/env bash
# Teste de ponta a ponta do AgendaNaHora: sobe o servidor numa porta de teste com
# banco temporário, cria uma barbearia, agenda pela página pública, tenta
# duplicar o horário (precisa recusar) e confere o painel do dono.
set -u
cd "$(dirname "$0")"
PORT=3456
BASE="http://localhost:$PORT"
TMP="$(mktemp -d)"
export DB_PATH="$TMP/test.db" PORT
export ADMIN_PASSWORD="senha-admin-teste-123"
node server.js > "$TMP/server.log" 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null; rm -rf "$TMP"' EXIT
sleep 1

fail() { echo "❌ FALHOU: $1"; cat "$TMP/server.log"; exit 1; }
# próxima segunda-feira (dia útil de funcionamento padrão)
DATE=$(node -e "const d=new Date(); d.setDate(d.getDate()+((8-d.getDay())%7||7)); console.log(d.toISOString().slice(0,10))")
echo "Data do agendamento de teste: $DATE"

echo "1) Landing page responde"
curl -sf "$BASE/" | grep -q "Agenda" || fail "landing"

echo "2) Criar barbearia de teste (signup)"
curl -sf -c "$TMP/cookies.txt" -X POST "$BASE/api/signup" -H 'Content-Type: application/json' \
  -d '{"name":"Barbearia do Zé","slug":"barbearia-do-ze","email":"ze@exemplo.com","password":"senha-teste-123","whatsapp":"62 99999-0001","plan":"mensal","card":{"number":"4242 4242 4242 4242","holder_name":"JOSE TESTE","expiry":"12/30","cvv":"123"}}' \
  | grep -q '"slug":"barbearia-do-ze"' || fail "signup"

echo "3) Página pública lista serviços e profissionais"
SHOP=$(curl -sf "$BASE/api/shop/barbearia-do-ze") || fail "shop"
echo "$SHOP" | grep -q '"Corte"' || fail "serviços padrão"
SERVICE_ID=$(echo "$SHOP" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).services[0].id))")
PRO_ID=$(echo "$SHOP" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).professionals[0].id))")

echo "4) Horários livres incluem 10:00"
curl -sf "$BASE/api/shop/barbearia-do-ze/slots?service_id=$SERVICE_ID&professional_id=$PRO_ID&date=$DATE" \
  | grep -q '"10:00"' || fail "slots"

echo "5) Agendar 10:00 pela página pública"
curl -sf -X POST "$BASE/api/shop/barbearia-do-ze/book" -H 'Content-Type: application/json' \
  -d "{\"service_id\":$SERVICE_ID,\"professional_id\":$PRO_ID,\"date\":\"$DATE\",\"start_time\":\"10:00\",\"client_name\":\"Cliente Teste\",\"client_whatsapp\":\"(62) 99999-0000\"}" \
  | grep -q '"ok":true' || fail "book"

echo "6) Duplicar o mesmo horário precisa ser RECUSADO (HTTP 409)"
CODE=$(curl -s -o "$TMP/dup.json" -w '%{http_code}' -X POST "$BASE/api/shop/barbearia-do-ze/book" -H 'Content-Type: application/json' \
  -d "{\"service_id\":$SERVICE_ID,\"professional_id\":$PRO_ID,\"date\":\"$DATE\",\"start_time\":\"10:00\",\"client_name\":\"Outro Cliente\",\"client_whatsapp\":\"(62) 98888-0000\"}")
[ "$CODE" = "409" ] || fail "duplicado retornou $CODE (esperado 409)"
grep -q "ocupado" "$TMP/dup.json" || fail "mensagem de horário ocupado"

echo "7) 10:00 sumiu dos horários livres, mas continua na grade como riscado (available:false)"
curl -sf "$BASE/api/shop/barbearia-do-ze/slots?service_id=$SERVICE_ID&professional_id=$PRO_ID&date=$DATE" \
  > "$TMP/slots7.json" || fail "slots depois de agendar"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/slots7.json', 'utf8'));
if (d.slots.includes('10:00')) { console.error('10:00 ainda livre'); process.exit(1); }
const g = d.grid.find((x) => x.time === '10:00');
if (!g || g.available !== false) { console.error('10:00 deveria estar riscado na grade:', JSON.stringify(g)); process.exit(1); }
const livre = d.grid.find((x) => x.time === '10:30');
if (!livre || livre.available !== true) { console.error('10:30 deveria estar livre:', JSON.stringify(livre)); process.exit(1); }
" || fail "grade com horário riscado"

echo "8) Painel do dono enxerga o agendamento"
curl -sf -b "$TMP/cookies.txt" "$BASE/api/painel/agenda?from=$DATE&to=$DATE" \
  | grep -q "Cliente Teste" || fail "agenda do painel"

echo "9) Painel sem login é recusado (HTTP 401)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/painel/me")
[ "$CODE" = "401" ] || fail "painel sem login retornou $CODE"

echo "10) Login com senha errada é recusado; com a certa, entra"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/login" -H 'Content-Type: application/json' \
  -d '{"email":"ze@exemplo.com","password":"errada"}')
[ "$CODE" = "401" ] || fail "login errado retornou $CODE"
curl -sf -X POST "$BASE/api/login" -H 'Content-Type: application/json' \
  -d '{"email":"ze@exemplo.com","password":"senha-teste-123"}' | grep -q '"ok":true' || fail "login certo"

echo "11) Agendar DOIS serviços de uma vez (Corte R\$40/30min + Barba R\$30/30min = R\$70/60min)"
SERVICE2_ID=$(echo "$SHOP" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).services[1].id))")
MULTI=$(curl -sf -X POST "$BASE/api/shop/barbearia-do-ze/book" -H 'Content-Type: application/json' \
  -d "{\"service_ids\":[$SERVICE_ID,$SERVICE2_ID],\"professional_id\":$PRO_ID,\"date\":\"$DATE\",\"start_time\":\"14:00\",\"client_name\":\"Cliente Multi\",\"client_whatsapp\":\"(62) 97777-0000\"}") \
  || fail "book multi"
echo "$MULTI" | grep -q '"total_price_cents":7000' || fail "total somado (esperado 7000): $MULTI"
echo "$MULTI" | grep -q '"total_duration_min":60' || fail "duração somada (esperado 60): $MULTI"
echo "$MULTI" | grep -q '"end_time":"15:00"' || fail "end_time 15:00: $MULTI"
echo "$MULTI" | grep -q '"Barba"' || fail "lista de serviços na resposta: $MULTI"

echo "12) Horário sobreposto ao agendamento duplo é RECUSADO (14:30 dentro de 14:00–15:00)"
CODE=$(curl -s -o "$TMP/overlap.json" -w '%{http_code}' -X POST "$BASE/api/shop/barbearia-do-ze/book" -H 'Content-Type: application/json' \
  -d "{\"service_id\":$SERVICE_ID,\"professional_id\":$PRO_ID,\"date\":\"$DATE\",\"start_time\":\"14:30\",\"client_name\":\"Cliente Sobreposto\",\"client_whatsapp\":\"(62) 96666-0000\"}")
[ "$CODE" = "409" ] || fail "sobreposto retornou $CODE (esperado 409)"
echo "    e agendamento duplo começando 13:30 (terminaria 14:30) também é recusado"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/shop/barbearia-do-ze/book" -H 'Content-Type: application/json' \
  -d "{\"service_ids\":[$SERVICE_ID,$SERVICE2_ID],\"professional_id\":$PRO_ID,\"date\":\"$DATE\",\"start_time\":\"13:30\",\"client_name\":\"Cliente Sobreposto 2\",\"client_whatsapp\":\"(62) 96666-0001\"}")
[ "$CODE" = "409" ] || fail "duplo sobreposto retornou $CODE (esperado 409)"

echo "13) Slots de 2 serviços: 14:00 e 14:30 riscados na grade, 15:00 livre"
curl -sf "$BASE/api/shop/barbearia-do-ze/slots?service_ids=$SERVICE_ID,$SERVICE2_ID&professional_id=$PRO_ID&date=$DATE" \
  > "$TMP/slots13.json" || fail "slots multi"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/slots13.json', 'utf8'));
for (const t of ['14:00', '14:30']) {
  if (d.slots.includes(t)) { console.error(t + ' ainda livre'); process.exit(1); }
  const g = d.grid.find((x) => x.time === t);
  if (!g || g.available !== false) { console.error(t + ' deveria estar riscado'); process.exit(1); }
}
if (!d.slots.includes('15:00')) { console.error('15:00 deveria estar livre'); process.exit(1); }
if (d.total_price_cents !== 7000) { console.error('slots multi sem total'); process.exit(1); }
" || fail "slots multi com grade"

echo "14) Painel mostra os dois serviços e o valor total do agendamento duplo"
curl -sf -b "$TMP/cookies.txt" "$BASE/api/painel/agenda?from=$DATE&to=$DATE" > "$TMP/agenda.json" || fail "agenda multi"
node -e "
const a = JSON.parse(require('fs').readFileSync('$TMP/agenda.json', 'utf8')).appointments
  .find((x) => x.client_name === 'Cliente Multi');
if (!a) { console.error('agendamento multi não está no painel'); process.exit(1); }
if (!a.services || a.services.length !== 2) { console.error('painel sem 2 serviços:', JSON.stringify(a.services)); process.exit(1); }
if (a.total_price_cents !== 7000 || a.price_cents !== 7000) { console.error('total no painel errado:', a.total_price_cents); process.exit(1); }
if (a.end_time !== '15:00' || a.total_duration_min !== 60) { console.error('duração no painel errada:', a.end_time, a.total_duration_min); process.exit(1); }
" || fail "painel multi"

echo "15) Intervalo da grade: padrão 30, dono muda para 10, valor inválido é recusado"
curl -sf -b "$TMP/cookies.txt" "$BASE/api/painel/me" | grep -q '"slot_interval_min":30' \
  || fail "intervalo padrão deveria ser 30"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/settings" \
  -H 'Content-Type: application/json' -d '{"slot_interval_min":7}')
[ "$CODE" = "400" ] || fail "intervalo inválido retornou $CODE (esperado 400)"
curl -sf -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/settings" -H 'Content-Type: application/json' \
  -d '{"slot_interval_min":10}' | grep -q '"slot_interval_min":10' || fail "salvar intervalo 10"
curl -sf -b "$TMP/cookies.txt" "$BASE/api/painel/me" | grep -q '"slot_interval_min":10' \
  || fail "painel não refletiu intervalo 10"

echo "16) Com grade de 10 min: serviço de 70 min às 9h ocupa até 10h10"
# dia seguinte ao DATE (terça, também funciona) para não conflitar com os testes acima
DATE2=$(node -e "const d=new Date('$DATE'+'T12:00:00'); d.setDate(d.getDate()+1); console.log(d.toISOString().slice(0,10))")
SVC70=$(curl -sf -b "$TMP/cookies.txt" -X POST "$BASE/api/painel/services" -H 'Content-Type: application/json' \
  -d '{"name":"Completo 70","price_cents":9000,"duration_min":70}') || fail "criar serviço 70min"
SVC70_ID=$(echo "$SVC70" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).id))")
BOOK70=$(curl -sf -X POST "$BASE/api/shop/barbearia-do-ze/book" -H 'Content-Type: application/json' \
  -d "{\"service_id\":$SVC70_ID,\"professional_id\":$PRO_ID,\"date\":\"$DATE2\",\"start_time\":\"09:00\",\"client_name\":\"Cliente Setenta\",\"client_whatsapp\":\"(62) 95555-0000\"}") \
  || fail "book 70min"
echo "$BOOK70" | grep -q '"end_time":"10:10"' || fail "70min às 9h deveria terminar 10:10: $BOOK70"
echo "$BOOK70" | grep -q '"total_duration_min":70' || fail "duração 70: $BOOK70"

echo "17) Próximo horário livre depois das 10h10 é 10h10 (não 10h30)"
SLOTS10=$(curl -sf "$BASE/api/shop/barbearia-do-ze/slots?service_id=$SERVICE_ID&professional_id=$PRO_ID&date=$DATE2") \
  || fail "slots grade 10"
echo "$SLOTS10" | grep -q '"slot_interval_min":10' || fail "slots sem intervalo 10: $SLOTS10"
echo "$SLOTS10" > "$TMP/slots10.json"
node -e "
const { slots } = JSON.parse(require('fs').readFileSync('$TMP/slots10.json', 'utf8'));
for (const ocupado of ['09:00', '09:10', '09:30', '10:00'])
  if (slots.includes(ocupado)) { console.error(ocupado + ' deveria estar ocupado'); process.exit(1); }
const proximo = slots.find((s) => s >= '10:00');
if (proximo !== '10:10') { console.error('próximo livre deveria ser 10:10, foi ' + proximo); process.exit(1); }
" || fail "próximo livre na grade de 10"

echo "18) Horário fora da grade (11:05) é RECUSADO no /book (HTTP 409)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/shop/barbearia-do-ze/book" \
  -H 'Content-Type: application/json' \
  -d "{\"service_id\":$SERVICE_ID,\"professional_id\":$PRO_ID,\"date\":\"$DATE2\",\"start_time\":\"11:05\",\"client_name\":\"Cliente Fora da Grade\",\"client_whatsapp\":\"(62) 94444-0000\"}")
[ "$CODE" = "409" ] || fail "fora da grade retornou $CODE (esperado 409)"

echo "19) Apresentação: salvar descrição/endereço/Instagram/WhatsApp (normalizando os links)"
# antes de preencher, a página pública não tem links das redes
curl -sf "$BASE/api/shop/barbearia-do-ze" | grep -q '"instagram_url":null' \
  || fail "instagram_url deveria começar null"
curl -sf "$BASE/api/shop/barbearia-do-ze" | grep -q '"maps_url":null' \
  || fail "maps_url deveria começar null (sem endereço)"
PROFILE=$(curl -sf -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/profile" -H 'Content-Type: application/json' \
  -d '{"description":"Corte na tesoura e barba na navalha.","address":"Av. T-63, nº 1000, Setor Bueno, Goiânia","instagram":"https://instagram.com/barbearia.do.ze/","whatsapp":"(62) 99999-1234"}') \
  || fail "salvar perfil"
echo "$PROFILE" | grep -q '"instagram":"barbearia.do.ze"' || fail "instagram normalizado: $PROFILE"
echo "$PROFILE" | grep -q '"instagram_url":"https://instagram.com/barbearia.do.ze"' || fail "link do instagram: $PROFILE"
echo "$PROFILE" | grep -q '"whatsapp":"5562999991234"' || fail "whatsapp normalizado: $PROFILE"
echo "$PROFILE" | grep -q '"whatsapp_display":"(62) 99999-1234"' || fail "whatsapp com máscara: $PROFILE"
echo "$PROFILE" | grep -q '"whatsapp_url":"https://wa.me/5562999991234"' || fail "link do whatsapp: $PROFILE"
echo "$PROFILE" | grep -q '"maps_url":"https://www.google.com/maps/dir/?api=1&destination=Av.%20T-63%2C%20n%C2%BA%201000%2C%20Setor%20Bueno%2C%20Goi%C3%A2nia"' \
  || fail "link de rota do Google Maps: $PROFILE"
# Instagram inválido e WhatsApp inválido são recusados
CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/profile" \
  -H 'Content-Type: application/json' -d '{"instagram":"@invalido com espaco"}')
[ "$CODE" = "400" ] || fail "instagram inválido retornou $CODE (esperado 400)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/profile" \
  -H 'Content-Type: application/json' -d '{"whatsapp":"123"}')
[ "$CODE" = "400" ] || fail "whatsapp inválido retornou $CODE (esperado 400)"

echo "20) Página pública exibe descrição, endereço e os links das redes"
SHOP2=$(curl -sf "$BASE/api/shop/barbearia-do-ze") || fail "shop com perfil"
echo "$SHOP2" | grep -q 'Corte na tesoura' || fail "descrição na página pública: $SHOP2"
echo "$SHOP2" | grep -q 'Setor Bueno' || fail "endereço na página pública: $SHOP2"
echo "$SHOP2" | grep -q '"instagram_url":"https://instagram.com/barbearia.do.ze"' || fail "link instagram público: $SHOP2"
echo "$SHOP2" | grep -q '"whatsapp_url":"https://wa.me/5562999991234"' || fail "link whatsapp público: $SHOP2"
# a página /<slug> tem os botões abrindo em nova aba
curl -sf "$BASE/barbearia-do-ze" > "$TMP/agendar.html" || fail "página pública HTML"
grep -q 'id="instagramLink"' "$TMP/agendar.html" || fail "botão Instagram na página"
grep -q 'id="whatsappLink"' "$TMP/agendar.html" || fail "botão WhatsApp na página"
grep -q 'target="_blank"' "$TMP/agendar.html" || fail "links em nova aba"

echo "21) Upload de logo válida (PNG 1x1) aparece na página pública"
node -e "
const zlib = require('node:zlib');
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]); };
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.from([0, 255, 176, 32, 255]))), chunk('IEND', Buffer.alloc(0))]);
require('fs').writeFileSync('$TMP/logo.json', JSON.stringify({
  description: 'Corte na tesoura e barba na navalha.', address: 'Av. T-63, nº 1000, Setor Bueno, Goiânia',
  instagram: '@barbearia.do.ze', whatsapp: '62999991234',
  logo: 'data:image/png;base64,' + png.toString('base64') }));
"
curl -sf -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/profile" -H 'Content-Type: application/json' \
  -d @"$TMP/logo.json" | grep -q '"logo":"data:image/png;base64,' || fail "upload de logo válida"
curl -sf "$BASE/api/shop/barbearia-do-ze" | grep -q '"logo":"data:image/png;base64,' \
  || fail "logo na página pública"
# salvar de novo sem o campo logo mantém a logo atual
curl -sf -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/profile" -H 'Content-Type: application/json' \
  -d '{"description":"Corte na tesoura e barba na navalha.","address":"Av. T-63, nº 1000, Setor Bueno, Goiânia","instagram":"@barbearia.do.ze","whatsapp":"62999991234"}' \
  | grep -q '"logo":"data:image/png;base64,' || fail "salvar sem logo deveria manter a atual"

echo "22) Logo inválida (texto disfarçado de PNG) e logo grande demais são recusadas"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/profile" \
  -H 'Content-Type: application/json' -d '{"logo":"data:image/png;base64,aGVsbG8gd29ybGQ="}')
[ "$CODE" = "400" ] || fail "logo inválida retornou $CODE (esperado 400)"
node -e "
const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(1024 * 1024, 1)]);
require('fs').writeFileSync('$TMP/logo-grande.json',
  JSON.stringify({ logo: 'data:image/png;base64,' + big.toString('base64') }));
"
CODE=$(curl -s -o "$TMP/logo-grande-resp.json" -w '%{http_code}' -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/profile" \
  -H 'Content-Type: application/json' -d @"$TMP/logo-grande.json")
[ "$CODE" = "413" ] || fail "logo grande retornou $CODE (esperado 413)"
grep -q '1 MB' "$TMP/logo-grande-resp.json" || fail "mensagem da logo grande"
# a logo boa continua lá depois das recusas
curl -sf "$BASE/api/shop/barbearia-do-ze" | grep -q '"logo":"data:image/png;base64,' \
  || fail "logo deveria continuar após recusas"

echo "23) Observação do cliente: campo na página, agendar com observação e ela aparecer no painel"
curl -sf "$BASE/barbearia-do-ze" | grep -q 'id="clientNotes"' || fail "campo de observação na página pública"
grep -q 'maxlength="300"' "$TMP/agendar.html" || fail "limite de 300 caracteres no campo de observação"
BOOK_NOTES=$(curl -sf -X POST "$BASE/api/shop/barbearia-do-ze/book" -H 'Content-Type: application/json' \
  -d "{\"service_id\":$SERVICE_ID,\"professional_id\":$PRO_ID,\"date\":\"$DATE2\",\"start_time\":\"11:00\",\"client_name\":\"Cliente Observação\",\"client_whatsapp\":\"(62) 93333-0000\",\"notes\":\"Sou do plano mensal, prefiro máquina 2\"}") \
  || fail "book com observação"
echo "$BOOK_NOTES" | grep -q 'Sou do plano mensal' || fail "observação na resposta do /book: $BOOK_NOTES"
curl -sf -b "$TMP/cookies.txt" "$BASE/api/painel/agenda?from=$DATE2&to=$DATE2" > "$TMP/agenda-notes.json" \
  || fail "agenda com observação"
node -e "
const a = JSON.parse(require('fs').readFileSync('$TMP/agenda-notes.json', 'utf8')).appointments
  .find((x) => x.client_name === 'Cliente Observação');
if (!a) { console.error('agendamento com observação não está no painel'); process.exit(1); }
if (a.notes !== 'Sou do plano mensal, prefiro máquina 2') {
  console.error('observação no painel errada:', JSON.stringify(a.notes)); process.exit(1); }
const semObs = JSON.parse(require('fs').readFileSync('$TMP/agenda-notes.json', 'utf8')).appointments
  .find((x) => x.client_name === 'Cliente Setenta');
if (!semObs || semObs.notes !== null) {
  console.error('agendamento sem observação deveria ter notes null:', semObs && JSON.stringify(semObs.notes));
  process.exit(1); }
" || fail "observação no painel"
# o painel exibe a observação junto do cliente na agenda
curl -sf "$BASE/painel" | grep -q 'appt-notes' || fail "observação exibida no painel (HTML)"

echo "24) Observação longa demais (301 caracteres) é recusada (HTTP 400)"
LONG_NOTES=$(node -e "console.log('x'.repeat(301))")
CODE=$(curl -s -o "$TMP/notes-longa.json" -w '%{http_code}' -X POST "$BASE/api/shop/barbearia-do-ze/book" \
  -H 'Content-Type: application/json' \
  -d "{\"service_id\":$SERVICE_ID,\"professional_id\":$PRO_ID,\"date\":\"$DATE2\",\"start_time\":\"12:00\",\"client_name\":\"Cliente Observação Longa\",\"client_whatsapp\":\"(62) 92222-0000\",\"notes\":\"$LONG_NOTES\"}")
[ "$CODE" = "400" ] || fail "observação longa retornou $CODE (esperado 400)"
grep -q '300 caracteres' "$TMP/notes-longa.json" || fail "mensagem da observação longa"

echo "25) Formas de pagamento: padrão aceita as três; dono configura só dinheiro e a página pública mostra só dinheiro"
# barbearia existente/nova começa aceitando dinheiro, cartão e Pix
curl -sf "$BASE/api/shop/barbearia-do-ze" > "$TMP/shop-pay.json" || fail "shop formas de pagamento"
node -e "
const s = JSON.parse(require('fs').readFileSync('$TMP/shop-pay.json', 'utf8'));
if (JSON.stringify(s.payment_methods) !== JSON.stringify(['dinheiro', 'cartao', 'pix'])) {
  console.error('padrão deveria aceitar as três:', JSON.stringify(s.payment_methods)); process.exit(1); }
if (s.payment_methods_label !== 'dinheiro, cartão e Pix') {
  console.error('rótulo padrão errado:', s.payment_methods_label); process.exit(1); }
" || fail "formas de pagamento padrão"
# dono marca só dinheiro
PAY=$(curl -sf -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/settings" -H 'Content-Type: application/json' \
  -d '{"payment_methods":["dinheiro"]}') || fail "salvar só dinheiro"
echo "$PAY" | grep -q '"payment_methods":\["dinheiro"\]' || fail "resposta só dinheiro: $PAY"
echo "$PAY" | grep -q '"payment_methods_label":"dinheiro"' || fail "rótulo só dinheiro: $PAY"
# página pública (API + HTML) mostra só dinheiro, no resumo final junto de tempo e valor
curl -sf "$BASE/api/shop/barbearia-do-ze" > "$TMP/shop-pay2.json" || fail "shop só dinheiro"
node -e "
const s = JSON.parse(require('fs').readFileSync('$TMP/shop-pay2.json', 'utf8'));
if (JSON.stringify(s.payment_methods) !== JSON.stringify(['dinheiro'])) {
  console.error('página pública deveria mostrar só dinheiro:', JSON.stringify(s.payment_methods)); process.exit(1); }
if (s.payment_methods_label !== 'dinheiro') {
  console.error('rótulo público errado:', s.payment_methods_label); process.exit(1); }
" || fail "página pública só dinheiro"
curl -sf "$BASE/barbearia-do-ze" > "$TMP/agendar-pay.html" || fail "HTML página pública (pagamento)"
grep -q 'Formas de pagamento' "$TMP/agendar-pay.html" || fail "formas de pagamento no resumo"
grep -q 'Tempo total' "$TMP/agendar-pay.html" || fail "tempo total no resumo"
grep -q 'Total no local' "$TMP/agendar-pay.html" || fail "total no local no resumo"
# formas de pagamento aparecem UMA vez só no resumo (sem repetir embaixo do botão)
[ "$(grep -o 'paymentLabel(shop.payment_methods)' "$TMP/agendar-pay.html" | wc -l)" = "1" ] \
  || fail "formas de pagamento repetidas no resumo"
# painel do dono tem as caixinhas dinheiro/cartão/Pix
curl -sf "$BASE/painel" > "$TMP/painel-pay.html" || fail "HTML painel (pagamento)"
grep -q 'id="payDinheiro"' "$TMP/painel-pay.html" || fail "caixinha dinheiro no painel"
grep -q 'id="payCartao"' "$TMP/painel-pay.html" || fail "caixinha cartão no painel"
grep -q 'id="payPix"' "$TMP/painel-pay.html" || fail "caixinha Pix no painel"

echo "26) Formas de pagamento vazia ou inválida é RECUSADA (HTTP 400) e a configuração continua só dinheiro"
CODE=$(curl -s -o "$TMP/pay-vazia.json" -w '%{http_code}' -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/settings" \
  -H 'Content-Type: application/json' -d '{"payment_methods":[]}')
[ "$CODE" = "400" ] || fail "formas vazias retornou $CODE (esperado 400)"
grep -q 'pelo menos uma forma de pagamento' "$TMP/pay-vazia.json" || fail "mensagem das formas vazias"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/settings" \
  -H 'Content-Type: application/json' -d '{"payment_methods":["cheque"]}')
[ "$CODE" = "400" ] || fail "forma inválida retornou $CODE (esperado 400)"
curl -sf "$BASE/api/shop/barbearia-do-ze" | grep -q '"payment_methods":\["dinheiro"\]' \
  || fail "configuração deveria continuar só dinheiro após recusas"
# e dá para voltar a aceitar duas formas (dinheiro e Pix)
curl -sf -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/settings" -H 'Content-Type: application/json' \
  -d '{"payment_methods":["pix","dinheiro"]}' | grep -q '"payment_methods_label":"dinheiro e Pix"' \
  || fail "dinheiro e Pix"
curl -sf "$BASE/api/shop/barbearia-do-ze" | grep -q '"payment_methods":\["dinheiro","pix"\]' \
  || fail "página pública com dinheiro e Pix"

echo "27) Localização clicável: rota do Google Maps na página pública e prévia no painel; sem endereço, maps_url null"
MAPS_URL='https://www.google.com/maps/dir/?api=1&destination=Av.%20T-63%2C%20n%C2%BA%201000%2C%20Setor%20Bueno%2C%20Goi%C3%A2nia'
curl -sf "$BASE/api/shop/barbearia-do-ze" > "$TMP/shop-maps.json" || fail "shop com rota"
node -e "
const s = JSON.parse(require('fs').readFileSync('$TMP/shop-maps.json', 'utf8'));
if (s.maps_url !== '$MAPS_URL') {
  console.error('maps_url público errado:', s.maps_url); process.exit(1); }
" || fail "maps_url na API pública"
# página pública: endereço é link clicável para a rota, em nova aba
curl -sf "$BASE/barbearia-do-ze" > "$TMP/agendar-maps.html" || fail "HTML página pública (maps)"
grep -q 'id="mapsLink"' "$TMP/agendar-maps.html" || fail "link de rota na página pública"
# só o botão azul com o endereço do dono, sem chip duplicado e sem escrever "rota"
grep -q 'id="mapsLabel"' "$TMP/agendar-maps.html" || fail "botão azul com o endereço na página pública"
grep -q 'Ver rota no Google Maps' "$TMP/agendar-maps.html" && fail "botão do cliente não deveria escrever rota"
grep -q 'addressChip' "$TMP/agendar-maps.html" && fail "chip de endereço duplicado na página pública"
grep -q 'shop.maps_url' "$TMP/agendar-maps.html" || fail "página pública usa o maps_url da API"
# painel do dono: prévia/link de teste da rota ao digitar o endereço
curl -sf "$BASE/painel" > "$TMP/painel-maps.html" || fail "HTML painel (maps)"
grep -q 'id="mapsPreview"' "$TMP/painel-maps.html" || fail "prévia da rota no painel"
grep -q 'Testar rota no Google Maps' "$TMP/painel-maps.html" || fail "texto da prévia da rota no painel"
grep -q 'google.com/maps/dir/?api=1&destination=' "$TMP/painel-maps.html" \
  || fail "painel gera o link de rota do endereço digitado"
# apagar o endereço some com a rota (maps_url null na resposta e na página pública)
curl -sf -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/profile" -H 'Content-Type: application/json' \
  -d '{"description":"Corte na tesoura e barba na navalha.","address":"","instagram":"@barbearia.do.ze","whatsapp":"62999991234"}' \
  | grep -q '"maps_url":null' || fail "maps_url deveria ser null sem endereço (resposta do perfil)"
curl -sf "$BASE/api/shop/barbearia-do-ze" | grep -q '"maps_url":null' \
  || fail "maps_url público deveria ser null sem endereço"

echo "28) Confirmação do agendamento mostra localização clicável (rota); sem endereço, maps_url null"
# dono recoloca o endereço; a resposta do /book traz endereço e rota para a tela de confirmação
curl -sf -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/profile" -H 'Content-Type: application/json' \
  -d '{"description":"Corte na tesoura e barba na navalha.","address":"Av. T-63, nº 1000, Setor Bueno, Goiânia","instagram":"@barbearia.do.ze","whatsapp":"62999991234"}' \
  > /dev/null || fail "recolocar endereço"
BOOK_MAPS=$(curl -sf -X POST "$BASE/api/shop/barbearia-do-ze/book" -H 'Content-Type: application/json' \
  -d "{\"service_id\":$SERVICE_ID,\"professional_id\":$PRO_ID,\"date\":\"$DATE2\",\"start_time\":\"13:00\",\"client_name\":\"Cliente Rota\",\"client_whatsapp\":\"(62) 93333-0000\"}") \
  || fail "book com endereço"
echo "$BOOK_MAPS" > "$TMP/book-maps.json"
node -e "
const r = JSON.parse(require('fs').readFileSync('$TMP/book-maps.json', 'utf8'));
if (r.maps_url !== '$MAPS_URL') { console.error('maps_url na confirmação errado:', r.maps_url); process.exit(1); }
if (!r.address || !r.address.includes('Setor Bueno')) { console.error('endereço na confirmação:', r.address); process.exit(1); }
" || fail "rota na resposta do /book"
# tela de confirmação tem o link clicável e usa o maps_url da resposta
grep -q 'id=\"doneMapsLink\"' "$TMP/agendar-maps.html" || fail "link de rota na confirmação"
grep -q 'r.maps_url' "$TMP/agendar-maps.html" || fail "confirmação usa o maps_url da resposta do /book"
# sem endereço, a confirmação não tem rota para mostrar (maps_url null)
curl -sf -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/profile" -H 'Content-Type: application/json' \
  -d '{"description":"Corte na tesoura e barba na navalha.","address":"","instagram":"@barbearia.do.ze","whatsapp":"62999991234"}' \
  > /dev/null || fail "apagar endereço de novo"
curl -sf -X POST "$BASE/api/shop/barbearia-do-ze/book" -H 'Content-Type: application/json' \
  -d "{\"service_id\":$SERVICE_ID,\"professional_id\":$PRO_ID,\"date\":\"$DATE2\",\"start_time\":\"13:30\",\"client_name\":\"Cliente Sem Rota\",\"client_whatsapp\":\"(62) 92222-0000\"}" \
  | grep -q '"maps_url":null' || fail "maps_url na confirmação deveria ser null sem endereço"

echo "29) Visual igual ao espaço: descrição do serviço, função do profissional, horários e tema escuro"
SHOP29=$(curl -sf "$BASE/api/shop/barbearia-do-ze") || fail "shop (visual)"
echo "$SHOP29" | grep -q 'Tesoura ou máquina, acabamento na navalha.' || fail "descrição padrão do Corte na API pública"
echo "$SHOP29" | grep -q '"working_hours"' || fail "horários de funcionamento na API pública"
curl -sf "$BASE/style.css" | grep -q 'barber-stripe' || fail "faixa de barbearia no CSS"
curl -sf "$BASE/barbearia-do-ze" > "$TMP/agendar-visual.html" || fail "HTML página pública (visual)"
grep -q 'barber-stripe' "$TMP/agendar-visual.html" || fail "faixa de barbearia na página do cliente"
grep -q 'Com quem você quer cortar?' "$TMP/agendar-visual.html" || fail "passo do profissional igual ao espaço"
grep -q 'Dia e horário livre' "$TMP/agendar-visual.html" || fail "passo de dia/horário igual ao espaço"
grep -q 'Total no local' "$TMP/agendar-visual.html" || fail "total no local no resumo"
# dono cadastra descrição/função e elas aparecem na página pública
curl -sf -b "$TMP/cookies.txt" -X POST "$BASE/api/painel/services" -H 'Content-Type: application/json' \
  -d '{"name":"Sobrancelha","price_cents":1500,"duration_min":15,"description":"Desenho e limpeza na navalha."}' \
  > /dev/null || fail "criar serviço com descrição"
curl -sf -b "$TMP/cookies.txt" -X POST "$BASE/api/painel/professionals" -H 'Content-Type: application/json' \
  -d '{"name":"Marina","role":"Barbeira"}' > /dev/null || fail "criar profissional com função"
SHOP29B=$(curl -sf "$BASE/api/shop/barbearia-do-ze") || fail "shop (visual 2)"
echo "$SHOP29B" | grep -q 'Desenho e limpeza na navalha.' || fail "descrição cadastrada na API pública"
echo "$SHOP29B" | grep -q '"role":"Barbeira"' || fail "função cadastrada na API pública"

echo "30) Logos de verdade em SVG inline (Instagram/WhatsApp/Google Maps), sem emoji nem CDN"
curl -sf "$BASE/barbearia-do-ze" > "$TMP/agendar-logos.html" || fail "HTML página pública (logos)"
for ICON in icon-instagram icon-whatsapp icon-google-maps; do
  grep -q "id=\"$ICON\"" "$TMP/agendar-logos.html" || fail "símbolo $ICON na página do cliente"
  grep -q "href=\"#$ICON\"" "$TMP/agendar-logos.html" || fail "uso do $ICON nos botões do cliente"
done
grep -q 'instagram-gradient' "$TMP/agendar-logos.html" || fail "gradiente do Instagram"
grep -q '#25d366' "$TMP/agendar-logos.html" || fail "verde do WhatsApp"
grep -q 'id="instagramLabel"' "$TMP/agendar-logos.html" || fail "rótulo do Instagram sem apagar o ícone"
grep -q '📷' "$TMP/agendar-logos.html" && fail "emoji de câmera ainda no botão do Instagram"
grep -q '💬' "$TMP/agendar-logos.html" && fail "emoji de balão ainda no botão do WhatsApp"
# painel: prévia da rota e campos da apresentação também com as logos
curl -sf "$BASE/painel" > "$TMP/painel-logos.html" || fail "HTML painel (logos)"
for ICON in icon-instagram icon-whatsapp icon-google-maps; do
  grep -q "href=\"#$ICON\"" "$TMP/painel-logos.html" || fail "uso do $ICON no painel"
done
grep -q 'id="mapsPreview"' "$TMP/painel-logos.html" || fail "link de teste da rota com ícone no painel"
grep -q '📍 Testar rota' "$TMP/painel-logos.html" && fail "emoji de pino ainda na prévia da rota"
# nada de TikTok (não foi pedido) nem imagem/CDN externa para as logos
grep -qi 'tiktok' "$TMP/agendar-logos.html" && fail "TikTok não deveria existir na página do cliente"
grep -qi 'tiktok' "$TMP/painel-logos.html" && fail "TikTok não deveria existir no painel"

echo "31) Edição no lugar no painel: sem prompt()/alert() abrindo no topo; remarcar funciona"
curl -sf "$BASE/painel" > "$TMP/painel-edicao.html" || fail "HTML painel (edição no lugar)"
grep -q 'prompt(' "$TMP/painel-edicao.html" && fail "painel ainda usa prompt() (abre no topo da tela)"
grep -q 'alert(' "$TMP/painel-edicao.html" && fail "painel ainda usa alert() (abre longe do clique)"
# remarcar: formulário inline na linha abaixo do agendamento clicado, já preenchido
grep -q 'data-reschedule-slot' "$TMP/painel-edicao.html" || fail "remarcar dentro do card do cliente"
grep -q 'reschedule-box' "$TMP/painel-edicao.html" || fail "caixa de remarcar inline"
grep -q 'rescheduleForm-' "$TMP/painel-edicao.html" || fail "formulário inline de remarcar"
grep -q 'Confirmar para' "$TMP/painel-edicao.html" || fail "botão dinâmico do remarcar inline"
grep -q 'Remarcar para:' "$TMP/painel-edicao.html" || fail "título do remarcar inline"
# editar serviço/profissional: formulário inline dentro do próprio card
grep -q 'serviceEditForm-' "$TMP/painel-edicao.html" || fail "formulário inline de editar serviço"
grep -q 'professionalEditForm-' "$TMP/painel-edicao.html" || fail "formulário inline de editar profissional"
grep -q 'Salvar profissional' "$TMP/painel-edicao.html" || fail "formulário de profissional igual ao espaço"
grep -q 'Aparecer na página de agendamento' "$TMP/painel-edicao.html" || fail "checkbox aparecer na página"
# foco/scroll até o formulário e confirmação visível onde o dono está
grep -q 'scrollIntoView' "$TMP/painel-edicao.html" || fail "rolar até o formulário de edição"
grep -q 'id="toast"' "$TMP/painel-edicao.html" || fail "toast de confirmação no painel"
grep -q 'sticky-error' "$TMP/painel-edicao.html" || fail "erro do painel visível sem rolar pro topo"
curl -sf "$BASE/style.css" | grep -q 'inline-edit' || fail "CSS da edição inline"
# remarcar de verdade pela API que o formulário inline usa
BOOK31=$(curl -sf -X POST "$BASE/api/shop/barbearia-do-ze/book" -H 'Content-Type: application/json' \
  -d "{\"service_id\":$SERVICE_ID,\"professional_id\":$PRO_ID,\"date\":\"$DATE2\",\"start_time\":\"16:00\",\"client_name\":\"Cliente Remarcar\",\"client_whatsapp\":\"(62) 91111-0000\"}") \
  || fail "agendar para remarcar"
APPT31_ID=$(echo "$BOOK31" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).id))")
curl -sf -b "$TMP/cookies.txt" -X PATCH "$BASE/api/painel/appointments/$APPT31_ID" \
  -H 'Content-Type: application/json' -d "{\"date\":\"$DATE2\",\"start_time\":\"16:30\"}" \
  | grep -q '"ok":true' || fail "PATCH remarcar"
curl -sf -b "$TMP/cookies.txt" "$BASE/api/painel/agenda?from=$DATE2&to=$DATE2" > "$TMP/agenda31.json" \
  || fail "agenda após remarcar"
node -e "
const r = JSON.parse(require('fs').readFileSync('$TMP/agenda31.json', 'utf8'));
const a = r.appointments.find((x) => x.client_name === 'Cliente Remarcar');
if (!a || a.start_time !== '16:30') { console.error('remarcar não pegou:', a); process.exit(1); }
" || fail "agendamento remarcado para 16:30 na agenda"

echo "32) Paleta de cores de fundo: padrão marinho, dono troca, inválida é recusada, página pública reflete"
curl -sf "$BASE/api/shop/barbearia-do-ze" | grep -q '"theme":"marinho"' || fail "tema padrão deveria ser marinho"
curl -sf -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/settings" -H 'Content-Type: application/json' \
  -d '{"theme":"creme"}' | grep -q '"theme":"creme"' || fail "salvar paleta creme"
curl -sf "$BASE/api/shop/barbearia-do-ze" | grep -q '"theme":"creme"' || fail "página pública com paleta creme"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/settings" \
  -H 'Content-Type: application/json' -d '{"theme":"roxo-neon"}')
[ "$CODE" = "400" ] || fail "paleta inválida retornou $CODE (esperado 400)"
curl -sf "$BASE/api/shop/barbearia-do-ze" | grep -q '"theme":"creme"' || fail "paleta deveria continuar creme após recusa"
curl -sf "$BASE/painel" > "$TMP/painel-paleta.html" || fail "HTML painel (paleta)"
grep -q 'id="paletteGrid"' "$TMP/painel-paleta.html" || fail "grade de paletas no painel"
grep -q 'Cor de fundo da sua página' "$TMP/painel-paleta.html" || fail "título da paleta no painel"
grep -q 'Marinho escuro' "$TMP/painel-paleta.html" || fail "opção marinho (fundo atual) na paleta"
grep -q 'Creme terracota' "$TMP/painel-paleta.html" || fail "opção creme na paleta"
grep -q 'id="previewWrap"' "$TMP/painel-paleta.html" || fail "prévia ao vivo no painel"
curl -sf "$BASE/barbearia-do-ze" | grep -q 'applyTheme(shop.theme)' || fail "página pública aplica a paleta"
curl -sf "$BASE/style.css" > "$TMP/style-temas.css" || fail "CSS dos temas"
for TEMA in marinho creme grafite verde vinho ceu; do
  grep -q "data-theme=\"$TEMA\"" "$TMP/style-temas.css" || fail "variáveis da paleta $TEMA no CSS"
done
grep -q 'Bebas Neue' "$TMP/style-temas.css" || fail "fonte Bebas Neue no CSS"
# volta ao fundo escuro padrão
curl -sf -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/settings" -H 'Content-Type: application/json' \
  -d '{"theme":"marinho"}' > /dev/null || fail "voltar paleta marinho"

echo "33) Pausa de almoço: horários do almoço riscados e agendar no almoço é recusado"
curl -sf -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/settings" -H 'Content-Type: application/json' \
  -d '{"lunch_start":"12:00","lunch_end":"13:00"}' | grep -q '"lunch_start":"12:00"' || fail "salvar almoço"
curl -sf "$BASE/api/shop/barbearia-do-ze" | grep -q '"lunch_end":"13:00"' || fail "almoço na página pública"
# DATE3 = quarta-feira depois do DATE2, dia limpo para o teste do almoço
DATE3=$(node -e "const d=new Date('$DATE2'+'T12:00:00'); d.setDate(d.getDate()+1); console.log(d.toISOString().slice(0,10))")
curl -sf "$BASE/api/shop/barbearia-do-ze/slots?service_id=$SERVICE_ID&professional_id=$PRO_ID&date=$DATE3" \
  > "$TMP/slots-almoco.json" || fail "slots com almoço"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/slots-almoco.json', 'utf8'));
const g = (t) => d.grid.find((x) => x.time === t);
if (!g('11:30') || g('11:30').available !== true) { console.error('11:30 (termina 12:00) deveria estar livre'); process.exit(1); }
for (const t of ['12:00', '12:30']) {
  if (!g(t) || g(t).available !== false) { console.error(t + ' deveria estar riscado (almoço)'); process.exit(1); }
  if (d.slots.includes(t)) { console.error(t + ' não deveria estar livre'); process.exit(1); }
}
if (!g('13:00') || g('13:00').available !== true) { console.error('13:00 deveria estar livre'); process.exit(1); }
" || fail "grade com pausa de almoço"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/shop/barbearia-do-ze/book" \
  -H 'Content-Type: application/json' \
  -d "{\"service_id\":$SERVICE_ID,\"professional_id\":$PRO_ID,\"date\":\"$DATE3\",\"start_time\":\"12:00\",\"client_name\":\"Cliente Almoço\",\"client_whatsapp\":\"(62) 90000-0000\"}")
[ "$CODE" = "409" ] || fail "agendar no almoço retornou $CODE (esperado 409)"
# almoço inválido (fim antes do começo) é recusado; desligar o almoço libera 12:00
CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/settings" \
  -H 'Content-Type: application/json' -d '{"lunch_start":"13:00","lunch_end":"12:00"}')
[ "$CODE" = "400" ] || fail "almoço inválido retornou $CODE (esperado 400)"
curl -sf -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/settings" -H 'Content-Type: application/json' \
  -d '{"lunch_start":null,"lunch_end":null}' > /dev/null || fail "desligar almoço"
curl -sf "$BASE/api/shop/barbearia-do-ze/slots?service_id=$SERVICE_ID&professional_id=$PRO_ID&date=$DATE3" \
  | grep -q '"12:00"' || fail "12:00 deveria voltar após desligar o almoço"

echo "34) Faltou e Reativar: status muda, horário libera e volta; observação editável pelo dono"
BOOK34=$(curl -sf -X POST "$BASE/api/shop/barbearia-do-ze/book" -H 'Content-Type: application/json' \
  -d "{\"service_id\":$SERVICE_ID,\"professional_id\":$PRO_ID,\"date\":\"$DATE3\",\"start_time\":\"10:00\",\"client_name\":\"Cliente Faltou\",\"client_whatsapp\":\"(62) 91111-1111\"}") \
  || fail "agendar para faltou"
APPT34_ID=$(echo "$BOOK34" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).id))")
echo "$BOOK34" | grep -q '"professional_name"' || fail "confirmação com nome do profissional: $BOOK34"
echo "$BOOK34" | grep -q '"shop_name":"Barbearia do Zé"' || fail "confirmação com nome da loja: $BOOK34"
curl -sf -b "$TMP/cookies.txt" -X PATCH "$BASE/api/painel/appointments/$APPT34_ID" \
  -H 'Content-Type: application/json' -d '{"status":"faltou"}' | grep -q '"ok":true' || fail "marcar faltou"
curl -sf -b "$TMP/cookies.txt" "$BASE/api/painel/agenda?from=$DATE3&to=$DATE3" > "$TMP/agenda34.json" || fail "agenda faltou"
node -e "
const a = JSON.parse(require('fs').readFileSync('$TMP/agenda34.json', 'utf8')).appointments
  .find((x) => x.client_name === 'Cliente Faltou');
if (!a || a.status !== 'faltou') { console.error('status deveria ser faltou:', a && a.status); process.exit(1); }
" || fail "status faltou na agenda"
# faltou libera o horário para outro cliente
curl -sf "$BASE/api/shop/barbearia-do-ze/slots?service_id=$SERVICE_ID&professional_id=$PRO_ID&date=$DATE3" \
  > "$TMP/slots34.json" || fail "slots após faltou"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/slots34.json', 'utf8'));
if (!d.slots.includes('10:00')) { console.error('10:00 deveria liberar após faltou'); process.exit(1); }
" || fail "horário liberado após faltou"
# reativar + editar observação pelo dono
curl -sf -b "$TMP/cookies.txt" -X PATCH "$BASE/api/painel/appointments/$APPT34_ID" \
  -H 'Content-Type: application/json' -d '{"status":"agendado","notes":"Ligar antes para confirmar"}' \
  | grep -q '"ok":true' || fail "reativar com observação"
curl -sf -b "$TMP/cookies.txt" "$BASE/api/painel/agenda?from=$DATE3&to=$DATE3" > "$TMP/agenda34b.json" || fail "agenda reativado"
node -e "
const a = JSON.parse(require('fs').readFileSync('$TMP/agenda34b.json', 'utf8')).appointments
  .find((x) => x.client_name === 'Cliente Faltou');
if (!a || a.status !== 'agendado') { console.error('deveria ter reativado:', a && a.status); process.exit(1); }
if (a.notes !== 'Ligar antes para confirmar') { console.error('observação do dono:', a.notes); process.exit(1); }
" || fail "reativar + observação do dono"
# painel tem os cards e ações do espaço
curl -sf "$BASE/painel" > "$TMP/painel-agenda.html" || fail "HTML painel (agenda)"
for TRECHO in 'Painel do dono' 'Horários do dia' 'Valor previsto' 'Cancelados' 'Ir para' \
    'Sem observação — adicionar' 'Faltou' 'Reativar' 'Confirmar cancelamento' 'appt-card'; do
  grep -q "$TRECHO" "$TMP/painel-agenda.html" || fail "painel sem: $TRECHO"
done
grep -q '<table' "$TMP/painel-agenda.html" && fail "agenda ainda é tabela (deveria ser cards)"

echo "35) Excluir serviço/profissional some do painel e da página; desligado só some da página"
SVC35=$(curl -sf -b "$TMP/cookies.txt" -X POST "$BASE/api/painel/services" -H 'Content-Type: application/json' \
  -d '{"name":"Temporário","price_cents":1000,"duration_min":10}') || fail "criar serviço temporário"
SVC35_ID=$(echo "$SVC35" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).id))")
curl -sf -b "$TMP/cookies.txt" -X DELETE "$BASE/api/painel/services/$SVC35_ID" > /dev/null || fail "excluir serviço"
curl -sf -b "$TMP/cookies.txt" "$BASE/api/painel/me" | grep -q 'Temporário' \
  && fail "serviço excluído ainda aparece no painel"
curl -sf "$BASE/api/shop/barbearia-do-ze" | grep -q 'Temporário' \
  && fail "serviço excluído ainda aparece na página pública"
# desligado (active=0): fica no painel, some da página
curl -sf -b "$TMP/cookies.txt" -X POST "$BASE/api/painel/services" -H 'Content-Type: application/json' \
  -d '{"name":"Desligado Teste","price_cents":1000,"duration_min":10,"active":0}' > /dev/null || fail "criar serviço desligado"
curl -sf -b "$TMP/cookies.txt" "$BASE/api/painel/me" | grep -q 'Desligado Teste' \
  || fail "serviço desligado deveria ficar no painel"
curl -sf "$BASE/api/shop/barbearia-do-ze" | grep -q 'Desligado Teste' \
  && fail "serviço desligado não deveria aparecer na página pública"
PRO35=$(curl -sf -b "$TMP/cookies.txt" -X POST "$BASE/api/painel/professionals" -H 'Content-Type: application/json' \
  -d '{"name":"Temporário Pro","role":"Barbeiro"}') || fail "criar profissional temporário"
PRO35_ID=$(echo "$PRO35" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).id))")
curl -sf -b "$TMP/cookies.txt" -X DELETE "$BASE/api/painel/professionals/$PRO35_ID" > /dev/null || fail "excluir profissional"
curl -sf -b "$TMP/cookies.txt" "$BASE/api/painel/me" | grep -q 'Temporário Pro' \
  && fail "profissional excluído ainda aparece no painel"
curl -sf "$BASE/painel" > "$TMP/painel-servicos.html" || fail "HTML painel (serviços/equipe)"
for TRECHO in '+ Novo serviço' '+ Novo profissional' 'Salvar serviço' 'Confirmar exclusão' 'desligado'; do
  grep -q "$TRECHO" "$TMP/painel-servicos.html" || fail "painel sem: $TRECHO"
done

echo "36) Fuso America/Sao_Paulo: horário de hoje que já passou (no fuso da loja) não marca"
# barbearia nova aberta o dia todo para o teste não depender do relógio
curl -sf -c "$TMP/cookies2.txt" -X POST "$BASE/api/signup" -H 'Content-Type: application/json' \
  -d '{"name":"Barbearia Fuso","slug":"barbearia-fuso","email":"fuso@exemplo.com","password":"senha-teste-123","whatsapp":"62 98888-0001","plan":"mensal","card":{"number":"4242 4242 4242 4242","holder_name":"JOSE TESTE","expiry":"12/30","cvv":"123"}}' \
  > /dev/null || fail "signup barbearia fuso"
curl -sf -b "$TMP/cookies2.txt" -X PUT "$BASE/api/painel/settings" -H 'Content-Type: application/json' \
  -d '{"slot_interval_min":60,"open_time":"00:00","close_time":"23:00","closed_weekdays":[]}' \
  > /dev/null || fail "abrir barbearia fuso o dia todo"
SHOP36=$(curl -sf "$BASE/api/shop/barbearia-fuso") || fail "shop fuso"
SVC36_ID=$(echo "$SHOP36" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).services[0].id))")
PRO36_ID=$(echo "$SHOP36" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).professionals[0].id))")
TODAY_SP=$(node -e "console.log(new Date().toLocaleDateString('en-CA',{timeZone:'America/Sao_Paulo'}))")
curl -sf "$BASE/api/shop/barbearia-fuso/slots?service_id=$SVC36_ID&professional_id=$PRO36_ID&date=$TODAY_SP" \
  > "$TMP/slots-fuso.json" || fail "slots de hoje (fuso)"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/slots-fuso.json', 'utf8'));
const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  .formatToParts(new Date());
const v = Object.fromEntries(parts.map((x) => [x.type, x.value]));
const nowMin = Number(v.hour) * 60 + Number(v.minute);
for (const g of d.grid) {
  const [h, m] = g.time.split(':').map(Number);
  const start = h * 60 + m;
  if (start <= nowMin && g.available) {
    console.error(g.time + ' já passou em America/Sao_Paulo (' + v.hour + ':' + v.minute + ') mas aparece livre');
    process.exit(1);
  }
  if (start > nowMin + 60 && !g.available) {
    console.error(g.time + ' é futuro em America/Sao_Paulo mas aparece riscado');
    process.exit(1);
  }
}
" || fail "grade de hoje no fuso da loja"
# agendar hoje num horário que já passou no fuso da loja é recusado (se já passou da 1h)
PAST_HOUR=$(node -e "
const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
const h = Number(parts.find((x) => x.type === 'hour').value);
console.log(h >= 1 ? String(h - 1).padStart(2, '0') + ':00' : '');
")
if [ -n "$PAST_HOUR" ]; then
  CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/shop/barbearia-fuso/book" \
    -H 'Content-Type: application/json' \
    -d "{\"service_id\":$SVC36_ID,\"professional_id\":$PRO36_ID,\"date\":\"$TODAY_SP\",\"start_time\":\"$PAST_HOUR\",\"client_name\":\"Cliente Passado\",\"client_whatsapp\":\"(62) 90000-0001\"}")
  [ "$CODE" = "409" ] || fail "agendar hoje às $PAST_HOUR (já passou no fuso da loja) retornou $CODE (esperado 409)"
fi

echo "37) Confirmação e página do cliente iguais ao espaço (textos e estrutura)"
curl -sf "$BASE/barbearia-do-ze" > "$TMP/agendar-final.html" || fail "HTML página pública (final)"
for TRECHO in 'Horário marcado!' 'Marcar outro horário' 'Chegue uns 5 minutos antes' \
    'Horário riscado já está ocupado' 'Abrindo a barbearia' 'Seus dados' 'Observação (opcional)'; do
  grep -q "$TRECHO" "$TMP/agendar-final.html" || fail "página do cliente sem: $TRECHO"
done
grep -q 'id="doneMapsLink"' "$TMP/agendar-final.html" || fail "rota na confirmação"
grep -q 'fonts.googleapis.com' "$TMP/agendar-final.html" || fail "fontes Archivo/Bebas na página"
curl -sf "$BASE/" | grep -q 'Seu cliente agenda sozinho' || fail "hero da landing"
curl -sf "$BASE/" | grep -q 'Como funciona' || fail "como funciona na landing"

echo "38) Revisão 31/12: painel atualiza sozinho, validações da prévia, logo centralizada sem clique pro cliente"
curl -sf "$BASE/painel" > "$TMP/painel-38.html" || fail "HTML painel (38)"
curl -sf "$BASE/barbearia-do-ze" > "$TMP/agendar-38.html" || fail "HTML página pública (38)"
curl -sf "$BASE/style.css" > "$TMP/style-38.css" || fail "style.css (38)"
# agenda do dono atualiza automaticamente (polling + foco), com aviso de novo agendamento
grep -q 'startAgendaAutoRefresh' "$TMP/painel-38.html" || fail "atualização automática da agenda"
grep -q 'setInterval(refreshAgendaAuto, 25000)' "$TMP/painel-38.html" || fail "polling da agenda"
grep -q 'visibilitychange' "$TMP/painel-38.html" || fail "atualizar ao voltar o foco"
grep -q 'Novo agendamento:' "$TMP/painel-38.html" || fail "aviso de novo agendamento"
grep -q 'agendaUserBusy' "$TMP/painel-38.html" || fail "não atualizar por cima de edição aberta"
# painel deslogado não mostra a casca vazia antes do login
grep -q 'id="painelShell" style="display:none"' "$TMP/painel-38.html" || fail "casca do painel escondida até confirmar sessão"
grep -q 'Abrindo seu painel' "$TMP/painel-38.html" || fail "carregamento do painel"
# prévia valida Instagram/WhatsApp igual ao servidor (sem botão quebrado)
grep -q 'normalizeInstagramClient' "$TMP/painel-38.html" || fail "prévia valida Instagram"
grep -q 'normalizeWhatsappClient' "$TMP/painel-38.html" || fail "prévia valida WhatsApp com DDD"
grep -q 'Informe o número com DDD, ex.: 62 99999-1234' "$TMP/painel-38.html" || fail "erro claro de WhatsApp sem DDD"
# WhatsApp do estabelecimento sem DDD é recusado pelo servidor também
CODE=$(curl -s -o "$TMP/whats-sem-ddd.json" -w '%{http_code}' -b "$TMP/cookies.txt" -X PUT "$BASE/api/painel/profile" \
  -H 'Content-Type: application/json' -d '{"whatsapp":"99999-1234"}')
[ "$CODE" = "400" ] || fail "whatsapp sem DDD retornou $CODE (esperado 400)"
grep -q 'com DDD' "$TMP/whats-sem-ddd.json" || fail "mensagem do whatsapp sem DDD"
# endereço uma vez só na prévia: botão azul com o endereço, sem "Ver rota"
grep -q 'Ver rota no Google Maps' "$TMP/painel-38.html" && fail "prévia não deveria escrever rota"
grep -q 'Testar rota no Google Maps' "$TMP/painel-38.html" || fail "botão de testar rota do dono continua"
# preço zero pede confirmação em dois tempos
grep -q 'Preço zero — serviço grátis?' "$TMP/painel-38.html" || fail "confirmação de preço zero"
grep -q 'Sim, é grátis' "$TMP/painel-38.html" || fail "confirmar serviço grátis"
# paleta marinho sem dizer "o fundo atual"
grep -q 'O fundo atual' "$TMP/painel-38.html" && fail "descrição da paleta marinho desatualizada"
# logo centralizada em todas as páginas; na do cliente, sem clique
grep -q 'grid-template-columns:1fr auto 1fr' "$TMP/style-38.css" || fail "logo centralizada no topo"
grep -q 'class="logo logo-static"' "$TMP/agendar-38.html" || fail "logo sem clique na página do cliente"
grep -q '<a class="logo"' "$TMP/agendar-38.html" && fail "logo do cliente não pode ser link"
# nome longo de profissional não sobrepõe o círculo da inicial
grep -q 'class="pro-text"' "$TMP/agendar-38.html" || fail "texto do profissional com largura própria"
grep -q '.pro-text{min-width:0}' "$TMP/style-38.css" || fail "CSS do nome longo do profissional"
# "Marcar outro horário" limpa nome e WhatsApp do cliente anterior
grep -q "clientName').value = ''" "$TMP/agendar-38.html" || fail "limpar nome ao marcar outro horário"
grep -q "clientWhatsapp').value = ''" "$TMP/agendar-38.html" || fail "limpar WhatsApp ao marcar outro horário"

echo "39) Admin sem ADMIN_PASSWORD fica desabilitado (503) com instrução de como ativar"
env -u ADMIN_PASSWORD DB_PATH="$TMP/test-sem-admin.db" PORT=3457 node server.js > "$TMP/server2.log" 2>&1 &
SERVER2_PID=$!
sleep 1
CODE=$(curl -s -o "$TMP/admin-off.json" -w '%{http_code}' "http://localhost:3457/api/admin/overview")
[ "$CODE" = "503" ] || fail "admin sem senha retornou $CODE (esperado 503)"
grep -q 'ADMIN_PASSWORD' "$TMP/admin-off.json" || fail "instrução de como ativar o admin"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:3457/api/admin/login" \
  -H 'Content-Type: application/json' -d '{"password":"qualquer-coisa"}')
[ "$CODE" = "503" ] || fail "login admin desabilitado retornou $CODE (esperado 503)"
curl -sf "http://localhost:3457/admin" | grep -q 'Administrador desabilitado' || fail "página /admin desabilitada"
kill $SERVER2_PID 2>/dev/null

echo "40) Admin: login errado recusa (401), certo entra e lista as barbearias"
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/admin/overview")
[ "$CODE" = "401" ] || fail "overview sem login retornou $CODE (esperado 401)"
CODE=$(curl -s -o "$TMP/admin-login-err.json" -w '%{http_code}' -X POST "$BASE/api/admin/login" \
  -H 'Content-Type: application/json' -d '{"password":"senha-errada"}')
[ "$CODE" = "401" ] || fail "login admin errado retornou $CODE (esperado 401)"
grep -q 'incorreta' "$TMP/admin-login-err.json" || fail "erro claro de senha do admin"
curl -sf -c "$TMP/admin-cookies.txt" -X POST "$BASE/api/admin/login" \
  -H 'Content-Type: application/json' -d '{"password":"senha-admin-teste-123"}' \
  | grep -q '"ok":true' || fail "login admin certo"
curl -sf -b "$TMP/admin-cookies.txt" "$BASE/api/admin/overview" > "$TMP/admin-overview.json" || fail "overview admin"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/admin-overview.json', 'utf8'));
const ze = d.shops.find((s) => s.slug === 'barbearia-do-ze');
if (!ze) { console.error('barbearia-do-ze não listada no admin'); process.exit(1); }
if (ze.effective_status !== 'trial') { console.error('status esperado trial:', ze.effective_status); process.exit(1); }
if (!(ze.appointments_total >= 1)) { console.error('contagem de agendamentos:', ze.appointments_total); process.exit(1); }
if (d.summary.total_shops < 1 || d.settings.price_monthly_cents !== 3900) {
  console.error('resumo/preço padrão inesperado:', JSON.stringify(d.summary), JSON.stringify(d.settings));
  process.exit(1);
}
" || fail "overview do admin (lista, resumo, preço padrão da landing)"
curl -sf "$BASE/admin" > "$TMP/admin.html" || fail "HTML /admin"
for TRECHO in 'Painel do administrador' 'Ativar 30 dias' 'Ativar 365 dias' 'dias de teste' \
    'Histórico de pagamentos' 'Configurações de cobrança' 'ADMIN_PASSWORD' 'Receita mensal estimada'; do
  grep -q "$TRECHO" "$TMP/admin.html" || fail "página /admin sem: $TRECHO"
done
ZE_ID=$(node -e "const d=JSON.parse(require('fs').readFileSync('$TMP/admin-overview.json','utf8'));console.log(d.shops.find(s=>s.slug==='barbearia-do-ze').id)")

echo "41) Admin ativa 30 dias: status vira ativo, vencimento soma e histórico registra"
curl -sf -b "$TMP/admin-cookies.txt" -X POST "$BASE/api/admin/shops/$ZE_ID/action" \
  -H 'Content-Type: application/json' \
  -d '{"action":"ativar_30","amount_cents":3900,"note":"Pix de teste"}' > "$TMP/admin-ativar.json" || fail "ativar 30 dias"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/admin-ativar.json', 'utf8'));
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const min = new Date(today + 'T12:00:00Z'); min.setUTCDate(min.getUTCDate() + 30);
if (d.plan_status !== 'ativo') { console.error('status após ativar:', d.plan_status); process.exit(1); }
if (!(d.paid_until >= min.toISOString().slice(0, 10))) {
  console.error('paid_until deveria ser hoje+30 ou mais (não perde o teste):', d.paid_until);
  process.exit(1);
}
" || fail "ativação de 30 dias (status/vencimento)"
curl -sf -b "$TMP/admin-cookies.txt" "$BASE/api/admin/overview" > "$TMP/admin-overview2.json" || fail "overview após ativar"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/admin-overview2.json', 'utf8'));
const ze = d.shops.find((s) => s.slug === 'barbearia-do-ze');
if (ze.effective_status !== 'ativo') { console.error('ze deveria estar ativa:', ze.effective_status); process.exit(1); }
if (d.summary.active < 1 || d.summary.monthly_revenue_estimate_cents < 3900) {
  console.error('receita estimada:', JSON.stringify(d.summary)); process.exit(1);
}
const pay = d.payments.find((p) => p.shop_slug === 'barbearia-do-ze' && p.kind === 'mensal');
if (!pay || pay.amount_cents !== 3900 || pay.days !== 30 || !pay.paid_until_after) {
  console.error('histórico de pagamento não registrado:', JSON.stringify(d.payments)); process.exit(1);
}
if (d.summary.received_month_cents < 3900) { console.error('recebido no mês:', d.summary.received_month_cents); process.exit(1); }
" || fail "histórico e receita após ativação"

echo "42) Admin marca vencido: página pública recusa agendamento e dono vê aviso de renovação"
curl -sf -b "$TMP/admin-cookies.txt" -X POST "$BASE/api/admin/shops/$ZE_ID/action" \
  -H 'Content-Type: application/json' -d '{"action":"marcar_vencido"}' \
  | grep -q '"plan_status":"vencido"' || fail "marcar vencido"
CODE=$(curl -s -o "$TMP/book-vencido.json" -w '%{http_code}' -X POST "$BASE/api/shop/barbearia-do-ze/book" \
  -H 'Content-Type: application/json' \
  -d "{\"service_id\":$SERVICE_ID,\"professional_id\":$PRO_ID,\"date\":\"$DATE\",\"start_time\":\"16:00\",\"client_name\":\"Cliente Vencido\",\"client_whatsapp\":\"(62) 90000-0002\"}")
[ "$CODE" = "403" ] || fail "agendar com plano vencido retornou $CODE (esperado 403)"
grep -q 'assinatura vencida' "$TMP/book-vencido.json" || fail "mensagem de assinatura vencida"
curl -sf -b "$TMP/cookies.txt" "$BASE/api/painel/me" > "$TMP/me-vencido.json" || fail "me vencido"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/me-vencido.json', 'utf8'));
if (!d.plan_info || d.plan_info.effective_status !== 'vencido') {
  console.error('plan_info vencido:', JSON.stringify(d.plan_info)); process.exit(1);
}
if (!d.plan_info.banner || d.plan_info.banner.level !== 'danger'
    || !/pausada/.test(d.plan_info.banner.text)) {
  console.error('aviso de plano vencido no painel do dono:', JSON.stringify(d.plan_info.banner));
  process.exit(1);
}
" || fail "aviso de vencido no painel do dono"
grep -q 'planBanner' "$TMP/painel-38.html" || fail "banner de plano no HTML do painel"
grep -q 'bannerAssinaturaBtn' "$TMP/painel-38.html" || fail "faixa de aviso aponta para a aba Assinatura"

echo "43) Configurações de cobrança: WhatsApp de renovação aparece no aviso do dono"
curl -sf -b "$TMP/admin-cookies.txt" -X PUT "$BASE/api/admin/settings" \
  -H 'Content-Type: application/json' \
  -d '{"price_monthly_cents":3900,"price_annual_cents":35900,"renew_whatsapp":"62 98888-7777","renew_text":"Chama no WhatsApp e paga via Pix."}' \
  | grep -q '5562988887777' || fail "salvar configurações de cobrança"
curl -sf -b "$TMP/cookies.txt" "$BASE/api/painel/me" > "$TMP/me-renovar.json" || fail "me renovar"
grep -q 'wa.me/5562988887777' "$TMP/me-renovar.json" || fail "botão WhatsApp de renovação com o número configurado"
grep -q 'aba Assinatura' "$TMP/me-renovar.json" || fail "aviso vencido aponta para a aba Assinatura"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$TMP/admin-cookies.txt" -X PUT "$BASE/api/admin/settings" \
  -H 'Content-Type: application/json' -d '{"renew_whatsapp":"98888-7777"}')
[ "$CODE" = "400" ] || fail "whatsapp de renovação sem DDD retornou $CODE (esperado 400)"

echo "44) Reativar volta ao período vigente e a página pública aceita de novo"
curl -sf -b "$TMP/admin-cookies.txt" -X POST "$BASE/api/admin/shops/$ZE_ID/action" \
  -H 'Content-Type: application/json' -d '{"action":"reativar"}' \
  | grep -q '"plan_status":"ativo"' || fail "reativar plano"
curl -sf "$BASE/api/shop/barbearia-do-ze" | grep -q '"active":true' || fail "página pública ativa após reativar"

echo "45) Estender teste de uma barbearia nova e aviso de teste acabando"
curl -sf -c "$TMP/cookies2.txt" -X POST "$BASE/api/signup" -H 'Content-Type: application/json' \
  -d '{"name":"Barbearia Nova","slug":"barbearia-nova","email":"nova@exemplo.com","password":"senha-teste-456","whatsapp":"62 97777-6666","plan":"mensal","card":{"number":"4242 4242 4242 4242","holder_name":"JOSE TESTE","expiry":"12/30","cvv":"123"}}' \
  | grep -q '"slug":"barbearia-nova"' || fail "signup barbearia nova"
curl -sf -b "$TMP/admin-cookies.txt" "$BASE/api/admin/overview" > "$TMP/admin-overview3.json" || fail "overview 3"
NOVA_ID=$(node -e "const d=JSON.parse(require('fs').readFileSync('$TMP/admin-overview3.json','utf8'));console.log(d.shops.find(s=>s.slug==='barbearia-nova').id)")
ANTES=$(node -e "const d=JSON.parse(require('fs').readFileSync('$TMP/admin-overview3.json','utf8'));console.log(d.shops.find(s=>s.slug==='barbearia-nova').trial_ends_at)")
curl -sf -b "$TMP/admin-cookies.txt" -X POST "$BASE/api/admin/shops/$NOVA_ID/action" \
  -H 'Content-Type: application/json' -d '{"action":"estender_teste_7"}' > "$TMP/admin-teste.json" || fail "estender teste"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/admin-teste.json', 'utf8'));
const antes = new Date('$ANTES' + 'T12:00:00Z'); antes.setUTCDate(antes.getUTCDate() + 7);
if (d.trial_ends_at !== antes.toISOString().slice(0, 10)) {
  console.error('teste deveria estender 7 dias do vencimento atual:', d.trial_ends_at, 'esperado', antes.toISOString().slice(0, 10));
  process.exit(1);
}
" || fail "extensão de teste soma do vencimento atual"
# força o fim do teste para amanhã e confere o aviso no painel do dono
AMANHA=$(node -e "const d=new Date(new Date().toLocaleDateString('en-CA',{timeZone:'America/Sao_Paulo'})+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+1);console.log(d.toISOString().slice(0,10))")
DB_PATH="$DB_PATH" AMANHA="$AMANHA" node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.DB_PATH);
db.prepare('UPDATE shops SET trial_ends_at = ? WHERE slug = ?').run(process.env.AMANHA, 'barbearia-nova');
"
curl -sf -b "$TMP/cookies2.txt" "$BASE/api/painel/me" > "$TMP/me-teste.json" || fail "me teste acabando"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/me-teste.json', 'utf8'));
if (!d.plan_info.banner || d.plan_info.banner.level !== 'warn'
    || !/Teste grátis até/.test(d.plan_info.banner.title)) {
  console.error('aviso de teste acabando:', JSON.stringify(d.plan_info)); process.exit(1);
}
" || fail "aviso de teste acabando no painel do dono"

echo "46) Suporte do admin abre o painel da barbearia somente leitura"
curl -sf -b "$TMP/admin-cookies.txt" -c "$TMP/suporte-cookies.txt" \
  -X POST "$BASE/api/admin/shops/$ZE_ID/support" | grep -q '"/painel"' || fail "abrir suporte"
curl -sf -b "$TMP/suporte-cookies.txt" "$BASE/api/painel/me" > "$TMP/me-suporte.json" || fail "me suporte"
grep -q '"support":true' "$TMP/me-suporte.json" || fail "flag de suporte no painel"
CODE=$(curl -s -o "$TMP/suporte-patch.json" -w '%{http_code}' -b "$TMP/suporte-cookies.txt" \
  -X PATCH "$BASE/api/painel/services/$SERVICE_ID" -H 'Content-Type: application/json' \
  -d '{"name":"Alterado pelo suporte"}')
[ "$CODE" = "403" ] || fail "alteração em modo suporte retornou $CODE (esperado 403)"
grep -q 'somente leitura' "$TMP/suporte-patch.json" || fail "mensagem de somente leitura"

echo "47) Excluir barbearia exige o nome exato e mantém o histórico"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$TMP/admin-cookies.txt" \
  -X POST "$BASE/api/admin/shops/$NOVA_ID/action" -H 'Content-Type: application/json' \
  -d '{"action":"excluir","confirm_name":"nome errado"}')
[ "$CODE" = "400" ] || fail "excluir com nome errado retornou $CODE (esperado 400)"
curl -sf -b "$TMP/admin-cookies.txt" -X POST "$BASE/api/admin/shops/$NOVA_ID/action" \
  -H 'Content-Type: application/json' -d '{"action":"excluir","confirm_name":"Barbearia Nova"}' \
  | grep -q '"deleted":true' || fail "excluir barbearia"
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/shop/barbearia-nova")
[ "$CODE" = "404" ] || fail "barbearia excluída retornou $CODE (esperado 404)"
curl -sf -b "$TMP/admin-cookies.txt" "$BASE/api/admin/overview" > "$TMP/admin-overview4.json" || fail "overview 4"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/admin-overview4.json', 'utf8'));
if (d.shops.some((s) => s.slug === 'barbearia-nova')) { console.error('excluída ainda listada'); process.exit(1); }
const hist = d.payments.find((p) => p.shop_slug === 'barbearia-nova' && p.kind === 'teste');
if (!hist || hist.shop_id !== null) { console.error('histórico deveria ficar sem vínculo:', JSON.stringify(hist)); process.exit(1); }
" || fail "exclusão mantém histórico sem vínculo"

echo "48) Cadastro duplicado: e-mail repetido e telefone repetido (outra máscara) são recusados"
CODE=$(curl -s -o "$TMP/dup-email.json" -w '%{http_code}' -X POST "$BASE/api/signup" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Outra Barbearia","slug":"outra-barbearia","email":"ZE@exemplo.com","password":"senha-teste-123","whatsapp":"62 97777-0001"}')
[ "$CODE" = "409" ] || fail "e-mail repetido retornou $CODE (esperado 409)"
grep -q 'Este e-mail já está cadastrado' "$TMP/dup-email.json" || fail "mensagem de e-mail já cadastrado"
grep -q 'Entre na sua conta e renove' "$TMP/dup-email.json" || fail "orientação de entrar e renovar (e-mail)"
CODE=$(curl -s -o "$TMP/dup-fone.json" -w '%{http_code}' -X POST "$BASE/api/signup" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Outra Barbearia","slug":"outra-barbearia","email":"outra@exemplo.com","password":"senha-teste-123","whatsapp":"+55 (62) 99999-0001"}')
[ "$CODE" = "409" ] || fail "telefone repetido com outra máscara retornou $CODE (esperado 409)"
grep -q 'Este telefone já está cadastrado' "$TMP/dup-fone.json" || fail "mensagem de telefone já cadastrado"
CODE=$(curl -s -o "$TMP/sem-fone.json" -w '%{http_code}' -X POST "$BASE/api/signup" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Sem Telefone","slug":"sem-telefone","email":"semfone@exemplo.com","password":"senha-teste-123"}')
[ "$CODE" = "400" ] || fail "cadastro sem WhatsApp do dono retornou $CODE (esperado 400)"
grep -q 'Informe seu WhatsApp com DDD' "$TMP/sem-fone.json" || fail "mensagem de WhatsApp obrigatório"
curl -sf -X POST "$BASE/api/signup" -H 'Content-Type: application/json' \
  -d '{"name":"Barbearia Livre","slug":"barbearia-livre","email":"livre@exemplo.com","password":"senha-teste-123","whatsapp":"62 96666-0001","plan":"mensal","card":{"number":"4242 4242 4242 4242","holder_name":"JOSE TESTE","expiry":"12/30","cvv":"123"}}' \
  > "$TMP/signup-livre.json" || fail "cadastro com e-mail e telefone novos"
grep -q '"plan_status":"trial"' "$TMP/signup-livre.json" || fail "conta nova ganha o teste grátis"
grep -q '"trial_used":false' "$TMP/signup-livre.json" || fail "trial_used false para conta nova"
curl -sf "$BASE/criar-conta" > "$TMP/criar-conta.html" || fail "HTML criar conta"
grep -q 'Seu WhatsApp (com DDD)' "$TMP/criar-conta.html" || fail "campo WhatsApp do dono no criar conta"
grep -q 'teste grátis é uma vez só' "$TMP/criar-conta.html" || fail "aviso de teste uma vez só"
grep -q 'Cartão de crédito para o teste grátis' "$TMP/criar-conta.html" || fail "etapa do cartão no criar conta"
grep -q 'não cobramos nada agora' "$TMP/criar-conta.html" || fail "aviso de R\$ 0 no cadastro"

echo "49) Teste grátis é uma vez só: conta excluída não ganha outro teste com mesmo e-mail/telefone"
# a Barbearia Nova foi excluída no teste 47 (nova@exemplo.com / 62 97777-6666)
curl -sf -c "$TMP/cookies3.txt" -X POST "$BASE/api/signup" -H 'Content-Type: application/json' \
  -d '{"name":"Barbearia Nova De Novo","slug":"barbearia-nova-de-novo","email":"nova@exemplo.com","password":"senha-teste-789","whatsapp":"62 95555-0001","plan":"mensal","card":{"number":"4000 0000 0000 0002","holder_name":"JOSE TESTE","expiry":"12/30","cvv":"123"}}' \
  > "$TMP/signup-denovo.json" || fail "recadastro com e-mail que já usou o teste"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/signup-denovo.json', 'utf8'));
if (d.trial_used !== true || d.plan_status !== 'vencido') {
  console.error('recadastro deveria nascer vencido, sem teste:', JSON.stringify(d)); process.exit(1);
}
if (!/já usou o teste grátis/.test(d.message || '') || !/recusada/.test(d.message || '')) {
  console.error('mensagem de teste já usado:', d.message); process.exit(1);
}
" || fail "recadastro sem novo teste (e-mail)"
curl -sf "$BASE/api/shop/barbearia-nova-de-novo" | grep -q '"active":false' \
  || fail "página de quem já usou o teste nasce pausada até assinar"
curl -sf -b "$TMP/cookies3.txt" "$BASE/api/painel/me" > "$TMP/me-denovo.json" || fail "me recadastro"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/me-denovo.json', 'utf8'));
if (!d.plan_info.banner || d.plan_info.banner.level !== 'danger') {
  console.error('aviso para assinar no painel do recadastro:', JSON.stringify(d.plan_info)); process.exit(1);
}
" || fail "aviso de assinar para quem já usou o teste"
# mesmo telefone da conta excluída, e-mail novo: também sem teste
curl -sf -X POST "$BASE/api/signup" -H 'Content-Type: application/json' \
  -d '{"name":"Barbearia Telefone Velho","slug":"barbearia-telefone-velho","email":"telefonevelho@exemplo.com","password":"senha-teste-789","whatsapp":"(62) 97777-6666","plan":"mensal","card":{"number":"4242 4242 4242 4242","holder_name":"JOSE TESTE","expiry":"12/30","cvv":"123"}}' \
  > "$TMP/signup-fonevelho.json" || fail "recadastro com telefone que já usou o teste"
grep -q '"trial_used":true' "$TMP/signup-fonevelho.json" || fail "telefone que já usou o teste não ganha outro"
grep -q 'Este telefone já usou o teste grátis' "$TMP/signup-fonevelho.json" || fail "mensagem de telefone que já usou o teste"
grep -q '"plan_status":"ativo"' "$TMP/signup-fonevelho.json" || fail "recadastro com cartão bom cobra a primeira na hora e ativa"
# e o admin consegue ativar quem voltou e pagou (caminho do pagamento)
curl -sf -b "$TMP/admin-cookies.txt" "$BASE/api/admin/overview" > "$TMP/admin-overview5.json" || fail "overview 5"
DENOVO_ID=$(node -e "const d=JSON.parse(require('fs').readFileSync('$TMP/admin-overview5.json','utf8'));console.log(d.shops.find(s=>s.slug==='barbearia-nova-de-novo').id)")
curl -sf -b "$TMP/admin-cookies.txt" -X POST "$BASE/api/admin/shops/$DENOVO_ID/action" \
  -H 'Content-Type: application/json' -d '{"action":"ativar_30","amount_cents":3900}' \
  | grep -q '"plan_status":"ativo"' || fail "ativar quem voltou e pagou"
curl -sf "$BASE/api/shop/barbearia-nova-de-novo" | grep -q '"active":true' \
  || fail "página ativa depois de assinar"

echo "51) Assinatura: cadastro sem cartão é recusado; cartão inválido também; config simulada"
CODE=$(curl -s -o "$TMP/sem-cartao.json" -w '%{http_code}' -X POST "$BASE/api/signup" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Sem Cartao","slug":"sem-cartao","email":"semcartao@exemplo.com","password":"senha-teste-123","whatsapp":"62 94444-0001"}')
[ "$CODE" = "400" ] || fail "cadastro sem cartão retornou $CODE (esperado 400)"
grep -q 'Cadastre um cartão de crédito para começar o teste grátis' "$TMP/sem-cartao.json" \
  || fail "mensagem de cartão obrigatório no teste"
CODE=$(curl -s -o "$TMP/cartao-invalido.json" -w '%{http_code}' -X POST "$BASE/api/signup" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Cartao Invalido","slug":"cartao-invalido","email":"cartaoinvalido@exemplo.com","password":"senha-teste-123","whatsapp":"62 94444-0002","card":{"number":"4242 4242 4242 4241","holder_name":"JOSE TESTE","expiry":"12/30","cvv":"123"}}')
[ "$CODE" = "400" ] || fail "cartão fora do Luhn retornou $CODE (esperado 400)"
grep -q 'Número do cartão inválido' "$TMP/cartao-invalido.json" || fail "mensagem de cartão inválido"
curl -sf "$BASE/api/billing/config" > "$TMP/billing-config.json" || fail "config de cobrança"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/billing-config.json', 'utf8'));
if (d.simulated !== true || d.price_monthly_cents !== 3900 || d.price_annual_cents !== 35900) {
  console.error('config deveria ser simulada R\$39/R\$359:', JSON.stringify(d)); process.exit(1);
}
" || fail "config de cobrança simulada com preços padrão"

echo "52) Assinatura: cadastro com cartão cria teste de 14 dias sem cobrança"
curl -sf -c "$TMP/cookies4.txt" -X POST "$BASE/api/signup" -H 'Content-Type: application/json' \
  -d '{"name":"Assinatura Teste","slug":"assinatura-teste","email":"assinatura@exemplo.com","password":"senha-teste-123","whatsapp":"62 94444-0003","plan":"mensal","card":{"number":"4242 4242 4242 4242","holder_name":"JOSE TESTE","expiry":"12/30","cvv":"123"}}' \
  > "$TMP/signup-assinatura.json" || fail "signup com cartão"
grep -q '"plan_status":"trial"' "$TMP/signup-assinatura.json" || fail "cadastro com cartão entra no teste"
curl -sf -b "$TMP/cookies4.txt" "$BASE/api/painel/assinatura" > "$TMP/assinatura1.json" || fail "aba assinatura"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/assinatura1.json', 'utf8'));
if (d.effective_status !== 'trial' || d.charges.length !== 0) {
  console.error('teste não deveria ter cobrança:', JSON.stringify(d)); process.exit(1);
}
if (d.billing.card_last4 !== '4242' || d.billing.method !== 'cartao'
    || d.billing.next_charge_amount_cents !== 3900 || !d.billing.next_charge_at) {
  console.error('billing do teste:', JSON.stringify(d.billing)); process.exit(1);
}
const dias = Math.round((new Date(d.trial_ends_at) - new Date()) / 86400000);
if (dias < 13 || dias > 14) { console.error('teste deveria ser de 14 dias:', d.trial_ends_at); process.exit(1); }
" || fail "teste de 14 dias sem cobrança, cartão mascarado"
curl -sf -b "$TMP/cookies4.txt" "$BASE/painel" > "$TMP/painel-assinatura.html" || fail "HTML painel assinatura"
for TRECHO in 'data-tab="assinatura"' 'Sua assinatura do AgendaNaHora' 'Histórico de cobranças' 'planOptionAnual'; do
  grep -q "$TRECHO" "$TMP/painel-assinatura.html" || fail "painel sem aba Assinatura: $TRECHO"
done
# Pix antes da primeira mensalidade paga é recusado
CODE=$(curl -s -o "$TMP/pix-cedo.json" -w '%{http_code}' -b "$TMP/cookies4.txt" \
  -X POST "$BASE/api/painel/assinatura/metodo" -H 'Content-Type: application/json' \
  -d '{"method":"pix"}')
[ "$CODE" = "400" ] || fail "Pix antes da primeira paga retornou $CODE (esperado 400)"
grep -q 'depois da primeira mensalidade paga' "$TMP/pix-cedo.json" || fail "mensagem Pix só após primeira paga"
# trocar mensal -> anual -> mensal na aba (vale para a próxima cobrança)
curl -sf -b "$TMP/cookies4.txt" -X POST "$BASE/api/painel/assinatura/plano" \
  -H 'Content-Type: application/json' -d '{"plan":"anual"}' > "$TMP/plano-anual.json" \
  || fail "trocar para anual"
grep -q '"plan":"anual"' "$TMP/plano-anual.json" || fail "plano anual na aba Assinatura"
grep -q '"next_charge_amount_cents":35900' "$TMP/plano-anual.json" || fail "anual R\$ 359 na próxima cobrança"
curl -sf -b "$TMP/cookies4.txt" -X POST "$BASE/api/painel/assinatura/plano" \
  -H 'Content-Type: application/json' -d '{"plan":"mensal"}' > /dev/null || fail "voltar para mensal"

echo "53) Assinatura: cancelar no teste não cobra nada"
curl -sf -c "$TMP/cookies5.txt" -X POST "$BASE/api/signup" -H 'Content-Type: application/json' \
  -d '{"name":"Cancel Teste","slug":"cancel-teste","email":"cancel@exemplo.com","password":"senha-teste-123","whatsapp":"62 94444-0004","plan":"anual","card":{"number":"4242 4242 4242 4242","holder_name":"JOSE TESTE","expiry":"12/30","cvv":"123"}}' \
  > /dev/null || fail "signup cancel teste"
curl -sf -b "$TMP/cookies5.txt" -X POST "$BASE/api/painel/assinatura/cancelar" \
  | grep -q 'Nada será cobrado' || fail "cancelar no teste avisa que não cobra"
ONTEM=$(node -e "const d=new Date(new Date().toLocaleDateString('en-CA',{timeZone:'America/Sao_Paulo'})+'T12:00:00Z');d.setUTCDate(d.getUTCDate()-1);console.log(d.toISOString().slice(0,10))")
DB_PATH="$DB_PATH" ONTEM="$ONTEM" node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.DB_PATH);
db.prepare('UPDATE shops SET trial_ends_at = ? WHERE slug = ?').run(process.env.ONTEM, 'cancel-teste');
"
curl -sf -b "$TMP/cookies5.txt" "$BASE/api/painel/assinatura" > "$TMP/assinatura-cancel.json" \
  || fail "assinatura cancelada"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/assinatura-cancel.json', 'utf8'));
if (d.effective_status !== 'cancelado' || d.charges.length !== 0) {
  console.error('cancelado no teste não deveria cobrar:', JSON.stringify(d)); process.exit(1);
}
" || fail "cancelar no teste: sem cobrança e cancelado"
curl -sf "$BASE/api/shop/cancel-teste" | grep -q '"active":false' \
  || fail "página pausada após cancelar e acabar o teste"

echo "54) Assinatura: fim do teste sem cancelar cobra o cartão e ativa"
DB_PATH="$DB_PATH" ONTEM="$ONTEM" node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.DB_PATH);
db.prepare('UPDATE shops SET trial_ends_at = ? WHERE slug = ?').run(process.env.ONTEM, 'assinatura-teste');
"
curl -sf -b "$TMP/cookies4.txt" "$BASE/api/painel/assinatura" > "$TMP/assinatura2.json" \
  || fail "assinatura após fim do teste"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/assinatura2.json', 'utf8'));
if (d.effective_status !== 'ativo' || !d.billing.first_payment_at) {
  console.error('primeira cobrança deveria ativar:', JSON.stringify(d)); process.exit(1);
}
const c = d.charges[0];
if (!c || c.kind !== 'cartao' || c.status !== 'pago' || c.amount_cents !== 3900) {
  console.error('cobrança do fim do teste:', JSON.stringify(d.charges)); process.exit(1);
}
" || fail "fim do teste cobra R\$ 39 no cartão e ativa"
curl -sf "$BASE/api/shop/assinatura-teste" | grep -q '"active":true' \
  || fail "página ativa após primeira cobrança"

echo "55) Assinatura: cartão recusado no fim do teste pausa; trocar cartão reativa"
curl -sf -c "$TMP/cookies6.txt" -X POST "$BASE/api/signup" -H 'Content-Type: application/json' \
  -d '{"name":"Recusa Teste","slug":"recusa-teste","email":"recusa@exemplo.com","password":"senha-teste-123","whatsapp":"62 94444-0005","plan":"mensal","card":{"number":"4000 0000 0000 0002","holder_name":"JOSE TESTE","expiry":"12/30","cvv":"123"}}' \
  > /dev/null || fail "signup cartão que recusa"
DB_PATH="$DB_PATH" ONTEM="$ONTEM" node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.DB_PATH);
db.prepare('UPDATE shops SET trial_ends_at = ? WHERE slug = ?').run(process.env.ONTEM, 'recusa-teste');
"
curl -sf -b "$TMP/cookies6.txt" "$BASE/api/painel/assinatura" > "$TMP/assinatura-recusa.json" \
  || fail "assinatura recusada"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/assinatura-recusa.json', 'utf8'));
if (d.effective_status !== 'vencido' || !d.charges[0] || d.charges[0].status !== 'recusado') {
  console.error('cartão recusado deveria pausar:', JSON.stringify(d)); process.exit(1);
}
" || fail "cartão recusado pausa a assinatura"
curl -sf "$BASE/api/shop/recusa-teste" | grep -q '"active":false' \
  || fail "página pausada com cartão recusado"
curl -sf -b "$TMP/cookies6.txt" -X POST "$BASE/api/painel/assinatura/trocar-cartao" \
  -H 'Content-Type: application/json' \
  -d '{"card":{"number":"4242 4242 4242 4242","holder_name":"JOSE TESTE","expiry":"12/30","cvv":"123"}}' \
  > "$TMP/trocar-cartao.json" || fail "trocar cartão"
grep -q '"charge_status":"pago"' "$TMP/trocar-cartao.json" || fail "trocar cartão cobra e aprova"
curl -sf "$BASE/api/shop/recusa-teste" | grep -q '"active":true' \
  || fail "página reativada após trocar o cartão"

echo "56) Assinatura: depois da primeira paga, Pix gera QR/copia-e-cola e pagamento renova"
curl -sf -b "$TMP/cookies4.txt" -X POST "$BASE/api/painel/assinatura/metodo" \
  -H 'Content-Type: application/json' -d '{"method":"pix"}' \
  | grep -q '"method":"pix"' || fail "trocar para cobrança Pix após primeira paga"
DB_PATH="$DB_PATH" ONTEM="$ONTEM" node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.DB_PATH);
db.prepare('UPDATE shops SET paid_until = ? WHERE slug = ?').run(process.env.ONTEM, 'assinatura-teste');
"
curl -sf -b "$TMP/cookies4.txt" "$BASE/api/painel/assinatura" > "$TMP/assinatura-pix.json" \
  || fail "assinatura com cobrança Pix gerada"
PIX_ID=$(node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/assinatura-pix.json', 'utf8'));
if (!d.pending_pix || !d.pending_pix.pix_payload || d.pending_pix.amount_cents !== 3900) {
  console.error('cobrança Pix pendente com copia e cola:', JSON.stringify(d.pending_pix)); process.exit(1);
}
console.log(d.pending_pix.provider_charge_id);
") || fail "cobrança Pix gerada com copia e cola"
curl -sf -X POST "$BASE/api/webhooks/pagamento" -H 'Content-Type: application/json' \
  -d "{\"provider_charge_id\":\"$PIX_ID\",\"status\":\"pago\"}" \
  | grep -q '"ok":true' || fail "webhook simulado confirma Pix"
curl -sf -b "$TMP/cookies4.txt" "$BASE/api/painel/assinatura" > "$TMP/assinatura-pix-pago.json" \
  || fail "assinatura após Pix pago"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/assinatura-pix-pago.json', 'utf8'));
const pix = d.charges.find((c) => c.kind === 'pix');
if (d.effective_status !== 'ativo' || !pix || pix.status !== 'pago') {
  console.error('Pix pago deveria renovar:', JSON.stringify(d)); process.exit(1);
}
" || fail "Pix pago renova a assinatura"

echo "57) Assinatura: Pix vencido sem pagar pausa; gerar nova cobrança regulariza"
DB_PATH="$DB_PATH" ONTEM="$ONTEM" node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.DB_PATH);
db.prepare('UPDATE shops SET paid_until = ? WHERE slug = ?').run(process.env.ONTEM, 'assinatura-teste');
"
curl -sf -b "$TMP/cookies4.txt" "$BASE/api/painel/assinatura" > "$TMP/assinatura-pix2.json" \
  || fail "nova cobrança Pix do ciclo"
PIX2_ID=$(node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/assinatura-pix2.json', 'utf8'));
if (!d.pending_pix) { console.error('deveria gerar cobrança Pix do ciclo'); process.exit(1); }
console.log(d.pending_pix.provider_charge_id);
") || fail "cobrança Pix do novo ciclo"
DB_PATH="$DB_PATH" ONTEM="$ONTEM" node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.DB_PATH);
db.prepare(\"UPDATE charges SET due_date = ? WHERE provider_charge_id = '$PIX2_ID'\").run(process.env.ONTEM);
"
curl -sf -b "$TMP/cookies4.txt" "$BASE/api/painel/assinatura" > "$TMP/assinatura-pix-vencido.json" \
  || fail "assinatura Pix vencido"
node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/assinatura-pix-vencido.json', 'utf8'));
const vencida = d.charges.find((c) => c.kind === 'pix' && c.status === 'vencido');
if (d.effective_status !== 'vencido' || !vencida) {
  console.error('Pix vencido deveria pausar:', JSON.stringify(d)); process.exit(1);
}
" || fail "Pix vencido pausa a assinatura"
curl -sf "$BASE/api/shop/assinatura-teste" | grep -q '"active":false' \
  || fail "página pausada com Pix vencido"
curl -sf -b "$TMP/cookies4.txt" -X POST "$BASE/api/painel/assinatura/gerar-pix" \
  > "$TMP/gerar-pix-novo.json" || fail "gerar nova cobrança Pix"
PIX3_ID=$(node -e "
const d = JSON.parse(require('fs').readFileSync('$TMP/gerar-pix-novo.json', 'utf8'));
if (!d.charge || d.charge.status !== 'pendente' || !d.charge.pix_payload) {
  console.error('nova cobrança Pix pendente:', JSON.stringify(d)); process.exit(1);
}
console.log(d.charge.provider_charge_id);
") || fail "nova cobrança Pix gerada após vencimento"
curl -sf -X POST "$BASE/api/webhooks/pagamento" -H 'Content-Type: application/json' \
  -d "{\"provider_charge_id\":\"$PIX3_ID\",\"status\":\"pago\"}" > /dev/null \
  || fail "webhook paga nova cobrança Pix"
curl -sf "$BASE/api/shop/assinatura-teste" | grep -q '"active":true' \
  || fail "página reativada após pagar nova cobrança Pix"

echo "58) Mercado Pago: config, cartão por token e assinatura do webhook (sem rede)"
# Campos seguros do MP no cadastro/painel e SDK no app.js
for TRECHO in 'mpCardNumber' 'mpCardExpiry' 'mpCardCvv' 'providerName'; do
  grep -q "$TRECHO" public/criar-conta.html || fail "criar-conta sem campo seguro MP: $TRECHO"
done
for TRECHO in 'mpNewCardNumber' 'mpNewCardExpiry' 'mpNewCardCvv'; do
  grep -q "$TRECHO" public/painel.html || fail "painel sem campo seguro MP: $TRECHO"
done
grep -q 'sdk.mercadopago.com/js/v2' public/app.js || fail "app.js sem SDK do Mercado Pago"
grep -q 'createCardToken' public/app.js || fail "app.js sem tokenização do Mercado Pago"
# Módulo de pagamento com credenciais fictícias: nada vai para a rede aqui,
# só config/validação local e a matemática da assinatura do webhook.
PAYMENT_PROVIDER=mercadopago PAYMENT_ACCESS_TOKEN=token-de-teste \
PAYMENT_PUBLIC_KEY=publica-de-teste PAYMENT_WEBHOOK_SECRET=segredo-de-teste \
PAYMENT_ENV=test node -e "
const crypto = require('node:crypto');
const payments = require('./src/payments');
const cfg = payments.paymentConfig();
if (cfg.provider !== 'mercadopago' || cfg.simulated !== false
    || cfg.public_key !== 'publica-de-teste'
    || cfg.requires_holder_cpf !== true || cfg.requires_holder_postal_code !== false) {
  console.error('config MP:', JSON.stringify(cfg)); process.exit(1);
}
const ok = payments.validateCard(
  { token: 'tok123', holder_name: 'JOSE TESTE', cpf: '12345678909', last4: '5682' },
  '2027-01-01');
if (ok.error || ok.card.token !== 'tok123' || ok.card.last4 !== '5682') {
  console.error('cartão por token deveria validar:', JSON.stringify(ok)); process.exit(1);
}
const semCpf = payments.validateCard(
  { token: 'tok123', holder_name: 'JOSE TESTE' }, '2027-01-01');
if (!semCpf.error) { console.error('MP sem CPF deveria recusar'); process.exit(1); }
const numeroCru = payments.validateCard(
  { number: '4235 6477 2802 5682', holder_name: 'JOSE TESTE', expiry: '11/30',
    cvv: '123', cpf: '12345678909' }, '2027-01-01');
if (!numeroCru.error) {
  console.error('MP não aceita número cru, só token dos campos seguros'); process.exit(1);
}
const ts = '1742505638683';
const manifest = 'id:abc123;request-id:req-1;ts:' + ts + ';';
const v1 = crypto.createHmac('sha256', 'segredo-de-teste').update(manifest).digest('hex');
const req = { headers: { 'x-signature': 'ts=' + ts + ',v1=' + v1, 'x-request-id': 'req-1' } };
const query = new URLSearchParams('data.id=ABC123&type=payment');
if (!payments.verifyWebhook(req, query)) {
  console.error('assinatura válida do webhook MP foi recusada'); process.exit(1);
}
const adulterado = { headers: { 'x-signature': 'ts=' + ts + ',v1=' + '0'.repeat(64),
  'x-request-id': 'req-1' } };
if (payments.verifyWebhook(adulterado, query)) {
  console.error('assinatura adulterada do webhook MP foi aceita'); process.exit(1);
}
" || fail "Mercado Pago: config/token/webhook"
# Credencial incompleta: continua simulado e avisa o que falta
PAYMENT_PROVIDER=mercadopago PAYMENT_ACCESS_TOKEN=token-de-teste node -e "
const cfg = require('./src/payments').paymentConfig();
if (cfg.simulated !== true || !String(cfg.config_error).includes('PAYMENT_PUBLIC_KEY')) {
  console.error('config incompleta deveria simular avisando:', JSON.stringify(cfg));
  process.exit(1);
}
" 2>/dev/null || fail "Mercado Pago incompleto cai para simulado com aviso"

echo "50) Força bruta no login do admin trava após 5 senhas erradas (429)"
for i in 1 2 3 4 5; do
  curl -s -o /dev/null -X POST "$BASE/api/admin/login" -H 'Content-Type: application/json' \
    -d '{"password":"tentativa-errada"}'
done
CODE=$(curl -s -o "$TMP/admin-lock.json" -w '%{http_code}' -X POST "$BASE/api/admin/login" \
  -H 'Content-Type: application/json' -d '{"password":"senha-admin-teste-123"}')
[ "$CODE" = "429" ] || fail "login após 5 erros retornou $CODE (esperado 429)"
grep -q 'Muitas tentativas' "$TMP/admin-lock.json" || fail "mensagem de trava por força bruta"

echo ""
echo "✅ Todos os testes passaram."
