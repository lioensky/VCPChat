'use strict';

// One business timer. Deadlines that can be derived from a subscription stay in memory.
class DeadlineClock {
  constructor(ledger, { onRefresh, onError = error => console.warn('[EventFlowlock] background operation failed:', error.code || error.name) } = {}) {
    this.ledger = ledger;
    this.onError = onError;
    this.onRefresh = onRefresh;
    this.tickets = new Map();
    this.work = new Set();
    this.active = false;
  }
  start(tick, { suspended = false } = {}) {
    if (this.active) return;
    this.active = true;
    this.tick = tick;
    this.ticking = suspended;
    this.ledger.changed = () => this.refresh();
    this.refresh();
  }
  watch(promise) {
    const p = Promise.resolve(promise);
    this.work.add(p);
    const done = () => this.work.delete(p);
    p.then(done, done);
    return p;
  }
  at(name, at, run) {
    if (!this.active) return;
    this.tickets.set(name, { at, run });
    this.arm();
  }
  cancel(name) { this.tickets.delete(name); this.arm(); }
  refresh() {
    if (!this.active || this.ticking) return;
    this.dbDue = this.ledger.live ? this.ledger.nextDue() : null;
    this.onRefresh?.();
    this.arm();
  }
  arm() {
    if (!this.active) return;
    let at = this.dbDue ?? Infinity;
    for (const ticket of this.tickets.values()) at = Math.min(at, ticket.at);
    if (this.timer && this.atTime === at) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.atTime = at;
    if (at === Infinity) return;
    this.timer = setTimeout(() => this.fire(), Math.max(0, Math.min(2147483647, at - Date.now())));
    this.timer.unref?.();
  }
  fire() {
    this.timer = null;
    if (!this.active) return;
    const now = Date.now();
    for (const [name, ticket] of this.tickets) {
      if (ticket.at > now) continue;
      this.tickets.delete(name);
      this.watch(Promise.resolve().then(() => this.active && ticket.run())).catch(this.onError);
    }
    if (!this.ticking && this.dbDue != null && this.dbDue <= now) {
      this.ticking = true;
      this.dbDue = null;
      let failed = false;
      this.watch(Promise.resolve().then(() => this.active && this.tick(now)).catch(e => {
        failed = true;
        this.onError(e);
      }).finally(() => {
        this.ticking = false;
        if (!this.active) return;
        if (failed) { this.dbDue = Date.now() + 1000; this.arm(); }
        else this.refresh();
      }));
    }
    this.arm();
  }
  stop() {
    this.active = false;
    this.ledger.changed = null;
    clearTimeout(this.timer);
    this.timer = null;
    this.tickets.clear();
  }
  async drain() {
    while (this.work.size) await Promise.allSettled([...this.work]);
  }
}

// A second change while the file is being read must survive even a forced scan.
class Coalescer {
  constructor() { this.paths = new Map(); }
  run(path, force, fn) {
    let state = this.paths.get(path);
    if (state) {
      state.dirty = true;
      state.force ||= force;
      state.fn = fn;
      return state.done;
    }
    state = { force, fn };
    this.paths.set(path, state);
    state.done = Promise.resolve().then(async() => {
      try {
        let result;
        do {
          state.dirty = false;
          const forced = state.force;
          state.force = false;
          result = await state.fn(forced);
        } while (state.dirty);
        return result;
      } finally { this.paths.delete(path); }
    });
    return state.done;
  }
  async drain() { await Promise.allSettled([...this.paths.values()].map(p => p.done)); }
}
module.exports = { DeadlineClock, Coalescer };
