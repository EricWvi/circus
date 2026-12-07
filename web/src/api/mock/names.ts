// Session names as the control plane generates them for main sessions:
// "<adjective>-<noun>", unique in the project.

const ADJECTIVES = [
  "amber", "bold", "brave", "bright", "calm", "clever", "cosmic", "crisp", "eager", "fancy",
  "gentle", "golden", "happy", "humble", "jolly", "keen", "lively", "lucky", "mellow", "nimble",
  "noble", "plucky", "quiet", "rapid", "rustic", "silent", "steady", "sunny", "swift", "witty",
]

const NOUNS = [
  "badger", "beacon", "comet", "cedar", "falcon", "fern", "harbor", "heron", "lantern", "lynx",
  "maple", "meadow", "otter", "owl", "panda", "pebble", "pine", "quail", "raven", "river",
  "robin", "sparrow", "summit", "tiger", "tulip", "walrus", "willow", "wren", "yak", "zephyr",
]

const hashOf = (text: string) => [...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)

/**
 * A name not in `taken`: drawn from `seed` (any text; random when missing),
 * so a seeded session keeps its name from load to load, and drawn again on
 * a collision.
 */
export function sessionName(taken: ReadonlySet<string>, seed: string = String(Math.random())): string {
  const size = ADJECTIVES.length * NOUNS.length
  const start = hashOf(seed) % size
  for (let i = 0; i < size; i++) {
    const n = (start + i * 7919) % size
    const name = `${ADJECTIVES[Math.floor(n / NOUNS.length)]}-${NOUNS[n % NOUNS.length]}`
    if (!taken.has(name)) return name
  }
  let suffix = 2
  while (taken.has(`session-${suffix}`)) suffix++
  return `session-${suffix}`
}
