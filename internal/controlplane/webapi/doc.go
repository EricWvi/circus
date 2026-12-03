// Package webapi serves the user-facing Connect services of the Web UI that
// are not authentication, including ProjectService, MachineService,
// SessionService and LibraryService. It also serves Library HTTP transfers.
//
// Every call is authenticated by the browser session cookie through the
// interceptor of auth.WebService (the same one AuthService uses), which
// resolves the user and refuses an Origin other than the public URL; a call
// without a session is UNAUTHENTICATED. Machine routes keep their own
// Bearer credentials and never reach this package.
//
// Validation errors carry a google.rpc.BadRequest field violation whose
// field is the request path the Web UI shows the error at ("name",
// "locations[1].path", ...). Messages are short English text; the Web UI
// maps codes and fields to its own text.
//
// Web users enroll machines, list their devices, and bind those devices to
// their project locations. Sessions (sessions.go, watch.go) share the owner
// of their project. Every session call resolves the session through a project
// of the caller (ownSession) and answers NOT_FOUND otherwise. Writes run
// in one store transaction with that check and any view event the control
// plane records; after commit they announce new durable events on the
// event bus (sessions.Bus) and hint the scheduler (sessions.Waker).
// WatchSession streams read durable events from the store and take live
// ones from the bus; see its comment for the no-gap rule and the bounds.
//
// Name, path and repository URL rules (rules.go) are the authority. The Web
// UI runs a port of them (web/src/api/validation.ts and git-url.ts) before
// sending; TestWebParityFixture (parity_test.go) keeps the two in step.
//
// Library transfer and collection invariants:
//
// The request spool holds the final encoded bytes. The hash covers the
// original bytes. Publication stages a zero-reference SQLite row before
// writing the object. It attaches the ready object and charges the user in
// a later transaction. A failed transfer or quota race leaves the staged
// row eligible for garbage collection. No transaction spans storage I/O.
//
// A process-local lock serializes publication and collection for each
// (user, hash). Collection moves the zero-reference row to a deletion queue
// before calling the backend. This queue makes failed deletes restartable.
// A new upload under the same key stages a fresh row and clears the queue
// under the same lock. Download snapshots pin content until the response
// finishes, even when the item has since been deleted.
//
// Folder browsing seeks the first file in each child range and, for a
// directory, its last file. The ranks and prefix sums recorded at commit
// give descendant counts and sizes from those boundary rows.
package webapi
