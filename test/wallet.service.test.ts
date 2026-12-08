import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GraphQLError } from 'graphql';
import { Prisma } from '../src/generated/prisma/client.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import {
  computeAccountBalances,
  formatCents,
  parseMoneyToCents,
} from '../src/wallet/ledger.js';
import { WalletService } from '../src/wallet/wallet.service.js';

interface MockAccount {
  id: number;
  userId: number;
  currency: string;
}

interface MockTransaction {
  id: number;
  accountFromId: number | null;
  accountToId: number | null;
  amount: string;
  status: 'HELD' | 'COMPLETED' | 'FAILED';
  parentId: number | null;
  createdAt: Date;
  idempotencyKey: string | null;
}

function createFakePrisma(seed: {
  accounts: MockAccount[];
  transactions?: MockTransaction[];
  users?: Array<{ id: number; name: string }>;
}) {
  const users = [...(seed.users ?? [])];
  const accounts = [...seed.accounts];
  const transactions = [...(seed.transactions ?? [])];
  let nextTxId =
    transactions.reduce((max, tx) => Math.max(max, tx.id), 0) + 1;
  const executedRawSql: Array<{ sql: string; values: unknown[] }> = [];
  let injectBeforeInsert: (() => void) | null = null;
  let forceUniqueViolationOnNextCreate = false;

  const findUniqueTx = (where: { idempotencyKey?: string }) => {
    if (where.idempotencyKey === undefined) return null;
    return (
      transactions.find((tx) => tx.idempotencyKey === where.idempotencyKey) ??
      null
    );
  };

  const handleQueryRaw = (
    strings: TemplateStringsArray,
    values: unknown[],
  ): unknown[] => {
    const sql = strings.join('?');
    executedRawSql.push({ sql, values });

    if (sql.includes('SELECT id FROM accounts WHERE id = ANY')) {
      const ids = values[0] as number[];
      return accounts
        .filter((a) => ids.includes(a.id))
        .sort((a, b) => a.id - b.id)
        .map((a) => ({ id: a.id }));
    }

    if (sql.includes('AS "available"') && !sql.includes('GROUP BY a.id')) {
      const accountId = values[0] as number;
      const balances = computeAccountBalances(accountId, transactions);
      return [{ available: balances.available }];
    }

    throw new Error(`Unexpected raw SQL in test mock: ${sql}`);
  };

  const prismaMock = {
    user: {
      findFirst: ({ where }: { where: { name: string } }) =>
        Promise.resolve(users.find((u) => u.name === where.name) ?? null),
    },
    account: {
      findMany: ({
        where,
      }: {
        where: { id?: { in: number[] } };
      }) => {
        const ids = where.id?.in ?? [];
        return Promise.resolve(accounts.filter((a) => ids.includes(a.id)));
      },
    },
    transaction: {
      findUnique: ({ where }: { where: { idempotencyKey?: string } }) =>
        Promise.resolve(findUniqueTx(where)),
    },
    $transaction: async <T>(
      fn: (tx: unknown) => Promise<T>,
    ): Promise<T> => {
      const txClient = {
        $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) =>
          Promise.resolve(handleQueryRaw(strings, values)),
        account: {
          findMany: ({
            where,
          }: {
            where: { id?: { in: number[] } };
          }) => {
            const ids = where.id?.in ?? [];
            return Promise.resolve(accounts.filter((a) => ids.includes(a.id)));
          },
        },
        transaction: {
          findUnique: ({ where }: { where: { idempotencyKey?: string } }) =>
            Promise.resolve(findUniqueTx(where)),
          create: ({
            data,
          }: {
            data: Omit<MockTransaction, 'id' | 'parentId'>;
          }) => {
            if (injectBeforeInsert) {
              const hook = injectBeforeInsert;
              injectBeforeInsert = null;
              hook();
            }
            if (forceUniqueViolationOnNextCreate) {
              forceUniqueViolationOnNextCreate = false;
              throw new Prisma.PrismaClientKnownRequestError(
                'Unique constraint failed on the fields: (`idempotency_key`)',
                {
                  code: 'P2002',
                  clientVersion: '7.10.1',
                },
              );
            }
            if (
              data.idempotencyKey &&
              transactions.some(
                (t) => t.idempotencyKey === data.idempotencyKey,
              )
            ) {
              throw new Prisma.PrismaClientKnownRequestError(
                'Unique constraint failed on the fields: (`idempotency_key`)',
                {
                  code: 'P2002',
                  clientVersion: '7.10.1',
                },
              );
            }
            const created: MockTransaction = {
              id: nextTxId++,
              accountFromId: data.accountFromId,
              accountToId: data.accountToId,
              amount: formatCents(parseMoneyToCents(data.amount)),
              status: data.status,
              parentId: null,
              createdAt: data.createdAt,
              idempotencyKey: data.idempotencyKey,
            };
            transactions.push(created);
            return Promise.resolve(created);
          },
        },
      };
      return fn(txClient);
    },
  };

  return {
    prisma: prismaMock as unknown as PrismaService,
    executedRawSql,
    transactions,
    setInjectBeforeInsert(fn: () => void) {
      injectBeforeInsert = fn;
    },
    setForceUniqueViolationOnNextCreate(flag: boolean) {
      forceUniqueViolationOnNextCreate = flag;
    },
  };
}

describe('WalletService', () => {
  it('looks up users with exact case-sensitive name', async () => {
    const fake = createFakePrisma({
      users: [{ id: 1, name: 'Alice' }],
      accounts: [],
    });
    const service = new WalletService(fake.prisma);

    const exact = await service.findUserByName('Alice');
    assert.deepEqual(exact, { id: 1, name: 'Alice' });
    assert.equal(await service.findUserByName('alice'), null);
    assert.equal(await service.findUserByName('Alice Jr'), null);
  });

  it('rejects invalid amount inputs with BAD_USER_INPUT without hitting DB', async () => {
    const fake = createFakePrisma({
      accounts: [{ id: 1, userId: 1, currency: 'USD' }],
    });
    const service = new WalletService(fake.prisma);

    for (const badAmount of ['0', '0.00', '-10.00', '.50', '10.123', 'abc']) {
      await assert.rejects(
        () => service.deposit(1, badAmount, `k-${badAmount}`),
        (err: unknown) =>
          err instanceof GraphQLError &&
          err.extensions.code === 'BAD_USER_INPUT',
      );
    }
    assert.equal(fake.executedRawSql.length, 0);
  });

  it('deposits, locks account row, and handles idempotent replay and conflict', async () => {
    const fake = createFakePrisma({
      accounts: [{ id: 1, userId: 1, currency: 'USD' }],
    });
    const service = new WalletService(fake.prisma);

    const tx = await service.deposit(1, '250.5', 'dep-1');
    assert.equal(tx.amount, '250.50');
    assert.equal(tx.status, 'COMPLETED');
    assert.equal(tx.counterpartyAccountId, null);
    assert.ok(tx.createdAt instanceof Date);

    assert.equal(fake.executedRawSql.length, 1);
    assert.match(
      fake.executedRawSql[0].sql,
      /SELECT id FROM accounts WHERE id = ANY\(\?::int\[\]\) ORDER BY id FOR UPDATE/,
    );
    assert.deepEqual(fake.executedRawSql[0].values[0], [1]);

    // Replay with equivalent formatting "250.50" returns same tx without locking
    const replay = await service.deposit(1, '250.50', 'dep-1');
    assert.equal(replay.id, tx.id);
    assert.equal(replay.amount, '250.50');
    assert.equal(fake.executedRawSql.length, 1);

    // Different amount or operation with same key throws CONFLICT
    await assert.rejects(
      () => service.deposit(1, '251.00', 'dep-1'),
      (err: unknown) =>
        err instanceof GraphQLError && err.extensions.code === 'CONFLICT',
    );
    await assert.rejects(
      () => service.withdraw(1, '250.50', 'dep-1'),
      (err: unknown) =>
        err instanceof GraphQLError && err.extensions.code === 'CONFLICT',
    );
  });

  it('checks available balance (respecting uncaptured holds) on withdraw and transfer', async () => {
    const fake = createFakePrisma({
      accounts: [
        { id: 2, userId: 1, currency: 'USD' },
        { id: 5, userId: 2, currency: 'USD' },
        { id: 7, userId: 2, currency: 'EUR' },
      ],
      transactions: [
        {
          id: 1,
          accountFromId: null,
          accountToId: 5,
          amount: '100.00',
          status: 'COMPLETED',
          parentId: null,
          createdAt: new Date('2026-01-01T00:00:00Z'),
          idempotencyKey: null,
        },
        {
          id: 2,
          accountFromId: 5,
          accountToId: 2,
          amount: '40.00',
          status: 'HELD',
          parentId: null,
          createdAt: new Date('2026-01-02T00:00:00Z'),
          idempotencyKey: null,
        },
      ],
    });
    const service = new WalletService(fake.prisma);

    // Available on account 5 is 100.00 - 40.00 = 60.00
    await assert.rejects(
      () => service.withdraw(5, '60.01', 'w-over'),
      (err: unknown) => err instanceof GraphQLError,
    );

    // Transfer from 5 to 2: must lock [2, 5] in ascending order!
    const xfer = await service.transfer(5, 2, '60.00', 'tr-1');
    assert.equal(xfer.amount, '60.00');
    assert.equal(xfer.status, 'COMPLETED');

    const lockCall = fake.executedRawSql.find((q) =>
      q.sql.includes('ORDER BY id FOR UPDATE'),
    );
    assert.ok(lockCall);
    // The last lock call was for transfer(5, 2) -> sorted [2, 5]
    const lastLockCall = fake.executedRawSql
      .filter((q) => q.sql.includes('ORDER BY id FOR UPDATE'))
      .at(-1);
    assert.deepEqual(lastLockCall?.values[0], [2, 5]);

    // Same account transfer rejected
    await assert.rejects(
      () => service.transfer(2, 2, '10.00', 'tr-same'),
      (err: unknown) =>
        err instanceof GraphQLError && err.extensions.code === 'BAD_USER_INPUT',
    );

    // Currency mismatch rejected
    await assert.rejects(
      () => service.transfer(2, 7, '10.00', 'tr-fx'),
      (err: unknown) =>
        err instanceof GraphQLError && err.extensions.code === 'BAD_USER_INPUT',
    );

    // Unknown account rejected
    await assert.rejects(
      () => service.transfer(2, 999, '10.00', 'tr-unknown'),
      (err: unknown) =>
        err instanceof GraphQLError && err.extensions.code === 'NOT_FOUND',
    );
  });

  it('handles P2002 unique-violation race by re-reading and verifying params', async () => {
    const fake = createFakePrisma({
      accounts: [{ id: 1, userId: 1, currency: 'USD' }],
    });
    const service = new WalletService(fake.prisma);

    // Simulate another replica inserting matching tx right before create(), triggering P2002
    fake.setInjectBeforeInsert(() => {
      fake.transactions.push({
        id: 77,
        accountFromId: null,
        accountToId: 1,
        amount: '50.00',
        status: 'COMPLETED',
        parentId: null,
        createdAt: new Date('2026-02-01T00:00:00Z'),
        idempotencyKey: 'race-match',
      });
    });
    fake.setForceUniqueViolationOnNextCreate(true);

    const res = await service.deposit(1, '50.00', 'race-match');
    assert.equal(res.id, 77);
    assert.equal(res.amount, '50.00');

    // Simulate another replica inserting DIFFERENT params for same key right before create()
    fake.setInjectBeforeInsert(() => {
      fake.transactions.push({
        id: 78,
        accountFromId: null,
        accountToId: 1,
        amount: '99.00',
        status: 'COMPLETED',
        parentId: null,
        createdAt: new Date('2026-02-01T00:00:00Z'),
        idempotencyKey: 'race-conflict',
      });
    });
    fake.setForceUniqueViolationOnNextCreate(true);

    await assert.rejects(
      () => service.deposit(1, '50.00', 'race-conflict'),
      (err: unknown) =>
        err instanceof GraphQLError && err.extensions.code === 'CONFLICT',
    );
  });

  it('returns committed tx on post-lock idempotency check even when remaining balance is zero', async () => {
    const fake = createFakePrisma({
      accounts: [{ id: 1, userId: 1, currency: 'USD' }],
      transactions: [
        {
          id: 1,
          accountFromId: null,
          accountToId: 1,
          amount: '100.00',
          status: 'COMPLETED',
          parentId: null,
          createdAt: new Date('2026-01-01T00:00:00Z'),
          idempotencyKey: null,
        },
      ],
    });
    const service = new WalletService(fake.prisma);

    // Simulate Replica 1 committing withdrawal of entire 100.00 while Replica 2 waits on FOR UPDATE:
    // By the time Replica 2 acquires the lock, findUnique inside tx sees the committed withdrawal.
    const originalQueryRaw = fake.prisma.$transaction;
    let injected = false;
    (fake.prisma as unknown as { $transaction: typeof originalQueryRaw }).$transaction =
      async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
        return originalQueryRaw(async (tx) => {
          const typedTx = tx as {
            $queryRaw: (
              strings: TemplateStringsArray,
              ...values: unknown[]
            ) => Promise<unknown>;
          };
          const origRaw = typedTx.$queryRaw;
          typedTx.$queryRaw = async (
            strings: TemplateStringsArray,
            ...values: unknown[]
          ) => {
            const res = await origRaw(strings, ...values);
            if (!injected && strings.join('?').includes('FOR UPDATE')) {
              injected = true;
              fake.transactions.push({
                id: 99,
                accountFromId: 1,
                accountToId: null,
                amount: '100.00',
                status: 'COMPLETED',
                parentId: null,
                createdAt: new Date('2026-02-01T00:00:00Z'),
                idempotencyKey: 'w-drain',
              });
            }
            return res;
          };
          return fn(tx);
        });
      };

    const res = await service.withdraw(1, '100.00', 'w-drain');
    assert.equal(res.id, 99);
    assert.equal(res.amount, '100.00');
  });
});
