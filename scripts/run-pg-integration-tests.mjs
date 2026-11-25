import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Permanent Separately Gated Tier B Isolated Local PostgreSQL Integration Test Runner (P4-T15 / P4-CLOSE-V01).
 *
 * Covers all 5 Tier B PostgreSQL scenario groups (#100–#104, 14 real PostgreSQL assertions):
 *   - #100: Real PostgreSQL Migration 0009 DDL, Keys, Constraints & Triggers (assertions 1-6)
 *   - #101: Real PostgreSQL Resubmission & Concurrent Baseline Acceptance (assertions 7-8)
 *   - #102: Real PostgreSQL Atomic Rollback on Late Tier 7 Lease Conflict (assertions 9-10)
 *   - #103: Real PostgreSQL Lock Concurrency & Active-Worker Quarantine (assertions 11-12)
 *   - #104: Real PostgreSQL lock_timeout (55P03), Deadlock (40P01) & Evidence Reporting Separation (assertions 13-14)
 *
 * HARD SAFETY & AUTHORIZATION GATES:
 * 1. Fail-closed authorization gate: REFUSES to launch or touch PostgreSQL unless BOTH
 *    `GF_TIERB_AUTHORIZED=1` AND a non-empty `GF_TIERB_AUTHORIZATION_ID` are explicitly supplied.
 *    Without authorization, exits with code 2 and emits `BLOCKED_NOT_AUTHORIZED`.
 * 2. Refuses any non-local, shared, staging, production, or pre-existing database.
 * 3. Strips all ambient PG* / POSTGRES* / DATABASE_URL / FACTORY_DB* environment variables.
 * 4. Initializes an exclusively test-owned temporary PostgreSQL cluster strictly bound to
 *    127.0.0.1 on an ephemeral TCP port with random per-run credentials and ownership marker.
 * 5. Positively verifies loopback endpoint, version, DB name, non-recovery state, and 0 public
 *    tables BEFORE running migrations 0001..0009 or any test.
 * 6. Tears down and deletes ONLY resources matching this run's ownership marker.
 */

const REPO_ROOT = process.cwd();
const TEST_FILE = resolve(
  REPO_ROOT,
  "packages",
  "core",
  "test-pg",
  "p4t15-tierb-postgresql.integration.mjs"
);

function assertTierBAuthorized() {
  const authorizedFlag = (process.env.GF_TIERB_AUTHORIZED ?? "").trim();
  const authId = (process.env.GF_TIERB_AUTHORIZATION_ID ?? "").trim();
  if (authorizedFlag !== "1" || authId.length === 0) {
    process.stderr.write(
      [
        "BLOCKED_NOT_AUTHORIZED: Tier B isolated local PostgreSQL integration execution is gated.",
        "  Required gates: GATE-PG-APPLY-DISPOSABLE + GATE-PG-EXECUTE-TIER-B.",
        "  To execute ONLY after explicit Human System Owner authorization against a disposable local cluster:",
        "    GF_TIERB_AUTHORIZED=1 GF_TIERB_AUTHORIZATION_ID=<owner-auth-id> node ./scripts/run-pg-integration-tests.mjs",
        "  Zero PostgreSQL processes were started and zero database connections were attempted."
      ].join("\n") + "\n"
    );
    process.exit(2);
  }
  return authId;
}

function findLocalPostgresBinDir() {
  const candidates = [];
  if (process.env.GF_LOCAL_PG_BIN_DIR && process.env.GF_LOCAL_PG_BIN_DIR.trim().length > 0) {
    candidates.push(process.env.GF_LOCAL_PG_BIN_DIR.trim());
  }
  if (process.platform === "win32") {
    for (const major of ["18", "17", "16", "15", "14"]) {
      candidates.push(`C:\\Program Files\\PostgreSQL\\${major}\\bin`);
    }
  } else {
    candidates.push(
      "/usr/lib/postgresql/18/bin",
      "/usr/lib/postgresql/17/bin",
      "/usr/lib/postgresql/16/bin",
      "/usr/bin"
    );
  }

  const ext = process.platform === "win32" ? ".exe" : "";
  for (const dir of candidates) {
    const initdb = join(dir, `initdb${ext}`);
    const pgCtl = join(dir, `pg_ctl${ext}`);
    const psql = join(dir, `psql${ext}`);
    const postgres = join(dir, `postgres${ext}`);
    if (existsSync(initdb) && existsSync(pgCtl) && existsSync(psql) && existsSync(postgres)) {
      return { dir, initdb, pgCtl, psql, postgres };
    }
  }
  return null;
}

function buildSanitizedEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(PG|POSTGRES|DATABASE_URL|FACTORY_DB)/i.test(key)) {
      continue;
    }
    env[key] = value;
  }
  return { ...env, ...extra };
}

function allocateEphemeralLoopbackPort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address !== "object" || address === null) {
        server.close(() => rejectPort(new Error("Failed to allocate ephemeral loopback port.")));
        return;
      }
      const { port } = address;
      server.close((closeErr) => {
        if (closeErr) {
          rejectPort(closeErr);
        } else {
          resolvePort(port);
        }
      });
    });
  });
}

function runChecked(exe, args, options = {}) {
  const stdio = options.ignoreStdio
    ? "ignore"
    : options.inherit
      ? "inherit"
      : ["ignore", "pipe", "pipe"];
  const res = spawnSync(exe, args, {
    encoding: "utf8",
    stdio,
    env: options.env,
    cwd: options.cwd ?? REPO_ROOT,
    timeout: options.timeoutMs ?? 60_000
  });
  if (res.error) {
    throw new Error(`Failed executing ${exe}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail =
      options.inherit || options.ignoreStdio
        ? `exit code ${String(res.status)}`
        : `exit code ${String(res.status)}\nSTDOUT: ${(res.stdout ?? "").trim()}\nSTDERR: ${(res.stderr ?? "").trim()}`;
    throw new Error(`Command failed: ${exe} ${args.join(" ")}\n${detail}`);
  }
  return res;
}

async function main() {
  const authorizationId = assertTierBAuthorized();

  if (!existsSync(TEST_FILE)) {
    process.stderr.write(`ERROR: Tier B integration test file not found: ${TEST_FILE}\n`);
    process.exit(1);
  }

  const pgBin = findLocalPostgresBinDir();
  if (pgBin === null) {
    process.stderr.write(
      "BLOCKED_ENVIRONMENT: Local PostgreSQL binaries (initdb/pg_ctl/psql/postgres) not found.\n"
    );
    process.exit(2);
  }

  const ambientPgVars = Object.keys(process.env).filter((k) =>
    /^(PG|POSTGRES|DATABASE_URL|FACTORY_DB)/i.test(k)
  );
  const runId = `p4t15_${Date.now()}_${randomBytes(4).toString("hex")}`;
  const runDir = join(tmpdir(), `gf-tierb-pg-${runId}`);
  const pgDataDir = join(runDir, "pgdata");
  const pgLogFile = join(runDir, "postgres.log");
  const pwFile = join(runDir, "pgpass.txt");
  const markerFile = join(runDir, ".gf-tierb-owned-marker.json");

  const pgHost = "127.0.0.1";
  const pgPort = await allocateEphemeralLoopbackPort();
  const pgUser = "gf_tierb_p4t15_user";
  const pgPassword = `gf_tierb_${randomBytes(16).toString("hex")}`;
  const pgDatabase = `gf_${runId}`;
  const pgNo0009Database = `gf_no0009_${runId}`;

  const cleanEnv = buildSanitizedEnv();
  let clusterStarted = false;

  try {
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      markerFile,
      JSON.stringify(
        {
          authorizationId,
          suite: "P4-T15-TIERB-100-104",
          runId,
          ownerPid: process.pid,
          createdAt: new Date().toISOString(),
          host: pgHost,
          port: pgPort,
          database: pgDatabase,
          no0009Database: pgNo0009Database,
          pgDataDir
        },
        null,
        2
      ),
      "utf8"
    );
    writeFileSync(pwFile, `${pgPassword}\n`, { encoding: "utf8", mode: 0o600 });

    runChecked(
      pgBin.initdb,
      [
        "-D",
        pgDataDir,
        "-U",
        pgUser,
        `--pwfile=${pwFile}`,
        "-A",
        "scram-sha-256",
        "-E",
        "UTF8",
        "--locale=C",
        "--no-instructions"
      ],
      { env: cleanEnv }
    );
    rmSync(pwFile, { force: true });

    const pgConf = join(pgDataDir, "postgresql.conf");
    const extraConf = [
      "",
      "# P4-T15 Tier B disposable isolated local test cluster",
      `listen_addresses = '${pgHost}'`,
      `port = ${pgPort}`,
      "max_connections = 60",
      "shared_buffers = 32MB",
      "fsync = on",
      "log_min_messages = warning",
      "deadlock_timeout = '100ms'"
    ].join("\n");
    writeFileSync(pgConf, `${readFileSync(pgConf, "utf8")}\n${extraConf}\n`, "utf8");

    clusterStarted = true;
    runChecked(
      pgBin.pgCtl,
      ["-D", pgDataDir, "-l", pgLogFile, "-w", "-t", "30", "start"],
      { env: cleanEnv, ignoreStdio: true }
    );

    const psqlEnv = buildSanitizedEnv({ PGPASSWORD: pgPassword });

    for (const dbName of [pgDatabase, pgNo0009Database]) {
      runChecked(
        pgBin.psql,
        [
          "-h",
          pgHost,
          "-p",
          String(pgPort),
          "-U",
          pgUser,
          "-d",
          "postgres",
          "-v",
          "ON_ERROR_STOP=1",
          "-c",
          `CREATE DATABASE "${dbName}" ENCODING 'UTF8';`
        ],
        { env: psqlEnv }
      );
    }

    const probeRes = runChecked(
      pgBin.psql,
      [
        "-h",
        pgHost,
        "-p",
        String(pgPort),
        "-U",
        pgUser,
        "-d",
        pgDatabase,
        "-v",
        "ON_ERROR_STOP=1",
        "-At",
        "-F",
        "|",
        "-c",
        [
          "SELECT",
          "  version(),",
          "  COALESCE(host(inet_server_addr()), 'local'),",
          "  inet_server_port(),",
          "  current_database(),",
          "  current_user,",
          "  pg_is_in_recovery(),",
          "  (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'public'),",
          "  current_setting('data_directory')"
        ].join(" ")
      ],
      { env: psqlEnv }
    );

    const [
      serverVersion,
      serverAddr,
      serverPort,
      currentDb,
      currentUser,
      inRecovery,
      publicTableCount,
      reportedDataDir
    ] = probeRes.stdout.trim().split("|");

    if (
      serverAddr !== "127.0.0.1" ||
      Number(serverPort) !== pgPort ||
      currentDb !== pgDatabase ||
      currentUser !== pgUser ||
      inRecovery !== "f" ||
      Number(publicTableCount) !== 0
    ) {
      throw new Error(
        `ISOLATION FAILURE: unexpected server identity (${probeRes.stdout.trim()}). Aborting before migrations/tests.`
      );
    }

    process.stdout.write(
      `=== P4-T15 TIER B ISOLATED POSTGRESQL PREFLIGHT PROOF ===\n${JSON.stringify(
        {
          authorizationId,
          runId,
          serverVersion,
          endpoint: `${serverAddr}:${serverPort}`,
          database: currentDb,
          secondaryNo0009Database: pgNo0009Database,
          user: currentUser,
          inRecovery: false,
          preExistingPublicTables: Number(publicTableCount),
          ownedDataDirectory: reportedDataDir,
          ambientPgVarsStripped: ambientPgVars
        },
        null,
        2
      )}\n=========================================================\n`
    );

    const testEnv = buildSanitizedEnv({
      GF_TIERB_AUTHORIZED: "1",
      GF_TIERB_AUTHORIZATION_ID: authorizationId,
      GF_TIERB_RUN_ID: runId,
      GF_TIERB_PG_HOST: pgHost,
      GF_TIERB_PG_PORT: String(pgPort),
      GF_TIERB_PG_USER: pgUser,
      GF_TIERB_PG_PASSWORD: pgPassword,
      GF_TIERB_PG_DATABASE: pgDatabase,
      GF_TIERB_PG_NO0009_DATABASE: pgNo0009Database,
      GF_TIERB_SERVER_VERSION: serverVersion ?? "unknown"
    });

    const testResult = spawnSync(
      process.execPath,
      ["--test", "--test-reporter=spec", TEST_FILE],
      {
        cwd: REPO_ROOT,
        env: testEnv,
        stdio: "inherit",
        timeout: 300_000
      }
    );

    if (testResult.error) {
      throw testResult.error;
    }
    process.exitCode = testResult.status ?? 1;
  } finally {
    if (clusterStarted && existsSync(markerFile)) {
      try {
        const marker = JSON.parse(readFileSync(markerFile, "utf8"));
        if (marker.runId === runId && marker.ownerPid === process.pid) {
          spawnSync(pgBin.pgCtl, ["-D", pgDataDir, "-m", "immediate", "-w", "-t", "15", "stop"], {
            env: cleanEnv,
            stdio: "ignore",
            timeout: 20_000
          });
        }
      } catch {
        // Best-effort cleanup
      }
    }
    if (existsSync(markerFile)) {
      try {
        const marker = JSON.parse(readFileSync(markerFile, "utf8"));
        if (marker.runId === runId && marker.ownerPid === process.pid) {
          rmSync(runDir, { recursive: true, force: true });
        }
      } catch {
        // Best-effort cleanup
      }
    }
  }
}

main().catch((error) => {
  process.stderr.write(`TIER B RUNNER ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
