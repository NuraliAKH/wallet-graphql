import { Inject, Injectable } from '@nestjs/common';
import DataLoader from 'dataloader';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  AccountBalanceDisplay,
  LedgerTransactionStatus,
  MoneyAmount,
  computeMonthlyStats,
  formatCents,
  mapTransactionForAccount,
  parseMoneyToCents,
} from './ledger.js';
import {
  AccountModel,
  MonthlyStatModel,
  TransactionModel,
} from './wallet.types.js';

interface RawAccountBalanceRow {
  accountId: number;
  balance: MoneyAmount;
  available: MoneyAmount;
}

interface RawLedgerTxRow {
  id: number;
  accountFromId: number | null;
  accountToId: number | null;
  amount: MoneyAmount;
  status: LedgerTransactionStatus;
  parentId: number | null;
  createdAt: Date | string;
}

export interface WalletLoaders {
  accountsByUserId: DataLoader<number, AccountModel[]>;
  accountBalancesByAccountId: DataLoader<number, AccountBalanceDisplay>;
  transactionsByAccountId: DataLoader<number, TransactionModel[]>;
  monthlyStatsByUserId: DataLoader<number, MonthlyStatModel[]>;
}

export interface WalletGraphQLContext {
  loaders: WalletLoaders;
}

@Injectable()
export class WalletLoadersFactory {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  createLoaders(): WalletLoaders {
    const accountsByUserId = new DataLoader<number, AccountModel[]>(
      async (userIds) => {
        const uniqueUserIds = [...new Set(userIds)];
        if (uniqueUserIds.length === 0) {
          return userIds.map(() => []);
        }

        const rows = await this.prisma.account.findMany({
          where: { userId: { in: uniqueUserIds } },
          orderBy: { id: 'asc' },
        });

        const grouped = new Map<number, AccountModel[]>();
        for (const row of rows) {
          let list = grouped.get(row.userId);
          if (!list) {
            list = [];
            grouped.set(row.userId, list);
          }
          list.push({
            id: row.id,
            userId: row.userId,
            currency: row.currency.trim(),
          });
        }

        return userIds.map((userId) => grouped.get(userId) ?? []);
      },
    );

    const accountBalancesByAccountId = new DataLoader<
      number,
      AccountBalanceDisplay
    >(async (accountIds) => {
      const uniqueAccountIds = [...new Set(accountIds)];
      if (uniqueAccountIds.length === 0) {
        return accountIds.map(() => ({ balance: '0.00', available: '0.00' }));
      }

      const rows = await this.prisma.$queryRaw<RawAccountBalanceRow[]>`
        SELECT
          a.id AS "accountId",
          (
            COALESCE(
              SUM(CASE WHEN t.status = 'COMPLETED' AND t.account_to = a.id THEN t.amount ELSE 0 END),
              0
            )
            - COALESCE(
              SUM(CASE WHEN t.status = 'COMPLETED' AND t.account_from = a.id THEN t.amount ELSE 0 END),
              0
            )
          )::text AS "balance",
          (
            COALESCE(
              SUM(CASE WHEN t.status = 'COMPLETED' AND t.account_to = a.id THEN t.amount ELSE 0 END),
              0
            )
            - COALESCE(
              SUM(CASE WHEN t.status = 'COMPLETED' AND t.account_from = a.id THEN t.amount ELSE 0 END),
              0
            )
            - COALESCE(
              SUM(
                CASE
                  WHEN t.status = 'HELD'
                    AND t.account_from = a.id
                    AND NOT EXISTS (
                      SELECT 1 FROM transactions c WHERE c.parent_id = t.id
                    )
                  THEN t.amount
                  ELSE 0
                END
              ),
              0
            )
          )::text AS "available"
        FROM accounts a
        LEFT JOIN transactions t
          ON (t.account_from = a.id OR t.account_to = a.id)
          AND t.status IN ('COMPLETED', 'HELD')
        WHERE a.id = ANY(${uniqueAccountIds}::int[])
        GROUP BY a.id
      `;

      const byAccountId = new Map<number, AccountBalanceDisplay>();
      for (const row of rows) {
        byAccountId.set(row.accountId, {
          balance: formatCents(parseMoneyToCents(row.balance)),
          available: formatCents(parseMoneyToCents(row.available)),
        });
      }

      return accountIds.map(
        (accountId) =>
          byAccountId.get(accountId) ?? {
            balance: '0.00',
            available: '0.00',
          },
      );
    });

    const transactionsByAccountId = new DataLoader<number, TransactionModel[]>(
      async (accountIds) => {
        const uniqueAccountIds = [...new Set(accountIds)];
        if (uniqueAccountIds.length === 0) {
          return accountIds.map(() => []);
        }

        const targetIds = new Set(uniqueAccountIds);
        const rows = await this.prisma.transaction.findMany({
          where: {
            OR: [
              { accountFromId: { in: uniqueAccountIds } },
              { accountToId: { in: uniqueAccountIds } },
            ],
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        });

        const grouped = new Map<number, TransactionModel[]>();
        const pushTx = (accountId: number, view: TransactionModel): void => {
          let list = grouped.get(accountId);
          if (!list) {
            list = [];
            grouped.set(accountId, list);
          }
          list.push(view);
        };

        for (const row of rows) {
          if (row.accountFromId !== null && targetIds.has(row.accountFromId)) {
            pushTx(
              row.accountFromId,
              mapTransactionForAccount(row.accountFromId, row),
            );
          }
          if (
            row.accountToId !== null &&
            row.accountToId !== row.accountFromId &&
            targetIds.has(row.accountToId)
          ) {
            pushTx(
              row.accountToId,
              mapTransactionForAccount(row.accountToId, row),
            );
          }
        }

        return accountIds.map((accountId) => grouped.get(accountId) ?? []);
      },
    );

    const monthlyStatsByUserId = new DataLoader<number, MonthlyStatModel[]>(
      async (userIds) => {
        const uniqueUserIds = [...new Set(userIds)];
        if (uniqueUserIds.length === 0) {
          return userIds.map(() => []);
        }

        const loadedGroups = await accountsByUserId.loadMany(uniqueUserIds);
        const accountsByUser = new Map<
          number,
          Array<{ id: number; userId: number; currency: string }>
        >();
        const allAccountIds: number[] = [];

        for (let i = 0; i < uniqueUserIds.length; i += 1) {
          const group = loadedGroups[i];
          if (group instanceof Error) {
            throw group;
          }
          const userId = uniqueUserIds[i];
          const userAccounts = group.map((account) => ({
            id: account.id,
            userId,
            currency: account.currency,
          }));
          accountsByUser.set(userId, userAccounts);
          for (const account of userAccounts) {
            allAccountIds.push(account.id);
          }
        }

        if (allAccountIds.length === 0) {
          return userIds.map(() => []);
        }

        const transactions = await this.prisma.$queryRaw<RawLedgerTxRow[]>`
          WITH RECURSIVE relevant_tx AS (
            SELECT
              t.id,
              t.account_from AS "accountFromId",
              t.account_to AS "accountToId",
              t.amount::text AS "amount",
              t.status::text AS "status",
              t.parent_id AS "parentId",
              t.created_at AS "createdAt"
            FROM transactions t
            WHERE t.status = 'COMPLETED'
              AND (
                t.account_from = ANY(${allAccountIds}::int[])
                OR t.account_to = ANY(${allAccountIds}::int[])
              )
            UNION
            SELECT
              p.id,
              p.account_from AS "accountFromId",
              p.account_to AS "accountToId",
              p.amount::text AS "amount",
              p.status::text AS "status",
              p.parent_id AS "parentId",
              p.created_at AS "createdAt"
            FROM transactions p
            INNER JOIN relevant_tx r ON r."parentId" = p.id
            WHERE p.status = 'COMPLETED'
          )
          SELECT
            id,
            "accountFromId",
            "accountToId",
            amount,
            status,
            "parentId",
            "createdAt"
          FROM relevant_tx
        `;

        const statsByUserId = new Map<number, MonthlyStatModel[]>();
        for (const userId of uniqueUserIds) {
          const userAccounts = accountsByUser.get(userId) ?? [];
          statsByUserId.set(
            userId,
            computeMonthlyStats(userAccounts, transactions),
          );
        }

        return userIds.map((userId) => statsByUserId.get(userId) ?? []);
      },
    );

    return {
      accountsByUserId,
      accountBalancesByAccountId,
      transactionsByAccountId,
      monthlyStatsByUserId,
    };
  }
}
