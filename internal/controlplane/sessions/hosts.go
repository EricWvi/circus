package sessions

// Host is the machine a live daemon or worker link runs on: the identity
// (device or worker id), the machine id it runs on and the host boot id it
// reported ("" when unknown).
type Host struct {
	ID, MachineID, HostBootID string
}

// Hosts is a snapshot of one user's live links. Devices and Workers hold
// the current link of each identity by its id: devices with a ready daemon
// link, workers with an open connection of their current boot (the latest
// one, attached or not: scheduling checks attachment on the connection
// itself); the local match reads only these. Links holds every link of the
// user that has not closed yet, older or superseded ones of an identity
// included: a cloned disk carrying one credential runs two processes of
// that identity, and only their links together show the two host boot
// ids. The duplicate-machine check reads Devices, Workers and Links.
type Hosts struct {
	Devices, Workers map[string]Host
	Links            []Host
}

// Hosts returns the user's live links now. The device side comes from
// Config.DeviceHosts and Config.DeviceLinks, asked without s.mu held.
func (s *Service) Hosts(userID string) Hosts {
	h := Hosts{Devices: map[string]Host{}, Workers: map[string]Host{}}
	if s.cfg.DeviceHosts != nil {
		for _, d := range s.cfg.DeviceHosts(userID) {
			h.Devices[d.ID] = d
		}
	}
	if s.cfg.DeviceLinks != nil {
		h.Links = append(h.Links, s.cfg.DeviceLinks(userID)...)
	}
	s.mu.Lock()
	defer s.unlock()
	latest := map[string]uint64{}
	for _, c := range s.conns {
		if c.userID != userID || c.closed {
			continue
		}
		// Every open link counts for the duplicate check, of any boot.
		h.Links = append(h.Links, c.host)
		// The worker's current link: of its current boot, the latest one
		// (a reconnect).
		if s.stale(c) || c.seq < latest[c.workerID] {
			continue
		}
		latest[c.workerID] = c.seq
		h.Workers[c.workerID] = c.host
	}
	return h
}

// all is every link of the snapshot, for the duplicate check.
func (h Hosts) all() []Host {
	out := make([]Host, 0, len(h.Devices)+len(h.Workers)+len(h.Links))
	for _, side := range []map[string]Host{h.Devices, h.Workers} {
		for _, host := range side {
			out = append(out, host)
		}
	}
	return append(out, h.Links...)
}

// Duplicated reports whether machineID is duplicated: two of the live
// links on it (Devices, Workers and Links), daemon or worker, of one
// identity or of two, report different non-empty host boot ids, so two
// machines share the machine id (a cloned image or disk). An empty machine
// id is never duplicated.
func (h Hosts) Duplicated(machineID string) bool {
	if machineID == "" {
		return false
	}
	seen := ""
	for _, host := range h.all() {
		if host.MachineID != machineID || host.HostBootID == "" {
			continue
		}
		if seen != "" && seen != host.HostBootID {
			return true
		}
		seen = host.HostBootID
	}
	return false
}

// DuplicatedMachines returns the duplicated machine ids among the live
// links (see Duplicated).
func (h Hosts) DuplicatedMachines() map[string]bool {
	boots := map[string]string{}
	out := map[string]bool{}
	for _, host := range h.all() {
		if host.MachineID == "" || host.HostBootID == "" {
			continue
		}
		if seen, ok := boots[host.MachineID]; ok && seen != host.HostBootID {
			out[host.MachineID] = true
		}
		boots[host.MachineID] = host.HostBootID
	}
	return out
}

// Device names a device for the local match: its id and the machine id
// its identity has stored, which counts while it has no live link.
type Device struct{ ID, MachineID string }

// Local reports whether worker workerID is local to device d: the worker
// is connected and runs on d's machine (OnMachine). The device need not be
// connected: a local session's agent runs its native tools on the worker,
// without the daemon.
func (h Hosts) Local(workerID string, d Device) bool {
	w, ok := h.Workers[workerID]
	return ok && h.OnMachine(w.MachineID, d)
}

// OnMachine reports whether machineID is device d's machine and may run
// its local sessions: the machine id of d's live link while it is online,
// else the one its identity has stored, and that machine is not
// duplicated. With the device online, its host boot id and the worker's
// must be equal or one unknown; unequal ones make the machine duplicated,
// so the duplicate check covers it. It is the local match without the
// worker's link (Local), for a worker's local devices.
func (h Hosts) OnMachine(machineID string, d Device) bool {
	device := d.MachineID
	if live, ok := h.Devices[d.ID]; ok {
		device = live.MachineID
	}
	return machineID != "" && machineID == device && !h.Duplicated(machineID)
}

// MachineDuplicated reports whether the user's machine machineID is
// duplicated now (Hosts.Duplicated).
func (s *Service) MachineDuplicated(userID, machineID string) bool {
	return s.Hosts(userID).Duplicated(machineID)
}

// WorkerLocal reports whether the user's worker workerID is local to
// device d now (Hosts.Local).
func (s *Service) WorkerLocal(userID, workerID string, d Device) bool {
	return s.Hosts(userID).Local(workerID, d)
}

// WorkerHost returns the machine of the worker's live link: its current
// boot's latest open connection, attached or not. ok is false when it has
// none.
func (s *Service) WorkerHost(userID, workerID string) (Host, bool) {
	h, ok := s.Hosts(userID).Workers[workerID]
	return h, ok
}
