/** FIFO admission with bounded HTTP waiters and one persistent background worker. */
function createTaskLimiter({ concurrency = 1, maxPending = 4, waitMs = 60000 } = {}) {
  let active = 0;
  const pending = [];
  const busy = () => Object.assign(new Error("Media processing is busy. Please retry later."), { statusCode: 503 });

  function grant(resolve) {
    active++;
    let released = false;
    resolve(() => {
      if (released) return;
      released = true;
      active--;
      const next = pending.shift();
      if (next) { next.cleanup(); grant(next.resolve); }
    });
  }

  return {
    snapshot: () => ({ active, pending: pending.length, concurrency, maxPending }),
    acquire({ signal, background = false } = {}) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        if (active < concurrency) return grant(resolve);
        // The durable film queue has only one drainer; never expire that worker.
        if (background ? pending.some(entry => entry.background) : pending.filter(entry => !entry.background).length >= maxPending) {
          return reject(busy());
        }
        const remove = error => {
          const index = pending.indexOf(entry);
          if (index < 0) return;
          pending.splice(index, 1); entry.cleanup(); reject(error);
        };
        const abort = () => remove(signal.reason);
        const entry = { resolve, background, timer: null, cleanup() {
          clearTimeout(entry.timer); signal?.removeEventListener("abort", abort);
        } };
        if (!background) entry.timer = setTimeout(() => remove(busy()), waitMs);
        signal?.addEventListener("abort", abort, { once: true });
        pending.push(entry);
      });
    }
  };
}

/** Serialize mutations of the same resource while allowing unrelated keys to proceed. */
function createKeyedQueue() {
  const tails = new Map();
  return async function run(key, work) {
    const next = (tails.get(key) || Promise.resolve()).then(work);
    const finished = next.catch(() => {});
    tails.set(key, finished);
    try { return await next; }
    finally { if (tails.get(key) === finished) tails.delete(key); }
  };
}

/** Stop waiting independently of other consumers of the same operation. */
function waitForShared(work, signal, onAbort) {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => { onAbort?.(); reject(signal.reason); };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

module.exports = { createTaskLimiter, createKeyedQueue, waitForShared };
