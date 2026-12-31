import { errorMessage, isApiError } from "@/api/errors"
import { i18n } from "@/i18n/i18n"

/** A failed answer or dismissal of a question, told apart from other actions. */
export class QuestionResolveError extends Error {
  constructor(readonly error: unknown) {
    super("question resolve failed")
  }
}

/** Why a session action failed, by the server's answer. */
export function actionErrorMessage(error: unknown): string {
  if (error instanceof QuestionResolveError) {
    // Dismissed elsewhere, superseded, or expired as the session became read-only: the stream will say which.
    if (isApiError(error.error, "failed_precondition")) return i18n.t("session.question.noLongerPending")
    return actionErrorMessage(error.error)
  }
  // Read-only, no longer broken, an approval already decided: the view is behind.
  if (isApiError(error, "failed_precondition")) return i18n.t("session.actionError.stale")
  if (isApiError(error, "not_found")) return i18n.t("session.actionError.gone")
  return errorMessage(error)
}
