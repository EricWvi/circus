// Package prompts holds the texts the control plane writes for a model to
// read: notes delivered as session inputs, agent and peer notifications,
// and the inputs that answer a question or an approval.
// Callers decide when to send a text and where it goes; this package only
// words and formats it. The golden files under testdata render every text,
// so a wording change shows up in their diff (go test -update rewrites
// them). The worker's counterpart is worker/src/prompts.
//
// The package depends on no other circus package, so the store and the
// control plane can both use it.
package prompts
