// Dados guardam horário em ms epoch UTC (UTC+0); só a exibição converte para o fuso local do aparelho.
const pad = (n: number) => String(n).padStart(2, "0");

/** Formata um horário UTC (ms epoch) no fuso local: `DD/MM/AAAA HH:mm[:ss]`. */
export function formatLocalDateTime(utcMs: number, withSeconds = false): string {
  const d = new Date(utcMs);
  const base = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
  return withSeconds ? `${base}:${pad(d.getSeconds())}` : base;
}
