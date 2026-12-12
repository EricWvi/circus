import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { AgentKind, AgentStatus_State } from "@circus/proto/circus/v1/agent_pb";
import { agentsDirectory, registryBase } from "./agents/install.js";
import { AgentManager, claudeCode, codex } from "./agents/manager.js";
import { CodexProcesses } from "./codex/processes.js";
import { CodexProviders } from "./codex/providers.js";
import { CodexTunnels } from "./codex/tunnel.js";
import { loadConfig, type WorkerConfig } from "./config.js";
import { lockWorker } from "./instance-lock.js";
import { machineFacts } from "./machine.js";
import { TerminalLinkError, WorkerLink } from "./link/index.js";
import { CLAUDE_CODE_PROVIDER, CODEX_PROVIDER } from "./link/hints.js";
import { listenWorker } from "./listener.js";
import { exitStatus } from "./exit.js";
import { CREDENTIAL_GONE, removeRevoked, SERVICE_FLAG, type RunningCredential } from "./rejected.js";
import { clearStop, recordStop, stopReason } from "./stop.js";
import { createLogger } from "./log.js";
import { SessionPool } from "./pool.js";
import { remotePresetTools } from "./runner/remote-launch.js";
import { Keepalives, sweepKeepalives } from "./runner/keepalive.js";
import { ClaudeModelProbes } from "./runner/model-probe.js";
import { CliProcesses, ensureStateDirectory, findExecGuard, spawnKeepalive, stateDirectory } from "./process.js";
import { helloFeatures, Updater } from "./update.js";
import { sdkVersion } from "./versions.js";

/** Graceful shutdown: turns end, leases are released, the link closes. */
const SHUTDOWN_MS = 15_000;
/** Time for held leases to resume if the link is down during shutdown. */
const SHUTDOWN_RECONNECT_MS = 3_000;
/** How long one ReportAgents may wait for its reply. */
const REPORT_TIMEOUT_MS = 30_000;

function bootID(): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(), 0, 6);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

async function main(running: { credential?: RunningCredential }, argv: readonly string[]): Promise<void> {
  const config = loadConfig();
  // One worker per OS user and control plane, taken before anything
  // touches the worker's state, including the stop reason of the worker
  // that may hold it.
  const lock = await lockWorker(config.url, helloFeatures(argv).length > 0 ? "service" : "foreground");
  try {
    await locked(running, argv, config);
  } finally {
    lock.close();
  }
}

async function locked(running: { credential?: RunningCredential }, argv: readonly string[], config: WorkerConfig): Promise<void> {
  clearStop();
  running.credential = config.credential ?? { principalId: config.principalId, token: config.token };
  const log = createLogger(config.logLevel);
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

  const dir = stateDirectory();
  ensureStateDirectory(dir);
  const guard = await findExecGuard();
  if (!guard) {
    log.warn("circus internal exec-guard is unavailable (set CIRCUS_BIN or put circus on PATH); " +
      "an agent process may outlive the worker");
  }
  const processes = new CliProcesses(dir, guard, log);
  processes.cleanupAll();
  await sweepKeepalives(dir);
  // A crashed CLI's stderr tail is logged when its stderr ends: not later than the worker's exit.
  const flushExits = () => processes.flush();
  process.once("exit", flushExits);

  registryBase(); // Refuses an invalid CIRCUS_NPM_REGISTRY at start.
  // The manager reports through the link and asks the pool, both made below.
  const late: { link?: WorkerLink; pool?: SessionPool; codex?: CodexProviders; models?: ClaudeModelProbes } = {};
  let codexReported = false;
  const codexProcesses = new CodexProcesses({
    guard, clientVersion: version,
    executable: () => agents.executable(AgentKind.CODEX), usageChanged: () => agents.sessionsChanged(),
  });
  const agents = new AgentManager({
    dir: agentsDirectory(), agents: [claudeCode(), codex()], log,
    report: async (statuses) => {
      await late.link!.reportAgents(statuses, AbortSignal.timeout(REPORT_TIMEOUT_MS));
      const installed = !!agents.executable(AgentKind.CODEX) &&
        statuses.some(({ agent, state }) => agent === AgentKind.CODEX && state === AgentStatus_State.INSTALLED);
      if (installed && !codexReported) late.codex?.refresh();
      codexReported = installed;
      late.models?.refresh();
    },
    busy: (kind) => (late.pool?.runs(kind) ?? false) || (kind === AgentKind.CODEX && codexProcesses.busy),
    changed: (kind) => {
      if (kind === AgentKind.CODEX && !agents.executable(kind)) {
        codexReported = false;
        codexProcesses.stopIdle();
      }
    },
  });
  await agents.start();

  // Only the installed service runs `circus update` (see helloFeatures).
  const features = helloFeatures(argv);
  const service = features.length > 0;
  const updater = new Updater({ log, report: (id, error, signal) => late.link!.updateFailed(id, error, signal) });
  const linkOptions = {
    bootId: bootID(), clientVersion: version, log,
    features, machine: machineFacts(version),
    codexAccountCommand: (command: Parameters<CodexProviders["command"]>[0]) => late.codex?.command(command),
    // The account and auto-mode fields are not reported.
    attach: { maxSessions: config.maxSessions, sdkVersion: sdkVersion(), agents: () => {
      const statuses = agents.forAttach();
      codexReported = statuses.some(({ agent, state }) => agent === AgentKind.CODEX && state === AgentStatus_State.INSTALLED);
      return statuses;
    } },
  };
  const link = new WorkerLink(config.credential ? linkOptions : { ...config, ...linkOptions });
  const modelProbes = new ClaudeModelProbes({
    link, query, processes, root: dir, log, executable: () => agents.executable(AgentKind.CLAUDE_CODE),
  });
  const pool = new SessionPool({
    link, maxSessions: config.maxSessions, log, processes,
    runner: {
      query, codexProcesses, codexTunnels: { hold: (id) => codexTunnels.hold(id) }, libraryLink: link, agentLink: link, issueLink: link,
      remote: { link, root: dir, tools: remotePresetTools(query, processes, dir) },
      idleMs: config.idleMs, agentExecutable: (kind) => agents.executable(kind),
      keepalives: new Keepalives(dir, query, (attemptDir, options, resume) => {
        if (!guard) throw new Error("keepalive requires circus internal exec-guard");
        return spawnKeepalive(attemptDir, options, resume, guard, log);
      }, undefined, log),
    },
    agentsWanted: (wanted) => agents.want(wanted),
    providersWanted: ({ providers }) => {
      codexProviders.want(providers.filter(({ kind }) => kind === CODEX_PROVIDER));
      modelProbes.want(providers.filter(({ kind }) => kind === CLAUDE_CODE_PROVIDER));
    },
    updateMachine: (update) => {
      if (service) updater.update(update);
      else log.warn("UpdateMachine ignored: the worker does not run as the installed service", { update_id: update.updateId });
    },
    sessionsChanged: () => agents.sessionsChanged(),
  });
  const codexTunnels = new CodexTunnels(link);
  const codexProviders = new CodexProviders(link, codexProcesses, () => !!agents.executable(AgentKind.CODEX), log);
  late.link = link;
  late.pool = pool;
  late.codex = codexProviders;
  late.models = modelProbes;
  let stopping: Promise<void> | undefined;
  let shutdownDeadline: number | undefined;
  let reconnectGrace: NodeJS.Timeout | undefined;
  let listener: Awaited<ReturnType<typeof listenWorker>> | undefined;
  let revoked: RunningCredential | undefined;
  const clearReconnectGrace = () => {
    clearTimeout(reconnectGrace);
    reconnectGrace = undefined;
  };
  const waitForShutdownReconnect = () => {
    if (shutdownDeadline === undefined || reconnectGrace) return;
    pool.stopAcquiring();
    const stopOffline = () => {
      reconnectGrace = undefined;
      if (link.ready) return;
      shutdownDeadline = undefined;
      pool.stopWaitingForLink();
      void listener?.close();
      void link.close();
    };
    const remaining = shutdownDeadline - performance.now();
    if (remaining < 1) stopOffline();
    else reconnectGrace = setTimeout(stopOffline, Math.min(SHUTDOWN_RECONNECT_MS, remaining));
  };
  link.onReady((outcomes) => {
    clearReconnectGrace();
    log.info("worker attached", { resumed: outcomes.length });
    codexProviders.ready();
    agents.ready();
  });
  link.onDisconnect(() => {
    codexProviders.disconnect();
    modelProbes.disconnect();
    waitForShutdownReconnect();
  });
  const stop = (signal: string) => {
    stopping ??= (async () => {
      log.info("worker shutting down", { signal });
      shutdownDeadline = performance.now() + SHUTDOWN_MS;
      try {
        if (!link.ready) waitForShutdownReconnect();
        await Promise.all([agents.close(), modelProbes.close(), pool.shutdown(SHUTDOWN_MS)]);
      } finally {
        shutdownDeadline = undefined;
        clearReconnectGrace();
      }
      // Keep accepting inbound reconnects while held leases can still be released.
      const listenerClosed = listener?.close();
      await codexProviders.close();
      codexTunnels.close();
      await link.close();
      await listenerClosed;
    })();
  };
  const onTerm = () => stop("SIGTERM");
  const onInt = () => stop("SIGINT");
  try {
    if (config.credential) {
      listener = await listenWorker(config.path, config.credential, {
        clientVersion: version, log,
        accept: (socket, principalId) => link.accept(socket, principalId),
        revoke: (credential) => {
          revoked = running.credential = credential;
          void link.close();
        },
      });
      log.info("worker listening", { address: config.credential.listen });
    } else {
      link.start();
    }
    process.once("SIGTERM", onTerm);
    process.once("SIGINT", onInt);
    await pool.run();
    await stopping;
    await link.closed;
    if (revoked) throw new TerminalLinkError("the control plane revoked the worker credential", "refused", revoked.principalId);
  } finally {
    process.removeListener("SIGTERM", onTerm);
    process.removeListener("SIGINT", onInt);
    await listener?.close();
    if (!stopping) {
      await Promise.all([agents.close(), modelProbes.close(), pool.shutdown(SHUTDOWN_MS)]);
      await codexProviders.close();
      codexTunnels.close();
    }
    await link.close();
    processes.flush();
  }
}

/**
 * Runs the worker until it stops and returns its exit status (see
 * exitStatus). The reason of an earlier terminal stop is cleared first; a
 * terminal stop records its reason (stop.ts) before returning. The control
 * plane's proof that it revoked the credential also removes the credential
 * file and, run as the installed service (argv holds SERVICE_FLAG), the
 * service (rejected.ts).
 */
export async function run(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  // The credential the worker runs with, or the identity authenticated by Revoke.
  const running: { credential?: RunningCredential } = {};
  try {
    await main(running, argv);
    return 0;
  } catch (error: unknown) {
    const status = exitStatus(error);
    const reason = stopReason(error);
    const log = createLogger("error");
    if (reason) {
      // A stop file that cannot be written skips neither the cleanup below nor the exit status.
      try {
        recordStop(reason, error instanceof Error ? error.message : String(error));
      } catch (failure: unknown) {
        log.error("could not record the stop reason", { error: String(failure).slice(0, 1024) });
      }
    }
    log.error("worker stopped", { error: String(error).slice(0, 1024), terminal: reason !== undefined });
    const removal = removeRevoked(error, argv, running.credential);
    if (removal) {
      const outcome = removal.status === 0 ? "removed" : removal.status === 1 || removal.status === null ? "kept"
        : removal.status === CREDENTIAL_GONE ? "gone" : "failed";
      log.error("worker credential after the revocation", { service: argv.includes(SERVICE_FLAG), outcome, output: removal.output });
    }
    return status;
  }
}
