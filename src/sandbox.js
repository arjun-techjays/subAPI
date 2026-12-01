import { appendFileSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

/** Creates sandbox/{work,logs} and removes work directories left behind by a killed gateway.
 * Call once at startup, before the server accepts requests. Returns how many were removed. */
export async function prepareSandbox(dir) {
  const work = join(dir, 'work');
  await mkdir(work, { recursive: true, mode: 0o700 });
  await mkdir(join(dir, 'logs'), { recursive: true, mode: 0o700 });
  const leftovers = (await readdir(work)).filter(name => name.startsWith('req-'));
  await Promise.all(leftovers.map(name => rm(join(work, name), { recursive: true, force: true })));
  return leftovers.length;
}

/** Logger that prints each entry and appends it to sandbox/logs/gateway-YYYY-MM-DD.jsonl.
 * Synchronous appends so lines survive a hard kill. Entries never contain prompts or output. */
export function sandboxLogger(dir, print = line => console.log(line)) {
  return entry => {
    const time = new Date().toISOString();
    const line = JSON.stringify({ time, ...entry });
    print(line);
    try { appendFileSync(join(dir, 'logs', `gateway-${time.slice(0, 10)}.jsonl`), `${line}\n`, { mode: 0o600 }); }
    catch (error) { console.error(`SubAPI could not write its log file: ${error.code ?? error.message}`); }
  };
}
