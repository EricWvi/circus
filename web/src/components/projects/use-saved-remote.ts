import { useQueries } from "@tanstack/react-query"

import { useClient } from "@/api/context"
import { useDevices } from "@/api/hooks"
import { queryKeys } from "@/api/query-client"
import type { ProjectLocation } from "@/api/types"

import { usableRemote, type RemoteSuggestion } from "./use-folder-remote"

/** Whether a saved location is a folder of its own, whose git origin URL can be read. */
export const hasOwnFolder = (location: ProjectLocation) => location.path !== "" && !location.deviceRevoked

/**
 * The git origin URL of a project's saved locations: that of the first
 * one, in their order, that has a URL the repository URL field accepts.
 * The folders on online devices are read once, when this mounts; null until
 * every folder before that one has answered, so the URL doesn't change
 * once shown. Failures of any kind are silent.
 */
export function useSavedRemote(locations: readonly ProjectLocation[]): Omit<RemoteSuggestion, "kind"> | null {
  const client = useClient()
  const devices = useDevices()
  const folders = locations.filter(
    (l) => hasOwnFolder(l) && devices.data?.some((d) => d.name === l.device && d.online),
  )
  const reads = useQueries({
    queries: folders.map(({ device, path }) => ({
      queryKey: queryKeys.gitRemote(device, path),
      queryFn: () => client.machines.getGitRemote({ device, path }),
      retry: false,
      staleTime: Infinity,
      // Read again by whoever asks next.
      gcTime: 0,
    })),
  })
  for (const [i, { device, path }] of folders.entries()) {
    const { data, isPending } = reads[i]
    if (isPending) return null
    const url = data && usableRemote(data)
    if (url) return { device, path, url }
  }
  return null
}
