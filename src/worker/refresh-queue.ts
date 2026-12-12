export class RefreshQueue<TPayload> {
  private running = false;
  private hasPending = false;
  private pending: TPayload | undefined;

  async request(
    payload: TPayload,
    task: (value: TPayload) => Promise<void>
  ): Promise<void> {
    if (this.running) {
      this.pending = payload;
      this.hasPending = true;
      return;
    }

    this.running = true;
    let current = payload;
    try {
      while (true) {
        await task(current);
        if (!this.hasPending) break;
        current = this.pending as TPayload;
        this.pending = undefined;
        this.hasPending = false;
      }
    } finally {
      this.running = false;
    }
  }
}
