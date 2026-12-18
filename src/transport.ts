// Shared transport for connectors that call a provider's HTTP API. One place sets the timeout and turns a network failure into the connector's own "transient" error.
// A connector passes its own error constructor; this file knows nothing about any provider.

/** Retryable by definition: the request never produced an answer (DNS, reset, timeout). */
export function networkError<E extends Error>(make: (kind: "transient", message: string) => E, e: any): E {
  return make("transient", `Network error: ${e?.message ?? "failed"}`);
}

/** fetchImpl with an abort timeout. A failure to get any response is thrown as the connector's transient error. */
export async function providerFetch<E extends Error>(
  fetchImpl: (url: string, init?: any) => Promise<any>, url: string, init: any, timeoutMs: number, make: (kind: "transient", message: string) => E,
) {
  try { return await fetchImpl(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) }); }
  catch (e: any) { throw networkError(make, e); }
}
