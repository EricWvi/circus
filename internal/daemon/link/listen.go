package link

import (
	"context"
	"errors"

	"github.com/EricWvi/circus/internal/clock"
	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/machinelistener"
	"github.com/EricWvi/circus/internal/wire"
)

// RunListener serves accepted links with the same dispatcher and boot ID for
// the lifetime of the process. It returns the credential on explicit revocation.
func (c *Client) RunListener(ctx context.Context, path string) (revoked credfile.File, err error) {
	if c.opts.Credentials.Listen == "" {
		return revoked, errors.New("daemon link: listening credential required")
	}
	if !c.running.CompareAndSwap(false, true) {
		return revoked, errors.New("daemon link: already running")
	}
	if c.codex != nil {
		c.codex.Collect()
	}
	defer func() {
		if !c.stopping.Load() {
			err = errors.Join(err, c.stop(nil, revoked.PrincipalID != ""))
		}
	}()
	var shutdownErr error
	revoked, err = machinelistener.Run(ctx, machinelistener.Options{
		Path: path, Credential: c.opts.Credentials, MachineID: c.machineID,
		ClientVersion: c.opts.ClientVersion, Logger: c.opts.Logger,
		Link: func(ctx context.Context, raw wire.Conn, file credfile.File) error {
			handshake, cancel := clock.WithTimeout(ctx, c.opts.Clock, c.opts.HandshakeTimeout)
			a, err := c.accept(handshake, raw, file.PrincipalID)
			cancel()
			if err != nil {
				return err
			}
			_, err = c.serve(ctx, a)
			if c.stopping.Load() {
				shutdownErr = err
			}
			return err
		},
	}, nil)
	return revoked, errors.Join(err, shutdownErr)
}
