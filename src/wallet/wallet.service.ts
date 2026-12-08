import { Inject, Injectable } from '@nestjs/common';
import { GraphQLError } from 'graphql';
import { Prisma } from '../generated/prisma/client.js';
import { TransactionStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  LedgerTransactionRow,
  MoneyAmount,
  formatCents,
  mapTransactionForMutation,
  parseMoneyToCents,
  parsePositiveAmountInput,
} from './ledger.js';
import { TransactionModel, UserModel } from './wallet.types.js';

interface MutationParams {
  accountFromId: number | null;
  accountToId: number | null;
  amountInput: string;
  idempotencyKey: string;
}

function isUniqueConstraintError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return error.code === 'P2002';
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

@Injectable()
export class WalletService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  findUserByName(name: string): Promise<UserModel | null> {
    return this.prisma.user.findFirst({
      where: { name },
    });
  }

  deposit(
    accountId: number,
    amount: string,
    idempotencyKey: string,
  ): Promise<TransactionModel> {
    return this.executeMutation({
      accountFromId: null,
      accountToId: accountId,
      amountInput: amount,
      idempotencyKey,
    });
  }

  withdraw(
    accountId: number,
    amount: string,
    idempotencyKey: string,
  ): Promise<TransactionModel> {
    return this.executeMutation({
      accountFromId: accountId,
      accountToId: null,
      amountInput: amount,
      idempotencyKey,
    });
  }

  transfer(
    fromAccountId: number,
    toAccountId: number,
    amount: string,
    idempotencyKey: string,
  ): Promise<TransactionModel> {
    return this.executeMutation({
      accountFromId: fromAccountId,
      accountToId: toAccountId,
      amountInput: amount,
      idempotencyKey,
    });
  }

  private async executeMutation(
    params: MutationParams,
  ): Promise<TransactionModel> {
    const { accountFromId, accountToId, amountInput, idempotencyKey } = params;

    const amountCents = parsePositiveAmountInput(amountInput);
    if (amountCents === null) {
      throw new GraphQLError(
        'Invalid amount: expected positive decimal matching ^\\d{1,16}(\\.\\d{1,2})?$',
        {
          extensions: { code: 'BAD_USER_INPUT' },
        },
      );
    }

    if (
      typeof idempotencyKey !== 'string' ||
      idempotencyKey.trim().length === 0
    ) {
      throw new GraphQLError(
        'Invalid idempotencyKey: expected non-empty string',
        {
          extensions: { code: 'BAD_USER_INPUT' },
        },
      );
    }

    if (
      accountFromId !== null &&
      accountToId !== null &&
      accountFromId === accountToId
    ) {
      throw new GraphQLError('Cannot transfer to the same account', {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }

    const existingBefore = await this.prisma.transaction.findUnique({
      where: { idempotencyKey },
    });
    if (existingBefore) {
      return this.resolveIdempotentMatch(
        existingBefore,
        accountFromId,
        accountToId,
        amountCents,
      );
    }

    const involvedIds = [
      ...new Set(
        [accountFromId, accountToId].filter((id): id is number => id !== null),
      ),
    ].sort((a, b) => a - b);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const lockedAccounts = await tx.$queryRaw<Array<{ id: number }>>`
          SELECT id FROM accounts WHERE id = ANY(${involvedIds}::int[]) ORDER BY id FOR UPDATE
        `;

        // Re-check after acquiring row lock so a concurrent identical retry
        // on the same account returns the committed tx instead of failing balance checks.
        const existingInTx = await tx.transaction.findUnique({
          where: { idempotencyKey },
        });
        if (existingInTx) {
          return this.resolveIdempotentMatch(
            existingInTx,
            accountFromId,
            accountToId,
            amountCents,
          );
        }

        const lockedIdSet = new Set(lockedAccounts.map((row) => row.id));
        if (accountFromId !== null && !lockedIdSet.has(accountFromId)) {
          throw new GraphQLError(`Account ${accountFromId} not found`, {
            extensions: { code: 'NOT_FOUND' },
          });
        }
        if (accountToId !== null && !lockedIdSet.has(accountToId)) {
          throw new GraphQLError(`Account ${accountToId} not found`, {
            extensions: { code: 'NOT_FOUND' },
          });
        }

        if (accountFromId !== null && accountToId !== null) {
          const accounts = await tx.account.findMany({
            where: { id: { in: involvedIds } },
            select: { id: true, currency: true },
          });
          const currencyById = new Map(
            accounts.map((account) => [account.id, account.currency.trim()]),
          );
          if (
            currencyById.get(accountFromId) !== currencyById.get(accountToId)
          ) {
            throw new GraphQLError(
              'Cannot transfer between accounts with different currencies',
              {
                extensions: { code: 'BAD_USER_INPUT' },
              },
            );
          }
        }

        if (accountFromId !== null) {
          const availableRows = await tx.$queryRaw<
            Array<{ available: MoneyAmount }>
          >`
            SELECT
              (
                COALESCE(
                  SUM(CASE WHEN t.status = 'COMPLETED' AND t.account_to = ${accountFromId} THEN t.amount ELSE 0 END),
                  0
                )
                - COALESCE(
                  SUM(CASE WHEN t.status = 'COMPLETED' AND t.account_from = ${accountFromId} THEN t.amount ELSE 0 END),
                  0
                )
                - COALESCE(
                  SUM(
                    CASE
                      WHEN t.status = 'HELD'
                        AND t.account_from = ${accountFromId}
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
            FROM transactions t
            WHERE (t.account_from = ${accountFromId} OR t.account_to = ${accountFromId})
              AND t.status IN ('COMPLETED', 'HELD')
          `;

          const availableCents = availableRows[0]
            ? parseMoneyToCents(availableRows[0].available)
            : 0n;
          if (availableCents < amountCents) {
            throw new GraphQLError('Insufficient available funds', {
              extensions: { code: 'INSUFFICIENT_FUNDS' },
            });
          }
        }

        const created = await tx.transaction.create({
          data: {
            accountFromId,
            accountToId,
            amount: formatCents(amountCents),
            status: TransactionStatus.COMPLETED,
            idempotencyKey,
            createdAt: new Date(),
          },
        });

        return mapTransactionForMutation(created);
      });
    } catch (error: unknown) {
      if (isUniqueConstraintError(error)) {
        const existingAfterRace = await this.prisma.transaction.findUnique({
          where: { idempotencyKey },
        });
        if (existingAfterRace) {
          return this.resolveIdempotentMatch(
            existingAfterRace,
            accountFromId,
            accountToId,
            amountCents,
          );
        }
      }
      throw error;
    }
  }

  private resolveIdempotentMatch(
    existing: LedgerTransactionRow,
    accountFromId: number | null,
    accountToId: number | null,
    amountCents: bigint,
  ): TransactionModel {
    const matches =
      existing.accountFromId === accountFromId &&
      existing.accountToId === accountToId &&
      existing.status === TransactionStatus.COMPLETED &&
      existing.parentId === null &&
      parseMoneyToCents(existing.amount) === amountCents;

    if (!matches) {
      throw new GraphQLError(
        'Idempotency key already used with different operation or parameters',
        {
          extensions: { code: 'CONFLICT' },
        },
      );
    }

    return mapTransactionForMutation(existing);
  }
}
