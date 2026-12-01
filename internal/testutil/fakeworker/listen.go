package fakeworker

import (
	"context"

	"github.com/EricWvi/circus/internal/credfile"
	"github.com/EricWvi/circus/internal/machineid"
	"github.com/EricWvi/circus/internal/machinelistener"
	wc "github.com/EricWvi/circus/internal/testutil/workerclient"
	"github.com/EricWvi/circus/internal/userservice"
	"github.com/EricWvi/circus/internal/wire"
	"github.com/google/uuid"
)

func (w *worker) listen() error {
	machine, err := machineid.Get()
	if err != nil {
		return err
	}
	boot, err := uuid.NewV7()
	if err != nil {
		return err
	}
	revoked, err := machinelistener.Run(w.ctx, machinelistener.Options{
		Path: w.opts.CredentialPath, Credential: w.opts.Credential, MachineID: machine,
		ClientVersion: "dev", Logger: w.log,
		Link: func(ctx context.Context, raw wire.Conn, file credfile.File) error {
			c, err := wc.Accept(ctx, raw, wc.Options{PrincipalID: file.PrincipalID, BootID: boot.String(), ClientVersion: "dev"})
			if err != nil {
				return err
			}
			link, events, err := w.attach(ctx, c)
			if err != nil {
				return err
			}
			if w.serve(ctx, link, events, boot.String()) == crash {
				w.discardSessions(errCrash)
			}
			return nil
		},
	}, w.opts.Listener)
	if revoked.PrincipalID != "" {
		_, cleanErr := userservice.Worker.RemoveRejectedCredential(w.opts.CredentialPath, userservice.RejectedCredential(revoked))
		return cleanErr
	}
	return err
}
