import type { AccountBalances, Balance } from '../src/index.ts';
import { h } from './dom.ts';

const ROWS_SHOWN = 12;
const number = new Intl.NumberFormat('en-US');
export const count = (value: number, one: string, many = `${one}s`) =>
  `${number.format(value)} ${value === 1 ? one : many}`;

/** 1234567.8900000 → 1,234,567.89 */
function amount(value: string): string {
  const [whole = '0', decimals = ''] = value.split('.');
  const rest = decimals.replace(/0+$/, '');
  return BigInt(whole).toLocaleString('en-US') + (rest ? `.${rest}` : '');
}

const shorten = (text: string) => `${text.slice(0, 8)}…${text.slice(-8)}`;

/** One cell for every entry that the ledger counts. Pool shares are two entries wide. */
export function tally({ entries }: AccountBalances): HTMLElement {
  const { expected, found, poolShares } = entries;
  const singles = found - 2 * poolShares;
  const cells = [
    ...Array.from({ length: singles }, () => ''),
    ...Array.from({ length: poolShares }, () => 'double'),
    ...Array.from({ length: Math.max(0, expected - found) }, () => 'missing'),
  ];
  const step = Math.min(18, 450 / Math.max(1, cells.length));
  const size = expected > 400 ? ' crowded' : expected > 90 ? ' many' : '';
  return h(
    'div',
    { class: `tally${size}`, role: 'img', 'aria-label': `${found} of ${expected} entries found` },
    ...cells.map((kind, i) => h('i', { class: kind, style: `--delay:${Math.round(i * step)}ms` })),
  );
}

/** The addition that proves the answer, with the numbers of this account. */
export function sum({ entries }: AccountBalances): HTMLElement {
  const { signers, trustlines, poolShares, offers, data, found, expected } = entries;
  const parts = [
    signers > 0 && count(signers, 'extra signer'),
    trustlines > 0 && count(trustlines, 'asset'),
    poolShares > 0 && `2 × ${count(poolShares, 'pool share')}`,
    offers > 0 && count(offers, 'offer'),
    data > 0 && count(data, 'data entry', 'data entries'),
  ].filter(Boolean);
  return h(
    'p',
    { class: 'sum' },
    parts.length > 0 && `${parts.join(' + ')} = `,
    h('b', {}, `${number.format(found)} found`),
    ', and the ledger counts ',
    h('b', {}, number.format(expected)),
    '.',
  );
}

function row(balance: Balance): HTMLElement {
  const isAsset = balance.type === 'asset';
  return h(
    'tr',
    { class: balance.units === 0n ? 'empty' : undefined },
    h(
      'th',
      { scope: 'row' },
      isAsset ? balance.code : 'Pool shares',
      h(
        'small',
        { title: isAsset ? balance.issuer : balance.poolId },
        shorten(isAsset ? balance.issuer : balance.poolId),
      ),
    ),
    h('td', {}, amount(balance.amount)),
  );
}

/** A table that starts short and opens on request. */
export function balanceTable(title: string, balances: Balance[], native?: string): HTMLElement {
  const sorted = balances.toSorted((a, b) => Number(b.units > 0n) - Number(a.units > 0n));
  const body = h(
    'tbody',
    {},
    native !== undefined &&
      h(
        'tr',
        {},
        h('th', { scope: 'row' }, 'XLM', h('small', {}, 'native')),
        h('td', {}, amount(native)),
      ),
    ...sorted.slice(0, ROWS_SHOWN).map(row),
  );
  const table = h('table', {}, h('caption', {}, title), body);
  if (sorted.length <= ROWS_SHOWN) return table;
  const more = h(
    'button',
    {
      class: 'secondary more',
      type: 'button',
      onclick: () => {
        body.append(...sorted.slice(ROWS_SHOWN).map(row));
        more.remove();
      },
    },
    `Show ${count(sorted.length - ROWS_SHOWN, 'more balance')}`,
  );
  return h('div', {}, table, more);
}
