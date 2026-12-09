package codextunnel

import (
	"crypto/sha256"
	"encoding/base64"
	"regexp"
	"slices"
	"strings"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

var (
	deviceID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	version  = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+$`)
	pathPart = regexp.MustCompile(`^[A-Za-z0-9@._-]+$`)
)

func validID(s string, v uuid.Version) bool {
	id, err := uuid.Parse(s)
	return err == nil && id.Version() == v && id.Variant() == uuid.RFC4122 && id.String() == s
}

func validPath(s string) bool {
	if len(s) > 512 {
		return false
	}
	for part := range strings.SplitSeq(s, "/") {
		if part == "." || part == ".." || !pathPart.MatchString(part) {
			return false
		}
	}
	return true
}

func manifest(o *pb.CodexTunnelOpen) ([32]byte, bool) {
	var empty [32]byte
	if !validID(o.GetTunnelId(), 4) || !deviceID.MatchString(o.GetDeviceId()) ||
		o.DeviceId == "local" || o.DeviceId == "none" || len(o.Version) > 64 || !version.MatchString(o.Version) ||
		len(o.Artifacts) < 1 || len(o.Artifacts) > 4 {
		return empty, false
	}
	canonical := &pb.CodexTunnelOpen{Version: o.Version}
	for _, a := range o.Artifacts {
		switch a.GetPlatform() {
		case "linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64":
		default:
			return empty, false
		}
		path, ok := strings.CutPrefix(a.TarballPath, "/")
		encoded, sri := strings.CutPrefix(a.Integrity, "sha512-")
		digest, err := base64.StdEncoding.Strict().DecodeString(encoded)
		if a.NpmPackage != "@openai/codex-"+a.Platform || !ok || len(a.TarballPath) > 512 ||
			!strings.HasSuffix(path, ".tgz") || !validPath(path) || !validPath(a.BinaryPath) ||
			!sri || len(a.Integrity) != 95 || err != nil || len(digest) != 64 ||
			base64.StdEncoding.EncodeToString(digest) != encoded {
			return empty, false
		}
		canonical.Artifacts = append(canonical.Artifacts, &pb.CodexTunnelOpen_Artifact{
			Platform: a.Platform, NpmPackage: a.NpmPackage, TarballPath: a.TarballPath,
			Integrity: a.Integrity, BinaryPath: a.BinaryPath,
		})
	}
	slices.SortFunc(canonical.Artifacts, func(a, b *pb.CodexTunnelOpen_Artifact) int {
		return strings.Compare(a.Platform, b.Platform)
	})
	for i := 1; i < len(canonical.Artifacts); i++ {
		if canonical.Artifacts[i].Platform == canonical.Artifacts[i-1].Platform {
			return empty, false
		}
	}
	encoded, err := proto.Marshal(canonical)
	return sha256.Sum256(encoded), err == nil
}

func validClose(worker bool, c *pb.CodexTunnelClose) bool {
	switch c.GetReason() {
	case pb.CodexTunnelClose_REASON_PROCESS_EXITED:
		if worker {
			return false
		}
		switch status := c.Status.(type) {
		case *pb.CodexTunnelClose_ExitCode:
			return true
		case *pb.CodexTunnelClose_Signal:
			return status.Signal > 0
		}
		return false
	case pb.CodexTunnelClose_REASON_NO_LEASES, pb.CodexTunnelClose_REASON_WORKER_RESET:
		return worker && c.Status == nil
	case pb.CodexTunnelClose_REASON_RESUME_TIMEOUT, pb.CodexTunnelClose_REASON_IDLE_TIMEOUT, pb.CodexTunnelClose_REASON_DAEMON_SHUTDOWN:
		return !worker && c.Status == nil
	case pb.CodexTunnelClose_REASON_BUFFER_LIMIT, pb.CodexTunnelClose_REASON_PROTOCOL_ERROR:
		return c.Status == nil
	default:
		return false
	}
}
