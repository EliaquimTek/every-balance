/** Calls one Stellar RPC method and returns its `result`. */
export type Rpc = <Result>(method: string, params: object) => Promise<Result>;

export interface RpcOptions {
  /** Extra headers, for example the API key of your provider. */
  headers?: Record<string, string>;
  /** Attempts after the first one when the server is busy. Default: 5. */
  retries?: number;
  /** Milliseconds before a request is abandoned. Default: 20 000. */
  timeout?: number;
  fetch?: typeof fetch;
}

/** The server understood the request and answered with an error. */
export class RpcError extends Error {
  override name = 'RpcError';
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const LONGEST_WAIT = 30_000;

const isBusy = (status: number) => status === 429 || status >= 500;

/** How long to wait: what the server asks for, or twice as long as the last time. */
function delayBefore(attempt: number, response: Response): number {
  const asked = Number(response.headers.get('retry-after')) * 1_000;
  const backoff = 500 * 2 ** attempt * (0.75 + Math.random() / 2);
  return asked > 0 ? Math.min(asked, LONGEST_WAIT) + Math.random() * 500 : backoff;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Creates a client for a Stellar RPC server that waits and retries when it is rate limited. */
export function createRpc(url: string, options: RpcOptions = {}): Rpc {
  const { headers, retries = 5, timeout = 20_000 } = options;
  const request = options.fetch ?? globalThis.fetch.bind(globalThis);

  return async <Result>(method: string, params: object): Promise<Result> => {
    for (let attempt = 0; ; attempt++) {
      const response = await request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(timeout),
      });
      if (isBusy(response.status) && attempt < retries) {
        await response.body?.cancel();
        await sleep(delayBefore(attempt, response));
        continue;
      }
      if (!response.ok) throw new Error(`Stellar RPC answered HTTP ${response.status}`);
      const body = await response.json();
      if (body.error) throw new RpcError(body.error.code, body.error.message);
      return body.result as Result;
    }
  };
}
