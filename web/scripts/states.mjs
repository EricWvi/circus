#!/usr/bin/env node
// The states panel's coverage scan (`task web:states`, see docs/mock.md):
// starts the Vite dev server with the mock, plays every entry and sub-state
// of the states panel in English and Chinese (and again under the global
// switches: queries failing, mutations failing, developer mode), collects
// the i18n keys each one rendered and compares them with the catalog
// (`src/i18n/locales/en.ts`). Keys neither rendered nor in the allowlist
// (`src/dev/states/coverage-allowlist.ts`) fail the scan, as do allowlisted
// keys that rendered and plays that failed.
//
// Usage: node web/scripts/states.mjs [--shots] [--jobs N] [--only <id prefix>]
//                                     [--shard K/N | --merge N]
//
// Writes .tmp/states/coverage.md and coverage.json at the repository root
// (coverage.partial.* with --only, which does not judge the catalog); with
// --shots, screenshots into .tmp/states/shots/. The scan is bound by CPU
// (about nine minutes with 12 cores); `--shard K/N` plays every Nth entry
// only, starting with the Kth, and keeps its results in
// .tmp/states/shard-K-of-N.json, and `--merge N` judges the N shards
// together as a whole scan does.

import { spawn, execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { availableParallelism } from "node:os"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const web = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const root = resolve(web, "..")
const out = join(root, ".tmp", "states")
const shotsDir = join(out, "shots")

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const option = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback
}
const shots = flag("--shots")
const defaultJobs = Math.min(12, availableParallelism())
const jobs = Math.max(1, Number(option("--jobs", String(defaultJobs))) || defaultJobs)
const only = option("--only", "")
const shard = /^(\d+)\/(\d+)$/.exec(option("--shard", ""))
const shardOf = shard ? { k: Number(shard[1]), n: Number(shard[2]) } : null
const merge = Number(option("--merge", "0"))
const shardFile = (k, n) => join(out, `shard-${k}-of-${n}.json`)

/** The scenario's play must end within this long. */
const SCENARIO_TIMEOUT_MS = 150_000
/** How long a pass under a failing switch runs at most. */
const FAILING_PASS_MS = 6_000
/** How long a pass whose queries fail runs: the app shows a failure without retrying an internal error. */
const QUERIES_PASS_MS = 3_000
/** How long a pass whose mutations fail runs on after the first mutation (the app retries no mutation). */
const AFTER_MUTATION_MS = 1_500
/** How long a pass whose calls never answer runs: long enough for the loading states to show. */
const HANGING_PASS_MS = 3_000
const VIEWPORT = { width: 1280, height: 800 }
const NARROW = { width: 390, height: 844 }
/** An entry whose English description says this has a narrow layout worth a shot. */
const NARROW_WORD = /\bnarrow\b/i
const PLURAL = /_(zero|one|two|few|many|other)$/
const SENTINEL = "__circus_states__"

/**
 * Playwright is not a dependency of the Web UI: `PLAYWRIGHT_MODULE` names
 * its package directory, otherwise it is taken from the workspace's
 * node_modules or from `.tmp/node_modules` of the main checkout (the
 * directory above the git common dir), where `npm i --prefix .tmp
 * playwright` installs it.
 */
async function loadPlaywright() {
  const candidates = []
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(resolve(process.env.PLAYWRIGHT_MODULE))
  try {
    candidates.push(dirname(createRequire(join(web, "package.json")).resolve("playwright/package.json")))
  } catch {
    // Not installed in the workspace.
  }
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8" }).trim()
    candidates.push(join(dirname(common), ".tmp", "node_modules", "playwright"))
  } catch {
    // Not a git checkout.
  }
  candidates.push(join(root, ".tmp", "node_modules", "playwright"))
  for (const dir of candidates) {
    if (existsSync(join(dir, "package.json"))) return import(pathToFileURL(join(dir, "index.mjs")).href)
  }
  throw new Error(`Playwright not found; set PLAYWRIGHT_MODULE or run: npm i --prefix ${join(root, ".tmp")} playwright\nLooked in:\n  ${candidates.join("\n  ")}`)
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.unref()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(() => resolvePort(port))
    })
  })
}

/** Starts Vite in its own process group, so stopping it stops its children too. */
async function startVite(port) {
  const vite = spawn(join(root, "node_modules", ".bin", "vite"), ["--port", String(port), "--strictPort", "--host", "127.0.0.1", "--clearScreen", "false"], {
    cwd: web,
    env: { ...process.env, VITE_CIRCUS_BACKEND: "mock", BROWSER: "none" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  })
  let log = ""
  vite.stdout.on("data", (d) => (log += d))
  vite.stderr.on("data", (d) => (log += d))
  const base = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 60_000
  for (;;) {
    if (vite.exitCode !== null) throw new Error(`Vite exited (${vite.exitCode}):\n${log}`)
    try {
      const res = await fetch(base)
      if (res.ok) break
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) throw new Error(`Vite did not answer within 60 s:\n${log}`)
    await new Promise((r) => setTimeout(r, 250))
  }
  return { base, stop: () => stopVite(vite) }
}

function stopVite(vite) {
  if (vite.exitCode !== null || vite.pid === undefined) return
  try {
    process.kill(-vite.pid, "SIGTERM")
  } catch {
    // Already gone.
  }
}

/** Flattens the catalog into dotted keys. */
function flatten(obj, prefix = "", into = []) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (v !== null && typeof v === "object") flatten(v, key, into)
    else into.push(key)
  }
  return into
}

/** A key without its plural suffix: the forms of one plural count as one key. */
const base = (key) => key.replace(PLURAL, "")
const namespaceOf = (key) => key.split(".")[0]

async function main() {
  mkdirSync(out, { recursive: true })
  if (merge > 0) return mergeShards(merge)
  const { chromium } = await loadPlaywright()
  if (shots) {
    // The first shard starts the screenshots afresh; the others add to them.
    if (!shardOf || shardOf.k === 1) rmSync(shotsDir, { recursive: true, force: true })
    mkdirSync(shotsDir, { recursive: true })
  }

  const port = await freePort()
  console.log(`Starting Vite on port ${port}...`)
  const vite = await startVite(port)
  const stop = () => vite.stop()
  process.on("SIGINT", () => {
    stop()
    process.exit(130)
  })
  process.on("SIGTERM", () => {
    stop()
    process.exit(143)
  })
  let browser
  try {
    browser = await chromium.launch()
    return await scan(browser, vite.base)
  } finally {
    await browser?.close().catch(() => {})
    stop()
  }
}

async function scan(browser, baseUrl) {
  // The catalog, the allowlist and the entries, as the app has them.
  const boot = await browser.newContext({ viewport: VIEWPORT })
  const page = await boot.newPage()
  await page.goto(baseUrl)
  await page.waitForFunction((s) => Array.isArray(window[s]?.entries), SENTINEL, { timeout: 60_000 })
  const meta = await page.evaluate(async () => {
    const [{ en }, { COVERAGE_ALLOWLIST }, { ENTRIES }] = await Promise.all([
      import("/src/i18n/locales/en.ts"),
      import("/src/dev/states/coverage-allowlist.ts"),
      import("/src/dev/states/entries/index.ts"),
    ])
    return {
      en,
      allowlist: COVERAGE_ALLOWLIST,
      entries: ENTRIES.map((e) => ({
        id: e.id,
        description: e.description.en,
        route: e.route,
        subStates: (e.subStates ?? []).map((s) => ({ id: s.id, route: s.route ?? e.route })),
      })),
    }
  })
  await boot.close()

  const catalog = [...new Set(flatten(meta.en).map(base))].sort()
  const entries = meta.entries.filter((e, i) => e.id.startsWith(only) && (!shardOf || i % shardOf.n === shardOf.k - 1))
  const scenarios = entries.flatMap((e) =>
    [{ id: null, route: e.route }, ...e.subStates].map((sub) => ({
      entry: e.id,
      sub: sub.id,
      page: sub.route,
      narrow: NARROW_WORD.test(e.description),
    })),
  )

  /** Each run: a scenario in a language under some switches. */
  const runs = []
  for (const lang of ["en", "zh-CN"]) for (const s of scenarios) runs.push({ ...s, lang, pass: "plain", params: {} })
  // Queries failing, with codes the app doesn't retry, so the failure
  // shows at once. Once per entry every query but the sign-in ones (the
  // page itself can't load); once per route of each entry every query but
  // those and the project list's, so each page's own parts fail.
  const pages = new Set()
  for (const sc of scenarios) {
    if (sc.sub === null) {
      runs.push({ entry: sc.entry, sub: null, lang: "en", pass: "queries fail", params: { mockFail: "queries,-auth.*:internal" }, mayFail: true, cap: QUERIES_PASS_MS })
    }
    if (pages.has(`${sc.entry} ${sc.page}`)) continue
    pages.add(`${sc.entry} ${sc.page}`)
    runs.push({
      entry: sc.entry,
      sub: sc.sub,
      lang: "en",
      pass: "page queries fail",
      params: { mockFail: "queries,-auth.*,-projects.listProjects:internal" },
      mayFail: true,
      cap: QUERIES_PASS_MS,
    })
  }
  // The sign-in check failing too, which any entry shows the same: the app
  // can't reach the server at all.
  if (entries.length > 0) {
    runs.push({ entry: entries[0].id, sub: null, lang: "en", pass: "all queries fail", params: { mockFail: "queries:unavailable" }, mayFail: true, cap: QUERIES_PASS_MS + 4_000 })
  }
  // Developer mode, which shows more in sessions only: once per session
  // route, and once for each entry without one.
  const devRoutes = new Set()
  for (const sc of scenarios) {
    if (!sc.page.includes("/s/") || devRoutes.has(sc.page)) continue
    devRoutes.add(sc.page)
    runs.push({ entry: sc.entry, sub: sc.sub, lang: "en", pass: "developer mode", params: { mockDev: "1" } })
  }
  for (const e of entries) {
    if (!scenarios.some((sc) => sc.entry === e.id && devRoutes.has(sc.page))) {
      runs.push({ entry: e.id, sub: null, lang: "en", pass: "developer mode", params: { mockDev: "1" } })
    }
    runs.push({ entry: e.id, sub: null, lang: "en", pass: "calls hang", params: { mockSlow: "hang" }, mayFail: true, cap: HANGING_PASS_MS })
  }

  const results = []
  let done = 0
  const total = () => runs.length
  const runAll = async (list) => {
    let next = 0
    const worker = async () => {
      // One context per language and worker, so the browser's cache of the
      // dev server's modules lasts across runs; each run clears its storage.
      const contexts = new Map()
      const contextFor = async (lang) => {
        if (!contexts.has(lang)) {
          // Reduced motion: transitions end at once, which spares the CPU
          // and makes screenshots show where they end.
          const context = await browser.newContext({ viewport: VIEWPORT, locale: lang, colorScheme: "light", reducedMotion: "reduce" })
          await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseUrl })
          contexts.set(lang, context)
        }
        return contexts.get(lang)
      }
      while (next < list.length) {
        const run = list[next++]
        const result = await play(await contextFor(run.lang), baseUrl, run)
        results.push(result)
        done++
        const mark = result.status === "done" ? "ok  " : run.mayFail ? "fail (allowed)" : "FAIL"
        console.log(`[${done}/${total()}] ${mark} ${label(run)} ${(result.ms / 1000).toFixed(1)} s${result.status === "done" ? "" : `: ${result.step} ${result.error}`}`)
      }
      for (const context of contexts.values()) await context.close().catch(() => {})
    }
    await Promise.all(Array.from({ length: jobs }, worker))
  }
  await runAll(runs)

  // Mutations failing as with the server unreachable, for every scenario
  // that changes data: the play runs until its first mutation fails, and a
  // moment more for the error.
  const second = results
    .filter((r) => r.run.pass === "plain" && r.run.lang === "en" && r.mutations > 0)
    .map((r) => ({ entry: r.run.entry, sub: r.run.sub, lang: "en", pass: "mutations fail", params: { mockFail: "mutations:unavailable" }, mayFail: true, afterMutation: true }))
  runs.push(...second)
  await runAll(second)

  if (shardOf) {
    const failed = results.filter((r) => r.status !== "done" && !r.run.mayFail)
    writeFileSync(shardFile(shardOf.k, shardOf.n), JSON.stringify({ catalog, allowlist: meta.allowlist, results }))
    for (const r of failed) console.log(`FAILED ${label(r.run)}: at "${r.step}": ${r.error}`)
    console.log(`Shard ${shardOf.k} of ${shardOf.n}: ${results.length} runs, ${failed.length} failed plays; merge with --merge ${shardOf.n}.`)
    return failed.length === 0
  }
  return report(catalog, meta.allowlist, results)
}

/** Judges the results of `--shard 1/n` to `--shard n/n` together. */
function mergeShards(n) {
  const shards = Array.from({ length: n }, (_, i) => {
    const file = shardFile(i + 1, n)
    if (!existsSync(file)) throw new Error(`${file} is missing: run --shard ${i + 1}/${n} first.`)
    return JSON.parse(readFileSync(file, "utf8"))
  })
  const last = shards[shards.length - 1]
  return report(last.catalog, last.allowlist, shards.flatMap((s) => s.results))
}

const label = (run) => `${run.entry}${run.sub ? `/${run.sub}` : ""} [${run.lang}${run.pass === "plain" ? "" : `, ${run.pass}`}]`
const fileName = (run, suffix) => `${run.entry}${run.sub ? `.${run.sub}` : ""}.${run.lang}${suffix}.png`

async function play(context, baseUrl, run) {
  const plain = run.pass === "plain"
  const started = Date.now()
  // A new page: its own sessionStorage, where the panel keeps its switches.
  const page = await context.newPage()
  const errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  const url = new URL("/", baseUrl)
  url.searchParams.set("mockState", run.entry)
  if (run.sub) url.searchParams.set("mockVariant", run.sub)
  for (const [k, v] of Object.entries(run.params)) url.searchParams.set(k, v)
  const result = { run, status: "failed", step: "", error: "", rendered: [], mutations: 0, errors, ms: 0 }
  try {
    await page.goto(url.href)
    // Under a failing switch most plays stop at a step that waits for what
    // the failure prevents; what rendered by then is what the pass is for.
    const settled = page.waitForFunction(
      ([s, entry]) => {
        const st = window[s]
        return st && st.entry === entry && (st.status === "done" || st.status === "failed")
      },
      [SENTINEL, run.entry],
      { timeout: SCENARIO_TIMEOUT_MS, polling: 200 },
    )
    if (run.afterMutation) {
      const mutated = page
        .waitForFunction((s) => window[s]?.mutations?.() > 0, SENTINEL, { timeout: FAILING_PASS_MS, polling: 100 })
        .then(() => page.waitForTimeout(AFTER_MUTATION_MS))
      mutated.catch(() => {})
      await Promise.race([settled, mutated, page.waitForTimeout(FAILING_PASS_MS)])
    } else if (run.mayFail) await Promise.race([settled, page.waitForTimeout(run.cap ?? FAILING_PASS_MS)])
    else await settled
    settled.catch(() => {})
    const state = await page.evaluate((s) => {
      const st = window[s]
      return { status: st.status, step: st.step, error: st.error, rendered: st.rendered(), mutations: st.mutations(), landmarkKey: st.landmarkKey() }
    }, SENTINEL)
    Object.assign(result, state)
    if (shots && plain && state.status === "done") {
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(shotsDir, fileName(run, ".light")) })
      await page.emulateMedia({ colorScheme: "dark" })
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(shotsDir, fileName(run, ".dark")) })
      if (run.narrow) {
        await page.emulateMedia({ colorScheme: "light" })
        await page.setViewportSize(NARROW)
        await page.waitForTimeout(500)
        await page.screenshot({ path: join(shotsDir, fileName(run, ".narrow")) })
      }
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message.split("\n")[0] : String(error)
    // What rendered until then still counts.
    const partial = await page.evaluate((s) => window[s]?.rendered?.() ?? [], SENTINEL).catch(() => [])
    result.rendered = partial
    result.step = result.step || "waiting for the play"
  } finally {
    // The next run starts from the seed, the system theme and language.
    await page.evaluate(() => localStorage.clear()).catch(() => {})
    await page.close().catch(() => {})
    result.ms = Date.now() - started
  }
  return result
}

function report(catalog, allowlist, results) {
  const known = new Set(catalog)
  const rendered = new Map()
  for (const r of results) for (const k of r.rendered) {
    const key = base(k)
    if (!rendered.has(key)) rendered.set(key, new Set())
    rendered.get(key).add(label(r.run))
  }
  const exempt = new Map()
  const unknownAllowed = []
  for (const group of allowlist) {
    for (const key of group.keys) {
      if (!known.has(key)) unknownAllowed.push(key)
      exempt.set(key, group)
    }
  }
  const covered = catalog.filter((k) => rendered.has(k))
  const stale = [...exempt.keys()].filter((k) => rendered.has(k))
  const uncovered = catalog.filter((k) => !rendered.has(k) && !exempt.has(k))
  const failed = results.filter((r) => r.status !== "done" && !r.run.mayFail)
  const unknownRendered = [...rendered.keys()].filter((k) => !known.has(k)).sort()

  const byNamespace = {}
  for (const k of uncovered) (byNamespace[namespaceOf(k)] ??= []).push(k)
  const groups = allowlist.map((g) => ({ group: g.group, reason: g.reason, keys: g.keys.length }))
  const groupTotals = {}
  for (const g of allowlist) groupTotals[g.group] = (groupTotals[g.group] ?? 0) + g.keys.length

  const json = {
    total: catalog.length,
    covered: covered.length,
    allowlisted: exempt.size,
    uncovered,
    stale,
    unknownAllowed,
    unknownRendered,
    allowlistGroups: groupTotals,
    failedPlays: failed.map((r) => ({ scenario: label(r.run), step: r.step, error: r.error })),
    runs: results.map((r) => ({
      scenario: label(r.run),
      status: r.status,
      keys: r.rendered.length,
      mutations: r.mutations,
      ...(r.landmarkKey ? { landmarkKey: r.landmarkKey } : {}),
      errors: r.errors,
    })),
    coverage: Object.fromEntries([...rendered].map(([k, v]) => [k, [...v].sort()]).sort()),
  }
  writeFileSync(join(out, `coverage${only ? ".partial" : ""}.json`), JSON.stringify(json, null, 2))

  const lines = [
    "# States panel coverage",
    "",
    `- Catalog keys (plural forms counted once): ${catalog.length}`,
    `- Rendered: ${covered.length}`,
    `- Allowlisted: ${exempt.size} (${Object.entries(groupTotals).map(([g, n]) => `${g} ${n}`).join(", ")})`,
    `- Uncovered: ${uncovered.length}`,
    `- Stale allowlist entries (rendered after all): ${stale.length}`,
    `- Allowlisted keys not in the catalog: ${unknownAllowed.length}`,
    `- Failed plays: ${failed.length}`,
    `- Runs: ${results.length}`,
    "",
  ]
  if (failed.length > 0) {
    lines.push("## Failed plays", "")
    for (const r of failed) lines.push(`- ${label(r.run)}: at "${r.step}": ${r.error}`)
    lines.push("")
  }
  if (uncovered.length > 0) {
    lines.push("## Uncovered keys", "")
    for (const [ns, keys] of Object.entries(byNamespace)) {
      lines.push(`### ${ns} (${keys.length})`, "", ...keys.map((k) => `- \`${k}\``), "")
    }
  }
  if (stale.length > 0) lines.push("## Stale allowlist entries", "", ...stale.map((k) => `- \`${k}\` (${[...rendered.get(k)].slice(0, 3).join("; ")})`), "")
  if (unknownAllowed.length > 0) lines.push("## Allowlisted keys not in the catalog", "", ...unknownAllowed.map((k) => `- \`${k}\``), "")
  lines.push("## Allowlist groups", "", ...groups.map((g) => `- ${g.group} (${g.keys}): ${g.reason}`), "")
  const withErrors = results.filter((r) => r.errors.length > 0)
  if (withErrors.length > 0) {
    lines.push("## Page errors (not failing the scan)", "")
    for (const r of withErrors) lines.push(`- ${label(r.run)}: ${[...new Set(r.errors)].slice(0, 3).join(" | ")}`)
    lines.push("")
  }
  writeFileSync(join(out, `coverage${only ? ".partial" : ""}.md`), lines.join("\n"))

  console.log("")
  console.log(lines.slice(2, 11).join("\n"))
  console.log(`Report: ${join(out, `coverage${only ? ".partial" : ""}.md`)}`)
  if (shots) console.log(`Screenshots: ${shotsDir}`)
  // A partial scan (--only) cannot judge the catalog.
  if (only) return failed.length === 0
  return failed.length === 0 && uncovered.length === 0 && stale.length === 0 && unknownAllowed.length === 0
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (error) => {
    console.error(error)
    process.exit(1)
  },
)
