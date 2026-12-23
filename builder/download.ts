/** Milliseconds without a single byte before a connection counts as lost. */
const IDLE_LIMIT = 30_000;
/** Attempts in a row without any progress before giving up. */
const MAX_FAILURES = 6;

class RefusedError extends Error {
  override name = 'RefusedError';
}

export interface DownloadOptions {
  /** Milliseconds before the first retry. It doubles with every failure in a row. */
  retryDelay: number;
  idleLimit?: number;
}

/**
 * Downloads a file as one stream of chunks. When the connection breaks or goes silent, it
 * continues from the last byte received: the largest files have more than 2 GB.
 */
export async function* download(url: string, options: DownloadOptions): AsyncGenerator<Uint8Array> {
  const { retryDelay, idleLimit = IDLE_LIMIT } = options;
  let offset = 0;
  let failures = 0;
  for (;;) {
    const connection = new AbortController();
    const lost = () => connection.abort(new Error('The connection went silent'));
    let idle = setTimeout(lost, idleLimit);
    try {
      const headers: Record<string, string> = offset > 0 ? { range: `bytes=${offset}-` } : {};
      const response = await fetch(url, { headers, signal: connection.signal });
      const { status } = response;
      if (status >= 400 && status < 500 && status !== 429)
        throw new RefusedError(`The archive answered HTTP ${status} for ${url}`);
      if (status !== (offset > 0 ? 206 : 200) || !response.body)
        throw new Error(`The archive answered HTTP ${status} for ${url}`);
      for await (const chunk of response.body) {
        clearTimeout(idle); // a slow reader is not a lost connection
        offset += chunk.length;
        failures = 0;
        yield chunk;
        idle = setTimeout(lost, idleLimit);
      }
      return;
    } catch (error) {
      if (error instanceof RefusedError || ++failures === MAX_FAILURES) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelay * 2 ** (failures - 1)));
    } finally {
      clearTimeout(idle);
      connection.abort();
    }
  }
}
