import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DRIVERS, DriverMissingError, SKILL_DIR, driverInstallDir, driverRoots, driverStatus, resolvePackage } from '../lib/drivers/index.mjs';
import { create as createSqlServer } from '../lib/drivers/sqlserver.mjs';
import { create as createDameng } from '../lib/drivers/dameng.mjs';
import { parseJson, runCli } from './helpers/util.mjs';

test('driver registry covers mainstream and domestic engines', () => {
  for (const key of ['mysql', 'oceanbase', 'postgres', 'oracle', 'dameng', 'sqlserver', 'mongodb', 'redis', 'sqlite', 'clickhouse', 'elasticsearch']) {
    assert.ok(DRIVERS[key], `missing ${key}`);
  }
  assert.equal(DRIVERS.sqlite.packageName, null, 'SQLite uses the Node builtin');
  assert.equal(DRIVERS.redis.packageName, null, 'Redis uses the built-in RESP client');
  assert.equal(DRIVERS.mysql.packageName, 'mysql2');
});

test('resolvePackage returns null instead of throwing', () => {
  assert.equal(resolvePackage('this-package-should-not-exist-xyz', driverRoots()), null);
});

test('drivers install into the skill dir; DB_DRIVER_DIR overrides', () => {
  assert.equal(driverInstallDir(), path.resolve(SKILL_DIR));
  const previous = process.env.DB_DRIVER_DIR;
  process.env.DB_DRIVER_DIR = path.join(SKILL_DIR, '.tmp-drivers');
  try {
    assert.equal(driverInstallDir(), path.resolve(SKILL_DIR, '.tmp-drivers'));
    assert.equal(driverRoots()[0], path.resolve(SKILL_DIR, '.tmp-drivers'));
  } finally {
    if (previous === undefined) delete process.env.DB_DRIVER_DIR;
    else process.env.DB_DRIVER_DIR = previous;
  }
});

test('DriverMissingError prints a copy-paste install command', () => {
  const error = new DriverMissingError(DRIVERS.mongodb);
  assert.equal(error.exitCode, 5);
  assert.match(error.hint, /drivers install mongodb/);
});

test('DM8 dmdb hints at the installation media tarball', () => {
  const error = new DriverMissingError(DRIVERS.dameng);
  assert.match(error.hint, /DB_DM_DRIVER_TGZ/);
  assert.match(error.hint, /DM_HOME|drivers\/nodejs/);
});

test('dbcli drivers prints driver status (JSON)', async () => {
  const result = await runCli(['drivers', '--format', 'json']);
  assert.equal(result.code, 0, result.stderr);
  const payload = parseJson(result.stdout);
  const rows = payload.rows;
  assert.equal(rows.length, Object.keys(DRIVERS).length);
  const sqlite = rows.find((row) => row['driver'] === 'sqlite');
  assert.equal(sqlite['status'], 'ok');
});

// ---------------------------------------------------------------------------------------------
// Read-only enforcement: SQL Server permission probe / notice / DBCLI_REQUIRE_READONLY_ACCOUNT
// ---------------------------------------------------------------------------------------------

const SQLSERVER_CONN = { type: 'sqlserver', host: 'sql', port: 1433, user: 'app', password: 'p', database: 'erp' };
const WRITABLE_PROBE = { can_insert: 1, can_update: 1, can_delete: 1, can_alter: 1, is_owner: 0, is_sysadmin: 0 };
const READONLY_PROBE = { can_insert: 0, can_update: 0, can_delete: 0, can_alter: 0, is_owner: 0, is_sysadmin: 0 };
const PROBE_SQL = /HAS_PERMS_BY_NAME/;

/**
 * Minimal mssql double (ConnectionPool / Request / Transaction).
 * `probe` is the row the permission probe returns; `probe: null` returns no row at all, `probeError` throws.
 */
function fakeMssql({ probe = WRITABLE_PROBE, probeError = null } = {}) {
  const executed = [];
  class Request {
    constructor(target) {
      this.target = target;
      this.inputs = {};
    }
    input(name, value) {
      this.inputs[name] = value;
      return this;
    }
    async query(sql) {
      executed.push(String(sql));
      if (PROBE_SQL.test(sql)) {
        if (probeError) throw probeError;
        return { recordset: probe === null ? [] : [probe], rowsAffected: [1] };
      }
      if (sql.includes('@@VERSION')) {
        return {
          recordset: [{ version: 'Microsoft SQL Server 2022', db: 'erp', usr: 'app', server_name: 'srv', edition: 'Developer Edition' }],
          rowsAffected: [1],
        };
      }
      return { recordset: [{ ok: 1 }], rowsAffected: [1] };
    }
  }
  class Transaction {
    constructor(pool) {
      this.pool = pool;
    }
    async begin() {
      executed.push('BEGIN TRANSACTION');
    }
    async rollback() {
      executed.push('ROLLBACK');
    }
  }
  class ConnectionPool {
    constructor(config) {
      this.config = config;
      this.connected = false;
    }
    on() {
      return this;
    }
    async connect() {
      this.connected = true;
      return this;
    }
    request() {
      return new Request(this);
    }
    async close() {
      this.connected = false;
    }
  }
  return { ConnectionPool, Transaction, Request, executed };
}

async function sqlServerDriver(fake, options = {}) {
  return createSqlServer(SQLSERVER_CONN, { loadPackage: async () => fake, timeoutMs: 500, ...options });
}

test('SQL Server: permission probe reports a writable login and read mode says so', async () => {
  const fake = fakeMssql();
  const driver = await sqlServerDriver(fake);
  const ping = await driver.ping();
  assert.equal(ping.extra.readOnlyAccount, false);
  assert.equal(ping.extra.writePermissions, true);
  const outcome = await driver.query('select 1', { mode: 'read' });
  assert.match(outcome.notice, /this login can write/);
  assert.match(outcome.notice, /db_datareader/);
  // the probe is one-time and cached: ping + query must not re-run it
  assert.equal(fake.executed.filter((sql) => PROBE_SQL.test(sql)).length, 1);
  // read mode must not open a transaction
  assert.ok(!fake.executed.includes('BEGIN TRANSACTION'));
  await driver.close();
});

test('SQL Server: any one truthy probe column means the login can write', async () => {
  for (const key of Object.keys(READONLY_PROBE)) {
    const fake = fakeMssql({ probe: { ...READONLY_PROBE, [key]: 1 } });
    const driver = await sqlServerDriver(fake);
    const ping = await driver.ping();
    assert.equal(ping.extra.writePermissions, true, key);
    assert.equal(ping.extra.readOnlyAccount, false, key);
    await driver.close();
  }
});

test('SQL Server: a read-only login gets no warning', async () => {
  const fake = fakeMssql({ probe: READONLY_PROBE });
  const driver = await sqlServerDriver(fake);
  const ping = await driver.ping();
  assert.equal(ping.extra.readOnlyAccount, true);
  assert.equal(ping.extra.writePermissions, false);
  const outcome = await driver.query('select 1', { mode: 'read' });
  assert.equal(outcome.notice, undefined);
  await driver.close();
});

test('SQL Server: a failing or empty probe is reported as unknown, not as read-only', async () => {
  for (const fake of [fakeMssql({ probeError: new Error('permission denied') }), fakeMssql({ probe: null })]) {
    const driver = await sqlServerDriver(fake);
    const ping = await driver.ping();
    assert.equal(ping.extra.readOnlyAccount, false);
    assert.equal(ping.extra.writePermissions, 'unknown');
    const outcome = await driver.query('select 1', { mode: 'read' });
    assert.match(outcome.notice, /this login can write/);
    await driver.close();
  }
});

test('SQL Server: DBCLI_REQUIRE_READONLY_ACCOUNT fails closed in read mode only', async () => {
  const previous = process.env.DBCLI_REQUIRE_READONLY_ACCOUNT;
  const writeStatement = 'update orders set status = 1 where id = 1';
  try {
    for (const value of ['1', 'true', 'TRUE', 'Yes', 'on']) {
      process.env.DBCLI_REQUIRE_READONLY_ACCOUNT = value;
      for (const fake of [fakeMssql({ probe: { ...READONLY_PROBE, is_sysadmin: 1 } }), fakeMssql({ probeError: new Error('probe failed') })]) {
        const driver = await sqlServerDriver(fake);
        await assert.rejects(
          () => driver.query('select 1', { mode: 'read' }),
          (error) => {
            assert.equal(error.name, 'WriteBlockedError', value);
            assert.equal(error.exitCode, 4, value);
            assert.match(error.message, /DBCLI_REQUIRE_READONLY_ACCOUNT/, value);
            assert.match(error.message, /read-only/, value);
            return true;
          },
          `env=${value}`,
        );
        // fail closed means nothing ran
        assert.ok(!fake.executed.some((sql) => sql.includes('select 1')), `statement executed with env=${value}`);
        // write and dry-run are never affected
        await assert.doesNotReject(() => driver.query(writeStatement, { mode: 'write' }), `write env=${value}`);
        await assert.doesNotReject(() => driver.query(writeStatement, { mode: 'dry-run' }), `dry-run env=${value}`);
        await driver.close();
      }
    }
    // values that do not opt in
    for (const value of ['0', 'false', 'no', '', 'off']) {
      process.env.DBCLI_REQUIRE_READONLY_ACCOUNT = value;
      const driver = await sqlServerDriver(fakeMssql());
      const outcome = await driver.query('select 1', { mode: 'read' });
      assert.match(outcome.notice, /this login can write/, value);
      await driver.close();
    }
    // an opt-in value with a provably read-only login runs normally
    process.env.DBCLI_REQUIRE_READONLY_ACCOUNT = '1';
    const readOnlyDriver = await sqlServerDriver(fakeMssql({ probe: READONLY_PROBE }));
    const outcome = await readOnlyDriver.query('select 1', { mode: 'read' });
    assert.equal(outcome.notice, undefined);
    await readOnlyDriver.close();
  } finally {
    if (previous === undefined) delete process.env.DBCLI_REQUIRE_READONLY_ACCOUNT;
    else process.env.DBCLI_REQUIRE_READONLY_ACCOUNT = previous;
  }
});

// ---------------------------------------------------------------------------------------------
// Read-only enforcement: DM8 SET TRANSACTION READ ONLY
// ---------------------------------------------------------------------------------------------

const DAMENG_CONN = { type: 'dameng', host: 'dm', port: 5236, user: 'APP', password: 'p' };

/** Minimal dmdb double (oracledb-shaped): `readOnlySupported: false` makes SET TRANSACTION READ ONLY fail. */
function fakeDmdb({ readOnlySupported = true } = {}) {
  const executed = [];
  const connection = {
    async execute(sql) {
      const text = String(sql);
      executed.push(text);
      if (/^SET TRANSACTION READ ONLY$/i.test(text.trim())) {
        if (!readOnlySupported) throw new Error('[-70025]: Invalid command');
        return { rows: [], metaData: [], rowsAffected: 0 };
      }
      return { rows: [[1]], metaData: [{ name: 'OK' }], rowsAffected: 0 };
    },
    async commit() {
      executed.push('COMMIT');
    },
    async rollback() {
      executed.push('ROLLBACK');
    },
    async close() {},
  };
  return { getConnection: async () => connection, OUT_FORMAT_ARRAY: 4001, executed };
}

async function damengDriver(fake, options = {}) {
  return createDameng(DAMENG_CONN, { loadPackage: async () => fake, timeoutMs: 500, ...options });
}

test('DM8: read mode opens a read-only transaction and leaves it open', async () => {
  const fake = fakeDmdb();
  const driver = await damengDriver(fake);
  const ping = await driver.ping();
  assert.equal(ping.extra.readOnlyTransaction, true);
  assert.ok(fake.executed.includes('SET TRANSACTION READ ONLY'));
  const outcome = await driver.query('select 1 from dual', { mode: 'read' });
  assert.equal(outcome.notice, undefined);
  // read mode must neither commit nor roll back
  assert.ok(!fake.executed.includes('COMMIT'));
  assert.ok(!fake.executed.includes('ROLLBACK'));
  await driver.close();
});

test('DM8: when the read-only transaction is unavailable, read mode warns', async () => {
  const fake = fakeDmdb({ readOnlySupported: false });
  const driver = await damengDriver(fake);
  const ping = await driver.ping();
  assert.equal(ping.extra.readOnlyTransaction, false);
  const outcome = await driver.query('select 1 from dual', { mode: 'read' });
  assert.match(outcome.notice, /DM8 read-only transaction unavailable/);
  assert.match(outcome.notice, /read-only account/);
  // other modes keep their own notice
  const dry = await driver.query('update orders set status = 1 where id = 1', { mode: 'dry-run' });
  assert.equal(dry.notice, 'dry-run: executed and rolled back; no data changed');
  await driver.close();
});

test('DM8: --allow-write does not open a read-only transaction', async () => {
  const fake = fakeDmdb();
  const driver = await damengDriver(fake, { allowWrite: true });
  const ping = await driver.ping();
  assert.equal(ping.extra.readOnlyTransaction, false);
  assert.ok(!fake.executed.includes('SET TRANSACTION READ ONLY'));
  await driver.close();
});
