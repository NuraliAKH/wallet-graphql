export interface DecimalLike {
  toFixed(decimalPlaces?: number): string;
  toString(): string;
}

export type MoneyAmount = bigint | string | DecimalLike;

export type LedgerTransactionStatus = 'HELD' | 'COMPLETED' | 'FAILED';

export interface LedgerAccountRow {
  id: number;
  userId: number;
  currency: string;
}

export interface LedgerTransactionRow {
  id: number;
  accountFromId: number | null;
  accountToId: number | null;
  amount: MoneyAmount;
  status: LedgerTransactionStatus;
  parentId: number | null;
  createdAt: Date | string;
}

export interface AccountBalanceCents {
  balanceCents: bigint;
  availableCents: bigint;
}

export interface AccountBalanceDisplay {
  balance: string;
  available: string;
}

export interface AccountTransactionView {
  id: number;
  amount: string;
  status: LedgerTransactionStatus;
  createdAt: Date;
  parentId: number | null;
  counterpartyAccountId: number | null;
}

export interface MonthlyStatEntry {
  month: string;
  currency: string;
  income: string;
  expense: string;
  count: number;
}

export const AMOUNT_INPUT_REGEX = /^\d{1,16}(\.\d{1,2})?$/;

export function parseMoneyToCents(value: MoneyAmount): bigint {
  if (typeof value === 'bigint') {
    return value;
  }

  const raw = typeof value === 'string' ? value.trim() : value.toFixed().trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) {
    throw new Error(`Invalid monetary value: "${raw}"`);
  }

  const sign = match[1] === '-' ? -1n : 1n;
  const wholePart = match[2];
  const fracPart = match[3] ?? '';
  if (fracPart.length > 2 && !/^0+$/.test(fracPart.slice(2))) {
    throw new Error(`Monetary value has more than 2 decimals: "${raw}"`);
  }

  const cents =
    BigInt(wholePart) * 100n + BigInt(fracPart.slice(0, 2).padEnd(2, '0'));
  const signed = sign * cents;
  return signed === 0n ? 0n : signed;
}

export function parsePositiveAmountInput(input: string): bigint | null {
  if (!AMOUNT_INPUT_REGEX.test(input)) {
    return null;
  }
  const cents = parseMoneyToCents(input);
  return cents > 0n ? cents : null;
}

export function formatCents(cents: bigint): string {
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${frac}`;
}

export function toUtcDate(value: Date | string): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid timestamp: "${String(value)}"`);
  }
  return date;
}

export function formatUtcMonth(createdAt: Date | string): string {
  const date = toUtcDate(createdAt);
  const year = date.getUTCFullYear().toString();
  const month = (date.getUTCMonth() + 1).toString().padStart(2, '0');
  return `${year}-${month}`;
}

export function computeAccountBalanceCents(
  accountId: number,
  transactions: readonly LedgerTransactionRow[],
): AccountBalanceCents {
  const parentIdsWithChildren = new Set<number>();
  for (const tx of transactions) {
    if (tx.parentId !== null) {
      parentIdsWithChildren.add(tx.parentId);
    }
  }

  let balanceCents = 0n;
  let activeHoldsCents = 0n;

  for (const tx of transactions) {
    if (tx.status === 'FAILED') {
      continue;
    }

    const amountCents = parseMoneyToCents(tx.amount);
    if (tx.status === 'COMPLETED') {
      if (tx.accountToId === accountId) {
        balanceCents += amountCents;
      }
      if (tx.accountFromId === accountId) {
        balanceCents -= amountCents;
      }
    } else if (
      tx.status === 'HELD' &&
      tx.accountFromId === accountId &&
      !parentIdsWithChildren.has(tx.id)
    ) {
      activeHoldsCents += amountCents;
    }
  }

  return {
    balanceCents,
    availableCents: balanceCents - activeHoldsCents,
  };
}

export function computeAccountBalances(
  accountId: number,
  transactions: readonly LedgerTransactionRow[],
): AccountBalanceDisplay {
  const { balanceCents, availableCents } = computeAccountBalanceCents(
    accountId,
    transactions,
  );
  return {
    balance: formatCents(balanceCents),
    available: formatCents(availableCents),
  };
}

export function mapTransactionForAccount(
  accountId: number,
  tx: LedgerTransactionRow,
): AccountTransactionView {
  const amountCents = parseMoneyToCents(tx.amount);
  const isOutgoing = tx.accountFromId === accountId;
  const isIncoming = tx.accountToId === accountId;

  let signedCents: bigint;
  let counterpartyAccountId: number | null;

  if (isOutgoing && isIncoming) {
    signedCents = 0n;
    counterpartyAccountId = accountId;
  } else if (isOutgoing) {
    signedCents = -amountCents;
    counterpartyAccountId = tx.accountToId;
  } else if (isIncoming) {
    signedCents = amountCents;
    counterpartyAccountId = tx.accountFromId;
  } else {
    throw new Error(
      `Transaction ${tx.id} does not belong to account ${accountId}`,
    );
  }

  return {
    id: tx.id,
    amount: formatCents(signedCents),
    status: tx.status,
    createdAt: toUtcDate(tx.createdAt),
    parentId: tx.parentId,
    counterpartyAccountId,
  };
}

export function mapTransactionForMutation(
  tx: LedgerTransactionRow,
): AccountTransactionView {
  return {
    id: tx.id,
    amount: formatCents(parseMoneyToCents(tx.amount)),
    status: tx.status,
    createdAt: toUtcDate(tx.createdAt),
    parentId: tx.parentId,
    counterpartyAccountId: null,
  };
}

export function findCompletedChainRoot(
  tx: LedgerTransactionRow,
  txById: ReadonlyMap<number, LedgerTransactionRow>,
): LedgerTransactionRow {
  let current = tx;
  const visited = new Set<number>([current.id]);

  while (current.parentId !== null) {
    const parent = txById.get(current.parentId);
    if (!parent || parent.status !== 'COMPLETED') {
      break;
    }
    if (visited.has(parent.id)) {
      break;
    }
    visited.add(parent.id);
    current = parent;
  }

  return current;
}

interface UserFlow {
  direction: 'incoming' | 'outgoing';
  currency: string;
}

function classifyUserFlow(
  tx: LedgerTransactionRow,
  accountCurrencyById: ReadonlyMap<number, string>,
): UserFlow | null {
  const fromOwned =
    tx.accountFromId !== null && accountCurrencyById.has(tx.accountFromId);
  const toOwned =
    tx.accountToId !== null && accountCurrencyById.has(tx.accountToId);

  if (fromOwned === toOwned) {
    return null;
  }

  if (toOwned && tx.accountToId !== null) {
    const currency = accountCurrencyById.get(tx.accountToId);
    if (currency !== undefined) {
      return { direction: 'incoming', currency };
    }
  }

  if (fromOwned && tx.accountFromId !== null) {
    const currency = accountCurrencyById.get(tx.accountFromId);
    if (currency !== undefined) {
      return { direction: 'outgoing', currency };
    }
  }

  return null;
}

export function computeMonthlyStats(
  accounts: readonly LedgerAccountRow[],
  transactions: readonly LedgerTransactionRow[],
): MonthlyStatEntry[] {
  const accountCurrencyById = new Map<number, string>();
  for (const account of accounts) {
    accountCurrencyById.set(account.id, account.currency.trim());
  }

  const txById = new Map<number, LedgerTransactionRow>();
  for (const tx of transactions) {
    txById.set(tx.id, tx);
  }

  const buckets = new Map<
    string,
    {
      month: string;
      currency: string;
      incomeCents: bigint;
      expenseCents: bigint;
      count: number;
    }
  >();

  for (const tx of transactions) {
    if (tx.status !== 'COMPLETED') {
      continue;
    }

    const txFlow = classifyUserFlow(tx, accountCurrencyById);
    if (!txFlow) {
      continue;
    }

    const root = findCompletedChainRoot(tx, txById);
    const isReversal = root.id !== tx.id;
    const amountCents = parseMoneyToCents(tx.amount);

    let category: 'income' | 'expense';
    let signedCents: bigint;

    if (!isReversal) {
      category = txFlow.direction === 'incoming' ? 'income' : 'expense';
      signedCents = amountCents;
    } else {
      const rootFlow = classifyUserFlow(root, accountCurrencyById);
      if (!rootFlow) {
        continue;
      }
      category = rootFlow.direction === 'incoming' ? 'income' : 'expense';
      const sign = txFlow.direction === rootFlow.direction ? 1n : -1n;
      signedCents = sign * amountCents;
    }

    const month = formatUtcMonth(tx.createdAt);
    const bucketKey = `${month}\0${txFlow.currency}`;
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        month,
        currency: txFlow.currency,
        incomeCents: 0n,
        expenseCents: 0n,
        count: 0,
      };
      buckets.set(bucketKey, bucket);
    }

    if (category === 'income') {
      bucket.incomeCents += signedCents;
    } else {
      bucket.expenseCents += signedCents;
    }
    bucket.count += 1;
  }

  const sorted = [...buckets.values()].sort((a, b) => {
    if (a.month !== b.month) {
      return a.month < b.month ? -1 : 1;
    }
    if (a.currency !== b.currency) {
      return a.currency < b.currency ? -1 : 1;
    }
    return 0;
  });

  return sorted.map((bucket) => ({
    month: bucket.month,
    currency: bucket.currency,
    income: formatCents(bucket.incomeCents),
    expense: formatCents(bucket.expenseCents),
    count: bucket.count,
  }));
}
