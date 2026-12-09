package link

import circusv1 "github.com/EricWvi/circus/gen/go/circus/v1"

func codexRevoked(err error) bool {
	_, revoked := RevokedPrincipal(err)
	return revoked
}

func (c *Client) handleCodex(a *connection, msg *circusv1.DaemonDownlink) {
	if a.codex == nil {
		if order := msg.GetOpenCodexTunnel(); order != nil {
			_, _ = a.sendCodex(&circusv1.DaemonUplink{Payload: &circusv1.DaemonUplink_CodexTunnelOpenResult{
				CodexTunnelOpenResult: &circusv1.CodexTunnelOpenResult{
					TunnelId: order.GetOpen().GetTunnelId(),
					Result: &circusv1.CodexTunnelOpenResult_Rejected_{Rejected: &circusv1.CodexTunnelOpenResult_Rejected{
						Code: circusv1.CodexTunnelOpenResult_Rejected_CODE_UNSUPPORTED_PLATFORM,
					}},
				},
			}})
		}
		return
	}
	switch p := msg.Payload.(type) {
	case *circusv1.DaemonDownlink_OpenCodexTunnel:
		if c.live.Load() == a {
			c.codex.Open(a.codex, p.OpenCodexTunnel)
		}
	case *circusv1.DaemonDownlink_CodexTunnelData:
		c.codex.Data(a.codex, p.CodexTunnelData)
	case *circusv1.DaemonDownlink_CodexTunnelAck:
		c.codex.Ack(a.codex, p.CodexTunnelAck)
	case *circusv1.DaemonDownlink_CodexTunnelCredit:
		c.codex.Credit(a.codex, p.CodexTunnelCredit.GetTunnelId())
	case *circusv1.DaemonDownlink_CodexTunnelSuspended:
		c.codex.Suspended(a.codex, p.CodexTunnelSuspended.GetTunnelId())
	case *circusv1.DaemonDownlink_CodexTunnelClose:
		c.codex.Close(a.codex, p.CodexTunnelClose)
	}
}
