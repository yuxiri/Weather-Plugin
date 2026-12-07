const MINUTE = 60 * 1000;

// Per-report cooldowns are in memory; user configuration and sent markers stay
// in their existing stores. Successful reports and other chats are independent.
export class ScheduledDeliveryRetry {
  constructor() {
    this.failures = new Map();
  }

  async run(key, operation, { now = Date.now(), deadline = Infinity } = {}) {
    for (const [id, failure] of this.failures) {
      if (failure.expiresAt <= now) this.failures.delete(id);
    }
    if (now >= deadline) return false;
    const previous = this.failures.get(key);
    if (previous && now < previous.nextAttemptAt) return false;
    try {
      await operation();
      this.failures.delete(key);
      return true;
    } catch (error) {
      const attempts = (previous?.attempts || 0) + 1;
      const delay = Math.min(15 * MINUTE, MINUTE * 2 ** Math.min(attempts - 1, 4));
      // Retain a final scheduled opportunity before the original delivery window
      // closes. Never retry outside that window or twice within the same minute.
      const finalSlot = Math.max(now + MINUTE, deadline - MINUTE);
      this.failures.delete(key);
      this.failures.set(key, {
        attempts,
        nextAttemptAt: Math.min(now + delay, finalSlot),
        expiresAt: Math.min(deadline, now + 2 * 60 * MINUTE),
      });
      while (this.failures.size > 1000) this.failures.delete(this.failures.keys().next().value);
      throw error;
    }
  }
}
