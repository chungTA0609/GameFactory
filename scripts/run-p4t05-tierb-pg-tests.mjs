import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Isolated Disposable Local PostgreSQL Test Runner for P4-T05 Tier B Verification
 * (`P4-T05-POSTGRESQL-DISPOSABLE-TEST-DB-001` & `P4-T05-TIERB-POSTGRESQL-001`).
 *
 * Strictly enforces Phase 3 database isolation invariants:
 * - Never connects to a remote, shared, staging, production, or pre-existing database.
 * - Strips all ambient PG* / DATABASE_URL environment variables before launching initdb, pg_ctl,
 *   psql, or the Tier B integration test process.
 * - Initializes an exclusively test-owned temporary PostgreSQL cluster bound strictly to
 *   127.0.0.1 on a freshly allocated ephemeral TCP port with random per-run test credentials.
 * - Positively verifies server version, loopback address/port, database name, non-recovery mode,
 *   and zero pre-existing public tables BEFORE running any migration or test.
 * - Stops and removes ONLY resources positively verified by this run's ownership marker.
 */

const REPO_ROOT = process.cwd();
const TEST_FILE = resolve(
  REPO_ROOT,
  "packages",
  "core",
  "test-pg",
  "p4t05-tierb-postgresql.integration.mjs"
);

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
    candidates.push("/usr/lib/postgresql/18/bin", "/usr/lib/postgresql/17/bin", "/usr/lib/postgresql/16/bin", "/usr/bin");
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
    // Strip any ambient PostgreSQL or database connection variables to prevent silent redirection.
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
  if (!existsSync(TEST_FILE)) {
    process.stderr.write(`ERROR: Tier B integration test file not found: ${TEST_FILE}\n`);
    process.exit(1);
  }

  const pgBin = findLocalPostgresBinDir();
  if (pgBin === null) {
    process.stderr.write("P4_T05_TIERB_BLOCKED_TEST_DATABASE_UNAVAILABLE: Local PostgreSQL binaries (initdb/pg_ctl/psql/postgres) not found.\n");
    process.exit(2);
  }

  const ambientPgVars = Object.keys(process.env).filter((k) =>
    /^(PG|POSTGRES|DATABASE_URL|FACTORY_DB)/i.test(k)
  );
  const runId = `p4t05_${Date.now()}_${randomBytes(4).toString("hex")}`;
  const runDir = join(tmpdir(), `gf-tierb-pg-${runId}`);
  const pgDataDir = join(runDir, "pgdata");
  const pgLogFile = join(runDir, "postgres.log");
  const pwFile = join(runDir, "pgpass.txt");
  const markerFile = join(runDir, ".gf-tierb-owned-marker.json");

  const pgHost = "127.0.0.1";
  const pgPort = await allocateEphemeralLoopbackPort();
  const pgUser = "gf_tierb_test_user";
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
          authorizationId: "P4-T05-POSTGRESQL-DISPOSABLE-TEST-DB-001",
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

    // 1. Initialize fresh isolated cluster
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

    // Immediately remove password file after initdb consumes it
    rmSync(pwFile, { force: true });

    // Harden postgresql.conf strictly to loopback 127.0.0.1 and disposable local test settings
    const pgConf = join(pgDataDir, "postgresql.conf");
    const extraConf = [
      "",
      "# P4-T05 Tier B disposable isolated local test cluster",
      `listen_addresses = '${pgHost}'`,
      `port = ${pgPort}`,
      "max_connections = 60",
      "shared_buffers = 32MB",
      "fsync = on",
      "log_min_messages = warning",
      "deadlock_timeout = '100ms'"
    ].join("\n");
    writeFileSync(pgConf, `${readFileSync(pgConf, "utf8")}\n${extraConf}\n`, "utf8");

    // 2. Start isolated PostgreSQL server
    // NOTE: Use stdio: "ignore" so background postgres.exe does not hold parent pipe handles open on Windows.
    clusterStarted = true;
    runChecked(
      pgBin.pgCtl,
      ["-D", pgDataDir, "-l", pgLogFile, "-w", "-t", "30", "start"],
      { env: cleanEnv, ignoreStdio: true }
    );

    const psqlEnv = buildSanitizedEnv({ PGPASSWORD: pgPassword });

    // 3. Create two freshly isolated disposable databases (primary 0001..0009 + secondary 0001..0008 for real 42P01 test)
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
        `CREATE DATABASE "${pgDatabase}" ENCODING 'UTF8';`
      ],
      { env: psqlEnv }
    );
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
        `CREATE DATABASE "${pgNo0009Database}" ENCODING 'UTF8';`
      ],
      { env: psqlEnv }
    );

    // 4. Positive isolation proof BEFORE running any migration or test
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

    const probeLine = probeRes.stdout.trim();
    const [
      serverVersion,
      serverAddr,
      serverPort,
      currentDb,
      currentUser,
      inRecovery,
      publicTableCount,
      reportedDataDir
    ] = probeLine.split("|");

    if (serverAddr !== "127.0.0.1") {
      throw new Error(`ISOLATION FAILURE: expected inet_server_addr=127.0.0.1, got "${serverAddr}".`);
    }
    if (Number(serverPort) !== pgPort) {
      throw new Error(`ISOLATION FAILURE: expected inet_server_port=${pgPort}, got "${serverPort}".`);
    }
    if (currentDb !== pgDatabase) {
      throw new Error(`ISOLATION FAILURE: expected current_database=${pgDatabase}, got "${currentDb}".`);
    }
    if (currentUser !== pgUser) {
      throw new Error(`ISOLATION FAILURE: expected current_user=${pgUser}, got "${currentUser}".`);
    }
    if (inRecovery !== "f") {
      throw new Error(`ISOLATION FAILURE: expected primary non-recovery instance, got "${inRecovery}".`);
    }
    if (Number(publicTableCount) !== 0) {
      throw new Error(`ISOLATION FAILURE: expected 0 pre-existing public tables, got ${publicTableCount}.`);
    }

    const isolationProof = {
      authorizationId: "P4-T05-POSTGRESQL-DISPOSABLE-TEST-DB-001",
      runId,
      pgBinDir: pgBin.dir,
      serverVersion,
      endpoint: `${serverAddr}:${serverPort}`,
      database: currentDb,
      secondaryNo0009Database: pgNo0009Database,
      user: currentUser,
      inRecovery: false,
      preExistingPublicTables: Number(publicTableCount),
      ownedDataDirectory: reportedDataDir,
      ambientPgVarsStripped: ambientPgVars
    };

    process.stdout.write(
      `=== TIER B ISOLATED POSTGRESQL PREFLIGHT PROOF ===\n${JSON.stringify(isolationProof, null, 2)}\n==================================================\n`
    );

    // 5. Execute Tier B PostgreSQL integration tests against ONLY the verified isolated test cluster
    const testEnv = buildSanitizedEnv({
      GF_TIERB_RUN_ID: runId,
      GF_TIERB_PG_HOST: pgHost,
      GF_TIERB_PG_PORT: String(pgPort),
      GF_TIERB_PG_USER: pgUser,
      GF_TIERB_PG_PASSWORD: pgPassword,
      GF_TIERB_PG_DATABASE: pgDatabase,
      GF_TIERB_PG_NO0009_DATABASE: pgNo0009Database,
      GF_TIERB_SERVER_VERSION: serverVersion,
      GF_TIERB_OWNED_DATA_DIR: reportedDataDir
    });

    const testRun = spawnSync(process.execPath, ["--test", TEST_FILE], {
      stdio: "inherit",
      env: testEnv,
      cwd: REPO_ROOT
    });

    if (testRun.error) {
      throw new Error(`Failed to execute Tier B node --test runner: ${testRun.error.message}`);
    }
    process.exitCode = testRun.status ?? 1;
  } finally {
    // 6. Strict ownership-verified cleanup of ONLY this run's ephemeral cluster and temp directory
    let ownershipConfirmed = false;
    try {
      if (existsSync(markerFile)) {
        const parsed = JSON.parse(readFileSync(markerFile, "utf8"));
        ownershipConfirmed = parsed.runId === runId && parsed.ownerPid === process.pid;
      }
    } catch {
      ownershipConfirmed = false;
    }

    if ((clusterStarted || existsSync(join(pgDataDir, "postmaster.pid"))) && ownershipConfirmed) {
      const stopFast = spawnSync(pgBin.pgCtl, ["-D", pgDataDir, "-m", "fast", "-w", "-t", "15", "stop"], {
        stdio: "ignore",
        env: cleanEnv
      });
      if (stopFast.status !== 0) {
        spawnSync(pgBin.pgCtl, ["-D", pgDataDir, "-m", "immediate", "-w", "-t", "15", "stop"], {
          stdio: "ignore",
          env: cleanEnv
        });
      }
    }

    if (ownershipConfirmed && existsSync(runDir)) {
      try {
        rmSync(runDir, { recursive: true, force: true });
        process.stdout.write(
          `\n[CLEANUP] Verified & removed disposable Tier B PostgreSQL cluster "${runDir}" (runId=${runId}).\n`
        );
      } catch (cleanupErr) {
        process.stderr.write(
          `\n[CLEANUP WARNING] Could not fully remove disposable directory "${runDir}": ${
            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
          }\n`
        );
      }
    }
  }
}

main().catch((err) => {
  process.stderr.write(`TIER B RUNNER FATAL ERROR: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
