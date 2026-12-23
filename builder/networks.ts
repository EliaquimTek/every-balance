export interface Network {
  name: string;
  passphrase: string;
  /** Public history archive that every node of the network can write and verify. */
  archive: string;
}

export const NETWORKS: Record<string, Network> = {
  mainnet: {
    name: 'mainnet',
    passphrase: 'Public Global Stellar Network ; September 2015',
    archive: 'https://history.stellar.org/prd/core-live/core_live_001',
  },
  testnet: {
    name: 'testnet',
    passphrase: 'Test SDF Network ; September 2015',
    archive: 'https://history.stellar.org/prd/core-testnet/core_testnet_001',
  },
};
