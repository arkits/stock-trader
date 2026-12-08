import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dir, "../deploy-env-to-dokku.sh");

/** Runs the deploy script against stand-ins for ssh and dokku: nothing leaves the machine. */
function deploy(env: string, args: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-env-"));
  const received = join(dir, "dokku-args");
  writeFileSync(join(dir, ".env"), env);
  // ssh: drop the host and run the command here. dokku: record its arguments, one per line.
  writeFileSync(join(dir, "ssh"), '#!/usr/bin/env bash\nshift\neval "$@"\n');
  writeFileSync(join(dir, "dokku"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >> "${received}"\n`);
  chmodSync(join(dir, "ssh"), 0o755);
  chmodSync(join(dir, "dokku"), 0o755);
  const run = Bun.spawnSync(["bash", SCRIPT, "--no-restart", ...args], {
    cwd: dir, env: { PATH: `${dir}:${process.env.PATH}`, ENV_FILE: join(dir, ".env"), SSH_TARGET: "nobody@nowhere" },
  });
  return {
    code: run.exitCode,
    err: run.stderr.toString(),
    /** What `dokku config:set` was given, or null if dokku was never called. */
    sent: existsSync(received) ? readFileSync(received, "utf8").trimEnd().split("\n") : null,
  };
}

test("DRY_RUN=false is refused unless --live is passed, and nothing is sent", () => {
  const blocked = deploy("APCA_API_KEY_ID=k\nDRY_RUN=false\n");
  expect(blocked.code).not.toBe(0);
  expect(blocked.err).toContain("DRY_RUN=false");
  expect(blocked.err).toContain("--live");
  expect(blocked.sent).toBeNull();
  expect(deploy('export DRY_RUN="False"\n').sent).toBeNull(); // however it is written
});

test("--live sends DRY_RUN=false", () => {
  const live = deploy("APCA_API_KEY_ID=k\nDRY_RUN=false\n", ["--live"]);
  expect(live.code).toBe(0);
  expect(live.sent).toEqual(["config:set", "--no-restart", "stock-trader", "APCA_API_KEY_ID=k", "DRY_RUN=false"]);
});

test("values are sent the way the bot reads them locally: no export, quotes or trailing comments", () => {
  const out = deploy(
    [
      "# a comment",
      "",
      "export APCA_API_KEY_ID=abc",
      'GOTIFY_URL="https://gotify.example/#/x"',
      "DASHBOARD_PASSWORD='two words # kept'",
      "DRY_RUN=true   # first day",
      "MAX_POSITIONS = 6",
      "OPENROUTER_API_KEY=sk=with=equals",
      "SYMBOLS=AAPL,MSFT",
    ].join("\n")
  );
  expect(out.code).toBe(0);
  expect(out.sent).toEqual([
    "config:set", "--no-restart", "stock-trader",
    "APCA_API_KEY_ID=abc", "GOTIFY_URL=https://gotify.example/#/x", "DASHBOARD_PASSWORD=two words # kept", "DRY_RUN=true", "MAX_POSITIONS=6",
    "OPENROUTER_API_KEY=sk=with=equals",
  ]);
});

test("a line that is not NAME=value stops the push", () => {
  const out = deploy("APCA_API_KEY_ID=k\nthis is not a variable\n");
  expect(out.code).not.toBe(0);
  expect(out.err).toContain("line 2");
  expect(out.sent).toBeNull();
});
