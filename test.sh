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
  -d '{"name":"Barbearia do Zé","slug":"barbearia-do-ze","email":"ze@exemplo.com","password":"senha-teste-123"}' \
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
  -d '{"name":"Barbearia Fuso","slug":"barbearia-fuso","email":"fuso@exemplo.com","password":"senha-teste-123"}' \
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

echo ""
echo "✅ Todos os testes passaram."
