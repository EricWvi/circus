import { observeServerTimeHeader, SERVER_TIME_HEADER } from "@/lib/server-clock"

/**
 * Wraps fetch so that every response's `Circus-Server-Time` header is a
 * sample of the server's clock (see `server-clock.ts`): sent when the
 * request went out, received when the response header arrived (for a
 * stream too, which fetch resolves at its header; for a unary call,
 * before its body is read, so a large body doesn't stretch the round
 * trip). A response without the header, or with a malformed one, is
 * ignored. Only wrap requests whose responses can't come from the HTTP
 * cache (Connect's POSTs, or `cache: "no-store"`): a cached response
 * carries a stale server time with a round trip of almost nothing.
 */
export function observingServerTime(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const sentAtMs = Date.now()
    const res = await fetch(input, init)
    observeServerTimeHeader(res.headers.get(SERVER_TIME_HEADER), sentAtMs, Date.now())
    return res
  }
}
