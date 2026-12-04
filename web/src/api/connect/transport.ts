import type { Transport } from "@connectrpc/connect"
import { createConnectTransport } from "@connectrpc/connect-web"

import { connectErrorBodiesOnly } from "./errors"
import { observingServerTime } from "./server-time"

/**
 * The Connect transport to the control plane at `baseUrl`, with JSON. Every
 * service of the client shares it, and every response, unary or a stream,
 * is a sample of the server's clock (`observingServerTime`).
 */
export function createServerTransport(baseUrl: string): Transport {
  return createConnectTransport({
    baseUrl,
    // Same origin, so cookies flow anyway; explicit for clarity.
    fetch: connectErrorBodiesOnly(observingServerTime((input, init) => fetch(input, { ...init, credentials: "include" }))),
  })
}
