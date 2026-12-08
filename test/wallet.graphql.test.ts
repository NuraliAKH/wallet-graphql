import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { ApolloDriver, ApolloDriverConfig } from '@nestjs/apollo';
import { Global, INestApplication, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { GraphQLModule, GraphQLSchemaHost } from '@nestjs/graphql';
import { printSchema } from 'graphql';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  computeAccountBalances,
  formatCents,
  parseMoneyToCents,
} from '../src/wallet/ledger.js';
import {
  WalletGraphQLContext,
  WalletLoadersFactory,
} from '../src/wallet/wallet.loaders.js';
import { WalletModule } from '../src/wallet/wallet.module.js';

interface DbUser {
  id: number;
  name: string;
}

interface DbAccount {
  id: number;
  userId: number;
  currency: string;
}

interface DbTransaction {
  id: number;
  accountFromId: number | null;
  accountToId: number | null;
  amount: string;
  status: 'HELD' | 'COMPLETED' | 'FAILED';
  parentId: number | null;
  createdAt: Date;
  idempotencyKey: string | null;
}

function createInMemoryGraphQLPrisma() {
  const users: DbUser[] = [
    { id: 1, name: 'Alice' },
    { id: 2, name: 'Bob' },
  ];
  const accounts: DbAccount[] = [
    { id: 1, userId: 1, currency: 'USD' },
    { id: 2, userId: 1, currency: 'EUR' },
    { id: 3, userId: 1, currency: 'GBP' },
    { id: 4, userId: 1, currency: 'JPY' },
    { id: 5, userId: 1, currency: 'CAD' },
    { id: 6, userId: 2, currency: 'USD' },
  ];
  const transactions: DbTransaction[] = [
    {
      id: 1,
      accountFromId: null,
      accountToId: 1,
      amount: '2500.10',
      status: 'COMPLETED',
      parentId: null,
      createdAt: new Date('2026-01-10T12:00:00Z'),
      idempotencyKey: null,
    },
    {
      id: 2,
      accountFromId: 1,
      accountToId: 6,
      amount: '100.00',
      status: 'HELD',
      parentId: null,
      createdAt: new Date('2026-01-15T12:00:00Z'),
      idempotencyKey: null,
    },
    {
      id: 3,
      accountFromId: null,
      accountToId: 2,
      amount: '300.00',
      status: 'COMPLETED',
      parentId: null,
      createdAt: new Date('2026-01-20T12:00:00Z'),
      idempotencyKey: null,
    },
  ];
  let nextTxId = 4;
  const queryLog: string[] = [];

  const handleQueryRaw = (
    strings: TemplateStringsArray,
    values: unknown[],
  ): unknown[] => {
    const sql = strings.join('?');
    if (sql.includes('GROUP BY a.id')) {
      queryLog.push('queryRaw:accountBalances');
      const accountIds = values[0] as number[];
      return accounts
        .filter((a) => accountIds.includes(a.id))
        .map((a) => {
          const balances = computeAccountBalances(a.id, transactions);
          return {
            accountId: a.id,
            balance: balances.balance,
            available: balances.available,
          };
        });
    }

    if (sql.includes('WITH RECURSIVE relevant_tx')) {
      queryLog.push('queryRaw:monthlyStatsTx');
      const accountIds = new Set(values[0] as number[]);
      const txById = new Map(transactions.map((t) => [t.id, t]));
      const resultIds = new Set<number>();
      for (const tx of transactions) {
        if (
          tx.status === 'COMPLETED' &&
          ((tx.accountFromId !== null && accountIds.has(tx.accountFromId)) ||
            (tx.accountToId !== null && accountIds.has(tx.accountToId)))
        ) {
          let curr: DbTransaction | undefined = tx;
          while (curr && curr.status === 'COMPLETED' && !resultIds.has(curr.id)) {
            resultIds.add(curr.id);
            curr = curr.parentId !== null ? txById.get(curr.parentId) : undefined;
          }
        }
      }
      return transactions.filter((t) => resultIds.has(t.id));
    }

    if (sql.includes('SELECT id FROM accounts WHERE id = ANY')) {
      queryLog.push('queryRaw:lockAccounts');
      const ids = values[0] as number[];
      return accounts
        .filter((a) => ids.includes(a.id))
        .sort((a, b) => a.id - b.id)
        .map((a) => ({ id: a.id }));
    }

    if (sql.includes('AS "available"')) {
      queryLog.push('queryRaw:checkAvailable');
      const accountId = values[0] as number;
      return [{ available: computeAccountBalances(accountId, transactions).available }];
    }

    throw new Error(`Unexpected raw SQL: ${sql}`);
  };

  const prismaMock = {
    user: {
      findFirst: ({ where }: { where: { name: string } }) => {
        queryLog.push('user.findFirst');
        return Promise.resolve(users.find((u) => u.name === where.name) ?? null);
      },
    },
    account: {
      findMany: ({
        where,
      }: {
        where: { userId?: { in: number[] }; id?: { in: number[] } };
      }) => {
        queryLog.push('account.findMany');
        if (where.userId) {
          const set = new Set(where.userId.in);
          return Promise.resolve(
            accounts
              .filter((a) => set.has(a.userId))
              .sort((a, b) => a.id - b.id),
          );
        }
        if (where.id) {
          const set = new Set(where.id.in);
          return Promise.resolve(accounts.filter((a) => set.has(a.id)));
        }
        return Promise.resolve([]);
      },
    },
    transaction: {
      findUnique: ({ where }: { where: { idempotencyKey?: string } }) => {
        queryLog.push('transaction.findUnique');
        return Promise.resolve(
          transactions.find((t) => t.idempotencyKey === where.idempotencyKey) ??
            null,
        );
      },
      findMany: ({
        where,
      }: {
        where: {
          OR: Array<{
            accountFromId?: { in: number[] };
            accountToId?: { in: number[] };
          }>;
        };
      }) => {
        queryLog.push('transaction.findMany');
        const fromSet = new Set(where.OR[0]?.accountFromId?.in ?? []);
        const toSet = new Set(where.OR[1]?.accountToId?.in ?? []);
        return Promise.resolve(
          transactions
            .filter(
              (t) =>
                (t.accountFromId !== null && fromSet.has(t.accountFromId)) ||
                (t.accountToId !== null && toSet.has(t.accountToId)),
            )
            .sort((a, b) => {
              const dt = b.createdAt.getTime() - a.createdAt.getTime();
              return dt !== 0 ? dt : b.id - a.id;
            }),
        );
      },
    },
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) =>
      Promise.resolve(handleQueryRaw(strings, values)),
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const txClient = {
        $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) =>
          Promise.resolve(handleQueryRaw(strings, values)),
        account: {
          findMany: ({ where }: { where: { id?: { in: number[] } } }) => {
            queryLog.push('tx.account.findMany');
            const set = new Set(where.id?.in ?? []);
            return Promise.resolve(accounts.filter((a) => set.has(a.id)));
          },
        },
        transaction: {
          findUnique: ({ where }: { where: { idempotencyKey?: string } }) => {
            queryLog.push('tx.transaction.findUnique');
            return Promise.resolve(
              transactions.find((t) => t.idempotencyKey === where.idempotencyKey) ??
                null,
            );
          },
          create: ({
            data,
          }: {
            data: Omit<DbTransaction, 'id' | 'parentId'>;
          }) => {
            queryLog.push('tx.transaction.create');
            const created: DbTransaction = {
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
    queryLog,
  };
}

describe('Wallet GraphQL integration', () => {
  let app: INestApplication;
  let graphqlUrl: string;
  let queryLog: string[];

  before(async () => {
    const mock = createInMemoryGraphQLPrisma();
    queryLog = mock.queryLog;

    @Global()
    @Module({
      providers: [{ provide: PrismaService, useValue: mock.prisma }],
      exports: [PrismaService],
    })
    class MockPrismaModule {}

    @Module({
      imports: [
        MockPrismaModule,
        WalletModule,
        GraphQLModule.forRootAsync<ApolloDriverConfig>({
          driver: ApolloDriver,
          imports: [WalletModule],
          inject: [WalletLoadersFactory],
          useFactory: (
            loadersFactory: WalletLoadersFactory,
          ): ApolloDriverConfig => ({
            autoSchemaFile: true,
            playground: false,
            context: (): WalletGraphQLContext => ({
              loaders: loadersFactory.createLoaders(),
            }),
          }),
        }),
      ],
    })
    class TestAppModule {}

    app = await NestFactory.create(TestAppModule, { logger: false });
    await app.listen(0);
    const addr = app.getHttpServer().address() as AddressInfo;
    graphqlUrl = `http://127.0.0.1:${addr.port}/graphql`;
  });

  after(async () => {
    await app.close();
  });

  async function gql<T>(
    query: string,
    variables?: Record<string, unknown>,
  ): Promise<{ data?: T; errors?: Array<{ message: string; extensions?: { code?: string } }> }> {
    const response = await fetch(graphqlUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    return (await response.json()) as {
      data?: T;
      errors?: Array<{ message: string; extensions?: { code?: string } }>;
    };
  }

  it('generates the exact GraphQL schema with String money and Int IDs', () => {
    const schemaHost = app.get(GraphQLSchemaHost);
    const sdl = printSchema(schemaHost.schema);

    assert.match(sdl, /user\(name: String!\): User/);
    assert.match(sdl, /balance: String!/);
    assert.match(sdl, /available: String!/);
    assert.match(sdl, /amount: String!/);
    assert.match(sdl, /income: String!/);
    assert.match(sdl, /expense: String!/);
    assert.match(sdl, /count: Int!/);
    assert.match(sdl, /createdAt: DateTime!/);
    assert.match(sdl, /enum TransactionStatus/);
    assert.doesNotMatch(sdl, /\bFloat\b/);
  });

  it('executes README query in a constant number of SQL queries without fetching transactions', async () => {
    queryLog.length = 0;

    const result = await gql<{
      user: {
        id: number;
        name: string;
        accounts: Array<{
          id: number;
          currency: string;
          balance: string;
          available: string;
        }>;
        monthlyStats: Array<{
          month: string;
          currency: string;
          income: string;
          expense: string;
          count: number;
        }>;
      } | null;
    }>(`
      query {
        user(name: "Alice") {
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
    `);

    assert.equal(result.errors, undefined);
    assert.ok(result.data?.user);
    assert.equal(result.data.user.accounts.length, 5);
    assert.deepEqual(result.data.user.accounts[0], {
      id: 1,
      currency: 'USD',
      balance: '2500.10',
      available: '2400.10',
    });
    assert.deepEqual(result.data.user.monthlyStats, [
      {
        month: '2026-01',
        currency: 'EUR',
        income: '300.00',
        expense: '0.00',
        count: 1,
      },
      {
        month: '2026-01',
        currency: 'USD',
        income: '2500.10',
        expense: '0.00',
        count: 1,
      },
    ]);

    // Constant 4 queries across 5 accounts (no N+1, no transaction.findMany!)
    assert.deepEqual(queryLog, [
      'user.findFirst',
      'account.findMany',
      'queryRaw:accountBalances',
      'queryRaw:monthlyStatsTx',
    ]);
  });

  it('batches Account.transactions across accounts in 1 query with signed amounts and createdAt desc', async () => {
    queryLog.length = 0;

    const result = await gql<{
      user: {
        accounts: Array<{
          id: number;
          transactions: Array<{
            id: number;
            amount: string;
            status: string;
            counterpartyAccountId: number | null;
          }>;
        }>;
      } | null;
    }>(`
      query {
        user(name: "Alice") {
          accounts {
            id
            transactions {
              id
              amount
              status
              counterpartyAccountId
            }
          }
        }
      }
    `);

    assert.equal(result.errors, undefined);
    assert.deepEqual(queryLog, [
      'user.findFirst',
      'account.findMany',
      'transaction.findMany',
    ]);
    assert.deepEqual(result.data?.user?.accounts[0].transactions, [
      {
        id: 2,
        amount: '-100.00',
        status: 'HELD',
        counterpartyAccountId: 6,
      },
      {
        id: 1,
        amount: '2500.10',
        status: 'COMPLETED',
        counterpartyAccountId: null,
      },
    ]);
  });

  it('returns null for case-mismatched or unknown user', async () => {
    const lower = await gql<{ user: unknown }>(`query { user(name: "alice") { id } }`);
    assert.equal(lower.errors, undefined);
    assert.equal(lower.data?.user, null);

    const prefix = await gql<{ user: unknown }>(`query { user(name: "Alice Jr") { id } }`);
    assert.equal(prefix.errors, undefined);
    assert.equal(prefix.data?.user, null);
  });

  it('executes mutations with validation and idempotency over GraphQL', async () => {
    const dep = await gql<{
      deposit: { id: number; amount: string; status: string };
    }>(`
      mutation {
        deposit(accountId: 1, amount: "100.00", idempotencyKey: "gql-dep-1") {
          id
          amount
          status
        }
      }
    `);
    assert.equal(dep.errors, undefined);
    assert.equal(dep.data?.deposit.amount, '100.00');
    assert.equal(dep.data?.deposit.status, 'COMPLETED');

    const bad = await gql(`
      mutation {
        withdraw(accountId: 1, amount: "-5.00", idempotencyKey: "gql-bad") {
          id
        }
      }
    `);
    assert.equal(bad.errors?.[0]?.extensions?.code, 'BAD_USER_INPUT');

    const conflict = await gql(`
      mutation {
        deposit(accountId: 1, amount: "200.00", idempotencyKey: "gql-dep-1") {
          id
        }
      }
    `);
    assert.equal(conflict.errors?.[0]?.extensions?.code, 'CONFLICT');

    const xfer = await gql<{
      transfer: { id: number; amount: string; status: string };
    }>(`
      mutation {
        transfer(fromAccountId: 1, toAccountId: 6, amount: "25.50", idempotencyKey: "gql-xfer-1") {
          id
          amount
          status
        }
      }
    `);
    assert.equal(xfer.errors, undefined);
    assert.equal(xfer.data?.transfer.amount, '25.50');
    assert.equal(xfer.data?.transfer.status, 'COMPLETED');

    const wd = await gql<{
      withdraw: { id: number; amount: string; status: string };
    }>(`
      mutation {
        withdraw(accountId: 6, amount: "10.00", idempotencyKey: "gql-wd-1") {
          id
          amount
          status
        }
      }
    `);
    assert.equal(wd.errors, undefined);
    assert.equal(wd.data?.withdraw.amount, '10.00');
    assert.equal(wd.data?.withdraw.status, 'COMPLETED');
  });
});
