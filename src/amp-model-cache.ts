import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AmpModeOption } from './amp-modes.js';

const RETRY_MS = 30_000;
const MAX_STALE_MS = 24 * 60 * 60_000;

/** Stable across OAuth token renewals. Never put account identifiers in filenames. */
export async function modelCacheFile(directory: string | false | undefined, command: string, args: readonly string[], cwd: string) {
  if (directory === false) return undefined;
  try {
    const server = new URL(process.env.AMP_URL || 'https://ampcode.com/').href;
    let account = process.env.AMP_API_KEY;
    if (!account) {
      const data = process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share');
      const accounts: unknown = JSON.parse(await readFile(path.join(data, 'amp', 'accounts.json'), 'utf8'));
      const active = accounts && typeof accounts === 'object' && Reflect.get(accounts, 'active');
      const user: unknown = active && typeof active === 'object' && Reflect.get(active, server);
      if (typeof user !== 'string' || !user) return undefined;
      account = user;
    }
    const key = createHash('sha256').update(JSON.stringify([server, account, command, args, cwd])).digest('hex');
    const root = directory ?? path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), '.cache'), 'amp-acp', 'models');
    return path.join(root, `${key}.json`);
  } catch {
    return undefined;
  }
}

async function save(file: string, value: unknown) {
  const temp = `${file}.${randomUUID()}`;
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temp, file);
  } catch {
    await rm(temp, { force: true }).catch(() => {});
  }
}

export async function loadModels(file: string | undefined, ttl: number, now: () => number,
  parse: (output: string) => AmpModeOption[], fetchModels: () => Promise<string>) {
  let previous: AmpModeOption[] = [];
  let fetchedAt = 0;
  if (file) {
    try {
      const raw = await readFile(file, 'utf8');
      const snapshot: unknown = JSON.parse(raw);
      const stamp: unknown = snapshot && typeof snapshot === 'object' && Reflect.get(snapshot, 'fetchedAt');
      if (typeof stamp === 'number' && stamp <= now() && now() - stamp < MAX_STALE_MS) {
        previous = parse(raw);
        fetchedAt = stamp;
        if (now() - stamp < ttl) return { models: previous, stale: false };
      }
    } catch { /* Missing and malformed snapshots are cache misses. */ }
    const failedAt = Number(await readFile(`${file}.failed`, 'utf8').catch(() => ''));
    if (failedAt > fetchedAt && failedAt <= now() && now() - failedAt < RETRY_MS) {
      return { models: previous, stale: true };
    }
  }
  try {
    const models = parse(await fetchModels());
    if (file) await save(file, { fetchedAt: now(), models: models.map(({ key, label, description, cliModel }) => ({
      id: key, name: label, summary: description, available: true, ...cliModel,
    })) });
    return { models, stale: false };
  } catch {
    // Independent failure timestamps cannot overwrite a concurrent successful catalog.
    if (file) await save(`${file}.failed`, now());
    return { models: previous, stale: true };
  }
}
