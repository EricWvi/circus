package sessions_test

import (
	"sync"
	"testing"

	"github.com/EricWvi/circus/internal/controlplane/sessions"
)

// The duplicate check and the local match read one snapshot of the live
// links: a machine is duplicated when two of its links report different
// non-empty host boot ids, and a worker is local to a device when the
// worker is connected on the device's machine id (its live link's, else
// the stored one), from the same (or an unknown) host boot while the device
// is online, and that machine is not duplicated.
func TestHostsPure(t *testing.T) {
	// h is a snapshot of one device and some workers.
	h := func(device sessions.Host, workers ...sessions.Host) sessions.Hosts {
		out := sessions.Hosts{Devices: map[string]sessions.Host{device.ID: device}, Workers: map[string]sessions.Host{}}
		for _, w := range workers {
			out.Workers[w.ID] = w
		}
		return out
	}
	// The device's identity stores machine m.
	device := sessions.Device{ID: "d", MachineID: "m"}
	dev := func(boot string) sessions.Host { return sessions.Host{ID: "d", MachineID: "m", HostBootID: boot} }
	wrk := func(id, machine, boot string) sessions.Host {
		return sessions.Host{ID: id, MachineID: machine, HostBootID: boot}
	}
	for _, c := range []struct {
		name       string
		hosts      sessions.Hosts
		duplicated bool
		local      bool
	}{
		{"same boot", h(dev("b1"), wrk("w", "m", "b1")), false, true},
		{"device boot unknown", h(dev(""), wrk("w", "m", "b1")), false, true},
		{"worker boot unknown", h(dev("b1"), wrk("w", "m", "")), false, true},
		{"different boots", h(dev("b1"), wrk("w", "m", "b2")), true, false},
		{"another link duplicates the machine", h(dev("b1"), wrk("w", "m", "b1"), wrk("w2", "m", "b2")), true, false},
		{"another machine", h(dev("b1"), wrk("w", "m2", "b1")), false, false},
		{"worker offline", h(dev("b1")), false, false},
		{"device offline", h(sessions.Host{ID: "other", MachineID: "m", HostBootID: "b1"}, wrk("w", "m", "b1")), false, true},
		{"device offline, another worker's boot", h(sessions.Host{ID: "other", MachineID: "m2"}, wrk("w", "m", "b1"), wrk("w2", "m", "b2")), true, false},
		{"device online on another machine than stored", h(sessions.Host{ID: "d", MachineID: "m2"}, wrk("w", "m", "b1")), false, false},
		{"no machine id", h(sessions.Host{ID: "d"}, wrk("w", "", "")), false, false},
	} {
		if got := c.hosts.Duplicated("m"); got != c.duplicated {
			t.Errorf("%s: Duplicated = %v", c.name, got)
		}
		if got := c.hosts.DuplicatedMachines()["m"]; got != c.duplicated {
			t.Errorf("%s: DuplicatedMachines = %v", c.name, c.hosts.DuplicatedMachines())
		}
		if got := c.hosts.Local("w", device); got != c.local {
			t.Errorf("%s: Local = %v", c.name, got)
		}
	}
	// Links count for the duplicate check, not for the match.
	cloned := h(dev("b1"), wrk("w", "m", "b1"))
	cloned.Links = []sessions.Host{wrk("w", "m", "b1"), wrk("w", "m", "b2")}
	if !cloned.Duplicated("m") || !cloned.DuplicatedMachines()["m"] || cloned.Local("w", device) {
		t.Error("two links of one worker from two hosts: not duplicated")
	}
	if h(sessions.Host{ID: "d", HostBootID: "b1"}, wrk("w", "", "b2")).Duplicated("") {
		t.Error("an empty machine id is duplicated")
	}
}

// Service.Hosts takes devices from Config.DeviceHosts and Config.DeviceLinks
// and workers from their live connections. The local match reads only the
// current connection of each worker; the duplicate check counts every
// connection not closed yet, so two processes of one worker identity (a
// cloned disk carrying its credential) on hosts with different boot ids
// make the machine duplicated while both are connected.
func TestServiceHosts(t *testing.T) {
	var mu sync.Mutex
	var devices, deviceLinks []sessions.Host
	setDevice := func(boot string, superseded ...string) {
		mu.Lock()
		defer mu.Unlock()
		devices = []sessions.Host{{ID: "dev", MachineID: "m", HostBootID: boot}}
		deviceLinks = append([]sessions.Host(nil), devices...)
		for _, b := range superseded {
			deviceLinks = append(deviceLinks, sessions.Host{ID: "dev", MachineID: "m", HostBootID: b})
		}
	}
	read := func(list *[]sessions.Host) func(string) []sessions.Host {
		return func(userID string) []sessions.Host {
			mu.Lock()
			defer mu.Unlock()
			if userID != "owner" {
				return nil
			}
			return append([]sessions.Host(nil), *list...)
		}
	}
	f := newFixture(t, func(c *sessions.Config) {
		c.DeviceHosts, c.DeviceLinks = read(&devices), read(&deviceLinks)
	})
	w1, w2 := f.workers[0].Identity.ID, f.workers[1].Identity.ID
	dev := sessions.Device{ID: "dev", MachineID: "m"}
	connect := func(worker, boot, hostBoot string) *sessions.Conn {
		t.Helper()
		c, err := f.svc.Connect(t.Context(), sessions.ConnInfo{WorkerID: worker, UserID: f.user.ID, BootID: f.boot(boot), MachineID: "m", HostBootID: hostBoot})
		must(t, err)
		return c
	}
	setDevice("hb-1")
	if f.svc.WorkerLocal(f.user.ID, w1, dev) {
		t.Fatal("an unconnected worker is local")
	}
	old := connect(w1, "boot-a", "hb-0")
	defer old.Close()
	if !f.svc.MachineDuplicated(f.user.ID, "m") || f.svc.WorkerLocal(f.user.ID, w1, dev) {
		t.Fatal("different host boots: not duplicated")
	}
	// A second process of the same worker identity, on another host: its
	// newer boot makes it the current connection, and the older one still
	// open keeps the machine duplicated.
	c1 := connect(w1, "boot-b", "hb-1")
	defer c1.Close()
	if h, ok := f.svc.WorkerHost(f.user.ID, w1); !ok || h != (sessions.Host{ID: w1, MachineID: "m", HostBootID: "hb-1"}) {
		t.Fatalf("WorkerHost = %+v, %v", h, ok)
	}
	if hosts := f.svc.Hosts(f.user.ID); !hosts.Duplicated("m") || !hosts.DuplicatedMachines()["m"] || hosts.Local(w1, dev) {
		t.Fatalf("two connections of one worker from two hosts: %+v", hosts)
	}
	// The older process's connection closes: only the current one counts.
	old.Close()
	if f.svc.MachineDuplicated(f.user.ID, "m") || !f.svc.WorkerLocal(f.user.ID, w1, dev) {
		t.Fatalf("hosts %+v", f.svc.Hosts(f.user.ID))
	}
	if hosts := f.svc.Hosts("someone-else"); len(hosts.Devices) != 0 || len(hosts.Workers) != 0 || len(hosts.Links) != 0 {
		t.Fatalf("another user's hosts: %+v", hosts)
	}
	// A superseded daemon link that has not closed yet counts the same way.
	setDevice("hb-1", "hb-9")
	if !f.svc.MachineDuplicated(f.user.ID, "m") || f.svc.WorkerLocal(f.user.ID, w1, dev) {
		t.Fatal("a cloned daemon credential is not duplicated")
	}
	setDevice("")
	if !f.svc.WorkerLocal(f.user.ID, w1, dev) {
		t.Fatal("an unknown device boot blocks the match")
	}
	// A second worker on the machine from another host: the machine is
	// duplicated and no worker is local any more.
	c2 := connect(w2, "boot-c", "hb-2")
	if !f.svc.MachineDuplicated(f.user.ID, "m") || f.svc.WorkerLocal(f.user.ID, w1, dev) {
		t.Fatal("a cloned machine is not duplicated")
	}
	c2.Close()
	if f.svc.MachineDuplicated(f.user.ID, "m") || !f.svc.WorkerLocal(f.user.ID, w1, dev) {
		t.Fatal("a closed connection still counts")
	}
	// Without the device's daemon the worker stays local to it, on the
	// machine id its identity stores.
	mu.Lock()
	devices, deviceLinks = nil, nil
	mu.Unlock()
	if !f.svc.WorkerLocal(f.user.ID, w1, dev) || f.svc.WorkerLocal(f.user.ID, w1, sessions.Device{ID: "dev", MachineID: "m2"}) {
		t.Fatal("an offline device does not use its stored machine id")
	}
	c1.Close()
	if _, ok := f.svc.WorkerHost(f.user.ID, w1); ok || f.svc.WorkerLocal(f.user.ID, w1, dev) {
		t.Fatal("a disconnected worker is local")
	}
}
