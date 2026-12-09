// What the memory import's outcomes say: a message for each failure code
// and a reason for each skipped file.

import type { TFunction } from "i18next"

import type { MemoryImportFailure, MemoryImportFailureCode, NativeMemorySkipReason } from "@/api/types"
import { currentLanguage } from "@/i18n/i18n"

/** The message key of each failure code. */
export const importFailureKeys = {
  unspecified: "memory.import.failure.unspecified",
  invalid_request: "memory.import.failure.invalidRequest",
  not_git_repository: "memory.import.failure.notGitRepository",
  native_directory_missing: "memory.import.failure.nativeDirectoryMissing",
  unreadable: "memory.import.failure.unreadable",
  busy: "memory.import.failure.busy",
  io: "memory.import.failure.io",
  over_limit: "memory.import.failure.overLimit",
  changed: "memory.import.failure.changed",
  memory_not_empty: "memory.import.failure.memoryNotEmpty",
  device_offline: "memory.import.failure.deviceOffline",
  location_not_in_project: "memory.import.failure.locationNotInProject",
  nothing_to_import: "memory.import.failure.nothingToImport",
  timeout: "memory.import.failure.timeout",
} as const satisfies Record<MemoryImportFailureCode, string>

/** Why a file is left out, by its reason. */
export const skipReasonKeys = {
  unspecified: "memory.import.skip.unspecified",
  invalid_name: "memory.import.skip.invalidName",
  too_large: "memory.import.skip.tooLarge",
  not_regular: "memory.import.skip.notRegular",
  not_utf8: "memory.import.skip.notUtf8",
  case_collision: "memory.import.skip.caseCollision",
} as const satisfies Record<NativeMemorySkipReason, string>

/**
 * What to tell the user about a failure, by its code (never the server's
 * diagnostic message): `device` and `path` are the chosen location's.
 */
export function importFailureMessage(t: TFunction, failure: MemoryImportFailure, device: string, path: string): string {
  return t(importFailureKeys[failure.code] ?? importFailureKeys.unspecified, {
    device,
    path,
    files: failure.fileCount,
    size: formatBinarySize(failure.totalBytes),
  })
}

const BINARY_UNITS = ["B", "KiB", "MiB", "GiB"] as const

/**
 * A size in binary units, as memory's limits are stated (64 KiB a file,
 * 2 MiB in all): whole bytes, else one decimal under 10 and none from
 * there on ("812 B", "3.4 KiB", "2.3 MiB").
 */
export function formatBinarySize(bytes: number, language: string = currentLanguage()): string {
  let value = Math.max(0, bytes)
  let unit = 0
  while (value >= 1024 && unit < BINARY_UNITS.length - 1) {
    value /= 1024
    unit++
  }
  const digits = unit === 0 || value >= 10 ? 0 : 1
  // Rounding up to 1024 reads as the next unit.
  if (unit > 0 && unit < BINARY_UNITS.length - 1 && Number(value.toFixed(digits)) >= 1024) {
    value /= 1024
    unit++
  }
  const shown = unit === 0 || value >= 10 ? 0 : 1
  const number = new Intl.NumberFormat(language, { minimumFractionDigits: shown, maximumFractionDigits: shown, useGrouping: false })
  return `${number.format(value)} ${BINARY_UNITS[unit]}`
}
