import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// The single-instance locks of the workers the tests start live under a
// temporary home, never under the developer's ~/.local/state/circus/locks
// (instance-lock.ts TEST_HOME_ENV). It imports no worker module: a test's
// vi.mock must still apply to the modules it loads.
const home = mkdtempSync(join(tmpdir(), "circus-lock-home-"));
process.env.CIRCUS_TEST_LOCK_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));
