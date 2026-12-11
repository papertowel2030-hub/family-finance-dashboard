import { describe, expect, it } from 'vitest'
import { activeCurrencies, compareNewestFirst, computeLedger, monthFlowTotals, monthTrend, spendingByCategory } from './ledger'
import { monthKeysEndingAt } from '../utils/date'
import type { Bucket, Transaction, TransactionType } from '../types'

const now = '2026-07-01T00:00:00.000Z'

function bucket(id: string, name: string, kind: Bucket['kind'], ownerId: Bucket['ownerId'] = 'shared'): Bucket {
  return { id, name, ownerId, kind, createdAt: now, updatedAt: now }
}

let counter = 0
function txn(
  type: TransactionType,
  bucketId: string,
  amount: number,
  date: string,
  extra: Partial<Transaction> = {},
): Transaction {
  counter += 1
  return {
    id: `txn_${counter}`,
    date,
    type,
    amount,
    currency: 'RUB',
    bucketId,
    createdAt: now,
    updatedAt: now,
    ...extra,
  }
}

const alena = bucket('b_alena', 'Alena', 'spending', 'alena')
const family = bucket('b_family', 'Family', 'spending', 'shared')
const business = bucket('b_biz', 'Business 1', 'business', 'shared')
const savings = bucket('b_save', 'Savings', 'savings', 'shared')

describe('computeLedger', () => {
  it('sums income and expenses per bucket', () => {
    const snapshot = computeLedger(
      [alena, family],
      [
        txn('income', alena.id, 50000, '2026-07-02'),
        txn('income', alena.id, 30000, '2026-07-05'),
        txn('expense', alena.id, 12000, '2026-07-06'),
        txn('expense', family.id, 4000, '2026-07-06'),
      ],
    )

    expect(snapshot.balances.find((b) => b.bucket.id === alena.id)?.totals).toEqual([{ currency: 'RUB', amount: 68000 }])
    expect(snapshot.balances.find((b) => b.bucket.id === family.id)?.totals).toEqual([{ currency: 'RUB', amount: -4000 }])
    expect(snapshot.negativeWarnings).toHaveLength(1)
    expect(snapshot.negativeWarnings[0]).toContain('Family')
  })

  it('keeps business funding separate and carries leftovers across months', () => {
    const snapshot = computeLedger(
      [business],
      [
        txn('funding', business.id, 20000, '2026-06-01'),
        txn('expense', business.id, 15000, '2026-06-20'),
        txn('expense', business.id, 3000, '2026-07-03'),
      ],
      '2026-07',
    )

    const balance = snapshot.balances[0]
    // 20000 funded in June, 18000 spent overall: 2000 remains in July.
    expect(balance.totals).toEqual([{ currency: 'RUB', amount: 2000 }])
    expect(balance.monthIn).toEqual([])
    expect(balance.monthOut).toEqual([{ currency: 'RUB', amount: 3000 }])
  })

  it('moves money between buckets on transfer', () => {
    const snapshot = computeLedger(
      [family, savings],
      [txn('income', family.id, 10000, '2026-07-01'), txn('transfer', family.id, 2500, '2026-07-02', { toBucketId: savings.id })],
    )

    expect(snapshot.balances.find((b) => b.bucket.id === family.id)?.totals).toEqual([{ currency: 'RUB', amount: 7500 }])
    expect(snapshot.balances.find((b) => b.bucket.id === savings.id)?.totals).toEqual([{ currency: 'RUB', amount: 2500 }])
  })

  it('applies signed adjustments', () => {
    const snapshot = computeLedger(
      [savings],
      [txn('adjustment', savings.id, 100000, '2026-07-01'), txn('adjustment', savings.id, -1500, '2026-07-10')],
    )

    expect(snapshot.balances[0].totals).toEqual([{ currency: 'RUB', amount: 98500 }])
  })

  it('tracks currencies separately inside one bucket', () => {
    const snapshot = computeLedger(
      [alena],
      [
        txn('income', alena.id, 50000, '2026-07-01'),
        txn('income', alena.id, 300, '2026-07-01', { currency: 'USD' }),
        txn('expense', alena.id, 100, '2026-07-02', { currency: 'USD' }),
      ],
    )

    expect(snapshot.balances[0].totals).toEqual([
      { currency: 'RUB', amount: 50000 },
      { currency: 'USD', amount: 200 },
    ])
  })

  it('reports month in/out for the requested month only', () => {
    const snapshot = computeLedger(
      [alena],
      [
        txn('income', alena.id, 40000, '2026-06-15'),
        txn('income', alena.id, 45000, '2026-07-15'),
        txn('expense', alena.id, 9000, '2026-07-16'),
      ],
      '2026-07',
    )

    const balance = snapshot.balances[0]
    expect(balance.totals).toEqual([{ currency: 'RUB', amount: 76000 }])
    expect(balance.monthIn).toEqual([{ currency: 'RUB', amount: 45000 }])
    expect(balance.monthOut).toEqual([{ currency: 'RUB', amount: 9000 }])
  })

  it('summarizes the month across buckets, leaving business money out', () => {
    const snapshot = computeLedger(
      [alena, family, business],
      [
        txn('income', alena.id, 80000, '2026-07-01'),
        txn('income', family.id, 500, '2026-07-02', { currency: 'USD' }),
        txn('funding', business.id, 20000, '2026-07-03'),
        txn('expense', family.id, 12000, '2026-07-04'),
        txn('expense', business.id, 5000, '2026-07-05'),
        txn('transfer', alena.id, 9000, '2026-07-06', { toBucketId: family.id }),
        txn('income', alena.id, 70000, '2026-06-15'),
      ],
      '2026-07',
    )

    // Funding and business expenses stay out; June income stays out; transfers are not income or spending.
    expect(snapshot.monthIncome).toEqual([
      { currency: 'RUB', amount: 80000 },
      { currency: 'USD', amount: 500 },
    ])
    expect(snapshot.monthSpending).toEqual([{ currency: 'RUB', amount: 12000 }])
  })

  it('hides archived buckets', () => {
    const archived = { ...bucket('b_old', 'Old', 'spending'), archived: true }
    const snapshot = computeLedger([alena, archived], [txn('income', archived.id, 1000, '2026-07-01')])

    expect(snapshot.balances.map((balance) => balance.bucket.id)).toEqual([alena.id])
  })
})

describe('monthFlowTotals', () => {
  const moon = bucket('b_moon', 'Moon', 'spending', 'moon')
  const all = [moon, alena, family, business]
  const transactions = [
    txn('income', moon.id, 100000, '2026-07-01'),
    txn('income', alena.id, 60000, '2026-07-02'),
    txn('income', family.id, 5000, '2026-07-02'),
    txn('funding', business.id, 20000, '2026-07-03'),
    txn('expense', moon.id, 8000, '2026-07-04'),
    txn('expense', family.id, 3000, '2026-07-04'),
    txn('expense', business.id, 5000, '2026-07-05'),
    txn('income', moon.id, 999, '2026-06-15'),
  ]

  it('totals everyone when no owners are given', () => {
    const totals = monthFlowTotals(all, transactions, '2026-07', null)
    // Moon + Alena + Family income; business funding excluded; June excluded.
    expect(totals.income).toEqual([{ currency: 'RUB', amount: 165000 }])
    // Moon + Family expenses; business expense excluded.
    expect(totals.spending).toEqual([{ currency: 'RUB', amount: 11000 }])
  })

  it('narrows to the viewer plus shared, leaving the partner out', () => {
    const totals = monthFlowTotals(all, transactions, '2026-07', ['moon', 'shared'])
    // Moon (100000) + Family (5000); Alena's 60000 excluded.
    expect(totals.income).toEqual([{ currency: 'RUB', amount: 105000 }])
    // Moon (8000) + Family (3000).
    expect(totals.spending).toEqual([{ currency: 'RUB', amount: 11000 }])
  })
})

describe('month insights', () => {
  const moon = bucket('b_moon', 'Moon', 'spending', 'moon')
  const buckets = [alena, family, business, savings, moon]
  const transactions = [
    txn('income', 'b_alena', 12000, '2026-07-02'),
    txn('income', 'b_moon', 5000, '2026-08-13'),
    txn('expense', 'b_family', 4800, '2026-07-04', { categoryId: 'c_util' }),
    txn('expense', 'b_family', 1200, '2026-08-04', { categoryId: 'c_util' }),
    txn('expense', 'b_alena', 700, '2026-08-05', { categoryId: 'c_food' }),
    txn('expense', 'b_moon', 300, '2026-08-06'),
    txn('expense', 'b_biz', 9000, '2026-08-06', { categoryId: 'c_util' }),
    txn('funding', 'b_biz', 16000, '2026-08-01'),
    txn('transfer', 'b_alena', 2000, '2026-08-07', { toBucketId: 'b_save' }),
    txn('expense', 'b_family', 50, '2026-08-08', { currency: 'USD', categoryId: 'c_food' }),
  ]

  it('builds a trend that matches the month totals for every month', () => {
    const trend = monthTrend(buckets, transactions, '2026-08', 3, null, 'RUB')

    expect(trend.map((row) => row.monthKey)).toEqual(['2026-06', '2026-07', '2026-08'])
    for (const row of trend) {
      const totals = monthFlowTotals(buckets, transactions, row.monthKey, null)
      expect(row.income).toBe(totals.income.find((item) => item.currency === 'RUB')?.amount ?? 0)
      expect(row.spending).toBe(totals.spending.find((item) => item.currency === 'RUB')?.amount ?? 0)
    }
    expect(trend[2]).toEqual({ monthKey: '2026-08', income: 5000, spending: 2200 })
  })

  it('narrows the trend to an owner plus shared buckets', () => {
    const trend = monthTrend(buckets, transactions, '2026-08', 1, ['alena', 'shared'], 'RUB')

    expect(trend).toEqual([{ monthKey: '2026-08', income: 0, spending: 1900 }])
  })

  it('splits spending by category without business money or other currencies', () => {
    const byCategory = spendingByCategory(buckets, transactions, '2026-08', null, 'RUB')

    expect(Object.fromEntries(byCategory)).toEqual({ c_util: 1200, c_food: 700, '': 300 })
  })

  it('lists currencies with activity, most used first', () => {
    expect(activeCurrencies(transactions, ['2026-08'])).toEqual(['RUB', 'USD'])
    expect(activeCurrencies(transactions, ['2026-06'])).toEqual([])
  })

  it('walks month keys across a year boundary', () => {
    expect(monthKeysEndingAt('2026-02', 4)).toEqual(['2025-11', '2025-12', '2026-01', '2026-02'])
  })
})

describe('compareNewestFirst', () => {
  const row = (id: string, date: string, createdAt: string) => ({ id, date, createdAt })

  it('puts newer dates first, and within a day the latest-entered entry on top', () => {
    const rows = [
      row('a', '2026-11-05', '2026-11-05T09:00:00.000Z'),
      row('b', '2026-11-06', '2026-11-06T08:00:00.000Z'),
      row('c', '2026-11-05', '2026-11-05T18:00:00.000Z'),
      row('d', '2026-11-05', '2026-11-17T12:00:00.000Z'), // backdated, entered later
    ]
    expect(rows.sort(compareNewestFirst).map((r) => r.id)).toEqual(['b', 'd', 'c', 'a'])
  })

  it('is stable for identical timestamps', () => {
    const rows = [row('x', '2026-11-05', '2026-11-05T09:00:00.000Z'), row('y', '2026-11-05', '2026-11-05T09:00:00.000Z')]
    expect(rows.sort(compareNewestFirst).map((r) => r.id)).toEqual(['y', 'x'])
  })
})
