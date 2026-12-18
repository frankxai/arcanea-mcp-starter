const MAX_SESSIONS = 32;
const MAX_AUDIT_EVENTS = 100;

/** Each call uses the storage transaction for one verified identity partition. */
export async function applyStateAction(storage, action, payload = {}, now = Date.now()) {
  switch (action) {
    case 'session.create': {
      const sessions = (await storage.get('sessions') ?? []).filter((entry) => entry.expiresAt > now);
      sessions.push(payload);
      await storage.put('sessions', sessions.slice(-MAX_SESSIONS));
      return null;
    }
    case 'session.read': {
      const sessions = await storage.get('sessions') ?? [];
      return sessions.find((entry) => entry.id === payload.id && entry.expiresAt > now) ?? null;
    }
    case 'session.delete': {
      const sessions = await storage.get('sessions') ?? [];
      const found = sessions.some((entry) => entry.id === payload.id && entry.expiresAt > now);
      if (found) {
        await storage.put('sessions', sessions.filter((entry) => entry.id !== payload.id && entry.expiresAt > now));
      }
      return found;
    }
    case 'usage.admit': {
      const period = Math.floor(now / payload.windowMs);
      const previous = await storage.get('rate');
      const count = previous?.period === period ? previous.count : 0;
      if (count >= payload.limit) {
        return { allowed: false, retryAfter: Math.ceil(((period + 1) * payload.windowMs - now) / 1000) };
      }
      await storage.put('rate', { period, count: count + 1 });
      return { allowed: true };
    }
    case 'usage.audit': {
      const month = new Date(now).toISOString().slice(0, 7);
      const previous = await storage.get('usage');
      const usage = previous?.month === month ? previous : { month, attempts: 0, successes: 0, errors: 0 };
      usage.attempts += 1;
      if (payload.outcome === 'ok') usage.successes += 1;
      else usage.errors += 1;
      const events = await storage.get('audit') ?? [];
      events.push({ ...payload, at: now });
      await storage.put('usage', usage);
      await storage.put('audit', events.slice(-MAX_AUDIT_EVENTS));
      return null;
    }
    case 'usage.read':
      return { usage: await storage.get('usage') ?? null, events: await storage.get('audit') ?? [] };
    default:
      throw new TypeError(`Unsupported state action: ${action}`);
  }
}

/** Local fixture adapter. A real deployment supplies a Durable Object-backed adapter. */
export class FoundryState {
  #partitions = new Map();
  #applyAction;
  #now;

  constructor({ applyAction = applyStateAction, now = Date.now } = {}) {
    this.#applyAction = applyAction;
    this.#now = now;
  }

  async execute(partition, action, payload) {
    if (!this.#partitions.has(partition)) {
      this.#partitions.set(partition, { values: new Map(), tail: Promise.resolve() });
    }
    const entry = this.#partitions.get(partition);
    const transaction = entry.tail.then(async () => {
      const values = new Map(entry.values);
      const result = await this.#applyAction({
        get: async (key) => structuredClone(values.get(key)),
        put: async (key, value) => values.set(key, structuredClone(value)),
        delete: async (key) => values.delete(key),
      }, action, payload, this.#now());
      entry.values = values;
      return result;
    });
    entry.tail = transaction.catch(() => {});
    return transaction;
  }
}
