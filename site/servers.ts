import { createRpc, type Rpc, type StaticDirectory, staticDirectory } from '../src/index.ts';

export type NetworkName = 'mainnet' | 'testnet';

export interface Servers {
  rpc: Rpc;
  directory: StaticDirectory;
  horizon: string;
}

const servers = (network: NetworkName, rpc: string, horizon: string): Servers => ({
  rpc: createRpc(rpc),
  directory: staticDirectory(new URL(network, document.baseURI).href),
  horizon,
});

export const SERVERS: Record<NetworkName, Servers> = {
  mainnet: servers('mainnet', 'https://mainnet.sorobanrpc.com', 'https://horizon.stellar.org'),
  testnet: servers(
    'testnet',
    'https://soroban-testnet.stellar.org',
    'https://horizon-testnet.stellar.org',
  ),
};
