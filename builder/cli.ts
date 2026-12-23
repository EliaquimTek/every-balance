import { availableParallelism } from 'node:os';
import { parseArgs } from 'node:util';
import { buildDirectory } from './build-directory.ts';
import { NETWORKS } from './networks.ts';

const USAGE = `Builds the static directory of a network from its public history archive.

  npm run directory -- --network testnet

  --network   mainnet or testnet
  --out       output folder (default: public/<network>)
  --ledger    checkpoint ledger to rebuild (default: the newest one)
  --cache     folder that keeps downloaded buckets between builds
  --threads   worker threads (default: one per processor, 8 at most)`;

const { values } = parseArgs({
  options: {
    network: { type: 'string' },
    out: { type: 'string' },
    ledger: { type: 'string' },
    cache: { type: 'string' },
    threads: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

const network = NETWORKS[values.network ?? ''];
if (values.help || !network) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 1);
}

const started = performance.now();
await buildDirectory({
  network,
  outDir: values.out ?? `public/${network.name}`,
  workDir: `.work/${network.name}`,
  threads: Number(values.threads ?? Math.min(8, availableParallelism())),
  ...(values.cache ? { cacheDir: values.cache } : {}),
  ...(values.ledger ? { ledger: Number(values.ledger) } : {}),
  log: (message) => {
    const seconds = ((performance.now() - started) / 1000).toFixed(1).padStart(6);
    console.log(`${seconds}s  ${message}`);
  },
});
