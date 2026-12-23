import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const LOCAL_ORIGIN = 'http://folder.invalid';

/** A `fetch` that serves a local folder, to read a directory before it is published. */
export const folderFetch =
  (root: string): typeof fetch =>
  async (url) => {
    try {
      const file = await readFile(path.join(root, new URL(String(url)).pathname));
      return new Response(file);
    } catch {
      return new Response(null, { status: 404 });
    }
  };
