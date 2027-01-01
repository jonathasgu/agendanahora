// Horário do backup diário: todo dia às 23:00 em America/Sao_Paulo,
// independente do fuso do servidor (no Railway ele roda em UTC).
const BACKUP_TZ = 'America/Sao_Paulo';
const BACKUP_HOUR = 23;

const partsFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: BACKUP_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

// Data/hora de parede em America/Sao_Paulo para um instante qualquer.
function zonedParts(date) {
  const v = Object.fromEntries(
    partsFormatter.formatToParts(date).map((x) => [x.type, x.value])
  );
  return {
    year: Number(v.year), month: Number(v.month), day: Number(v.day),
    hour: Number(v.hour), minute: Number(v.minute), second: Number(v.second),
  };
}

// Deslocamento do fuso em relação a UTC naquele instante (ex.: -3h no Brasil).
function tzOffsetMs(date) {
  const p = zonedParts(date);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wallAsUtc - Math.floor(date.getTime() / 1000) * 1000;
}

// Instante UTC correspondente às 23:00 de um dia (ano/mês/dia) no fuso do backup.
// A segunda passada corrige o deslocamento se ele mudar entre o palpite e o
// instante real (transição de horário de verão, que o Brasil não tem desde 2019).
function backupInstantUtc(year, month, day) {
  const wallAsUtc = Date.UTC(year, month - 1, day, BACKUP_HOUR, 0, 0);
  let utc = wallAsUtc - tzOffsetMs(new Date(wallAsUtc));
  const offset = tzOffsetMs(new Date(utc));
  if (wallAsUtc - offset !== utc) utc = wallAsUtc - offset;
  return utc;
}

// Próximo 23:00 (America/Sao_Paulo) estritamente depois de `now`, em ms UTC.
function nextBackupAt(now = new Date()) {
  const p = zonedParts(now);
  let candidate = backupInstantUtc(p.year, p.month, p.day);
  if (candidate <= now.getTime()) {
    // já passou das 23:00 de hoje: próximo é amanhã (Date.UTC vira mês/ano sozinho)
    const tomorrow = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
    candidate = backupInstantUtc(
      tomorrow.getUTCFullYear(), tomorrow.getUTCMonth() + 1, tomorrow.getUTCDate()
    );
  }
  return candidate;
}

const msUntilNextBackup = (now = new Date()) => nextBackupAt(now) - now.getTime();

// Já passou das 23:00 de hoje (no fuso do backup)? Usado ao subir o servidor:
// se sim e o backup de hoje ainda não existe, gera na hora em vez de esperar amanhã.
function backupTimePassedToday(now = new Date()) {
  const p = zonedParts(now);
  return now.getTime() >= backupInstantUtc(p.year, p.month, p.day);
}

module.exports = { BACKUP_TZ, BACKUP_HOUR, nextBackupAt, msUntilNextBackup, backupTimePassedToday };
