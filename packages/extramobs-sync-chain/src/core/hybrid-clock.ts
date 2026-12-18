// shortcut: horário remoto acima de físico+24h é limitado (cobre fuso errado), subir se surgir caso real.
const MAX_FUTURE_MS = 24 * 60 * 60 * 1000;

export interface HybridClockOptions {
  /** Último valor salvo (ms epoch), restaurado ao iniciar. */
  initial?: number;
  /** Chamado quando o valor muda, para gravar por dispositivo. */
  persist?: (lastMs: number) => void;
  physicalNow?: () => number;
}

/**
 * Relógio híbrido em ms epoch (UTC): relógio físico + um deslocamento que só cresce.
 * Ao ver um horário remoto mais adiantado, o deslocamento sobe até ele; assim o que for
 * gerado aqui depois fica no mesmo instante ou depois, nunca volta para trás e continua
 * andando no ritmo do relógio físico (sem travar num segundo, o que empataria commits).
 */
export class HybridClock {
  private offset = 0;
  private last = 0;
  private readonly persist?: (lastMs: number) => void;
  private readonly physicalNow: () => number;

  constructor(options: HybridClockOptions = {}) {
    this.persist = options.persist;
    this.physicalNow = options.physicalNow ?? Date.now;
    const initial = options.initial;
    if (typeof initial === "number" && Number.isFinite(initial)) this.raiseTo(initial);
  }

  now(): number {
    const physical = this.physicalNow();
    // Sistema voltou a hora: sobe o deslocamento para continuar de onde parou
    if (physical + this.offset < this.last) this.offset = this.last - physical;
    const value = physical + this.offset;
    if (value !== this.last) {
      this.last = value;
      this.persist?.(value);
    }
    return value;
  }

  observe(remoteMs: number): void {
    if (!Number.isFinite(remoteMs)) return;
    this.raiseTo(Math.min(remoteMs, this.physicalNow() + MAX_FUTURE_MS));
  }

  /** Segundos epoch para o commit Git. */
  nextCommitSec(): number {
    return Math.floor(this.now() / 1000);
  }

  private raiseTo(targetMs: number): void {
    const needed = targetMs - this.physicalNow();
    if (needed > this.offset) this.offset = needed;
  }
}
