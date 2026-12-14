/**
 * Fila assíncrona serial (FIFO) que garante execução exclusiva sem sobreposição,
 * preservando a continuidade da fila mesmo quando uma operação falha.
 */
export class AsyncSerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  enqueue<T>(task: () => Promise<T> | T): Promise<T> {
    const next = this.tail.then(task, task);
    this.tail = next.catch(() => {});
    return next;
  }

  async whenIdle(): Promise<void> {
    await this.tail;
  }
}
