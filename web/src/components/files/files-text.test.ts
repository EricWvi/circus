import { afterEach, describe, expect, it } from "vitest"

import { ApiError } from "@/api/errors"
import { SESSION_FILE_REASONS as R } from "@/api/session-files"
import { i18n } from "@/i18n/i18n"

import { filesErrorText, isPathGone, unavailableBy } from "./files-text"

const refused = (code: ConstructorParameters<typeof ApiError>[0], reason?: string) =>
  new ApiError(code, "raw", undefined, reason ? { reason } : undefined)

afterEach(async () => {
  await i18n.changeLanguage("en")
})

describe("why a session's files can't be read", () => {
  it("says each reason the control plane sends in the UI's words, the server's own failures in the general ones", async () => {
    const cases: [ApiError, string][] = [
      [refused("not_found", R.pathNotFound), "It's no longer there."],
      [refused("invalid_argument", R.notDirectory), "It's no longer a folder."],
      [refused("invalid_argument", R.outsideRoot), "It leads out of the session's folder."],
      [refused("invalid_argument", R.invalidPath), "Its path is too long, or not one the server accepts."],
      [refused("invalid_argument", R.notRegular), "It isn't a regular file."],
      [refused("invalid_argument", R.mainSessionOnly), "Only a main session's files can be shown."],
      [refused("permission_denied", R.permissionDenied), "The device's user isn't allowed to read it."],
      [refused("unavailable", R.timeout), "The device didn't answer in time."],
      [refused("resource_exhausted", R.busy), "Too many files are being read at once. Try again in a moment."],
      [refused("not_found", "NOT_FOUND"), "This session is gone."],
      [refused("internal", "INTERNAL"), "Something went wrong. Try again."],
    ]
    for (const [error, text] of cases) expect(filesErrorText(error)).toBe(text)
    await i18n.changeLanguage("zh-CN")
    expect(filesErrorText(refused("resource_exhausted", R.busy))).toBe("同时读取的文件太多，请稍后重试。")
    expect(filesErrorText(refused("invalid_argument", R.invalidPath))).toBe("它的路径太长，或者服务器不接受这个路径。")
  })

  it("tells the files out of reach as a whole from a failure of one folder or file", () => {
    expect(unavailableBy(refused("unavailable", R.deviceOffline))).toBe("offline")
    expect(unavailableBy(refused("failed_precondition", R.sessionArchived))).toBe("archived")
    // HTTP 409 reads as aborted; the reason says what it is.
    expect(unavailableBy(refused("aborted", R.folderNotReady))).toBe("folder")
    expect(unavailableBy(refused("unavailable"))).toBe("unreachable")
    expect(unavailableBy(refused("unavailable", R.timeout))).toBeNull()
    expect(unavailableBy(refused("resource_exhausted", R.busy))).toBeNull()
    expect(isPathGone(refused("not_found", R.pathNotFound))).toBe(true)
    expect(isPathGone(refused("not_found", "NOT_FOUND"))).toBe(false)
  })
})
