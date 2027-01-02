// The app's i18n keys the coverage scan (`task web:states`, see
// docs/mock/states-panel.md) accepts as never rendered by a scenario, with the reason.
// The scan fails on a key here that renders after all: then it belongs out.
// Plural forms count as one key (`sessionList.count`, not `_one`).

export interface AllowGroup {
  /**
   * The kind of reason, for the scan's totals: only the server says it
   * (`server`); only a race between two changes shows it (`race`); a value
   * the server doesn't send (`enum`); the browser decides (`browser`);
   * only screen readers get it (`aria`); it shows while a call is in
   * flight, which "Hang" holds by hand (`pending`); the API failure switch
   * shows it when the action is done by hand, which no play does
   * (`switch`); the mock has no data for it yet (`gap`); a scenario lays
   * it out for a person to open, one of many alike, and no play opens
   * each (`manual`).
   */
  group: "server" | "race" | "enum" | "browser" | "aria" | "pending" | "switch" | "gap" | "manual"
  /** One line: why the scan can't reach these. */
  reason: string
  keys: string[]
}

export const COVERAGE_ALLOWLIST: AllowGroup[] = [
  {
    group: "gap",
    reason:
      "The Changes tab's repository states the mock's demo doesn't have: a branch before its first commit, the rarer conflicts, a cherry-pick, revert, bisect or patches under way, a submodule added or removed (a side absent beside a reference), a text with mixed line endings, a diff's tab whose device goes offline, and the new session page's draft in a folder outside a repository or on a device without Git.",
    keys: [
      "changes.branch.noCommit",
      "changes.conflict.addedByThem",
      "changes.conflict.addedByUs",
      "changes.conflict.bothDeleted",
      "changes.conflict.deletedByUs",
      "changes.operation.apply",
      "changes.operation.bisect",
      "changes.operation.cherryPick",
      "changes.operation.revert",
      "changes.diff.absent",
      "changes.diff.unreadable",
      "changes.diff.eol.mixed",
      "tabPanel.blocked.locationNoGit",
      "tabPanel.blocked.locationNotRepository",
    ],
  },
  {
    group: "enum",
    reason: "A change's kind, a conflict's kind or a side's state the client doesn't know (a newer server's).",
    keys: ["changes.kind.other", "changes.conflict.other", "changes.diff.noPreview"],
  },
  {
    group: "server",
    reason: "SessionGitService's refusals the Web UI never provokes: the device reads all taken (after retries), a malformed path, an agent's session.",
    keys: ["changes.reasons.busy", "changes.reasons.invalidPath", "changes.reasons.mainSessionOnly"],
  },
  {
    group: "switch",
    reason:
      "The new session page's draft failing to move (the location switched): the API failure switch on sessions.moveDraftSession shows it when a location is chosen by hand and confirmed.",
    keys: ["projects.switchLocation.failed"],
  },
  {
    group: "switch",
    reason:
      "The new session page's first message naming a draft that is gone: the API failure switch on sessions.createSession with not_found shows it when a message is sent by hand with a draft open (and so does another window deleting the draft first).",
    keys: ["projects.draftGone"],
  },
  {
    group: "race",
    reason:
      "The new session page's first message naming its draft after another window moved it: only two pages of one project racing show it.",
    keys: ["projects.draftMoved"],
  },
  // Laid out for a person to open.
  {
    group: "manual",
    reason:
      "Why saving a device's file as an attachment failed, in a failure notice's details: tabs.files' saveFailed shows one (the file changed); the presets savetoolarge and savebusy give these two for a person to open, and only a race (the file turned into a folder between the listing and the save) the third.",
    keys: ["files.take.reasons.tooLarge", "files.take.reasons.busy", "files.take.reasons.notRegular"],
  },
  {
    group: "manual",
    reason:
      "The snapshot errors of the session's Ledger panel: the entry session.ledger's \"errors\" variant lists one session per error for a person to open; its play opens none (opening each in turn showed each for a moment only).",
    keys: [
      "unspecified",
      "invalid_request",
      "state_dir_unknown",
      "unsupported_os",
      "path_conflict",
      "no_space",
      "absent",
      "stale",
      "busy",
      "io",
      "not_owned",
      "cross_device",
      "work_root_missing",
      "timeout",
    ].map((code) => `sessionLedger.error.${code}`),
  },
  // Only the server says it.
  {
    group: "server",
    reason:
      "A Files tab search the server refuses past the page's own checks: a query by name the device doesn't take (the field holds no line break or NUL, and a long one is said before it is sent), and the user's allowance of searches taken (the mock has none).",
    keys: ["files.find.invalid", "files.find.busy"],
  },
  {
    group: "server",
    reason: "A field the server refuses although the form's own checks passed; the mock's checks are the form's.",
    keys: [
      "validation.baseUrlRejected",
      "validation.codexCredentialRequired",
      "validation.codexWorkerRejected",
      "validation.credentialRequired",
      "validation.deviceUnknown",
      "validation.envNameRejected",
      "validation.envValueRejected",
      "validation.keyRejected",
      "validation.locationsTooMany",
      "validation.modelRejected",
      "validation.pathRejected",
      "validation.projectNameRejected",
      "validation.providerNameRejected",
      "validation.repoUrlRejected",
      "validation.tokenRejected",
      "devices.agents.provider.otherAgent",
      "devices.agents.unsupported",
      "auth.errors.invalidEmail",
      "auth.errors.invalidPassword",
    ],
  },
  {
    group: "server",
    reason: "More variables than the form lets anyone add: only a provider stored with more could send them.",
    keys: ["validation.envTooMany"],
  },
  {
    group: "server",
    reason: "The server's own refusals of sign-in and setup (another origin, set up meanwhile, not set up), which the mock's pages never get to.",
    keys: ["auth.errors.wrongOrigin", "auth.errors.alreadySetUp", "auth.errors.notSetUp"],
  },
  {
    group: "server",
    reason: "A Codex login the worker reports failed without saying why.",
    keys: ["providers.login.failed"],
  },
  {
    group: "server",
    reason: "A dial the server's pairing refuses outright (another server, a busy or failed handshake, a name or pairing taken), which the mock's machines don't report.",
    keys: [
      "devices.dialProblemsShort.already_paired",
      "devices.dialProblemsShort.busy",
      "devices.dialProblemsShort.handshake",
      "devices.dialProblemsShort.name_taken",
      "devices.dialProblemsShort.not_circus",
    ],
  },
  {
    group: "server",
    reason: "An update the server doesn't offer (it says why; the hint stands in for a missing reason): the mock offers every update.",
    keys: ["devices.update.notOffered", "devices.update.notOfferedHint"],
  },
  {
    group: "server",
    reason: "Issuing a link the server refuses: too many open links, or no public URL configured.",
    keys: ["devices.add.tooManyLinks", "devices.add.noPublicUrl"],
  },
  {
    group: "server",
    reason: "Merge refusals the mock never gives: a turn running or the device offline (the button is disabled first), or a refusal without a known type.",
    keys: ["sessionLedger.mergeError.TURN_RUNNING", "sessionLedger.mergeError.DEVICE_OFFLINE", "sessionLedger.mergeError.other"],
  },
  // Races.
  {
    group: "race",
    reason: "Something changed between the page's list and the action (gone, renamed, taken or edited elsewhere, a Codex worker deleted); the list refreshes first in the mock.",
    keys: [
      "session.actionError.gone",
      "session.actionError.stale",
      "session.question.noLongerPending",
      "projects.projectGone",
      "projects.locationGone",
      "projects.startConflict",
      "models.modelGone",
      "providers.form.gone",
      "providers.form.changedElsewhere",
      "providers.form.discardAndReload",
      "providers.form.limitReached",
      "providers.deleteBlocked",
      "providers.login.refused.busy",
      "providers.login.refused.gone",
      "providers.login.refused.loggedIn",
      "providers.login.refused.other",
      "providers.logout.refused.busy",
      "providers.logout.refused.other",
      "validation.codexWorkerGone",
      "devices.agents.provider.gone",
      "devices.agents.provider.boundError",
      "devices.update.deviceGone",
      "devices.update.workerGone",
      "devices.integratorWorkerGone",
      "devices.agents.workerGone",
      "devices.add.rejoinGone",
      "devices.add.rejoinOnline",
    ],
  },
  {
    group: "race",
    reason: "Saving before the device list has loaded: the page waits for the list, so the text never stays.",
    keys: ["projects.devicesNotReady"],
  },
  {
    group: "race",
    reason: "Reloading a project's settings with nothing left to discard: another tab's save, once this page hears of it, reloads fields without edits by itself.",
    keys: ["projects.reload"],
  },
  {
    group: "server",
    reason:
      "Session files' refusals the mock's working directory doesn't give: the server busy past the client's limit of four reads and its retries (on a row, or in the top row's line on a re-read), a path over 4,096 bytes, a special file read as a directory, and an agent's session (whose page has no Files tab).",
    keys: [
      "files.reasons.busy",
      "files.state.busy",
      "files.reasons.invalidPath",
      "files.reasons.notRegular",
      "files.reasons.mainSessionOnly",
    ],
  },
  {
    group: "race",
    reason:
      "Session files changed between a listing and the next read (a folder turned into a file, the session deleted), or the session archived, its folder or the server lost while a Files tab shows, or a tab kept from before that can't read anything now; the mock's page knows the state before a tab opens.",
    keys: [
      "files.reasons.notDirectory",
      "files.reasons.sessionGone",
      "files.file.loadFailed",
      "files.state.archived",
      "files.state.folder",
      "files.unreadable",
      "files.file.unreadable",
    ],
  },
  {
    group: "race",
    reason:
      "A terminal refused for the session's state after its card was enabled (archived, its folder or its device gone meanwhile): the line under the cards says these together with the Files card's (tabPanel.blocked), and the mock's page knows the state first.",
    keys: ["terminal.blocked.archived", "terminal.blocked.folder", "terminal.blocked.offline"],
  },
  {
    group: "race",
    reason: "An attachment cleared while the panel shows it: the list and the chips open no attachment already cleared.",
    keys: ["attachments.clearedLong"],
  },
  {
    group: "gap",
    reason: "A session at 1000 attachments, or 100 waiting for a new session: the mock's sessions hold a few.",
    keys: ["library.errors.tooManyAttachments"],
  },
  {
    group: "gap",
    reason: "A model with a faster speed but no efforts: the mock's Claude models without efforts (Haiku) have no Fast either.",
    keys: ["models.triggerLabelModelSpeed"],
  },
  {
    group: "gap",
    reason:
      "An agent's dialog over a main session without a name, which says \"its main session\" instead: the mock's main sessions with agents all have names.",
    keys: ["session.agentPage.onlyMainUnnamed", "session.agentPage.shutDownUnnamed"],
  },
  {
    group: "gap",
    reason: "An approval or a question in an agent's dialog, which only its main session decides: the mock's agents ask none.",
    keys: ["session.agentDialog.watchOnly"],
  },
  // Values the server doesn't send.
  {
    group: "enum",
    reason: "The fallback for a value newer than this client.",
    keys: [
      "devices.dialProblems.unknown",
      "devices.dialProblemsShort.unknown",
      "providers.schemes.unspecified",
      "validation.schemeRequired",
      "session.delivery.other",
    ],
  },
  {
    group: "enum",
    reason: "Tool header states of approvals: a tool call with an approval always shows the approval card instead, waiting or decided.",
    keys: ["session.tool.states.approvalRequested", "session.tool.states.approvalResponded"],
  },
  // The browser decides.
  {
    group: "browser",
    reason: "The hint by a file's path for macOS's ⌘ key: the scan's browser isn't a Mac's.",
    keys: ["files.pathHintMac"],
  },
  {
    group: "browser",
    reason: "The browser's own state: offline, the Local Font Access API (missing or denied), files dropped or pasted, a clipboard that refuses.",
    keys: [
      "session.connection.offline",
      "settings.fontsUnsupported",
      "settings.fontsDenied",
      "settings.tryAgain",
      "settings.loadingFonts",
      "settings.noMatchingFonts",
      "settings.fontInstalled",
      "settings.current",
      "session.attachments.drop",
      "session.attachments.folderRefused",
      "session.attachments.pastedImage",
      "session.attachments.unreadable",
      "common.copyFailed",
      "providers.login.codeCopied",
      "devices.copied",
    ],
  },
  // Screen readers only.
  {
    group: "aria",
    reason: "The screen-reader title of a narrow window's navigation drawer, open only on a narrow window.",
    keys: ["sidebar.title", "sidebar.description"],
  },
  {
    group: "aria",
    reason: "The screen-reader description of the notification center's sheet, open only on a narrow window.",
    keys: ["notifications.description"],
  },
  // While a call is in flight.
  {
    group: "pending",
    reason: "Shows while its call is in flight; the slow network switch (Hang) holds it there, no play waits on it.",
    keys: [
      "auth.creatingAccount",
      "providers.account.canceling",
      "library.uploads.committing",
      "providers.login.reconnecting",
    ],
  },
  // The failure switch, by hand.
  {
    group: "switch",
    reason: "The failure of an action no play does: turn API failure on and do it (archive, rename, mark read, settings toggles, the user menu's theme, sign out, cancel a login).",
    keys: [
      "settings.appearanceNotSaved",
      "sessionList.archiveFailed",
      "sessionList.unarchiveFailed",
      "sessionList.markReadFailed",
      "sessionList.markUnreadFailed",
      "settings.autoArchiveFailed",
      "settings.developerModeFailed",
      "projects.ledgerAndIssuesOnFailed",
      "projects.ledgerAndIssuesOffFailed",
      "userMenu.signOutFailed",
      "providers.account.cancelFailed",
      "devices.integratorFailed",
      "devices.add.commandFailed",
      "devices.add.listFailing",
      "attachments.loadFailed",
    ],
  },
  {
    group: "switch",
    reason: "Failures with a code the scan's failure passes don't use (resource_exhausted) or of a part only a play opens.",
    keys: [
      "errors.tooManyAttempts",
      "projects.limitReached",
      "issues.commentsLoadFailed",
      "issues.loadMoreFailed",
      "issues.previewFailed",
      "ledger.decisionLoadFailed",
      "ledger.historyLoadFailed",
      "ledger.previewFailed",
      "library.panel.loadFailed",
      "sessionLedger.diffLoadFailed",
      "sessionLedger.loadFailed",
    ],
  },
  {
    group: "switch",
    reason: "A route that throws while rendering: no route of the app does, and a debug route would change the production route table.",
    keys: ["errors.routeFailed", "errors.goHome"],
  },
  // The mock has no data for it yet.
  {
    group: "gap",
    reason: "A live Codex turn's streaming states (codex_delta): the mock replays finished Codex items only.",
    keys: [
      "session.codex.command.outputCut",
      "session.codex.command.running",
      "session.codex.interrupted",
      "session.codex.truncated",
    ],
  },
  {
    group: "gap",
    reason: "Background tasks that ended, were lost, went stale or were cut short: the mock's tasks run or are stopped.",
    keys: [
      "session.bgtask.ended.completed",
      "session.bgtask.ended.failed",
      "session.bgtask.lost",
      "session.bgtask.short.completed",
      "session.bgtask.short.failed",
      "session.bgtask.stale",
      "session.bgtask.states.completed",
      "session.bgtask.states.failed",
      "session.bgtask.truncated",
    ],
  },
  {
    group: "gap",
    reason: "Session Ledger panel states the seeded snapshots don't hold (a path-bound problem, warnings, an unchanged diff, never collected, a merge refused for problems, a discard without a reason).",
    keys: [
      "sessionLedger.notCollected",
      "sessionLedger.pathPrefix",
      "sessionLedger.warnings",
      "sessionLedger.diffNoChanges",
      "sessionLedger.mergeError.PROBLEMS",
      "session.ledgerDiscardedNoReason",
    ],
  },
  {
    group: "gap",
    reason: "Conversation rows the seeded sessions don't hold (named rate-limit windows without a percent, a request of an unknown model, a peer message note, an approval the server no longer counts while the view still shows it waiting, read-only, model-unavailable and attachment-refused deliveries, Continue after a cut-off turn, a keepalive attempt on the 5-minute tier).",
    keys: [
      "session.rateLimit.windowInSentence.five_hour",
      "session.rateLimit.windowInSentence.seven_day",
      "session.rateLimit.windowInSentence.seven_day_opus",
      "session.requestUsage.unknownModel",
      "session.note.peerMessage",
      "session.approval.noLongerPending",
      "session.delivery.readOnly",
      "session.delivery.modelUnavailable",
      "session.delivery.tooManyAttachments",
      "session.delivery.attachmentsInvalid",
      "session.delivery.attachmentsTooLong",
      "session.continuePrompt",
      "session.keepaliveAttempt.ttlValue.5m",
    ],
  },
  {
    group: "gap",
    reason: "Project states the seed doesn't hold (no workers at all, a replaced location).",
    keys: [
      "models.agentNoModels.noWorkers",
      "models.agentNoModels.noProvider",
      "projects.replacedHint",
      "projects.replacedMark",
    ],
  },
  {
    group: "gap",
    reason: "Devices states the seed doesn't hold (a paired worker in listen mode, a worker's dial address, a worker rejoining, an update announced to the keyboard, a revoked device in the memory import).",
    keys: [
      "devices.add.paired.worker",
      "devices.add.pairedNoLink.daemon",
      "devices.add.pairedNoLink.worker",
      "devices.dial.inputLabel.worker",
      "devices.rejoin.descriptionWorker",
      "devices.update.announceDone",
      "devices.update.announceRunning",
      "memory.import.revoked",
      "workspace.event.created",
    ],
  },
  {
    group: "gap",
    reason: "Library and Ledger content the seed doesn't hold (a file too large to preview, Markdown too long, a just-uploaded item, the picker inside a folder, a path that is a file and a directory, an over-long path segment, an image without alt text, a reference to an unknown project).",
    keys: [
      "library.panel.tooLarge",
      "library.panel.markdownTooLong",
      "library.panel.uploaded",
      "library.picker.back",
      "library.problems.fileAndDirectory",
      "library.problems.path.too_long",
      "ledger.image",
      "ledger.unknownProject",
    ],
  },
  {
    group: "gap",
    reason: "The session list's delete dialog for one session, with one running: the play selects several.",
    keys: ["sessionList.deleteBodyOne", "sessionList.runningOne", "sessionList.unarchive"],
  },
]
