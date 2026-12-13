export class RefreshQueue<TPayload> {
  private running = false;
  private hasPending = false;
  private pending: TPayload | undefined;

  constructor(
    private readonly mergePending?: (
      queued: TPayload,
      incoming: TPayload
    ) => TPayload
  ) {}

  async request(
    payload: TPayload,
    task: (value: TPayload) => Promise<void>
  ): Promise<void> {
    if (this.running) {
      this.pending = this.hasPending && this.mergePending
        ? this.mergePending(this.pending as TPayload, payload)
        : payload;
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
