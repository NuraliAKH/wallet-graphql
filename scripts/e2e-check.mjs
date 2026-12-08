import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const HEALTH_URL = `${BASE_URL}/health`;
const GRAPHQL_URL = `${BASE_URL}/graphql`;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXPECTED_PATH = path.join(__dirname, 'expected.json');

let passed = 0;
let failed = 0;

function record(ok, name, detail = '') {
  const suffix = detail ? ` - ${detail}` : '';
  if (ok) {
    passed += 1;
    console.log(`PASS: ${name}${suffix}`);
  } else {
    failed += 1;
    console.log(`FAIL: ${name}${suffix}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function graphql(query, variables = {}) {
  const response = await fetch(GRAPHQL_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15_000),
  });

  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${response.status} non-JSON response: ${text.slice(0, 200)}`);
  }

  return { status: response.status, body };
}

function collectDiffs(expected, actual, currentPath = '$') {
  if (Object.is(expected, actual)) {
    return [];
  }

  if (
    expected === null ||
    actual === null ||
    typeof expected !== 'object' ||
    typeof actual !== 'object'
  ) {
    return [
      `${currentPath}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    ];
  }

  if (Array.isArray(expected) !== Array.isArray(actual)) {
    return [
      `${currentPath}: type mismatch (expected ${Array.isArray(expected) ? 'array' : 'object'}, got ${Array.isArray(actual) ? 'array' : 'object'})`,
    ];
  }

  const diffs = [];
  if (Array.isArray(expected)) {
    const maxLen = Math.max(expected.length, actual.length);
    if (expected.length !== actual.length) {
      diffs.push(
        `${currentPath}.length: expected ${expected.length}, got ${actual.length}`,
      );
    }
    for (let i = 0; i < maxLen; i += 1) {
      if (i >= expected.length) {
        diffs.push(`${currentPath}[${i}]: unexpected item ${JSON.stringify(actual[i])}`);
      } else if (i >= actual.length) {
        diffs.push(`${currentPath}[${i}]: missing item ${JSON.stringify(expected[i])}`);
      } else {
        diffs.push(...collectDiffs(expected[i], actual[i], `${currentPath}[${i}]`));
      }
    }
    return diffs;
  }

  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const key of keys) {
    if (!(key in expected)) {
      diffs.push(`${currentPath}.${key}: unexpected property ${JSON.stringify(actual[key])}`);
    } else if (!(key in actual)) {
      diffs.push(`${currentPath}.${key}: missing property (expected ${JSON.stringify(expected[key])})`);
    } else {
      diffs.push(...collectDiffs(expected[key], actual[key], `${currentPath}.${key}`));
    }
  }
  return diffs;
}

function formatTable(headers, rows) {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => String(r[i]).length)),
  );
  const sep = widths.map((w) => '-'.repeat(w)).join('-+-');
  const formatRow = (row) =>
    row.map((cell, i) => String(cell).padEnd(widths[i])).join(' | ');
  return [formatRow(headers), sep, ...rows.map(formatRow)].join('\n');
}

function printUserTables(name, user) {
  console.log(`\n=== ${name} (id=${user.id}) ===`);
  console.log('Accounts:');
  console.log(
    formatTable(
      ['id', 'currency', 'balance', 'available'],
      user.accounts.map((a) => [a.id, a.currency, a.balance, a.available]),
    ),
  );
  console.log('MonthlyStats:');
  console.log(
    formatTable(
      ['month', 'currency', 'income', 'expense', 'count'],
      user.monthlyStats.map((s) => [
        s.month,
        s.currency,
        s.income,
        s.expense,
        s.count,
      ]),
    ),
  );
}

const USER_SNAPSHOT_QUERY = `
  query UserSnapshot($name: String!) {
    user(name: $name) {
      id
      name
      accounts {
        id
        currency
        balance
        available
      }
      monthlyStats {
        month
        currency
        income
        expense
        count
      }
    }
  }
`;

const WITHDRAW_MUTATION = `
  mutation Withdraw($accountId: Int!, $amount: String!, $idempotencyKey: String!) {
    withdraw(accountId: $accountId, amount: $amount, idempotencyKey: $idempotencyKey) {
      id
      amount
      status
    }
  }
`;

async function waitForHealth(timeoutMs = 60_000) {
  const start = Date.now();
  const deadline = start + timeoutMs;
  let lastError = 'no attempt';

  while (Date.now() < deadline) {
    try {
      const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(5_000) });
      if (res.ok) {
        const body = await res.json();
        if (body?.status === 'ok') {
          record(true, 'health check', `/health ready in ${Date.now() - start}ms`);
          return true;
        }
        lastError = `unexpected body ${JSON.stringify(body)}`;
      } else {
        lastError = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await sleep(1_000);
  }

  record(false, 'health check', `timed out after ${timeoutMs}ms (${lastError})`);
  return false;
}

async function runSnapshotChecks() {
  const expected = JSON.parse(await readFile(EXPECTED_PATH, 'utf8'));

  for (const name of ['Alice', 'Bob', 'Charlie']) {
    try {
      const { status, body } = await graphql(USER_SNAPSHOT_QUERY, { name });
      if (status !== 200 || body.errors?.length || !body.data?.user) {
        record(
          false,
          `snapshot ${name}`,
          `HTTP ${status}, errors=${JSON.stringify(body.errors ?? null)}, user=${JSON.stringify(body.data?.user ?? null)}`,
        );
        continue;
      }

      const user = body.data.user;
      printUserTables(name, user);

      const actualSnapshot = {
        accounts: user.accounts,
        monthlyStats: user.monthlyStats,
      };
      const diffs = collectDiffs(expected[name], actualSnapshot);
      if (diffs.length > 0) {
        console.log(`Diff for ${name}:`);
        for (const d of diffs) {
          console.log(`  - ${d}`);
        }
        record(false, `snapshot ${name}`, `${diffs.length} mismatch(es) vs expected.json`);
      } else {
        record(
          true,
          `snapshot ${name}`,
          `${user.accounts.length} accounts, ${user.monthlyStats.length} monthlyStats match expected.json`,
        );
      }
    } catch (err) {
      record(
        false,
        `snapshot ${name}`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  try {
    const lowerRes = await graphql(USER_SNAPSHOT_QUERY, { name: 'alice' });
    const lowerUser = lowerRes.body.data?.user ?? null;
    const lowerOk =
      lowerRes.status === 200 &&
      !lowerRes.body.errors?.length &&
      lowerUser !== null &&
      lowerUser.id === 4 &&
      lowerUser.name === 'alice';
    record(
      lowerOk,
      'user("alice") case-sensitive lookup',
      lowerOk
        ? `returned id=${lowerUser.id}, name=${lowerUser.name}`
        : `got ${JSON.stringify(lowerRes.body)}`,
    );
  } catch (err) {
    record(
      false,
      'user("alice") case-sensitive lookup',
      err instanceof Error ? err.message : String(err),
    );
  }

  try {
    const upperRes = await graphql(USER_SNAPSHOT_QUERY, { name: 'ALICE' });
    const upperOk =
      upperRes.status === 200 &&
      !upperRes.body.errors?.length &&
      upperRes.body.data?.user === null;
    record(
      upperOk,
      'user("ALICE") returns null',
      upperOk ? 'returned null' : `got ${JSON.stringify(upperRes.body)}`,
    );
  } catch (err) {
    record(
      false,
      'user("ALICE") returns null',
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function runReplicaCheck() {
  const headerNames = [
    'x-instance-id',
    'x-replica-id',
    'x-server-id',
    'x-backend-server',
    'x-upstream-addr',
    'x-served-by',
    'x-hostname',
  ];
  const responders = new Set();

  for (let i = 0; i < 20; i += 1) {
    try {
      const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(5_000) });
      for (const h of headerNames) {
        const val = res.headers.get(h);
        if (val) {
          responders.add(`${h}:${val}`);
        }
      }
      const text = await res.text();
      try {
        const body = JSON.parse(text);
        const id =
          body?.instanceId ??
          body?.replicaId ??
          body?.hostname ??
          body?.pid ??
          null;
        if (id !== null && id !== undefined) {
          responders.add(`body:${String(id)}`);
        }
      } catch {
        // Ignore non-JSON bodies
      }
    } catch {
      // Ignore transient errors here; health was already verified
    }
  }

  if (responders.size > 0) {
    record(
      responders.size >= 2,
      'replica distribution',
      `${responders.size} distinct responder(s): ${[...responders].join(', ')}`,
    );
  }
}

async function getCharlieAccount301() {
  const { status, body } = await graphql(USER_SNAPSHOT_QUERY, { name: 'Charlie' });
  if (status !== 200 || body.errors?.length || !body.data?.user) {
    throw new Error(
      `Failed to query Charlie: HTTP ${status} ${JSON.stringify(body)}`,
    );
  }
  const acc = body.data.user.accounts.find((a) => a.id === 301);
  if (!acc) {
    throw new Error('Account 301 not found on Charlie');
  }
  return acc;
}

async function runConcurrencyCheck() {
  const runTag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const requests = Array.from({ length: 30 }, (_, i) =>
    graphql(WITHDRAW_MUTATION, {
      accountId: 301,
      amount: '50.00',
      idempotencyKey: `conc-e2e-${runTag}-${i}`,
    }),
  );

  const results = await Promise.allSettled(requests);
  let successes = 0;
  let insufficientFunds = 0;
  const unexpected = [];

  for (const r of results) {
    if (r.status === 'rejected') {
      unexpected.push(String(r.reason));
      continue;
    }
    const { status, body } = r.value;
    if (
      status === 200 &&
      !body.errors?.length &&
      typeof body.data?.withdraw?.id === 'number'
    ) {
      successes += 1;
    } else if (
      body.errors?.length &&
      body.errors[0]?.extensions?.code === 'INSUFFICIENT_FUNDS'
    ) {
      insufficientFunds += 1;
    } else {
      unexpected.push(`HTTP ${status} ${JSON.stringify(body)}`);
    }
  }

  const countsOk =
    successes === 20 && insufficientFunds === 10 && unexpected.length === 0;
  record(
    countsOk,
    'concurrency 30x50.00 on account 301',
    `success=${successes} (exp 20), INSUFFICIENT_FUNDS=${insufficientFunds} (exp 10), unexpected=${unexpected.length}${unexpected.length ? ` [${unexpected[0]}]` : ''}`,
  );

  try {
    const acc = await getCharlieAccount301();
    const balOk = acc.balance === '47.23' && acc.available === '47.23';
    record(
      balOk,
      'post-concurrency account 301 balance',
      `balance=${acc.balance}, available=${acc.available} (expected 47.23 / 47.23)`,
    );
  } catch (err) {
    record(
      false,
      'post-concurrency account 301 balance',
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function runIdempotencyCheck() {
  const key = 'idem-e2e-1';
  const requests = Array.from({ length: 5 }, () =>
    graphql(WITHDRAW_MUTATION, {
      accountId: 301,
      amount: '10.00',
      idempotencyKey: key,
    }),
  );

  const results = await Promise.allSettled(requests);
  const txIds = new Set();
  const failures = [];

  for (const r of results) {
    if (r.status === 'rejected') {
      failures.push(String(r.reason));
      continue;
    }
    const { status, body } = r.value;
    if (
      status === 200 &&
      !body.errors?.length &&
      typeof body.data?.withdraw?.id === 'number'
    ) {
      txIds.add(body.data.withdraw.id);
    } else {
      failures.push(`HTTP ${status} ${JSON.stringify(body)}`);
    }
  }

  const sameIdOk = failures.length === 0 && txIds.size === 1;
  record(
    sameIdOk,
    'idempotency 5x concurrent withdraw',
    sameIdOk
      ? `all 5 returned tx id=${[...txIds][0]}`
      : `txIds=${JSON.stringify([...txIds])}, failures=${JSON.stringify(failures)}`,
  );

  try {
    const acc = await getCharlieAccount301();
    const balOk = acc.balance === '37.23' && acc.available === '37.23';
    record(
      balOk,
      'post-idempotency account 301 balance',
      `balance=${acc.balance}, available=${acc.available} (expected 37.23 / 37.23)`,
    );
  } catch (err) {
    record(
      false,
      'post-idempotency account 301 balance',
      err instanceof Error ? err.message : String(err),
    );
  }

  try {
    const { status, body } = await graphql(WITHDRAW_MUTATION, {
      accountId: 301,
      amount: '11.00',
      idempotencyKey: key,
    });
    const code = body.errors?.[0]?.extensions?.code;
    const conflictOk = code === 'CONFLICT';
    record(
      conflictOk,
      'idempotency conflict on different amount',
      `code=${String(code)} (expected CONFLICT, HTTP ${status})`,
    );
  } catch (err) {
    record(
      false,
      'idempotency conflict on different amount',
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function runValidationChecks() {
  const invalidAmounts = ['0', '-5', '1.234', 'abc'];
  const runTag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  for (let i = 0; i < invalidAmounts.length; i += 1) {
    const amount = invalidAmounts[i];
    try {
      const { status, body } = await graphql(WITHDRAW_MUTATION, {
        accountId: 301,
        amount,
        idempotencyKey: `val-e2e-${runTag}-${i}`,
      });
      const code = body.errors?.[0]?.extensions?.code;
      const ok = code === 'BAD_USER_INPUT';
      record(
        ok,
        `validation amount=${JSON.stringify(amount)}`,
        `code=${String(code)} (expected BAD_USER_INPUT, HTTP ${status})`,
      );
    } catch (err) {
      record(
        false,
        `validation amount=${JSON.stringify(amount)}`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

async function main() {
  const healthy = await waitForHealth(60_000);
  if (!healthy) {
    console.log(`E2E: ${passed} passed, ${failed} failed`);
    process.exit(1);
  }

  await runSnapshotChecks();
  await runReplicaCheck();
  await runConcurrencyCheck();
  await runIdempotencyCheck();
  await runValidationChecks();

  console.log(`\nE2E: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Unhandled E2E error:', err);
  console.log(`E2E: ${passed} passed, ${failed + 1} failed`);
  process.exit(1);
});
