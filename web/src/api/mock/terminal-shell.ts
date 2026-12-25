// The mock's fake shell: enough of one to check terminals by hand and in
// the states panel. A prompt, line editing with echo (the arrows, Home and
// End, Backspace and Delete, Ctrl+A, Ctrl+E, Ctrl+U, Ctrl+K, Ctrl+L, the
// history on Up and Down), bracketed paste, and a few commands: `help`,
// `echo`, `ls` (with colors), `seq N` (many lines), `flood` (as fast as it
// can until Ctrl+C), `title X` (sets the title), `sleep N` (a program
// running in the foreground, which Ctrl+C ends), `clear`, `pwd`, `exit`.

export interface ShellHost {
  /** Output, as the terminal's bytes. */
  write(text: string): void
  /** The title the shell set (OSC 0). */
  setTitle(title: string): void
  /** The shell exited with `code`. */
  exit(code: number): void
}

export interface ShellOptions {
  user: string
  device: string
  cwd: string
  /** The shell's name, for its messages. */
  name: string
}

const ESC = "\x1b"
const RESET = `${ESC}[0m`
const bold = (color: number, text: string) => `${ESC}[1;${color}m${text}${RESET}`
const BRACKETED_ON = `${ESC}[?2004h`
const BRACKETED_OFF = `${ESC}[?2004l`
const PASTE_START = `${ESC}[200~`
const PASTE_END = `${ESC}[201~`

/** How long `flood` waits between its bursts, and how much each is. */
const FLOOD_TICK_MS = 4
const FLOOD_BURST_BYTES = 32 * 1024
/** How many lines `seq` writes at once before letting others run. */
const SEQ_BATCH = 5000
const MAX_SEQ = 1_000_000

const HELP = [
  "Commands of this mock shell:",
  `  ${bold(32, "help")}         this list`,
  `  ${bold(32, "echo")} TEXT    prints TEXT`,
  `  ${bold(32, "ls")}           lists the folder, with colors`,
  `  ${bold(32, "seq")} N        prints the numbers 1 to N`,
  `  ${bold(32, "flood")}        prints as fast as it can until Ctrl+C`,
  `  ${bold(32, "title")} TEXT   sets the terminal's title`,
  `  ${bold(32, "sleep")} N      runs for N seconds (Ctrl+C ends it)`,
  `  ${bold(32, "clear")}        clears the screen`,
  `  ${bold(32, "pwd")}          prints the folder`,
  `  ${bold(32, "exit")} [CODE]  ends the shell`,
  "Links open with Ctrl+click (⌘+click on macOS): https://github.com/EricWvi/circus",
]

const LS = [
  `${bold(34, "cmd")}  ${bold(34, "docs")}  ${bold(34, "internal")}  ${bold(34, "web")}  go.mod  go.sum  README.md  Taskfile.yml  ${bold(32, "build.sh")}  ${ESC}[36mlatest.log${RESET}`,
]

/** Words as a POSIX shell splits them, roughly: blanks, and single or double quotes. */
function words(line: string): string[] {
  const out: string[] = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g
  for (const m of line.matchAll(pattern)) out.push(m[1] ?? m[2] ?? m[3] ?? "")
  return out
}

export class FakeShell {
  private line = ""
  private cursor = 0
  private history: string[] = []
  private historyAt = 0
  private pasting = false
  private program: { stop: () => void } | null = null
  private pendingEscape = ""
  private readonly decoder = new TextDecoder()
  private disposed = false

  constructor(
    private readonly host: ShellHost,
    private readonly options: ShellOptions,
  ) {}

  /** Greets and shows the prompt. */
  start() {
    this.host.write(`${this.options.name} on ${this.options.device} (the mock's fake shell). Type ${bold(32, "help")} for its commands.\r\n`)
    this.prompt()
  }

  /** A program runs in the foreground (closing asks first). */
  busy(): boolean {
    return this.program !== null
  }

  /** Runs `command` as if typed, for the demo terminals. */
  run(command: string) {
    this.input(new TextEncoder().encode(`${command}\r`))
  }

  input(bytes: Uint8Array) {
    if (this.disposed) return
    let text = this.pendingEscape + this.decoder.decode(bytes, { stream: true })
    this.pendingEscape = ""
    while (text.length > 0) {
      if (text.startsWith(PASTE_START)) {
        this.pasting = true
        text = text.slice(PASTE_START.length)
        continue
      }
      if (text.startsWith(PASTE_END)) {
        this.pasting = false
        text = text.slice(PASTE_END.length)
        continue
      }
      if (text[0] === ESC) {
        // oxlint-disable-next-line no-control-regex -- an escape sequence is what it reads
        const m = /^\x1b(\[[0-9;]*[A-Za-z~]|O[A-Za-z])/.exec(text)
        if (!m) {
          // An escape sequence cut in two: wait for the rest.
          if (text.length < 8) {
            this.pendingEscape = text
            return
          }
          text = text.slice(1)
          continue
        }
        this.key(m[0])
        text = text.slice(m[0].length)
        continue
      }
      const char = String.fromCodePoint(text.codePointAt(0)!)
      text = text.slice(char.length)
      this.char(char)
    }
  }

  dispose() {
    this.disposed = true
    this.program?.stop()
    this.program = null
  }

  private prompt() {
    const home = `/home/${this.options.user}`
    const cwd = this.options.cwd.startsWith(home) ? `~${this.options.cwd.slice(home.length)}` : this.options.cwd
    this.host.write(`${BRACKETED_ON}${bold(32, `${this.options.user}@${this.options.device}`)}:${bold(34, cwd || "~")}$ `)
  }

  /** The prompt's line again after an edit: the text, then the cursor back to its place. */
  private redraw() {
    this.host.write(`\r${ESC}[K`)
    this.prompt()
    this.host.write(this.line)
    const back = [...this.line.slice(this.cursor)].length
    if (back > 0) this.host.write(`${ESC}[${back}D`)
  }

  private key(sequence: string) {
    if (this.program) return
    switch (sequence) {
      case `${ESC}[D`:
        if (this.cursor > 0) {
          this.cursor -= this.prevLength()
          this.host.write(`${ESC}[D`)
        }
        return
      case `${ESC}[C`:
        if (this.cursor < this.line.length) {
          this.cursor += this.nextLength()
          this.host.write(`${ESC}[C`)
        }
        return
      case `${ESC}[H`:
      case `${ESC}OH`:
        this.cursor = 0
        this.redraw()
        return
      case `${ESC}[F`:
      case `${ESC}OF`:
        this.cursor = this.line.length
        this.redraw()
        return
      case `${ESC}[3~`:
        if (this.cursor < this.line.length) {
          this.line = this.line.slice(0, this.cursor) + this.line.slice(this.cursor + this.nextLength())
          this.redraw()
        }
        return
      case `${ESC}[A`:
        if (this.historyAt > 0) {
          this.historyAt--
          this.line = this.history[this.historyAt] ?? ""
          this.cursor = this.line.length
          this.redraw()
        }
        return
      case `${ESC}[B`:
        if (this.historyAt < this.history.length) {
          this.historyAt++
          this.line = this.history[this.historyAt] ?? ""
          this.cursor = this.line.length
          this.redraw()
        }
        return
      default:
        return
    }
  }

  private prevLength() {
    const before = this.line.slice(0, this.cursor)
    const last = [...before].at(-1)
    return last?.length ?? 1
  }

  private nextLength() {
    const next = [...this.line.slice(this.cursor)][0]
    return next?.length ?? 1
  }

  private char(char: string) {
    if (char === "\x03") {
      this.interrupt()
      return
    }
    if (this.program) return
    switch (char) {
      case "\r":
      case "\n":
        // A pasted line break runs the line, as in a shell.
        this.enter()
        return
      case "\x7f":
      case "\b":
        if (this.cursor > 0) {
          const length = this.prevLength()
          this.line = this.line.slice(0, this.cursor - length) + this.line.slice(this.cursor)
          this.cursor -= length
          this.redraw()
        }
        return
      case "\x04":
        if (this.line === "") this.exit(0)
        return
      case "\x01":
        this.cursor = 0
        this.redraw()
        return
      case "\x05":
        this.cursor = this.line.length
        this.redraw()
        return
      case "\x15":
        this.line = this.line.slice(this.cursor)
        this.cursor = 0
        this.redraw()
        return
      case "\x0b":
        this.line = this.line.slice(0, this.cursor)
        this.redraw()
        return
      case "\x0c":
        this.host.write(`${ESC}[H${ESC}[2J`)
        this.redraw()
        return
      case "\t":
        this.host.write("\x07")
        return
      default:
        if (char < " " && !this.pasting) return
        this.line = this.line.slice(0, this.cursor) + char + this.line.slice(this.cursor)
        this.cursor += char.length
        if (this.cursor === this.line.length) this.host.write(char)
        else this.redraw()
    }
  }

  private interrupt() {
    if (this.program) {
      this.program.stop()
      this.program = null
      this.host.write("^C\r\n")
      this.prompt()
      return
    }
    this.host.write("^C\r\n")
    this.line = ""
    this.cursor = 0
    this.prompt()
  }

  private enter() {
    const line = this.line
    this.line = ""
    this.cursor = 0
    this.host.write(`\r\n${BRACKETED_OFF}`)
    if (line.trim() !== "") {
      this.history.push(line)
      this.historyAt = this.history.length
    }
    this.execute(line)
  }

  private done() {
    this.program = null
    if (!this.disposed) this.prompt()
  }

  private exit(code: number) {
    this.host.write("exit\r\n")
    this.dispose()
    this.host.exit(code)
  }

  private execute(line: string) {
    const [command, ...args] = words(line)
    const out = (text: string) => this.host.write(`${text}\r\n`)
    switch (command) {
      case undefined:
        break
      case "help":
        for (const l of HELP) out(l)
        break
      case "echo":
        out(args.join(" "))
        break
      case "ls":
        for (const l of LS) out(l)
        break
      case "pwd":
        out(this.options.cwd)
        break
      case "clear":
        this.host.write(`${ESC}[H${ESC}[2J`)
        break
      case "title": {
        const title = args.join(" ")
        this.host.write(`${ESC}]0;${title}\x07`)
        this.host.setTitle(title)
        break
      }
      case "exit": {
        const code = Number(args[0] ?? 0)
        this.exit(Number.isInteger(code) ? code : 1)
        return
      }
      case "seq":
        this.seq(args)
        return
      case "flood":
        this.flood()
        return
      case "sleep":
        this.sleep(args)
        return
      default:
        out(`${this.options.name}: command not found: ${command}`)
    }
    this.prompt()
  }

  private seq(args: string[]) {
    const from = args.length > 1 ? Number(args[0]) : 1
    const to = Number(args.length > 1 ? args[1] : args[0])
    if (!Number.isInteger(from) || !Number.isInteger(to)) {
      this.host.write(`seq: invalid number: ${args.join(" ")}\r\n`)
      this.prompt()
      return
    }
    let next = from
    const last = Math.min(to, from + MAX_SEQ - 1)
    let timer: ReturnType<typeof setTimeout> | null = null
    const batch = () => {
      timer = null
      const lines: string[] = []
      for (let i = 0; i < SEQ_BATCH && next <= last; i++) lines.push(String(next++))
      if (lines.length > 0) this.host.write(`${lines.join("\r\n")}\r\n`)
      if (next > last) this.done()
      else timer = setTimeout(batch, 0)
    }
    this.program = { stop: () => timer !== null && clearTimeout(timer) }
    batch()
  }

  private flood() {
    let n = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    const colors = [31, 32, 33, 34, 35, 36]
    const burst = () => {
      let text = ""
      while (text.length < FLOOD_BURST_BYTES) {
        n++
        text += `${ESC}[${colors[n % colors.length]}m${String(n).padStart(8, "0")}${RESET} the quick brown fox jumps over the lazy dog\r\n`
      }
      this.host.write(text)
      timer = setTimeout(burst, FLOOD_TICK_MS)
    }
    this.program = { stop: () => timer !== null && clearTimeout(timer) }
    burst()
  }

  private sleep(args: string[]) {
    const seconds = Number(args[0])
    if (!Number.isFinite(seconds) || seconds < 0) {
      this.host.write(`sleep: invalid time interval '${args[0] ?? ""}'\r\n`)
      this.prompt()
      return
    }
    const timer = setTimeout(() => this.done(), seconds * 1000)
    this.program = { stop: () => clearTimeout(timer) }
  }
}
