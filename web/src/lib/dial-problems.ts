// What to say about a listen-mode machine the server couldn't dial or pair.

import type { DialProblem } from "@/api/types"
import { i18n } from "@/i18n/i18n"

/** A sentence for the add dialog: what happened and what to do. */
export const dialProblemMessage = (problem: DialProblem) => i18n.t(`devices.dialProblems.${problem}`)

/** A few words for a machine's card. */
export const dialProblemShort = (problem: DialProblem) => i18n.t(`devices.dialProblemsShort.${problem}`)
