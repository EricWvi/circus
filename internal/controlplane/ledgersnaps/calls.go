package ledgersnaps

import (
	"context"
	"errors"
	"time"

	circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/controlplane/calls"
	"github.com/EricWvi/circus/internal/store"
	"github.com/google/uuid"
)

// Deadlines of the device calls, per call (a chunk of a preparation).
const (
	prepareTimeout = 2 * time.Minute
	collectTimeout = time.Minute
	rebaseTimeout  = time.Minute
	removeTimeout  = 30 * time.Second
)

// outcome classifies how a device call ended.
type outcome int

const (
	// gotResult: the device answered; see the result.
	gotResult outcome = iota
	// offline: the device is not connected (or went away during the call).
	offline
	// transient: the call was lost, cancelled or refused for now; try
	// again later.
	transient
	// unusable: the device is unknown or revoked, refused the call as
	// invalid, or its daemon does not run ledger calls; the error says
	// which.
	unusable
)

var (
	errOffline     = errors.New("ledgersnaps: the device is offline")
	errRevoked     = errors.New("the device is unknown or revoked")
	errUnsupported = errors.New("the device's daemon does not keep ledger snapshots")
)

// deviceName resolves a live device's name; deleted is true for a deleted
// or unknown device.
func (m *Manager) deviceName(ctx context.Context, deviceID string) (name string, deleted bool, err error) {
	d, err := m.cfg.Store.GetIdentity(ctx, store.KindDevice, deviceID)
	if errors.Is(err, store.ErrNotFound) {
		return "", true, nil
	}
	if err != nil {
		return "", false, err
	}
	return d.Name, d.DeletedAt != 0, nil
}

// reachable checks, before any work on the snapshot of l, that its device
// can take a call now: it fails the snapshot of a revoked or unknown
// device and reports false for it and for an offline device, which
// queues the work again when it connects.
func (m *Manager) reachable(ctx context.Context, l store.SessionLedger) bool {
	_, deleted, err := m.deviceName(ctx, l.DeviceID)
	switch {
	case err != nil:
		if l.Pending == store.SessionLedgerSync {
			m.later(ctx, l.SessionID, l.Kind, err)
		} else {
			m.logError("read device", l.SessionID, err)
		}
		return false
	case deleted:
		m.fail(ctx, l.SessionID, l.Kind, circusv1.LedgerSnapshotError_LEDGER_SNAPSHOT_ERROR_UNSPECIFIED, errRevoked.Error())
		return false
	}
	return m.cfg.Online(l.DeviceID)
}

// call runs one control-plane device call on the snapshot of sessionID to
// its end. The result is set only for gotResult; a fault TOOL_UNAVAILABLE
// is unusable with errUnsupported.
func (m *Manager) call(ctx context.Context, userID, deviceID, sessionID string, timeout time.Duration, call *circusv1.DeviceCall) (*circusv1.DeviceResult, outcome, bool, error) {
	if !m.cfg.Online(deviceID) {
		return nil, offline, false, nil
	}
	name, deleted, err := m.deviceName(ctx, deviceID)
	switch {
	case err != nil:
		return nil, transient, false, err
	case deleted:
		return nil, unusable, false, errRevoked
	}
	id, err := uuid.NewV7()
	if err != nil {
		return nil, transient, false, err
	}
	call.CallId = store.LedgerSnapshotCallPrefix + id.String()
	call.SessionId = store.LedgerSnapshotSessionPrefix + sessionID
	call.TimeoutMs = uint32(timeout.Milliseconds())
	// The router answers within the call's deadline; the margin covers
	// the trip and the queue.
	ctx, cancel := context.WithTimeout(ctx, timeout+30*time.Second)
	defer cancel()
	sub, err := m.cfg.Submit(ctx, userID, name, call)
	if err != nil {
		return nil, m.subscriptionOutcome(deviceID, err), false, err
	}
	defer sub.Close()
	dispatched := false
	for {
		update, err := sub.Next(ctx)
		if err != nil {
			return nil, m.subscriptionOutcome(deviceID, err), dispatched, err
		}
		switch u := update.GetUpdate().(type) {
		case *circusv1.CallUpdate_Dispatched_:
			dispatched = true
		case *circusv1.CallUpdate_Result:
			if fault := u.Result.GetFault(); fault != nil {
				if fault.GetCode() == circusv1.DaemonFault_CODE_TOOL_UNAVAILABLE {
					return nil, unusable, false, errUnsupported
				}
				return nil, transient, dispatched, errors.New("ledgersnaps: daemon fault " + fault.GetCode().String())
			}
			return u.Result, gotResult, true, nil
		case *circusv1.CallUpdate_Offline:
			return nil, offline, dispatched, nil
		case *circusv1.CallUpdate_Lost_, *circusv1.CallUpdate_Cancelled_:
			return nil, m.subscriptionOutcome(deviceID, nil), dispatched, errors.New("the device reply was lost or the call was cancelled")
		case *circusv1.CallUpdate_Rejected_:
			switch u.Rejected.GetCode() {
			case circusv1.CallUpdate_Rejected_CODE_UNKNOWN_DEVICE:
				return nil, unusable, false, errRevoked
			case circusv1.CallUpdate_Rejected_CODE_INVALID:
				return nil, unusable, false, errors.New("the device refused the call as invalid")
			case circusv1.CallUpdate_Rejected_CODE_OVERLOADED:
				// The router can commit dispatch before the link refuses
				// to queue the call. Neither rejection can write files.
				return nil, transient, false, errors.New("the device link was too busy to queue the call")
			}
			return nil, transient, dispatched, errors.New("the device call was rejected: " + u.Rejected.GetCode().String())
		}
		// Accepted, dispatched and unknown are not terminal.
	}
}

func (m *Manager) subscriptionOutcome(deviceID string, err error) outcome {
	if errors.Is(err, calls.ErrDeviceOffline) || !m.cfg.Online(deviceID) {
		return offline
	}
	return transient
}
