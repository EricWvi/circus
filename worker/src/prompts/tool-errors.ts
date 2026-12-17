const busyReason = "Too many requests in progress.";

export const toolErrors = {
  disconnected: "The worker is not connected to circus. Retry shortly.",
  busyReason,
  busy: busyReason + " Retry shortly.",
  leaseLost: "The session lease was lost. Do not retry this request in this turn. When the session resumes, check whether it took effect before repeating it.",
  linkLost: "The connection closed before a reply arrived.",
  stopped: "Stopped waiting for the request.",
  reportDevice: "Report the device problem to your main session.",
  offline: "Ask the user to check the device connection.",
};

export function rejectionText(reason: string, nextStep?: string): string {
  reason = reason.trim() || "The request was rejected.";
  return nextStep ? `${reason} ${nextStep}` : reason;
}
