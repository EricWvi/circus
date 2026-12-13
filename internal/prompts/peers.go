package prompts

import (
	"fmt"
	"strings"
)

var peerUserEscaper = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")

// PeerNotification wraps a message one main session sends another. sender
// is the sending session's name and user its user's display name, which is
// escaped; text is the message as sent.
func PeerNotification(sender, user, text string) string {
	return fmt.Sprintf("<peer-notification>\n<name>%s</name>\n<user>%s</user>\n"+
		"This is from another main session talking with its own user, not yours.\n"+
		"<message>%s</message>\n</peer-notification>", sender, peerUserEscaper.Replace(user), text)
}
