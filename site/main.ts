import { type AccountBalances, type Balance, getAllBalances } from '../src/index.ts';
import { decodeAccountId } from '../src/strkey.ts';
import { byId, h } from './dom.ts';
import {
  activeAccount,
  compareWithHorizon,
  FIXED_LIST_SIZE,
  lyingDirectory,
  popularAssets,
} from './queries.ts';
import { balanceTable, count, sum, tally } from './render.ts';
import { type NetworkName, SERVERS } from './servers.ts';

const form = byId<HTMLFormElement>('form');
const field = byId<HTMLInputElement>('account');
const problem = byId('problem');
const result = byId('result');
const randomButton = byId<HTMLButtonElement>('random');
const submitButton = form.querySelector<HTMLButtonElement>('[type=submit]') as HTMLButtonElement;

const idOf = (balance: Balance) =>
  balance.type === 'asset' ? balance.asset : `pool#${balance.poolId}`;
const network = () => new FormData(form).get('network') as NetworkName;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Only the newest request may write on the page. */
let currentRun = 0;

interface Findings {
  account: AccountBalances;
  /** What a wallet with a fixed list of assets would find. */
  fixedList: Set<string>;
}

function headline(account: AccountBalances, lied: boolean): [title: string, text: string] {
  const { expected, found } = account.entries;
  if (account.complete)
    return [
      'Complete',
      expected === 0
        ? 'The ledger says that this account owns nothing except lumens.'
        : `The ledger counts ${count(expected, 'entry', 'entries')} in this account, and all of them were found.`,
    ];
  const cause = lied
    ? 'The directory hid one, and the count gave it away.'
    : 'What is left may be an open offer, which is not a balance, or an asset newer than the directory. Do not show this list as final.';
  return [
    `${count(account.missing, 'entry', 'entries')} missing`,
    `The ledger counts ${expected} and only ${found} were found. ${cause}`,
  ];
}

function lessonOf({ account, fixedList }: Findings): string {
  const missed = account.balances.filter((balance) => !fixedList.has(idOf(balance)));
  if (missed.length === 0)
    return `A wallet that asks for the ${FIXED_LIST_SIZE} most held assets would find these balances too, but it could not know that the list is complete.`;
  const withMoney = missed.filter((balance) => balance.units > 0n).length;
  const total = count(missed.length, 'balance');
  const money =
    withMoney === missed.length
      ? missed.length === 1
        ? ', and it is not empty'
        : ', and none of them is empty'
      : withMoney > 0
        ? `, ${withMoney} of them not empty`
        : '';
  return `A wallet that asks for the ${FIXED_LIST_SIZE} most held assets would miss ${total}${money}. It would show no error.`;
}

function horizonButton(findings: Findings, name: NetworkName): HTMLElement {
  const holder = h('span', {});
  const button = h('button', { class: 'secondary', type: 'button' }, 'Compare with Horizon');
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const answer = await compareWithHorizon(findings.account, SERVERS[name]);
      const same = answer.onlyHere === 0 && answer.onlyInHorizon === 0;
      holder.replaceChildren(
        same
          ? `Horizon lists the same ${count(answer.total, 'balance')}.`
          : `Horizon lists ${count(answer.total, 'balance')}: ${answer.onlyInHorizon} are not here, ${answer.onlyHere} are only here.`,
      );
    } catch (error) {
      button.disabled = false;
      holder.append(` ${messageOf(error)}`);
    }
  });
  holder.append(button);
  return holder;
}

function show(findings: Findings, name: NetworkName, honest?: Findings): void {
  const { account, fixedList } = findings;
  const lied = honest !== undefined;
  const [title, text] = headline(account, lied);
  const missed = account.balances.filter((balance) => !fixedList.has(idOf(balance)));
  const usual = account.balances.filter((balance) => fixedList.has(idOf(balance)));

  const lie = h('button', { class: 'secondary', type: 'button' }, 'Make the directory hide one');
  lie.addEventListener('click', async () => {
    lie.disabled = true;
    const target = missed[0] ?? usual[0];
    if (!target) return;
    const run = ++currentRun;
    const { rpc, directory } = SERVERS[name];
    try {
      const cheated = await getAllBalances(account.accountId, {
        rpc,
        directory: lyingDirectory(directory, idOf(target)),
        catchUp: false,
      });
      if (run === currentRun && cheated.exists)
        show({ account: cheated, fixedList }, name, findings);
    } catch (error) {
      lie.disabled = false;
      problem.textContent = messageOf(error);
    }
  });
  const honestAgain = h(
    'button',
    { class: 'secondary', type: 'button', onclick: () => honest && show(honest, name) },
    'Use the real directory again',
  );

  result.dataset.state = account.complete ? 'complete' : 'incomplete';
  result.replaceChildren(
    h('h2', {}, title),
    h('p', {}, text),
    tally(account),
    sum(account),
    ...account.warnings.map((warning) => h('p', { class: 'note' }, `${warning}.`)),
    h(
      'div',
      { class: 'tools' },
      lied ? honestAgain : account.complete && account.balances.length > 0 && lie,
      !lied && horizonButton(findings, name),
    ),
    ...(lied
      ? []
      : [
          account.balances.length > 0 && h('p', { class: 'lesson' }, lessonOf(findings)),
          missed.length > 0 && balanceTable('Not in the fixed list', missed),
          balanceTable(
            missed.length > 0 ? 'Also in the fixed list' : 'Balances',
            usual,
            account.native.amount,
          ),
          h(
            'p',
            { class: 'note' },
            `Values from ledger ${account.ledger.toLocaleString('en-US')}, read through Stellar RPC.`,
          ),
        ].filter((child) => child !== false)),
  );
}

async function check(accountId: string, name: NetworkName): Promise<void> {
  const run = ++currentRun;
  problem.textContent = '';
  try {
    decodeAccountId(accountId);
  } catch {
    result.hidden = true;
    problem.textContent = accountId
      ? 'That is not a valid account ID. It has 56 characters and starts with G.'
      : 'Paste an account ID first, or pick an active one.';
    field.focus();
    return;
  }
  history.replaceState(null, '', `#${name}/${accountId}`); // after #, so no server sees it
  result.hidden = false;
  result.dataset.state = 'loading';
  result.replaceChildren(h('h2', {}, 'Reading the ledger…'));
  submitButton.disabled = true;
  const { rpc, directory } = SERVERS[name];
  try {
    const [account, fixed] = await Promise.all([
      getAllBalances(accountId, { rpc, directory, catchUp: false }),
      popularAssets(name, SERVERS[name]).then((knownAssets) =>
        getAllBalances(accountId, { rpc, knownAssets }),
      ),
    ]);
    if (run !== currentRun) return;
    if (!account.exists) {
      result.dataset.state = 'none';
      result.replaceChildren(
        h('h2', {}, 'There is no such account'),
        h('p', {}, `It does not exist on ${name}. It may live on the other network.`),
      );
      return;
    }
    const fixedList = new Set(fixed.exists ? fixed.balances.map(idOf) : []);
    show({ account, fixedList }, name);
    if (account.complete) return;
    // Show what is known at once, then spend the time that newer entries take to be found.
    const searching = h('p', { class: 'note' }, 'Looking for newer entries in recent activity…');
    result.querySelector('.sum')?.after(searching);
    const updated = await getAllBalances(accountId, { rpc, directory });
    if (run === currentRun && updated.exists) show({ account: updated, fixedList }, name);
  } catch (error) {
    if (run !== currentRun) return;
    result.hidden = true;
    problem.textContent = `The network did not answer: ${messageOf(error)}. Try again in a moment.`;
  } finally {
    if (run === currentRun) submitButton.disabled = false;
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  field.value = field.value.trim();
  check(field.value, network());
});

randomButton.addEventListener('click', async () => {
  randomButton.disabled = true;
  problem.textContent = '';
  try {
    const name = network();
    field.value = await activeAccount(SERVERS[name]);
    await check(field.value, name);
  } catch (error) {
    problem.textContent = messageOf(error);
  } finally {
    randomButton.disabled = false;
  }
});

async function showFreshness(): Promise<void> {
  const lines = await Promise.all(
    (['mainnet', 'testnet'] as const).map(async (name) => {
      const { ledger, builtAt, accounts, bytes } = await SERVERS[name].directory.manifest();
      const when = new Date(builtAt).toLocaleString('en-US', {
        dateStyle: 'medium',
        timeStyle: 'short',
      });
      const label = name === 'mainnet' ? 'Mainnet' : 'Testnet';
      return `${label}: ${count(accounts, 'account')} in ${Math.round(bytes / 1e6)} MB, from ledger ${ledger.toLocaleString('en-US')}, built ${when}.`;
    }),
  );
  byId('freshness').textContent = `Directories in use. ${lines.join(' ')}`;
}

/** `#mainnet/G...` opens a result directly. */
function openFromAddress(): void {
  const [, name, accountId] = /^#(mainnet|testnet)\/(G[A-Z2-7]{55})$/.exec(location.hash) ?? [];
  if (!name || !accountId) return;
  const choice = form.querySelector<HTMLInputElement>(`[value=${name}]`);
  if (choice) choice.checked = true;
  field.value = accountId;
  check(accountId, name as NetworkName);
}

addEventListener('hashchange', openFromAddress);
openFromAddress();
showFreshness().catch(() => {});
