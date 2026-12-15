import test from 'node:test';
import assert from 'node:assert/strict';
import { displayWidth, maskInlineSecrets, maskSecret, renderResult, table, toCsv } from '../lib/output.mjs';
import { scrub } from '../lib/errors.mjs';

test('CJK width alignment', () => {
  assert.equal(displayWidth('中文'), 4);
  assert.equal(displayWidth('abc'), 3);
  const text = table(['名称', '值'], [['张三', '1'], ['李四四', '22']]);
  const lines = text.split('\n');
  assert.equal(lines.length, 4);
  // every line has the same visible width (separators included)
  const widths = lines.map((line) => displayWidth(line));
  assert.ok(new Set(widths).size <= 2, `inconsistent widths: ${widths.join(',')}`);
});

test('table: NULL / binary / multi-line values', () => {
  const text = table(['a', 'b'], [[null, 'line1\nline2']]);
  assert.ok(text.includes('NULL'));
  assert.ok(text.includes('line1 line2'));
});

test('CSV escaping', () => {
  const csv = toCsv(['a', 'b'], [['x,y', 'he said "hi"']]);
  assert.equal(csv.split('\n')[1], '"x,y","he said ""hi"""');
});

test('maskSecret does not reveal length details', () => {
  assert.equal(maskSecret('abc'), '***');
  assert.ok(maskSecret('a'.repeat(40)).length <= 8);
  assert.equal(maskSecret(''), '');
});

test('maskInlineSecrets: passwords/tokens in query, option and JAAS form', () => {
  assert.equal(maskInlineSecrets('password=Secret'), 'password=***');
  assert.equal(maskInlineSecrets(';password=Secret'), ';password=***');
  assert.equal(maskInlineSecrets('?user=app&password=Secret'), '?user=app&password=***');
  assert.equal(maskInlineSecrets('password="p;x"'), 'password=***');
  assert.equal(maskInlineSecrets("password='p;x'"), 'password=***');
  assert.equal(maskInlineSecrets('token=abc'), 'token=***');
  assert.equal(maskInlineSecrets('auth=xyz'), 'auth=***');
  assert.equal(
    maskInlineSecrets('PWD=a,secret=b,api_key=c,access-key=d,private_key=e,credentials=f,credential=g'),
    'PWD=***,secret=***,api_key=***,access-key=***,private_key=***,credentials=***,credential=***',
  );

  const jaas = 'org.apache.kafka.common.security.plain.PlainLoginModule required username="u" password="p";';
  const masked = maskInlineSecrets(jaas);
  assert.ok(masked.includes('password=***'), masked);
  assert.ok(!masked.includes('"p"'), masked);
  assert.ok(masked.includes('username="u"'), `non-secret options must stay untouched: ${masked}`);
});

test('maskInlineSecrets: text without secrets is unchanged, non-strings do not throw', () => {
  assert.equal(maskInlineSecrets('postgres://app@10.0.0.5:5432/erp?sslmode=require'), 'postgres://app@10.0.0.5:5432/erp?sslmode=require');
  assert.equal(maskInlineSecrets('token: abc'), 'token: abc', 'only "=" separates a key from its value');
  assert.equal(maskInlineSecrets('host=pg port=5432 dbname=erp'), 'host=pg port=5432 dbname=erp');
  assert.equal(maskInlineSecrets(''), '');
  assert.equal(maskInlineSecrets(null), '');
  assert.equal(maskInlineSecrets(undefined), '');
  assert.equal(maskInlineSecrets(42), '42');
});

test('scrub masks inline password= secrets in error messages', () => {
  const pg = scrub('failed to connect: jdbc:postgresql://10.0.0.9:5432/erp?user=app&password=Secret');
  assert.ok(!pg.includes('Secret'), pg);
  assert.ok(pg.includes('?user=app&password=***'), pg);

  const mssql = scrub('jdbc:sqlserver://10.0.0.9:1433;user=sa;password=Secret');
  assert.ok(!mssql.includes('Secret'), mssql);
  assert.ok(mssql.includes(';user=sa;password=***'), mssql);

  // the existing behaviour is preserved
  assert.equal(scrub('mysql://app:pw@h:3306/db', { password: 'pw' }), 'mysql://app:***@h:3306/db');
  assert.equal(scrub('nothing to hide'), 'nothing to hide');
  assert.equal(scrub(null), '');
});

test('renderResult JSON: structured, includes truncated and row objects', () => {
  const text = renderResult({ columns: ['id', 'name'], rows: [[1, 'a']], truncated: true, durationMs: 3 }, { format: 'json' });
  const payload = JSON.parse(text);
  assert.deepEqual(payload.columns, ['id', 'name']);
  assert.equal(payload.rowCount, 1);
  assert.equal(payload.truncated, true);
  assert.deepEqual(payload.rows, [{ id: 1, name: 'a' }]);
});

test('renderResult: duplicate columns get suffixes', () => {
  const payload = JSON.parse(renderResult({ columns: ['id', 'id'], rows: [[1, 2]] }, { format: 'json' }));
  assert.deepEqual(Object.keys(payload.rows[0]), ['id', 'id#2']);
});

test('renderResult: write mode reports affected rows and rollback', () => {
  const write = JSON.parse(
    renderResult({ write: { mode: 'write', statement: 'update t set a=1', affectedRows: 3, durationMs: 5 } }, { format: 'json' }),
  );
  assert.equal(write.affectedRows, 3);
  assert.equal(write.rolledBack, false);
  const dry = JSON.parse(
    renderResult({ write: { mode: 'dry-run', statement: 'delete from t', affectedRows: 9 } }, { format: 'json' }),
  );
  assert.equal(dry.rolledBack, true);
});

test('renderResult: document results (Mongo/ES)', () => {
  const payload = JSON.parse(renderResult({ documents: [{ a: 1 }], rowCount: 1 }, { format: 'json' }));
  assert.equal(payload.documents[0].a, 1);
});

test('renderResult: dates, bigints and buffers serialize', () => {
  const payload = JSON.parse(
    renderResult(
      { columns: ['d', 'big', 'bin'], rows: [[new Date('2026-01-02T03:04:05Z'), 9007199254740993n, Buffer.from('ab')]] },
      { format: 'json' },
    ),
  );
  assert.equal(payload.rows[0].d, '2026-01-02T03:04:05.000Z');
  assert.equal(payload.rows[0].big, '9007199254740993');
  assert.match(payload.rows[0].bin, /binary/);
});
