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

const FILE_DEBOUNCE_MS = 250;
const FILE_COOLDOWN_MS = 2_000;

// Keep file events out of the immediate queue until the worker has had time to rest.
export class FileRefreshScheduler {
  private dirty = false;
  private blocked = false;
  private debounce?: ReturnType<typeof setTimeout>;
  private deadline?: ReturnType<typeof setTimeout>;

  constructor(private readonly refresh: () => void) {}

  changed(): void {
    this.dirty = true;
    if (this.blocked) return;
    clearTimeout(this.debounce);
    this.debounce = setTimeout(this.flush, FILE_DEBOUNCE_MS);
    // Bound the wait even when writes never leave a quiet debounce window.
    this.deadline ??= setTimeout(this.flush, FILE_COOLDOWN_MS);
  }

  scanStarted(): void {
    // Any scan, including a manual one, covers all writes up to its start.
    this.cancel();
    this.blocked = true;
  }

  scanFinished(): void {
    this.deadline = setTimeout(this.flush, FILE_COOLDOWN_MS);
  }

  cancel(): void {
    clearTimeout(this.debounce);
    clearTimeout(this.deadline);
    this.debounce = this.deadline = undefined;
    this.blocked = this.dirty = false;
  }

  private readonly flush = (): void => {
    const dirty = this.dirty;
    this.cancel();
    if (dirty) this.refresh();
  };
}
