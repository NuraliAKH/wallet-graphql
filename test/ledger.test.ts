import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LedgerAccountRow,
  LedgerTransactionRow,
  computeAccountBalanceCents,
  computeAccountBalances,
  computeMonthlyStats,
  formatCents,
  formatUtcMonth,
  mapTransactionForAccount,
  parseMoneyToCents,
  parsePositiveAmountInput,
} from '../src/wallet/ledger.js';

describe('money parsing and formatting', () => {
  it('parses and formats exact cents without floating point drift', () => {
    const a = parseMoneyToCents('0.10');
    const b = parseMoneyToCents('0.20');
    assert.equal(formatCents(a + b), '0.30');

    assert.equal(parseMoneyToCents('2500.1'), 250010n);
    assert.equal(parseMoneyToCents('2500'), 250000n);
    assert.equal(parseMoneyToCents('-40.05'), -4005n);
    assert.equal(parseMoneyToCents('-0.00'), 0n);
    assert.equal(formatCents(0n), '0.00');
    assert.equal(formatCents(-1n), '-0.01');
    assert.equal(formatCents(250010n), '2500.10');
  });

  it('handles 16-digit NUMERIC(18,2) values beyond JS Number.MAX_SAFE_INTEGER', () => {
    const big = '9999999999999999.99';
    const cents = parsePositiveAmountInput(big);
    assert.equal(cents, 999999999999999999n);
    assert.equal(formatCents(cents), big);
  });

  it('accepts Decimal-like objects via toFixed()', () => {
    const decimalLike = {
      toFixed: () => '1234.5',
      toString: () => '1234.5',
    };
    assert.equal(parseMoneyToCents(decimalLike), 123450n);
  });

  it('validates positive amount input regex and > 0 constraint', () => {
    assert.equal(parsePositiveAmountInput('0.01'), 1n);
    assert.equal(parsePositiveAmountInput('100'), 10000n);
    assert.equal(parsePositiveAmountInput('100.5'), 10050n);
    assert.equal(parsePositiveAmountInput('100.50'), 10050n);

    for (const bad of [
      '',
      '0',
      '0.0',
      '0.00',
      '-10.00',
      '.50',
      '10.',
      '10.123',
      ' 10.00',
      '10.00 ',
      '10,00',
      '1e2',
      '10000000000000000.00',
    ]) {
      assert.equal(
        parsePositiveAmountInput(bad),
        null,
        `Expected "${bad}" to be rejected`,
      );
    }
  });
});

describe('balance and available calculations', () => {
  it('computes balance and available across COMPLETED, HELD, capture, release, incoming HELD, FAILED', () => {
    const txs: LedgerTransactionRow[] = [
      // Deposit +1000.00
      {
        id: 1,
        accountFromId: null,
        accountToId: 1,
        amount: '1000.00',
        status: 'COMPLETED',
        parentId: null,
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
      // Outgoing completed -200.00
      {
        id: 2,
        accountFromId: 1,
        accountToId: 2,
        amount: '200.00',
        status: 'COMPLETED',
        parentId: null,
        createdAt: new Date('2026-01-02T00:00:00Z'),
      },
      // Active outgoing HELD (no child) -> reduces available by 150.00
      {
        id: 3,
        accountFromId: 1,
        accountToId: 2,
        amount: '150.00',
        status: 'HELD',
        parentId: null,
        createdAt: new Date('2026-01-03T00:00:00Z'),
      },
      // Outgoing HELD with COMPLETED capture child -> hold not counted, child -75.00 counts in balance
      {
        id: 4,
        accountFromId: 1,
        accountToId: 2,
        amount: '80.00',
        status: 'HELD',
        parentId: null,
        createdAt: new Date('2026-01-04T00:00:00Z'),
      },
      {
        id: 5,
        accountFromId: 1,
        accountToId: 2,
        amount: '75.00',
        status: 'COMPLETED',
        parentId: 4,
        createdAt: new Date('2026-01-04T01:00:00Z'),
      },
      // Outgoing HELD with FAILED release child -> hold released, neither counts
      {
        id: 6,
        accountFromId: 1,
        accountToId: 2,
        amount: '300.00',
        status: 'HELD',
        parentId: null,
        createdAt: new Date('2026-01-05T00:00:00Z'),
      },
      {
        id: 7,
        accountFromId: 1,
        accountToId: 2,
        amount: '300.00',
        status: 'FAILED',
        parentId: 6,
        createdAt: new Date('2026-01-05T01:00:00Z'),
      },
      // Incoming HELD -> never adds to balance or available
      {
        id: 8,
        accountFromId: 2,
        accountToId: 1,
        amount: '500.00',
        status: 'HELD',
        parentId: null,
        createdAt: new Date('2026-01-06T00:00:00Z'),
      },
      // Standalone FAILED -> never counts
      {
        id: 9,
        accountFromId: null,
        accountToId: 1,
        amount: '999.00',
        status: 'FAILED',
        parentId: null,
        createdAt: new Date('2026-01-07T00:00:00Z'),
      },
    ];

    const cents = computeAccountBalanceCents(1, txs);
    // balance = 1000.00 - 200.00 - 75.00 = 725.00
    assert.equal(cents.balanceCents, 72500n);
    // available = 725.00 - 150.00 = 575.00
    assert.equal(cents.availableCents, 57500n);

    assert.deepEqual(computeAccountBalances(1, txs), {
      balance: '725.00',
      available: '575.00',
    });
  });

  it('handles child release row even when child has null accountFromId', () => {
    const txs: LedgerTransactionRow[] = [
      {
        id: 1,
        accountFromId: null,
        accountToId: 1,
        amount: '100.00',
        status: 'COMPLETED',
        parentId: null,
        createdAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 2,
        accountFromId: 1,
        accountToId: 2,
        amount: '60.00',
        status: 'HELD',
        parentId: null,
        createdAt: '2026-01-02T00:00:00Z',
      },
      {
        id: 3,
        accountFromId: null,
        accountToId: null,
        amount: '60.00',
        status: 'FAILED',
        parentId: 2,
        createdAt: '2026-01-03T00:00:00Z',
      },
    ];

    assert.deepEqual(computeAccountBalances(1, txs), {
      balance: '100.00',
      available: '100.00',
    });
  });
});

describe('mapTransactionForAccount', () => {
  it('signs amounts relative to the account and sets counterpartyAccountId', () => {
    const tx: LedgerTransactionRow = {
      id: 10,
      accountFromId: 1,
      accountToId: 2,
      amount: '42.5',
      status: 'COMPLETED',
      parentId: null,
      createdAt: '2026-02-01T12:00:00Z',
    };

    const outgoing = mapTransactionForAccount(1, tx);
    assert.equal(outgoing.amount, '-42.50');
    assert.equal(outgoing.counterpartyAccountId, 2);

    const incoming = mapTransactionForAccount(2, tx);
    assert.equal(incoming.amount, '42.50');
    assert.equal(incoming.counterpartyAccountId, 1);

    const deposit: LedgerTransactionRow = {
      id: 11,
      accountFromId: null,
      accountToId: 1,
      amount: '100',
      status: 'COMPLETED',
      parentId: null,
      createdAt: '2026-02-02T00:00:00Z',
    };
    const depView = mapTransactionForAccount(1, deposit);
    assert.equal(depView.amount, '100.00');
    assert.equal(depView.counterpartyAccountId, null);
  });
});

describe('monthlyStats', () => {
  it('cuts months in UTC', () => {
    assert.equal(formatUtcMonth('2026-01-31T23:59:59.999Z'), '2026-01');
    assert.equal(formatUtcMonth('2026-02-01T00:00:00.000Z'), '2026-02');
    assert.equal(formatUtcMonth('2026-01-31T22:00:00-03:00'), '2026-02');
  });

  it('excludes own-account transfers, groups by (month, currency), sorts month asc currency asc, and handles reversal chains', () => {
    const accounts: LedgerAccountRow[] = [
      { id: 1, userId: 1, currency: 'USD' },
      { id: 2, userId: 1, currency: 'EUR' },
      { id: 3, userId: 1, currency: 'USD' },
    ];

    const transactions: LedgerTransactionRow[] = [
      // Jan USD income 500.00
      {
        id: 1,
        accountFromId: null,
        accountToId: 1,
        amount: '500.00',
        status: 'COMPLETED',
        parentId: null,
        createdAt: '2026-01-10T10:00:00Z',
      },
      // Jan USD own-account transfer 1 -> 3 (excluded!)
      {
        id: 2,
        accountFromId: 1,
        accountToId: 3,
        amount: '200.00',
        status: 'COMPLETED',
        parentId: null,
        createdAt: '2026-01-11T10:00:00Z',
      },
      // Jan EUR HELD -> capture (not a reversal because parent is HELD!)
      {
        id: 3,
        accountFromId: 2,
        accountToId: 99,
        amount: '120.00',
        status: 'HELD',
        parentId: null,
        createdAt: '2026-01-12T10:00:00Z',
      },
      {
        id: 4,
        accountFromId: 2,
        accountToId: 99,
        amount: '120.00',
        status: 'COMPLETED',
        parentId: 3,
        createdAt: '2026-01-13T10:00:00Z',
      },
      // Jan USD outgoing expense 100.00 (at UTC boundary -> still Jan)
      {
        id: 5,
        accountFromId: 1,
        accountToId: 99,
        amount: '100.00',
        status: 'COMPLETED',
        parentId: null,
        createdAt: '2026-01-31T23:59:00Z',
      },
      // Feb USD refund of tx 5 (40.00) -> reduces Feb expense to -40.00!
      {
        id: 6,
        accountFromId: 99,
        accountToId: 1,
        amount: '40.00',
        status: 'COMPLETED',
        parentId: 5,
        createdAt: '2026-02-05T00:00:00Z',
      },
      // Mar USD refund of refund (tx 6) -> root is tx 5 (expense), same direction -> +40.00 expense
      {
        id: 7,
        accountFromId: 1,
        accountToId: 99,
        amount: '40.00',
        status: 'COMPLETED',
        parentId: 6,
        createdAt: '2026-03-01T00:00:00Z',
      },
      // Feb EUR refund of tx 4 (capture whose parent was HELD -> root is tx 4!)
      {
        id: 8,
        accountFromId: 99,
        accountToId: 2,
        amount: '25.00',
        status: 'COMPLETED',
        parentId: 4,
        createdAt: '2026-02-10T00:00:00Z',
      },
      // Feb USD reversal of tx 1 (incoming root -> reduces Feb income by 50.00 -> -50.00)
      {
        id: 9,
        accountFromId: 1,
        accountToId: null,
        amount: '50.00',
        status: 'COMPLETED',
        parentId: 1,
        createdAt: '2026-02-15T00:00:00Z',
      },
      // FAILED row -> ignored
      {
        id: 10,
        accountFromId: null,
        accountToId: 1,
        amount: '999.00',
        status: 'FAILED',
        parentId: null,
        createdAt: '2026-02-20T00:00:00Z',
      },
    ];

    const stats = computeMonthlyStats(accounts, transactions);
    assert.deepEqual(stats, [
      {
        month: '2026-01',
        currency: 'EUR',
        income: '0.00',
        expense: '120.00',
        count: 1,
      },
      {
        month: '2026-01',
        currency: 'USD',
        income: '500.00',
        expense: '100.00',
        count: 2,
      },
      {
        month: '2026-02',
        currency: 'EUR',
        income: '0.00',
        expense: '-25.00',
        count: 1,
      },
      {
        month: '2026-02',
        currency: 'USD',
        income: '-50.00',
        expense: '-40.00',
        count: 2,
      },
      {
        month: '2026-03',
        currency: 'USD',
        income: '0.00',
        expense: '40.00',
        count: 1,
      },
    ]);
  });
});
