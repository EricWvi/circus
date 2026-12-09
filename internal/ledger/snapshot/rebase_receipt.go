package snapshot

import (
	"encoding/base64"
	"strings"
)

// A rebase reply carries a bitmap in request order, so the control
// plane can distinguish writes the daemon confirms from matching local edits.
// Even for a full request the prefix fits in the existing error detail limit.
const rebaseReceiptPrefix = "Applied edits: "

func RebaseWriteDetail(detail string, editCount int, applied []int) string {
	if len(applied) == 0 {
		return detail
	}
	bits := make([]byte, (editCount+7)/8)
	for _, i := range applied {
		bits[i/8] |= 1 << (i % 8)
	}
	return rebaseReceiptPrefix + base64.RawStdEncoding.EncodeToString(bits) + "\n" + detail
}

// RebaseWrittenEdits returns only writes acknowledged by the daemon. A
// preflight refusal or a reply without a receipt supplies no write evidence.
func RebaseWrittenEdits(detail string, editCount int) []int {
	data, ok := strings.CutPrefix(detail, rebaseReceiptPrefix)
	if !ok {
		return nil
	}
	line, _, _ := strings.Cut(data, "\n")
	if len(line) != base64.RawStdEncoding.EncodedLen((editCount+7)/8) {
		return nil
	}
	bits, err := base64.RawStdEncoding.Strict().DecodeString(line)
	if err != nil {
		return nil
	}
	var edits []int
	for i := range editCount {
		if bits[i/8]&(1<<(i%8)) != 0 {
			edits = append(edits, i)
		}
	}
	return edits
}

// RebaseDiagnostic strips the write receipt from the device's explanation.
func RebaseDiagnostic(detail string) string {
	if strings.HasPrefix(detail, rebaseReceiptPrefix) {
		_, rest, _ := strings.Cut(detail, "\n")
		return rest
	}
	return detail
}
