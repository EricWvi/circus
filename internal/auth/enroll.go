package auth

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/EricWvi/circus/internal/store"
)

// Enrollment errors. The messages are safe to show to the enrolling client.
var (
	// ErrEnrollRejected is every token failure: unknown, already used,
	// expired, or not issued for the requested role. The cases are
	// deliberately indistinguishable.
	ErrEnrollRejected = errors.New("enrollment token rejected: it is unknown, already used, expired, or not issued for this role")
	// ErrIdentityLimit reports a full identity quota. The token remains unused.
	ErrIdentityLimit = errors.New("live identity limit reached")
	// ErrNameTaken reports that the token's user already has a live identity
	// of the requested role whose name differs at most in ASCII case. The
	// token is not consumed.
	ErrNameTaken = errors.New("name already taken")
	// ErrReplaceOnline refuses a rejoin while the identity it replaces is
	// connected. The token is not consumed.
	ErrReplaceOnline = errors.New("the identity this link replaces is online")
	// ErrStillRunning refuses an enrollment while the user's identity of
	// the same role on this machine (the same machine id) is connected from
	// the same host boot: it still runs here. The token is not consumed.
	ErrStillRunning = errors.New("this machine's earlier identity of this role is still running")
	// ErrDuplicateMachine refuses an enrollment while the user's identity
	// of the same role and machine id is connected from another host boot:
	// two machines share the machine id (a cloned image). The token is not
	// consumed.
	ErrDuplicateMachine = errors.New("another running machine reports this machine id")
	// ErrMachineHasIdentity refuses a rejoin from a machine that already
	// has a live identity of the role (the same machine id) other than the
	// one the link replaces. The token is not consumed.
	ErrMachineHasIdentity = errors.New("this machine already has another identity of this role")
	// ErrReplaceGone refuses a rejoin whose identity was deleted, or is no
	// longer the token user's, since the token was issued. The token is not
	// consumed, but it can never be used.
	ErrReplaceGone = errors.New("the identity this link replaces no longer exists")
	// ErrInvalidRequest reports a malformed enrollment or token request.
	ErrInvalidRequest = errors.New("invalid request")
)

const (
	// DefaultEnrollTTL is the default lifetime of a one-time token.
	DefaultEnrollTTL = time.Hour
	// MaxEnrollTTL bounds a one-time token's lifetime.
	MaxEnrollTTL = 7 * 24 * time.Hour
	// MaxLiveDevices and MaxLiveWorkers are per-user enrollment limits.
	MaxLiveDevices = 32
	MaxLiveWorkers = 4
	// MaxNameLen bounds an identity name.
	MaxNameLen = 63
	// maxFieldLen bounds the free-form identity fields a client reports.
	maxFieldLen = 255
	// MaxOSUserLen bounds the reported OS user name.
	MaxOSUserLen = 256
	// MaxHostBootIDLen bounds a reported host boot id (a hex SHA-256).
	MaxHostBootIDLen = 128
)

// HostBootID returns a reported host boot id, or "" (unknown) when it is
// longer than MaxHostBootIDLen.
func HostBootID(v string) string {
	if len(v) > MaxHostBootIDLen {
		return ""
	}
	return v
}

// CheckIdentityLimit reports ErrIdentityLimit when userID has no enrollment
// slot for kind. Use the same transaction for this check and enrollment.
func CheckIdentityLimit(ctx context.Context, st store.Ops, userID string, kind store.PrincipalKind) error {
	n, err := st.CountLiveIdentities(ctx, kind, userID)
	if err != nil {
		return err
	}
	limit := MaxLiveDevices
	if kind == store.KindWorker {
		limit = MaxLiveWorkers
	}
	if n >= limit {
		return ErrIdentityLimit
	}
	return nil
}

// CreateEnrollToken stores a one-time token for one role of the user and
// returns its text form, which the caller shows once and then forgets. ttl
// zero means DefaultEnrollTTL; it must not exceed MaxEnrollTTL.
func CreateEnrollToken(ctx context.Context, st store.Ops, userID string, kind store.PrincipalKind, ttl time.Duration, now time.Time) (string, store.EnrollToken, error) {
	return createEnrollToken(ctx, st, userID, kind, "", ttl, now)
}

// CreateRejoinToken stores a one-time token like CreateEnrollToken whose
// enrollment replaces the user's live identity target of kind: it revokes
// target (as RevokeByID does) and takes its name (see Enroll).
// ErrNoSuchIdentity when target is not a live identity of kind of userID.
// Run it in the transaction that decided on target.
func CreateRejoinToken(ctx context.Context, st store.Ops, userID string, kind store.PrincipalKind, target string, ttl time.Duration, now time.Time) (string, store.EnrollToken, error) {
	if !kind.Valid() {
		return "", store.EnrollToken{}, fmt.Errorf("%w: unknown role %q", ErrInvalidRequest, kind)
	}
	if _, err := liveIdentity(ctx, st, kind, userID, target); err != nil {
		return "", store.EnrollToken{}, err
	}
	return createEnrollToken(ctx, st, userID, kind, target, ttl, now)
}

// liveIdentity returns the live identity id of kind owned by userID, or
// ErrNoSuchIdentity.
func liveIdentity(ctx context.Context, st store.Ops, kind store.PrincipalKind, userID, id string) (store.Identity, error) {
	if id == "" {
		return store.Identity{}, fmt.Errorf("%w: no %s id", ErrNoSuchIdentity, AdminNoun(kind))
	}
	ident, err := st.GetIdentity(ctx, kind, id)
	if errors.Is(err, store.ErrNotFound) || err == nil && (ident.DeletedAt != 0 || ident.UserID != userID) {
		return store.Identity{}, fmt.Errorf("%w: no %s %s", ErrNoSuchIdentity, AdminNoun(kind), id)
	}
	return ident, err
}

func createEnrollToken(ctx context.Context, st store.Ops, userID string, kind store.PrincipalKind, replace string, ttl time.Duration, now time.Time) (string, store.EnrollToken, error) {
	if ttl == 0 {
		ttl = DefaultEnrollTTL
	}
	if ttl < time.Second || ttl > MaxEnrollTTL {
		return "", store.EnrollToken{}, fmt.Errorf("%w: ttl must be between 1s and %v", ErrInvalidRequest, MaxEnrollTTL)
	}
	if !kind.Valid() {
		return "", store.EnrollToken{}, fmt.Errorf("%w: unknown role %q", ErrInvalidRequest, kind)
	}
	token, err := NewToken()
	if err != nil {
		return "", store.EnrollToken{}, err
	}
	id, err := newID()
	if err != nil {
		return "", store.EnrollToken{}, err
	}
	t := store.EnrollToken{
		ID:        id,
		UserID:    userID,
		TokenHash: HashToken(token),
		Kinds:     []store.PrincipalKind{kind},
		CreatedAt: now.UnixMilli(),
		ExpiresAt: now.Add(ttl).UnixMilli(),
		ReplaceID: replace,
	}
	if err := st.CreateEnrollToken(ctx, t); err != nil {
		return "", store.EnrollToken{}, fmt.Errorf("auth: store enroll token: %w", err)
	}
	return token, t, nil
}

// EnrollRequest is what a joining machine presents for one role, and how
// the control plane tells whether an identity is connected.
type EnrollRequest struct {
	Token string // the one-time token; secret
	Kind  store.PrincipalKind
	// Name is the identity name; empty for the first label of Hostname,
	// or for the name of the identity the enrollment replaces.
	Name          string
	Hostname      string
	MachineID     string
	OS            string
	Arch          string
	ClientVersion string
	// OSUser is the reported OS user, display only (at most MaxOSUserLen).
	OSUser string
	// HostBootID is the reported host boot id; "" when unknown.
	HostBootID string
	// Presence reports whether an identity the enrollment would replace is
	// connected now, and from which host boot; see Enroll. It is the
	// control plane's, not the client's. Nil counts every identity as
	// online from an unknown boot, so no replacement succeeds.
	Presence PresenceFunc
}

// Presence is what the control plane knows of an identity's link now.
type Presence struct {
	Online bool
	// HostBootID is the host boot id the live link reported; "" when
	// offline or unknown.
	HostBootID string
}

// PresenceFunc reports whether the live identity id of kind, owned by
// userID, is connected to the control plane now, and from which host boot.
type PresenceFunc func(ctx context.Context, kind store.PrincipalKind, userID, id string) (Presence, error)

// Enrollment is the outcome of a successful Enroll.
type Enrollment struct {
	Identity     store.Identity
	CredentialID string
	// Token is the long-term bearer token. Secret: hand it to the client and
	// drop it.
	Token string
	// Replaced are the identities the enrollment replaced, as they were
	// before their revocation: first the rejoin token's identity, or this
	// machine's earlier identity of the role, then any further identity of
	// the role on this machine. Empty when it replaced none.
	// ReplacedCredentials counts the credentials the revocations revoked.
	Replaced            []store.Identity
	ReplacedCredentials int
}

// Enroll exchanges a one-time token for a new identity of the requested kind
// and its long-term credential, in one store transaction (see the package
// doc). Token failures return ErrEnrollRejected, a full identity quota
// ErrIdentityLimit, a taken name ErrNameTaken, malformed fields
// ErrInvalidRequest, a rejoin that cannot replace its identity
// ErrReplaceOnline, ErrReplaceGone or ErrMachineHasIdentity, and an identity of this machine that
// is connected ErrStillRunning or ErrDuplicateMachine. Other errors come
// from the store. Names are compared ignoring ASCII case
// (store.IdentityNameKey).
//
// A plain enrollment replaces this machine's identities of the role: the
// user's live identities of the kind whose machine id is req.MachineID
// (which covers the OS user, container and CIRCUS_INSTANCE, so it names one
// place a role runs). When one of them is connected (req.Presence), Enroll
// refuses: ErrStillRunning when its host boot id is req.HostBootID or
// either is unknown, ErrDuplicateMachine when they differ. Otherwise it
// revokes them as RevokeByID does and, without req.Name, the new identity
// takes the name of the most recently seen one.
//
// A token issued by CreateRejoinToken replaces only its identity, wherever
// it ran: in the same transaction Enroll checks that the identity is still
// live and the token user's (ErrReplaceGone), asks req.Presence whether it
// is connected (ErrReplaceOnline), refuses when this machine has another
// live identity of the role (ErrMachineHasIdentity), revokes the identity
// as RevokeByID does and creates the new one under its name. A request
// naming another name is refused (ErrInvalidRequest); the hostname is not
// used.
//
// Presence is asked inside the transaction, after the token is used, and
// its answer is final for this enrollment. An identity whose link is
// closing counts as online until the control plane has finished closing it
// (it is still listed as connected until then), so an enrollment that races
// a stopping daemon or worker is refused and succeeds when retried a moment
// later. A link that connects with the old credential after the check is
// cut as an administrator's revocation cuts it: new connections are refused
// at once and live ones end at their next credential check.
func Enroll(ctx context.Context, st store.Store, req EnrollRequest, now time.Time) (Enrollment, error) {
	if err := validateEnrollment(req); err != nil {
		return Enrollment{}, err
	}
	if !WellFormed(req.Token) {
		return Enrollment{}, ErrEnrollRejected
	}
	credentials, err := NewEnrollmentCredentials()
	if err != nil {
		return Enrollment{}, err
	}
	hash := HashToken(req.Token)
	at := now.UnixMilli()
	var out Enrollment
	err = st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		tok, err := tx.UseEnrollToken(ctx, hash, at, req.MachineID)
		if errors.Is(err, store.ErrTokenUnusable) {
			return ErrEnrollRejected
		}
		if err != nil {
			return err
		}
		if !sameHash(tok.TokenHash, hash) || !slices.Contains(tok.Kinds, req.Kind) {
			return ErrEnrollRejected
		}
		out, err = createEnrollment(ctx, tx, req, tok.UserID, tok.ReplaceID, credentials, "", nil, now)
		return err
	})
	if err != nil {
		return Enrollment{}, err
	}
	return out, nil
}

// EnrollmentCredentials are generated before a machine is paired and saved
// only when its reported facts can be enrolled.
type EnrollmentCredentials struct {
	PrincipalID string
	Token       string
}

func NewEnrollmentCredentials() (EnrollmentCredentials, error) {
	id, err := newID()
	if err != nil {
		return EnrollmentCredentials{}, err
	}
	token, err := NewToken()
	return EnrollmentCredentials{PrincipalID: id, Token: token}, err
}

// EnrollListening creates an identity paired through the machine's listener.
func EnrollListening(ctx context.Context, st store.Store, req EnrollRequest, userID, replaceID string, credentials EnrollmentCredentials, address string, sealed []byte, now time.Time) (Enrollment, error) {
	if err := validateEnrollment(req); err != nil {
		return Enrollment{}, err
	}
	var out Enrollment
	err := st.Tx(ctx, func(ctx context.Context, tx store.Ops) error {
		var err error
		out, err = createEnrollment(ctx, tx, req, userID, replaceID, credentials, address, sealed, now)
		return err
	})
	if err != nil {
		return Enrollment{}, err
	}
	return out, nil
}

func validateEnrollment(req EnrollRequest) error {
	if !req.Kind.Valid() {
		return fmt.Errorf("%w: unknown role %q", ErrInvalidRequest, req.Kind)
	}
	if req.Name != "" {
		if err := ValidateName(req.Name); err != nil {
			return err
		}
	}
	if req.MachineID == "" {
		return fmt.Errorf("%w: machine id is required", ErrInvalidRequest)
	}
	if len(req.MachineID) > store.MaxMachineIDBytes {
		return fmt.Errorf("%w: machine id longer than %d bytes", ErrInvalidRequest, store.MaxMachineIDBytes)
	}
	for field, v := range map[string]string{
		"hostname": req.Hostname, "os": req.OS,
		"arch": req.Arch, "client version": req.ClientVersion,
	} {
		if len(v) > maxFieldLen {
			return fmt.Errorf("%w: %s longer than %d bytes", ErrInvalidRequest, field, maxFieldLen)
		}
	}
	if len(req.OSUser) > MaxOSUserLen {
		return fmt.Errorf("%w: os user longer than %d bytes", ErrInvalidRequest, MaxOSUserLen)
	}
	if len(req.HostBootID) > MaxHostBootIDLen {
		return fmt.Errorf("%w: host boot id longer than %d bytes", ErrInvalidRequest, MaxHostBootIDLen)
	}
	return nil
}

func createEnrollment(ctx context.Context, tx store.Ops, req EnrollRequest, userID, replaceID string, credentials EnrollmentCredentials, address string, sealed []byte, now time.Time) (Enrollment, error) {
	credID, err := newID()
	if err != nil {
		return Enrollment{}, err
	}
	at := now.UnixMilli()
	name := req.Name
	var replaced []store.Identity
	if replaceID != "" {
		target, err := CheckReplacement(ctx, tx, req.Kind, userID, replaceID, req.Name, req.Presence)
		if err != nil {
			return Enrollment{}, err
		}
		replaced = append(replaced, target)
		name = target.Name
	}
	var here []store.Identity
	if replaceID != "" {
		// A rejoin replaces only the identity its link names.
		if err := noOtherMachineIdentity(ctx, tx, req, userID, replaceID); err != nil {
			return Enrollment{}, err
		}
	} else if here, err = machineIdentities(ctx, tx, req, userID); err != nil {
		return Enrollment{}, err
	}
	replaced = append(replaced, here...)
	if name == "" && len(here) > 0 {
		name = here[0].Name
	}
	if name == "" {
		name = DefaultName(req.Hostname)
		if err := ValidateName(name); err != nil {
			return Enrollment{}, err
		}
	}
	var n int
	for _, r := range replaced {
		revoked, err := revokeIn(ctx, tx, req.Kind, r.ID, now)
		if err != nil {
			return Enrollment{}, err
		}
		n += revoked
	}
	if err := CheckIdentityLimit(ctx, tx, userID, req.Kind); err != nil {
		return Enrollment{}, err
	}
	id := store.Identity{
		Kind: req.Kind, ID: credentials.PrincipalID, UserID: userID, Name: name,
		MachineID: req.MachineID, OS: req.OS, Arch: req.Arch, Hostname: req.Hostname,
		ClientVersion: req.ClientVersion, CreatedAt: at, DialAddress: address, DialToken: sealed, OSUser: req.OSUser,
	}
	if err := tx.CreateIdentity(ctx, id); err != nil {
		if errors.Is(err, store.ErrExists) {
			held := name
			if h, err := tx.GetIdentityByName(ctx, req.Kind, userID, name); err == nil {
				held = h.Name
			}
			return Enrollment{}, fmt.Errorf("%w: a %s named %q already exists", ErrNameTaken, RoleName(req.Kind), held)
		}
		return Enrollment{}, err
	}
	cred := store.Credential{ID: credID, Kind: req.Kind, PrincipalID: credentials.PrincipalID, TokenHash: HashToken(credentials.Token), CreatedAt: at}
	if err := tx.CreateCredential(ctx, cred); err != nil {
		return Enrollment{}, err
	}
	// A rejoin from another machine leaves the replaced one's.
	for _, r := range replaced {
		if err := ForgetMachine(ctx, tx, r.UserID, r.MachineID); err != nil {
			return Enrollment{}, err
		}
	}
	return Enrollment{Identity: id, CredentialID: credID, Token: credentials.Token, Replaced: replaced, ReplacedCredentials: n}, nil
}

// noOtherMachineIdentity refuses a rejoin from a machine that has a live
// identity of the role besides the link's target: ErrMachineHasIdentity.
func noOtherMachineIdentity(ctx context.Context, tx store.Ops, req EnrollRequest, userID, target string) error {
	all, err := tx.ListIdentities(ctx, req.Kind, userID)
	if err != nil {
		return err
	}
	for _, id := range all {
		if id.MachineID == req.MachineID && id.ID != target {
			return fmt.Errorf("%w: this machine is already %s %q (%s). Delete that %s in the Web UI first, "+
				"or join with an ordinary link, which replaces it", ErrMachineHasIdentity, RoleName(req.Kind), id.Name, id.ID, AdminNoun(req.Kind))
		}
	}
	return nil
}

// machineIdentities returns the user's live identities of req.Kind on
// req.MachineID, most recently seen first, once none of them is
// connected: ErrStillRunning or ErrDuplicateMachine otherwise.
func machineIdentities(ctx context.Context, tx store.Ops, req EnrollRequest, userID string) ([]store.Identity, error) {
	all, err := tx.ListIdentities(ctx, req.Kind, userID)
	if err != nil {
		return nil, err
	}
	var out []store.Identity
	for _, id := range all {
		if id.MachineID != req.MachineID {
			continue
		}
		p := Presence{Online: true}
		if req.Presence != nil {
			if p, err = req.Presence(ctx, req.Kind, userID, id.ID); err != nil {
				return nil, fmt.Errorf("auth: check whether %s %s is online: %w", RoleName(req.Kind), id.ID, err)
			}
		}
		if !p.Online {
			out = append(out, id)
			continue
		}
		if p.HostBootID != "" && req.HostBootID != "" && p.HostBootID != req.HostBootID {
			return nil, fmt.Errorf("%w: %s %q (%s) is connected from another machine with the same machine id, a cloned machine. "+
				"On one of the two, regenerate the machine id (`sudo rm /etc/machine-id && sudo systemd-machine-id-setup`) "+
				"or set %s to a value of its own, then join again", ErrDuplicateMachine, RoleName(req.Kind), id.Name, id.ID, "CIRCUS_MACHINE_ID")
		}
		return nil, fmt.Errorf("%w: %s %q (%s) is connected from this machine now. Stop it first, then join again",
			ErrStillRunning, RoleName(req.Kind), id.Name, id.ID)
	}
	slices.SortStableFunc(out, func(a, b store.Identity) int {
		return cmp.Compare(lastSeen(b), lastSeen(a))
	})
	return out, nil
}

// lastSeen is when the identity last connected, disconnected or enrolled.
func lastSeen(id store.Identity) int64 {
	return max(id.LastConnectedAt, id.LastDisconnectedAt, id.CreatedAt)
}

// CheckReplacement checks that a replacement target is live, owned by the
// caller, and offline. Recheck in the transaction that actually replaces it.
func CheckReplacement(ctx context.Context, ops store.Ops, kind store.PrincipalKind, userID, id, name string, check PresenceFunc) (store.Identity, error) {
	target, err := liveIdentity(ctx, ops, kind, userID, id)
	if errors.Is(err, ErrNoSuchIdentity) {
		return store.Identity{}, fmt.Errorf("%w: it was deleted since the link was issued; ask for a new link", ErrReplaceGone)
	}
	if err != nil {
		return store.Identity{}, err
	}
	if name != "" && store.IdentityNameKey(name) != store.IdentityNameKey(target.Name) {
		return store.Identity{}, fmt.Errorf("%w: this link rejoins as %s %q, which keeps its name; join without --name, or with --name %s",
			ErrInvalidRequest, RoleName(kind), target.Name, target.Name)
	}
	p := Presence{Online: true}
	if check != nil {
		if p, err = check(ctx, kind, userID, target.ID); err != nil {
			return store.Identity{}, fmt.Errorf("auth: check whether %s %s is online: %w", RoleName(kind), target.ID, err)
		}
	}
	if p.Online {
		return store.Identity{}, fmt.Errorf("%w: %s %q (%s) is connected now", ErrReplaceOnline, RoleName(kind), target.Name, target.ID)
	}
	return target, nil
}

// RoleName returns the user-facing role of a kind: "daemon" for a device
// identity, "worker" for a worker.
func RoleName(k store.PrincipalKind) string {
	if k == store.KindDevice {
		return "daemon"
	}
	return string(k)
}

// AdminNoun returns the administrative noun of a kind, as the server CLI
// spells it: "device" or "worker" (`circus server device revoke`).
func AdminNoun(k store.PrincipalKind) string { return string(k) }

// DefaultName derives an identity name from a hostname: its first label
// ("laptop.local" → "laptop").
func DefaultName(hostname string) string {
	for i := range len(hostname) {
		if hostname[i] == '.' {
			return hostname[:i]
		}
	}
	return hostname
}

// ValidateName accepts 1 to MaxNameLen characters from [A-Za-z0-9._-],
// starting with a letter or digit. Names address devices in tool calls, so
// they stay simple to type and quote.
func ValidateName(name string) error {
	if name == "" || len(name) > MaxNameLen {
		return fmt.Errorf("%w: name must be 1 to %d characters; pass --name", ErrInvalidRequest, MaxNameLen)
	}
	for i := range len(name) {
		c := name[i]
		alnum := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
		if !alnum && (i == 0 || c != '.' && c != '_' && c != '-') {
			return fmt.Errorf("%w: name %q must use letters, digits, '.', '_' or '-' and start with a letter or digit; pass --name", ErrInvalidRequest, name)
		}
	}
	return nil
}
