import { CircleCheckIcon, InfoIcon, TimerOffIcon } from "lucide-react"
import { memo, useCallback, useEffect, useId, useRef, useState, type ReactNode, type Ref, type RefObject } from "react"
import { useTranslation } from "react-i18next"

import {
  checkDialHost,
  checkPort,
  DEFAULT_LISTEN_PORTS,
  dialAddressOf,
  dialAddressParts,
  isPort,
} from "@/api/dial-address"
import { errorMessage, isApiError } from "@/api/errors"
import {
  useConnectMachine,
  useCreateEnrollLink,
  useDevices,
  useFetchDevices,
  useFetchWorkers,
  useServerVersion,
  useWorkers,
  type EnrollLinkRequest,
} from "@/api/hooks"
import type { ConnectMachineRequest, ConnectResult, DialProblem, EnrollLink, EnrollRole } from "@/api/types"
import { checkIdentityName } from "@/api/validation"
import { CommandBlock } from "@/components/command-block"
import {
  AddressGroup,
  DirectionChoice,
  ListenCommand,
  ListenPorts,
  PairedRole,
  Step,
  TokenField,
  type AddressDraft,
  type AddressProblems,
  type Direction,
  type ListenRole,
} from "@/components/devices/listen-setup"
import { InfoTip } from "@/components/info-tip"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { useOverlayFocus } from "@/hooks/use-overlay-focus"
import {
  detectArchitecture,
  detectPlatform,
  enrollCommand,
  enrollLinkErrorMessage,
  isPlatform,
  joinedWith,
  type HighEntropyHints,
  type NavigatorHints,
  isReleaseVersion,
  listenCommand,
  platforms,
  type Platform,
} from "@/lib/enroll"
import { dialProblemMessage } from "@/lib/dial-problems"
import { i18n } from "@/i18n/i18n"
import { lastInputWasKeyboard } from "@/lib/input-modality"
import { serverNow, useServerClock } from "@/lib/server-clock"
import { formatTimeUntil } from "@/lib/time"
import { cn } from "@/lib/utils"

const roles: readonly EnrollRole[] = ["daemon", "worker", "both"]

/** The device or worker a rejoin link replaces. */
export interface RejoinTarget {
  kind: "device" | "worker"
  id: string
  name: string
  /** The address the server dials it at, for one in listen mode: the rejoin starts in listen mode there. */
  dialAddress?: string
}

/**
 * Adds a machine for the signed-in user: pick a role, optionally a name,
 * and a platform, generate a one-time link, and run the command it makes on
 * the machine. With `rejoin` it joins a machine again as one of the user's
 * devices or workers instead: the role and the name are the target's, and
 * the link's enrollment revokes the target. The link lives only in this
 * dialog's state; closing it discards the link.
 *
 * Memoized: the devices page renders again on every status poll, and the
 * dialog (which follows the devices itself) has nothing to take from that.
 */
export const AddDeviceDialog = memo(function AddDeviceDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
  rejoin,
  role = "daemon",
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCloseAutoFocus?: (event: Event) => void
  rejoin?: RejoinTarget
  /** The role chosen at first, which the user can change (a rejoin's is fixed). */
  role?: EnrollRole
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="*:min-w-0 sm:max-w-xl"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <AddDevice rejoin={rejoin} initialRole={role} />
      </DialogContent>
    </Dialog>
  )
})

/** What the dialog watches for after issuing a link: who joined with it. */
interface Watch {
  /** The link's request: its role and, fixed with it, its name. */
  request: EnrollLinkRequest
  /** When the link was asked for: lists from before then don't count. */
  since: number
  /** The device and worker ids listed when the link was issued; null until a list arrives. */
  devices: ReadonlySet<string> | null
  workers: ReadonlySet<string> | null
}

const ids = <T,>(list: readonly T[] | undefined, id: (item: T) => string) =>
  list === undefined ? null : new Set(list.map(id))

/** What both ways of adding a machine share: the role, the name and the platform. */
interface Shared {
  rejoin: RejoinTarget | undefined
  /** The role the dialog opened with, which names it. */
  initialRole: EnrollRole
  /** A rejoin's role, which can't be changed. */
  fixedRole: EnrollRole | undefined
  role: EnrollRole
  setRole: (role: EnrollRole) => void
  /** The name for `join --name` or ConnectMachine; empty for the machine's host name. */
  name: string
  setName: (name: string) => void
  nameProblem: string | null
  nameRef: RefObject<HTMLInputElement | null>
  platform: Platform
  setPlatform: (platform: Platform) => void
  direction: Direction
  setDirection: (direction: Direction) => void
}

/**
 * The dialog's contents. Mounted with the dialog, so every opening starts
 * over. The role, the name and the platform are kept here, so changing
 * the connection direction keeps them; each direction's flow has the rest.
 */
function AddDevice({ rejoin, initialRole }: { rejoin: RejoinTarget | undefined; initialRole: EnrollRole }) {
  const fixedRole: EnrollRole | undefined = rejoin && (rejoin.kind === "device" ? "daemon" : "worker")
  const [chosenRole, setRole] = useState<EnrollRole>(initialRole)
  // The name to join under; empty for the machine's host name. A rejoin
  // joins under its target's name, which the server sets.
  const [name, setName] = useState("")
  const checkedName = rejoin || name === "" ? null : checkIdentityName(name)
  const nameRef = useRef<HTMLInputElement>(null)
  const [platform, setPlatform] = usePlatform()
  // A rejoin starts the way its target joined.
  const [direction, setDirection] = useState<Direction>(rejoin?.dialAddress ? "listen" : "dial")
  const shared: Shared = {
    rejoin,
    initialRole,
    fixedRole,
    role: fixedRole ?? chosenRole,
    setRole,
    name,
    setName,
    nameProblem: checkedName && !checkedName.ok ? checkedName.problem : null,
    nameRef,
    platform,
    setPlatform,
    direction,
    setDirection,
  }
  return direction === "dial" ? <DialAdd shared={shared} /> : <ListenAdd shared={shared} />
}

/** The dialog's title (named after the button that opened it) and its description. */
function AddHeader({ shared, description }: { shared: Shared; description: string }) {
  const { t } = useTranslation()
  const { rejoin, initialRole } = shared
  return (
    <DialogHeader>
      {/* Named after the button that opened it, and kept when the role is
          changed here: the dialog's name doesn't move under the user. */}
      <DialogTitle>
        {rejoin
          ? t("devices.rejoin.title", { name: rejoin.name })
          : t(initialRole === "worker" ? "devices.addWorker" : "devices.addDevice")}
      </DialogTitle>
      <DialogDescription>
        {rejoin
          ? t(rejoin.kind === "device" ? "devices.rejoin.descriptionDevice" : "devices.rejoin.descriptionWorker", {
              name: rejoin.name,
            })
          : description}
      </DialogDescription>
    </DialogHeader>
  )
}

/**
 * The fields both directions share, under the direction: the role, the
 * name (a rejoin's, fixed) and the platform. `locked` freezes the role and
 * the name, `directionLocked` the direction.
 */
function SharedFields({
  shared,
  locked,
  directionLocked,
  nameLocked = locked,
  name = shared.name,
  nameProblem = shared.nameProblem,
  showPlatform,
  onSubmit,
}: {
  shared: Shared
  locked: boolean
  directionLocked: boolean
  nameLocked?: boolean
  /** The name shown, when not the one being typed (a link's). */
  name?: string
  nameProblem?: string | null
  showPlatform: boolean
  /** Enter in the name field. */
  onSubmit: () => void
}) {
  const { rejoin, fixedRole } = shared
  return (
    <>
      <DirectionChoice value={shared.direction} onChange={shared.setDirection} disabled={directionLocked} />
      <RoleChoice
        value={shared.role}
        onChange={shared.setRole}
        only={fixedRole}
        disabled={fixedRole !== undefined || locked}
      />
      {rejoin ? (
        <FixedName name={rejoin.name} />
      ) : (
        <NameField
          inputRef={shared.nameRef}
          value={name}
          problem={nameProblem}
          onChange={shared.setName}
          onSubmit={onSubmit}
          disabled={nameLocked}
        />
      )}
      {showPlatform && <PlatformChoice value={shared.platform} onChange={shared.setPlatform} />}
    </>
  )
}

/**
 * Adding a machine that dials the server: generate a one-time link, and
 * run the command it makes on the machine. The dialog follows the devices
 * and workers, so every status poll renders it; its parts are memoized and
 * render only when their own props change.
 */
function DialAdd({ shared }: { shared: Shared }) {
  const { t } = useTranslation()
  const create = useCreateEnrollLink()
  const { rejoin, role, name, nameProblem, nameRef, platform } = shared
  const [expired, setExpired] = useState(false)
  // The server's version as the last link told it, kept after the link
  // expires: a development build stays one.
  const [serverVersion, setServerVersion] = useState<string | undefined>(undefined)
  // Fetching the lists before a link is issued.
  const [preparing, setPreparing] = useState(false)
  // A click arriving before the busy state renders must not issue another link.
  const generating = useRef(false)
  // Set once a link is issued and kept after it expires, so a join just
  // before the expiry still counts.
  const [watch, setWatch] = useState<Watch | null>(null)
  const watchDevices = watch !== null && watch.request.role !== "worker"
  const watchWorkers = watch !== null && watch.request.role !== "daemon"
  const devices = useDevices({ live: watchDevices })
  const workers = useWorkers({ live: watchWorkers })
  const fetchDevices = useFetchDevices()
  const fetchWorkers = useFetchWorkers()

  // Without a list fetched for the link, the first one fetched after it is
  // the baseline (the cache may hold one from before: a failed fetch keeps it).
  if (watch && watchDevices && watch.devices === null && devices.data && devices.dataUpdatedAt >= watch.since) {
    setWatch({ ...watch, devices: ids(devices.data, (d) => d.deviceId) })
  }
  if (watch && watchWorkers && watch.workers === null && workers.data && workers.dataUpdatedAt >= watch.since) {
    setWatch({ ...watch, workers: ids(workers.data, (w) => w.workerId) })
  }
  const wanted = rejoin?.name ?? watch?.request.name ?? ""
  const joinedDevice =
    watchDevices && watch.devices && devices.data
      ? joinedWith(watch.devices, devices.data, (d) => d.deviceId, wanted)
      : undefined
  const joinedWorker =
    watchWorkers && watch.workers && workers.data
      ? joinedWith(watch.workers, workers.data, (w) => w.workerId, wanted)
      : undefined
  const joined = watch?.request.role === "worker" ? joinedWorker : joinedDevice
  // The first one that joined is the answer; it stays even if a later list
  // misses it.
  const [joinedName, setJoinedName] = useState<string | null>(null)
  if (joined && joinedName === null) setJoinedName(joined.name)
  // Done with the link once what it enrolls joined: forget it. A link for
  // both roles stays until the worker joined too, for enrolling the worker
  // on its own should that part of the join fail.
  const bothPending = watch?.request.role === "both" && joinedWorker === undefined
  const { reset } = create
  useEffect(() => {
    if (joinedName !== null && !bothPending) reset()
  }, [joinedName, bothPending, reset])

  const busy = preparing || create.isPending
  const generate = async () => {
    if (generating.current) return
    if (nameProblem) {
      nameRef.current?.focus()
      return
    }
    generating.current = true
    setPreparing(true)
    setExpired(false)
    setWatch(null)
    const request: EnrollLinkRequest = { role, name: rejoin ? "" : name, ...(rejoin ? { replaceId: rejoin.id } : {}) }
    const since = Date.now()
    // Compare against the lists as they are now, not as last polled: one
    // that joined in the meantime (with another link) must not count as
    // this link's. Without a list, the first one that arrives later is
    // the baseline.
    const [listedDevices, listedWorkers] = await Promise.all([
      role === "worker" ? undefined : fetchDevices().catch(() => undefined),
      role === "daemon" ? undefined : fetchWorkers().catch(() => undefined),
    ])
    setPreparing(false)
    create.mutate(request, {
      onSuccess: (issuedLink) => {
        setServerVersion(issuedLink.serverVersion)
        setWatch({
          request,
          since,
          devices: ids(listedDevices, (d) => d.deviceId),
          workers: ids(listedWorkers, (w) => w.workerId),
        })
      },
      onSettled: () => {
        generating.current = false
      },
    })
  }

  const expire = useCallback(() => {
    setExpired(true)
    reset()
  }, [reset])

  if (joinedName !== null && watch) {
    const roleJoined = watch.request.role === "worker" ? "worker" : "device"
    const online = (roleJoined === "worker" ? workers.data : devices.data)?.find((d) => d.name === joinedName)?.online ?? false
    // The worker command of a both-role link lasts as long as its link: once
    // it expires, `expire` forgets the link and the guidance asks for a new one.
    const expiring = create.data && bothPending ? create.data.expiresUnixMs : null
    return (
      <>
        {expiring !== null && <ExpiryWatch deadlineUnixMs={expiring} onExpired={expire} />}
        <Joined
          name={joinedName}
          kind={roleJoined}
          online={online}
          rejoin={rejoin !== undefined}
          worker={
            watch.request.role === "both"
              ? {
                  joined: joinedWorker?.name,
                  // Enrolling the worker alone, with the same link's unused worker token.
                  command: create.data
                    ? enrollCommand({ ...create.data, role: "worker", platform, name: watch.request.name })
                    : undefined,
                }
              : undefined
          }
        />
      </>
    )
  }

  const link = create.data
  // The link's own request, fixed when it was issued.
  const issued = create.variables ?? watch?.request
  // A development build has nothing to install; the server says which it is
  // only with a link, and it stays so once that link has expired.
  const knownVersion = link?.serverVersion ?? serverVersion
  const devBuild = knownVersion !== undefined && !isReleaseVersion(knownVersion)
  const waitingFor = watch && (watch.request.role === "worker" ? "worker" : "device")
  const listFailing = (watchDevices && devices.isError) || (watchWorkers && workers.isError)
  return (
    <>
      <AddHeader shared={shared} description={t(devBuild ? "devices.add.descriptionDev" : "devices.add.description")} />
      <DialogBody>
        <SharedFields
          shared={shared}
          locked={link !== undefined || busy}
          directionLocked={link !== undefined || busy}
          name={issued && link ? issued.name : name}
          nameProblem={link ? null : nameProblem}
          showPlatform={!devBuild}
          onSubmit={() => void generate()}
        />
        {create.isError && (
          <p role="alert" className="text-sm text-destructive">
            {enrollLinkErrorMessage(create.error)}
          </p>
        )}
        {link && issued && (
          <LinkPanel
            key={link.link}
            link={link}
            deadlineUnixMs={link.expiresUnixMs}
            role={issued.role}
            name={issued.name}
            rejoinName={rejoin?.name}
            platform={platform}
            waiting={waitingFor}
            listFailing={listFailing}
            onExpired={expire}
          />
        )}
        {expired && !link && <Expired onGenerate={() => void generate()} busy={busy} blocked={nameProblem !== null} />}
      </DialogBody>
      <DialogFooter>
        {link || expired ? (
          <DialogClose asChild>
            <Button type="button" variant="outline">
              {t("common.close")}
            </Button>
          </DialogClose>
        ) : (
          <>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <GenerateButton busy={busy} blocked={nameProblem !== null} onClick={() => void generate()}>
              {t("devices.add.generate")}
            </GenerateButton>
          </>
        )}
      </DialogFooter>
    </>
  )
}

const listenRoles = (role: EnrollRole): readonly ListenRole[] =>
  role === "both" ? ["daemon", "worker"] : role === "worker" ? ["worker"] : ["daemon"]

/**
 * The listen ports and address fields a dialog starts with: the default
 * ports, and http (the listener's own protocol) with the port following
 * the listen port. A rejoin starts at its target's address. Over http
 * that is the listener itself, so its port is the listen port the command
 * passes, and the address keeps following it; over https a reverse proxy
 * is in front, and its address is kept as it is.
 */
function initialListen(rejoin: RejoinTarget | undefined): {
  ports: Record<ListenRole, string>
  addresses: Record<ListenRole, AddressDraft>
} {
  const ports = { daemon: String(DEFAULT_LISTEN_PORTS.daemon), worker: String(DEFAULT_LISTEN_PORTS.worker) }
  const empty: AddressDraft = { scheme: "http", host: "", port: null }
  const addresses = { daemon: empty, worker: empty }
  const parts = rejoin?.dialAddress ? dialAddressParts(rejoin.dialAddress) : null
  if (rejoin && parts) {
    const r: ListenRole = rejoin.kind === "device" ? "daemon" : "worker"
    if (parts.scheme === "http" && isPort(parts.port)) {
      ports[r] = parts.port
      addresses[r] = { ...parts, port: null }
    } else {
      addresses[r] = { ...parts }
    }
  }
  return { ports, addresses }
}

/**
 * What the last try to connect met: each role's address problem, and a name taken or a token refused (shown
 * under the name or the token while they are still what was sent).
 */
interface LastTry {
  failed: Partial<Record<ListenRole, { problem: DialProblem; detail: string }>>
  takenName: string | null
  refusedToken: string | null
}

/** Why connecting failed outright (not a role's dial problem). */
function connectErrorMessage(error: unknown, rejoin: RejoinTarget | undefined): string {
  if (rejoin && isApiError(error, "failed_precondition")) return i18n.t("devices.add.rejoinOnline", { name: rejoin.name })
  if (rejoin && isApiError(error, "not_found")) return i18n.t("devices.add.rejoinGone", { name: rejoin.name })
  return i18n.t("devices.add.connectFailed", { error: errorMessage(error) })
}

/**
 * Adding a machine the server connects to (listen mode), on one page:
 * the listen ports, then step 1, the command to run on the machine (it
 * prints a pairing token), and step 2, where the server dials the
 * machine's address with that token. For both roles each one is paired on
 * its own: one may succeed while the other fails, and a retry sends only
 * the one still to pair, with the same token.
 */
function ListenAdd({ shared }: { shared: Shared }) {
  const { t } = useTranslation()
  const { rejoin, role, name, nameProblem, nameRef, platform } = shared
  const version = useServerVersion()
  const connect = useConnectMachine()
  const listening = listenRoles(role)
  const [initial] = useState(() => initialListen(rejoin))
  const [ports, setPorts] = useState(initial.ports)
  // Listen on 127.0.0.1 only; changes the command, not the addresses dialed.
  const [localOnly, setLocalOnly] = useState(false)
  const [addresses, setAddresses] = useState(initial.addresses)
  const [token, setToken] = useState("")
  // Field problems show once Connect was pressed; from then on as typed.
  const [submitted, setSubmitted] = useState(false)
  // The roles paired so far, and what the last try met.
  const [paired, setPaired] = useState<Partial<Record<ListenRole, ConnectResult>>>({})
  const [tried, setTried] = useState<LastTry | null>(null)
  // Another role starts clean: what was met and said for the last one goes.
  const [shownRole, setShownRole] = useState(role)
  if (shownRole !== role) {
    setShownRole(role)
    setTried(null)
    setSubmitted(false)
  }
  const failed = tried?.failed ?? {}
  // A press arriving before the busy state renders must not connect again.
  const connecting = useRef(false)
  // Where focus goes once the answer is shown: the field to change.
  const focusNext = useRef<"name" | "token" | null>(null)
  const hostRefs = { daemon: useRef<HTMLInputElement>(null), worker: useRef<HTMLInputElement>(null) }
  const portRefs = { daemon: useRef<HTMLInputElement>(null), worker: useRef<HTMLInputElement>(null) }
  const tokenRef = useRef<HTMLInputElement>(null)

  const portProblems: Partial<Record<ListenRole, string>> = {}
  for (const r of listening) {
    const problem = checkPort(ports[r])
    if (problem) portProblems[r] = problem
  }
  const listenPort = (r: ListenRole) => (isPort(ports[r].trim()) ? Number(ports[r].trim()) : DEFAULT_LISTEN_PORTS[r])
  // Unless edited, the port is the listen port over http, and none (443) over https.
  const shownPort = (r: ListenRole) => addresses[r].port ?? (addresses[r].scheme === "http" ? ports[r].trim() : "")
  const addressProblems = (r: ListenRole): AddressProblems => {
    const host = checkDialHost(addresses[r].host)
    return { host: host.ok ? null : host.problem, port: checkPort(shownPort(r), { optional: true }) }
  }
  const pending = listening.filter((r) => !paired[r])
  const anyPaired = pending.length < listening.length
  const tokenProblem = token.trim() === "" ? t("validation.pairingTokenRequired") : null
  const refused = tried?.refusedToken != null && tried.refusedToken === token.trim()
  const taken = tried?.takenName != null && tried.takenName === name
  const busy = connect.isPending
  useEffect(() => {
    if (busy || !focusNext.current) return
    const field = focusNext.current === "name" ? nameRef : tokenRef
    focusNext.current = null
    field.current?.focus()
  }, [busy, nameRef])

  const changeAddress = useCallback((r: ListenRole, change: Partial<AddressDraft>) => {
    setAddresses((all) => ({ ...all, [r]: { ...all[r], ...change } }))
  }, [setAddresses])
  // A whole address pasted into a host field fills scheme, host and port.
  const pasteAddress = useCallback((r: ListenRole, text: string) => {
    if (!/^\s*https?:\/\//i.test(text)) return false
    const parts = dialAddressParts(text)
    if (!parts) return false
    setAddresses((all) => ({ ...all, [r]: { ...parts } }))
    return true
  }, [setAddresses])
  const changePort = useCallback((r: ListenRole, port: string) => setPorts((all) => ({ ...all, [r]: port })), [setPorts])

  const run = () => {
    if (connecting.current || connect.isPending) return
    setSubmitted(true)
    // Focus goes to the first problem, in the dialog's order.
    if (nameProblem) {
      nameRef.current?.focus()
      return
    }
    for (const r of pending) {
      const problems = addressProblems(r)
      if (problems.host) {
        hostRefs[r].current?.focus()
        return
      }
      if (problems.port) {
        portRefs[r].current?.focus()
        return
      }
    }
    if (tokenProblem) {
      tokenRef.current?.focus()
      return
    }
    const address = (r: ListenRole) =>
      dialAddressOf({ scheme: addresses[r].scheme, host: addresses[r].host, port: shownPort(r) })
    const request: ConnectMachineRequest = {
      role: pending.length === 2 ? "both" : pending[0],
      name: rejoin ? "" : name,
      pairingToken: token.trim(),
      ...(pending.includes("daemon") ? { daemonAddress: address("daemon") } : {}),
      ...(pending.includes("worker") ? { workerAddress: address("worker") } : {}),
      ...(rejoin ? { replaceId: rejoin.id } : {}),
    }
    connecting.current = true
    connect.mutate(request, {
      onSuccess: (res) => {
        const nowPaired: Partial<Record<ListenRole, ConnectResult>> = {}
        const next: LastTry = { failed: {}, takenName: null, refusedToken: null }
        for (const r of pending) {
          const result = res[r]
          if (!result) continue
          const problem = result.problem ?? "unknown"
          if (result.id !== "") nowPaired[r] = result
          // A rejoin's name is fixed: a taken one stays with its address.
          else if (problem === "name_taken" && !rejoin) next.takenName = request.name
          else if (problem === "rejected") next.refusedToken = request.pairingToken
          else next.failed[r] = { problem, detail: result.detail }
        }
        focusNext.current = next.takenName !== null ? "name" : next.refusedToken !== null ? "token" : null
        setPaired((all) => ({ ...all, ...nowPaired }))
        setTried(next)
      },
      onError: () => setTried(null),
      onSettled: () => {
        connecting.current = false
      },
    })
  }

  if (pending.length === 0) {
    const main = role === "worker" ? paired.worker! : paired.daemon!
    const kind = role === "worker" ? "worker" : "device"
    const worker = role === "both" ? paired.worker : undefined
    return (
      <Joined
        name={main.name}
        kind={kind}
        online={!main.problem}
        rejoin={rejoin !== undefined}
        hint={main.problem ? t("devices.add.notConnectedYet", { reason: dialProblemMessage(main.problem) }) : undefined}
        worker={worker && { joined: worker.name, command: undefined }}
        workerNote={
          worker?.problem ? t("devices.add.notConnectedYet", { reason: dialProblemMessage(worker.problem) }) : undefined
        }
      />
    )
  }

  const serverVersion = version.data
  const devVersion = serverVersion !== undefined && !isReleaseVersion(serverVersion) ? serverVersion : undefined
  const command =
    serverVersion === undefined
      ? undefined
      : listenCommand({
          role,
          serverVersion,
          platform,
          daemonPort: listenPort("daemon"),
          workerPort: listenPort("worker"),
          localOnly,
          force: rejoin !== undefined,
        })
  return (
    <>
      <AddHeader shared={shared} description={t("devices.add.descriptionListen")} />
      <DialogBody>
        <SharedFields
          shared={shared}
          locked={anyPaired || busy}
          directionLocked={anyPaired || busy}
          // The name stays open while a role is left: a taken name is fixed there.
          nameLocked={busy}
          nameProblem={(submitted || name !== "" ? nameProblem : null) ?? (taken ? dialProblemMessage("name_taken") : null)}
          showPlatform={devVersion === undefined}
          onSubmit={run}
        />
        <ListenPorts
          roles={listening}
          values={ports}
          problems={portProblems}
          onChange={changePort}
          localOnly={localOnly}
          onLocalOnlyChange={setLocalOnly}
          disabled={anyPaired || busy}
        />
        <Step number={1} title={t("devices.add.stepRun")}>
          <ListenCommand
            command={command}
            devVersion={devVersion}
            role={role}
            rejoinName={rejoin?.name}
            loading={version.isPending}
            error={version.isError ? errorMessage(version.error) : undefined}
            onRetry={() => void version.refetch()}
          />
        </Step>
        <Step number={2} title={t("devices.add.stepConnect")}>
          {listening.map((r) => {
            const done = paired[r]
            if (done) return <PairedRole key={r} role={r} result={done} />
            return (
              <AddressGroup
                key={r}
                role={r}
                label={listening.length > 1 ? t(`devices.add.addresses.${r}`) : t("devices.add.address")}
                draft={addresses[r]}
                port={shownPort(r)}
                problems={submitted ? addressProblems(r) : noAddressProblems}
                problem={failed[r]}
                onChange={changeAddress}
                onPasteAddress={pasteAddress}
                disabled={busy}
                hostRef={hostRefs[r]}
                portRef={portRefs[r]}
              />
            )
          })}
          <TokenField
            inputRef={tokenRef}
            value={token}
            problem={(submitted ? tokenProblem : null) ?? (refused ? dialProblemMessage("rejected") : null)}
            onChange={setToken}
            onSubmit={run}
            disabled={busy}
          />
          {connect.isError && (
            <p role="alert" className="text-sm text-destructive">
              {connectErrorMessage(connect.error, rejoin)}
            </p>
          )}
        </Step>
      </DialogBody>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline">
            {t(anyPaired ? "common.close" : "common.cancel")}
          </Button>
        </DialogClose>
        <GenerateButton busy={busy} onClick={run}>
          {t("devices.add.connect")}
        </GenerateButton>
      </DialogFooter>
    </>
  )
}

const noAddressProblems: AddressProblems = { host: null, port: null }

/**
 * Issues a link. While busy the spinner shows it and `aria-busy` tells
 * assistive technology; the name stays the button's text. Blocked (by an
 * invalid name) it looks disabled but stays focusable.
 */
function GenerateButton({
  busy,
  blocked = false,
  onClick,
  className,
  children,
  ref,
}: {
  busy: boolean
  blocked?: boolean
  onClick: () => void
  className?: string
  children: ReactNode
  ref?: Ref<HTMLButtonElement>
}) {
  return (
    <Button
      ref={ref}
      type="button"
      aria-disabled={busy || blocked || undefined}
      aria-busy={busy || undefined}
      // Blocked, a click still reaches it and sends the user to the name.
      className={cn("aria-busy:pointer-events-none aria-disabled:opacity-50", className)}
      onClick={onClick}
    >
      {busy && <Spinner aria-hidden role={undefined} aria-label={undefined} />}
      {children}
    </Button>
  )
}

/** The platform this browser runs on, refined by client hints once they arrive. */
function usePlatform(): [Platform, (p: Platform) => void] {
  const [platform, setPlatform] = useState<Platform>(() =>
    detectPlatform(typeof navigator === "undefined" ? undefined : (navigator as Navigator & NavigatorHints)),
  )
  const chosen = useRef(false)
  const choose = useCallback((p: Platform) => {
    chosen.current = true
    setPlatform(p)
  }, [])
  useEffect(() => {
    let live = true
    void detectArchitecture(navigator as Navigator & HighEntropyHints).then((p) => {
      if (live && p && !chosen.current) setPlatform(p)
    })
    return () => {
      live = false
    }
  }, [])
  return [platform, choose]
}

/** The role to enroll; `only` shows just that one (a rejoin's). */
const RoleChoice = memo(function RoleChoice({
  value,
  onChange,
  only,
  disabled,
}: {
  value: EnrollRole
  onChange: (role: EnrollRole) => void
  only?: EnrollRole
  disabled: boolean
}) {
  const { t } = useTranslation()
  return (
    <fieldset disabled={disabled} className="flex min-w-0 flex-col gap-2">
      <legend className="mb-2 text-sm font-medium">{t("devices.add.role")}</legend>
      {(only ? [only] : roles).map((r) => (
        <label
          key={r}
          className={cn(
            "flex cursor-pointer items-start gap-3 border px-3 py-2.5 transition-colors",
            "hover:bg-muted has-checked:border-primary has-checked:bg-primary/5 has-checked:hover:bg-primary/5",
            // Muted is the dialog's own color in the dark theme.
            "dark:hover:bg-accent/50 dark:has-checked:bg-primary/10 dark:has-checked:hover:bg-primary/10",
            "has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
            "has-disabled:cursor-default has-disabled:hover:bg-transparent has-disabled:not-has-checked:opacity-50",
          )}
        >
          <input
            type="radio"
            name="enroll-role"
            value={r}
            checked={value === r}
            onChange={() => onChange(r)}
            className="mt-0.5 size-3.5 shrink-0 accent-primary outline-none"
          />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm leading-none font-medium">{t(`devices.add.roles.${r}`)}</span>
            <span className="text-xs text-muted-foreground">{t(`devices.add.roleHints.${r}`)}</span>
          </span>
        </label>
      ))}
    </fieldset>
  )
})

/**
 * The optional name the machine joins under, checked as typed with the
 * server's rules; empty means the machine's host name.
 */
const NameField = memo(function NameField({
  inputRef,
  value,
  problem,
  onChange,
  onSubmit,
  disabled,
}: {
  inputRef: Ref<HTMLInputElement>
  value: string
  problem: string | null
  onChange: (name: string) => void
  /** Enter in the field: generate the link. */
  onSubmit: () => void
  disabled: boolean
}) {
  const { t } = useTranslation()
  const id = useId()
  return (
    <Field className="gap-2" data-disabled={disabled || undefined}>
      <div className="flex items-center gap-1">
        <FieldLabel htmlFor={`${id}-name`}>{t("devices.add.name")}</FieldLabel>
        <InfoTip content={t("devices.add.nameHint")} contentClassName="max-w-xs" side="top">
          <span
            tabIndex={0}
            className="flex cursor-default items-center rounded-sm p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <InfoIcon className="size-3" aria-hidden />
            <span id={`${id}-hint`} className="sr-only">
              {t("devices.add.nameHint")}
            </span>
          </span>
        </InfoTip>
      </div>
      <Input
        ref={inputRef}
        id={`${id}-name`}
        value={value}
        disabled={disabled}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? `${id}-error ${id}-hint` : `${id}-hint`}
        className="sm:w-64"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault()
            onSubmit()
          }
        }}
      />
      {problem && <FieldError id={`${id}-error`}>{problem}</FieldError>}
    </Field>
  )
})

/** A rejoin's name, as text: the target's, which the new identity keeps. */
function FixedName({ name }: { name: string }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-1">
      <dl className="flex flex-col gap-1">
        <dt className="text-sm font-medium">{t("devices.rejoin.name")}</dt>
        <dd className="text-sm wrap-anywhere">{name}</dd>
      </dl>
      <p className="text-xs text-muted-foreground">{t("devices.rejoin.nameHint")}</p>
    </div>
  )
}

const PlatformChoice = memo(function PlatformChoice({
  value,
  onChange,
}: {
  value: Platform
  onChange: (p: Platform) => void
}) {
  const { t } = useTranslation()
  const { triggerRef, onOpenChange, onCloseAutoFocus } = useOverlayFocus<HTMLButtonElement>()
  return (
    <Field className="gap-2">
      <FieldLabel htmlFor="add-device-platform">{t("devices.add.platform")}</FieldLabel>
      <Select value={value} onValueChange={(v) => isPlatform(v) && onChange(v)} onOpenChange={onOpenChange}>
        <SelectTrigger id="add-device-platform" ref={triggerRef} className="w-full sm:w-64">
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper" onCloseAutoFocus={onCloseAutoFocus}>
          {platforms.map((p) => (
            <SelectItem key={p} value={p}>
              {t(`devices.add.platforms.${p}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  )
})

const MINUTE = 60_000

/**
 * The server's time now, as of the last time the remaining time crossed a
 * whole minute: the expiry phrase changes exactly then, and once more at
 * the deadline. Timers stop while a computer sleeps, so the clock also
 * catches up whenever the page becomes visible or focused again, and when
 * the estimate of the server's clock moves.
 */
function useExpiryClock(deadlineUnixMs: number): number {
  const [now, setNow] = useState(serverNow)
  const clockVersion = useServerClock()
  const [clockSeen, setClockSeen] = useState(clockVersion)
  if (clockSeen !== clockVersion) {
    setClockSeen(clockVersion)
    setNow(serverNow())
  }
  useEffect(() => {
    let id = 0
    const schedule = () => {
      const remaining = deadlineUnixMs - serverNow()
      if (remaining > 0) id = window.setTimeout(tick, remaining % MINUTE || MINUTE)
    }
    const tick = () => {
      window.clearTimeout(id)
      setNow(serverNow())
      schedule()
    }
    schedule()
    document.addEventListener("visibilitychange", tick)
    window.addEventListener("focus", tick)
    return () => {
      window.clearTimeout(id)
      document.removeEventListener("visibilitychange", tick)
      window.removeEventListener("focus", tick)
    }
    // The timer counts down the server's clock: scheduled again when its estimate moves.
    // oxlint-disable-next-line react/exhaustive-effect-dependencies
  }, [deadlineUnixMs, clockVersion])
  return now
}

/** Calls `onExpired` once the link's deadline passes (useExpiryClock), rendering nothing. */
function ExpiryWatch({ deadlineUnixMs, onExpired }: { deadlineUnixMs: number; onExpired: () => void }) {
  const now = useExpiryClock(deadlineUnixMs)
  const isExpired = now >= deadlineUnixMs
  useEffect(() => {
    if (isExpired) onExpired()
  }, [isExpired, onExpired])
  return null
}

/** Moves focus to the element on mount when the keyboard was last used: the control the user was on is gone. */
function useKeyboardFocusOnMount<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  useEffect(() => {
    if (lastInputWasKeyboard()) ref.current?.focus()
  }, [])
  return ref
}

const LinkPanel = memo(function LinkPanel({
  link,
  deadlineUnixMs,
  role,
  name,
  rejoinName,
  platform,
  waiting,
  listFailing,
  onExpired,
}: {
  link: EnrollLink
  /** When the link expires, by the server's clock. */
  deadlineUnixMs: number
  role: EnrollRole
  /** The name to join under; empty for the host name (or a rejoin's target's). */
  name: string
  /** A rejoin link's target: the join passes --force. */
  rejoinName: string | undefined
  platform: Platform
  /** What the dialog waits for to join, if anything. */
  waiting: "device" | "worker" | null | undefined
  listFailing: boolean
  onExpired: () => void
}) {
  const { t } = useTranslation()
  const now = useExpiryClock(deadlineUnixMs)
  const isExpired = now >= deadlineUnixMs
  useEffect(() => {
    if (isExpired) onExpired()
  }, [isExpired, onExpired])
  const copyRef = useKeyboardFocusOnMount<HTMLButtonElement>()

  const release = isReleaseVersion(link.serverVersion)
  return (
    <section aria-label={t("devices.add.runOnMachine")} className="flex min-w-0 flex-col gap-2">
      <p className="text-sm">
        {release ? t("devices.add.runOnMachine") : t("devices.add.devBuild", { version: link.serverVersion })}
      </p>
      <CommandBlock
        command={enrollCommand({ ...link, role, platform, name, force: rejoinName !== undefined })}
        copyRef={copyRef}
      />
      {rejoinName !== undefined && (
        <p className="text-xs text-muted-foreground">{t("devices.rejoin.forceNote", { name: rejoinName })}</p>
      )}
      {role !== "daemon" && (
        <p className="text-xs text-muted-foreground">
          {release ? t("devices.add.workerNote") : t("devices.add.workerNoteDev")}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        {t("devices.add.expires", { in: formatTimeUntil(deadlineUnixMs, now) })}
      </p>
      {waiting && (
        <p role="status" className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner aria-hidden role={undefined} aria-label={undefined} className="size-3.5" />
          {listFailing
            ? t("devices.add.listFailing")
            : waiting === "worker"
              ? t("devices.add.waitingWorker")
              : t("devices.add.waiting")}
        </p>
      )}
    </section>
  )
})

function Expired({ onGenerate, busy, blocked }: { onGenerate: () => void; busy: boolean; blocked: boolean }) {
  const { t } = useTranslation()
  const generateRef = useKeyboardFocusOnMount<HTMLButtonElement>()
  return (
    <div className="flex flex-col items-start gap-3 border border-dashed px-4 py-4">
      <div className="flex items-start gap-3">
        <TimerOffIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="flex flex-col gap-1">
          <p role="status" className="text-sm font-medium">
            {t("devices.add.expired")}
          </p>
          <p className="text-xs text-muted-foreground">{t("devices.add.expiredHint")}</p>
        </div>
      </div>
      <GenerateButton ref={generateRef} busy={busy} blocked={blocked} className="ml-7" onClick={onGenerate}>
        {t("devices.add.generateNew")}
      </GenerateButton>
    </div>
  )
}

/**
 * A device or a worker joined with the link (for a rejoin, replacing its
 * target). For a link of both roles the device is the one shown, and
 * `worker` says whether the worker joined too: a both-role join enrolls
 * the worker after the device, and that can fail on its own.
 */
function Joined({
  name,
  kind,
  online,
  rejoin,
  hint: givenHint,
  worker,
  workerNote,
}: {
  name: string
  kind: "device" | "worker"
  online: boolean
  rejoin: boolean
  /** Said under the title in place of the usual hint. */
  hint?: string
  /** The worker's state for a both-role link: its name once joined, else the command that enrolls it alone. */
  worker: { joined: string | undefined; command: string | undefined } | undefined
  /** Said about the joined worker of both roles, under its line. */
  workerNote?: string
}) {
  const { t } = useTranslation()
  const closeRef = useKeyboardFocusOnMount<HTMLButtonElement>()
  let title, hint
  if (rejoin) {
    title = online ? t("devices.rejoin.doneConnected", { name }) : t("devices.rejoin.done", { name })
    hint = t("devices.rejoin.doneHint")
  } else {
    title = online ? t("devices.add.connected", { name }) : t("devices.add.joined", { name })
    hint =
      kind === "worker"
        ? t(online ? "devices.add.connectedWorkerHint" : "devices.add.joinedWorkerHint")
        : t(online ? "devices.add.connectedHint" : "devices.add.joinedHint")
  }
  if (givenHint !== undefined) hint = givenHint
  return (
    <>
      <DialogHeader role="status" className="items-center py-4 text-center">
        <CircleCheckIcon className="size-8 text-foreground" strokeWidth={1.5} aria-hidden />
        <DialogTitle className="text-balance wrap-anywhere">{title}</DialogTitle>
        <DialogDescription>{hint}</DialogDescription>
      </DialogHeader>
      <DialogBody>
        {worker &&
          (worker.joined !== undefined ? (
            <div role="status" className="flex flex-col gap-1 text-center">
              <p className="text-sm">{t("devices.add.workerJoinedToo", { name: worker.joined })}</p>
              {workerNote && <p className="text-xs text-muted-foreground">{workerNote}</p>}
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                <Spinner aria-hidden role={undefined} aria-label={undefined} className="size-3.5" />
                {t("devices.add.workerPending")}
              </p>
              <p className="text-xs text-muted-foreground">
                {t(worker.command ? "devices.add.workerFailedHint" : "devices.add.workerFailedHintNoLink")}
              </p>
              {worker.command && <CommandBlock command={worker.command} />}
            </div>
          ))}
      </DialogBody>
      <DialogFooter>
        <DialogClose asChild>
          <Button ref={closeRef} type="button">
            {t("common.close")}
          </Button>
        </DialogClose>
      </DialogFooter>
    </>
  )
}
