import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { address, createDefaultRpcTransport, createSolanaRpcFromTransport } from '@solana/kit';
import { createStarbaseInventory } from './c4-starbase-inventory.js';
import { DAY_MS, INVENTORY_PAGE_SIZE, isUtcDate } from './c4-inventory-collector-sync.js';
import { createMiningReferenceData } from './c4-mining-geography.mjs';

const RETRY_INTERVAL_MS = 5 * 60_000;
const CAPTURE_INTERVAL_MS = 60 * 60_000;

export function createInventoryCollector({ database, profiles, token, loadInventory, logger = console }) {
  const inventory = createStarbaseInventory(database);
  const today = () => new Date().toISOString().slice(0, 10);
  database.exec('CREATE TABLE IF NOT EXISTS inventory_collector_start (profile TEXT PRIMARY KEY, day TEXT NOT NULL)');
  const initialize = database.prepare('INSERT OR IGNORE INTO inventory_collector_start VALUES (?, ?)');
  const readStart = database.prepare('SELECT day FROM inventory_collector_start WHERE profile = ?');
  const starts = new Map(profiles.map(profile => {
    initialize.run(profile, today());
    return [profile, readStart.get(profile).day];
  }));
  const digest = value => createHash('sha256').update(value).digest();
  const credentials = digest(`Bearer ${token}`);
  let stopping = false;
  let polling;
  let lastCoverageDay;

  function missedDays(profile, day) {
    const expected = Math.max(0, (Date.parse(day) - Date.parse(starts.get(profile))) / DAY_MS);
    const captured = inventory.dates(profile).filter(date => date >= starts.get(profile) && date < day).length;
    return expected - captured;
  }

  function poll() {
    if (stopping || polling) return polling;
    const day = today();
    if (day !== lastCoverageDay) {
      for (const profile of profiles) {
        const missing = missedDays(profile, day);
        if (missing > 0) logger.warn(`${profile} is missing Inventory snapshots for ${missing} completed UTC day(s).`);
      }
      lastCoverageDay = day;
    }
    polling = Promise.all(profiles.map(async profile => {
      try {
        const capture = inventory.capture(profile, () => loadInventory(profile), { maxAgeMs: CAPTURE_INTERVAL_MS });
        if (capture) {
          await capture;
          if (!stopping) logger.info(`Saved Inventory for ${profile} at ${inventory.latest(profile)?.checkedAt}.`);
        }
      } catch (error) {
        logger.warn(`Inventory capture failed for ${profile}. Retrying in five minutes. ${error.message}`);
      }
    })).finally(() => { polling = null; });
    return polling;
  }

  const server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    let url;
    try { url = new URL(request.url, 'http://127.0.0.1'); } catch { response.writeHead(400).end(); return; }
    if (url.pathname !== '/inventory') { response.writeHead(404).end(); return; }
    if (request.method !== 'GET') { response.writeHead(405, { Allow: 'GET' }).end(); return; }
    if (!timingSafeEqual(credentials, digest(request.headers.authorization ?? ''))) {
      response.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }
    const profile = url.searchParams.get('profile');
    const after = url.searchParams.get('after') ?? '';
    if (!starts.has(profile)) { response.writeHead(404).end(); return; }
    if (after && !isUtcDate(after)) { response.writeHead(400).end(); return; }
    try {
      const snapshots = inventory.list(profile, after, INVENTORY_PAGE_SIZE + 1);
      const body = JSON.stringify({
        version: 1,
        profile,
        startedOn: starts.get(profile),
        latestAt: inventory.latest(profile)?.checkedAt ?? null,
        missedDays: missedDays(profile, today()),
        snapshots: snapshots.slice(0, INVENTORY_PAGE_SIZE),
        more: snapshots.length > INVENTORY_PAGE_SIZE,
      });
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
    } catch (error) {
      logger.error(`Inventory history request failed. ${error.message}`);
      response.writeHead(500).end();
    }
  });

  return {
    server,
    poll,
    stop() {
      stopping = true;
      inventory.dispose();
      return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

async function main(configPath) {
  if (!configPath) throw Error('Usage: npm run inventory:collector -- /path/to/collector.json');
  const file = resolve(configPath);
  const { profiles, token, port = 8789, databasePath = 'inventory-collector.sqlite' } =
    JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(profiles) || !profiles.length || new Set(profiles).size !== profiles.length) {
    throw Error('Set profiles to your distinct public C4 player profile addresses.');
  }
  const configuredProfiles = profiles.map(address);
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,}$/.test(token)) {
    throw Error('Set token to a random secret of at least 32 letters, digits, hyphens or underscores.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Set port to a valid TCP port.');
  if (typeof databasePath !== 'string' || !databasePath) throw Error('Set databasePath to a SQLite file.');

  const databaseFile = resolve(dirname(file), databasePath);
  process.umask(0o077);
  await mkdir(dirname(databaseFile), { recursive: true });
  const database = new DatabaseSync(databaseFile);
  const transport = createDefaultRpcTransport({ url: 'https://testnet-rpc.z.ink' });
  const rpc = createSolanaRpcFromTransport(request => {
    const timeout = AbortSignal.timeout(30_000);
    return transport({ ...request, signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout });
  });
  const referenceData = createMiningReferenceData({ rpc });
  const collector = createInventoryCollector({ database, profiles: configuredProfiles, token,
    loadInventory: referenceData.loadStarbaseInventory });
  await new Promise((resolve, reject) => {
    collector.server.once('error', reject);
    collector.server.listen(port, '127.0.0.1', resolve);
  });
  console.info(`Inventory collector listening on 127.0.0.1:${port}.`);
  const timer = setInterval(() => { void collector.poll(); }, RETRY_INTERVAL_MS);
  const stop = async () => {
    clearInterval(timer);
    await collector.stop();
    referenceData.dispose();
    database.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  void collector.poll();
}

if (import.meta.main) {
  main(process.argv[2]).catch(error => {
    console.error(`Inventory collector failed to start. ${error.message}`);
    process.exitCode = 1;
  });
}
