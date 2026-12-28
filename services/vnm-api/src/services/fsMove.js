import { rename, cp, rm } from 'node:fs/promises';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Atomic rename with brief retries for Windows/Defender/Docker-bind transient
 * locks (EPERM / EBUSY), and copy+remove fallback for cross-device moves (EXDEV).
 */
export async function renameWithRetry(from, to, { retries = 6, delayMs = 120 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = err?.code;
      if (code === 'EXDEV') {
        await cp(from, to, { recursive: true, force: false });
        await rm(from, { recursive: true, force: true });
        return;
      }
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < retries) {
        await sleep(delayMs * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}
