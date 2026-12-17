# circus link wire protocol

English | [中文](README.zh.md)

This is the wire protocol between the control plane and its two kinds of
link clients: the device daemon (`/v1/link/daemon`) and workers
(`/v1/link/worker`). It is written so that a peer can be implemented without
reading Go. Transport behaviour is implemented in Go; numeric transport
limits name their Go symbols (package `wire` unless qualified). Session
processing rules define the contract the control plane's session service
(`internal/controlplane/sessions`) implements.

Protocol version: **1** (`ProtocolVersion`). Messages are the proto3 messages
in `proto/circus/v1/` (`link.proto`, `daemon_link.proto`,
`worker_link.proto`, `device.proto`, `session.proto`); TypeScript bindings are generated into
`gen/ts` (`@circus/proto`). Run `npm run build --prefix gen/ts` to produce
the exported JavaScript and declarations in ignored `gen/ts/dist`;
`npx tsc --noEmit -p gen/ts` remains the type-check gate. "MUST" marks what the Go peer enforces (breaking
it closes the link) or what Go peers rely on; "SHOULD" marks the reference
behaviour of the Go clients.

Notation: F = negotiated `max_fragment_bytes`, M = negotiated
`max_message_bytes`. KiB/MiB are powers of two.

## Files

- [transport.md](transport.md): transport, handshake, framing, liveness, decode limits and ordering.
- [daemon-link.md](daemon-link.md): Codex tunnels, device queries, direct file orders, Attachment transfers, machine updates and workspace preparation on the daemon link.
- [ledger-snapshots.md](ledger-snapshots.md): session ledger snapshots.
- [worker-link.md](worker-link.md): worker link operations and request IDs, attachments and agents on the worker link.
- [sessions.md](sessions.md): the session processing contract, local mode, providers and the launch environment.
- [leases.md](leases.md): fencing and leases, hints, read-only and deletion, stopping a background task, session operations, prompt-cache keepalive.
- [turns.md](turns.md): transcript append, inputs and turns, persistence marks, worker event payloads, broken transcripts, recovery, states, rejections and field caps.
- [conformance.md](conformance.md): minimal implementation subset and conformance checklist.

The browser-facing Connect API is described in [web-api.md](../web-api.md).
