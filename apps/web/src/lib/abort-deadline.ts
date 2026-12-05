/**
 * A signal that aborts when the caller cancels or `ms` elapses, whichever comes first.
 * AbortSignal.any only arrived in Safari 17.4, Chrome/Edge 116 and Firefox 124, so
 * older supported browsers combine the two through a controller instead.
 */
export function withDeadline(signal: AbortSignal | null | undefined, ms: number): AbortSignal {
  const deadline = AbortSignal.timeout(ms);
  if (!signal) return deadline;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, deadline]);
  const combined = new AbortController();
  for (const source of [signal, deadline]) {
    if (source.aborted) { combined.abort(source.reason); break; }
    // The combined signal removes both listeners once either source fires.
    source.addEventListener("abort", () => combined.abort(source.reason), { once: true, signal: combined.signal });
  }
  return combined.signal;
}
