import { address, getBase58Decoder, signature } from '@solana/kit';
import { sage } from '@aephia/atlas-kit/bindings';
import { ZINK_PTR_GAME_ADDRESS, ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';
import { decodeRecord } from './c4-decoder.mjs';
import { projectFleetActivity } from './c4-fleet-activity.js';
import { createRecentFleetRoles } from './c4-recent-fleet-roles.mjs';
import { attachScanXp, createScanReceiptReader, createScanReceiptWatcher } from './c4-scanning-receipts.mjs';
import { createScanningSync } from './c4-scanning-sync.mjs';
import { createCraftingHistory } from './c4-crafting-history.mjs';
import { createCraftingBaseline } from './c4-crafting-baseline.mjs';
import { createCraftingProcessWatcher } from './c4-crafting-output.mjs';
import { createClaimStakeProcessing } from './c4-claim-stake-processing.mjs';
import { createActivityConsumption } from './c4-activity-consumption.mjs';

export const PTR_START_SLOT = 69_275_841;
const COMMITMENT = 'finalized';
const PTR_RPC_URL = 'https://testnet-rpc.z.ink';
const FLEET_DISCRIMINATOR = getBase58Decoder().decode(sage.getFleetDiscriminatorBytes());
const TRANSACTION_BATCH_SIZE = 10;
const FLEET_HISTORY_MAX_AGE_MS = 5 * 60_000;
const FLEET_HISTORY_RETRY_MS = 60_000;
// Fixed Fleet label after the discriminator, header, addresses and faction fields.
const FLEET_LABEL_SLICE = { offset: 141, length: 64 };

function preserveLargeIntegers(_key, value, context) {
  if (typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context.source)) {
    return JSON.rawJSON(context.source);
  }
  return value;
}

export function createPtrRpc({ fetchRpc = fetch } = {}) {
  async function request(method, paramsList, batch) {
    const messages = paramsList.map((params, id) => ({ jsonrpc: '2.0', id, method, params }));
    const response = await fetchRpc(PTR_RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(batch ? messages : messages[0]),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw Error(`z.ink ${method} returned HTTP ${response.status}`);
    const payload = JSON.parse(await response.text(), preserveLargeIntegers);
    const replies = batch ? payload : [payload];
    if (!Array.isArray(replies)) throw Error(`Invalid z.ink ${method} batch response`);
    const byId = new Map(replies.map(reply => [reply.id, reply]));
    return messages.map(({ id }) => {
      const reply = byId.get(id);
      if (!reply || reply.error || !Object.hasOwn(reply, 'result')) {
        throw Error(`z.ink ${method}: ${reply?.error?.message ?? 'missing result'}`);
      }
      return reply;
    });
  }
  return {
    async call(method, params) {
      return (await request(method, [params], false))[0].result;
    },
    transactions(signatures) {
      return request('getTransaction', signatures.map(signature => [
        signature, { commitment: COMMITMENT, encoding: 'base64', maxSupportedTransactionVersion: 0 },
      ]), true);
    },
  };
}

export function ptrExplorerUrl(value) {
  const url = new URL(`https://explorer.solana.com/tx/${signature(value)}`);
  url.searchParams.set('cluster', 'custom');
  url.searchParams.set('customUrl', PTR_RPC_URL);
  return url.href;
}

async function discoverFleets(rpc, profile) {
  const accounts = await rpc.call('getProgramAccounts', [
    ZINK_PTR_PROGRAM_ADDRESSES.sage,
    {
      commitment: COMMITMENT,
      encoding: 'base64',
      dataSlice: FLEET_LABEL_SLICE,
      filters: [
        { memcmp: { offset: 0, bytes: FLEET_DISCRIMINATOR } },
        { memcmp: { offset: 10, bytes: ZINK_PTR_GAME_ADDRESS } },
        { memcmp: { offset: 42, bytes: profile } },
      ],
    },
  ]);
  return accounts.map(({ pubkey, account }) => {
    const data = account?.data;
    const bytes = data?.[1] === 'base64' ? Buffer.from(data[0], 'base64') : null;
    const label = bytes?.length === FLEET_LABEL_SLICE.length
      ? bytes.toString('utf8').split('\0', 1)[0].trim()
      : '';
    return { address: address(pubkey), label: label || null };
  });
}

async function readNewSignatures(rpc, fleet) {
  const rows = [];
  const limit = fleet.cursor ? 100 : 1000;
  let before;
  let head = null;
  while (true) {
    const page = await rpc.call('getSignaturesForAddress', [
      fleet.address, { commitment: COMMITMENT, limit, ...(before ? { before } : {}) },
    ]);
    if (!before && page.length) head = page[0].signature;
    for (const row of page) {
      if (row.signature === fleet.cursor) return { rows, head };
      if (row.slot < PTR_START_SLOT) {
        if (fleet.cursor) throw Error('z.ink history did not reach the saved fleet cursor');
        return { rows, head: rows.length ? head : null };
      }
      rows.push(row);
    }
    if (page.length < limit) {
      if (fleet.cursor) throw Error('z.ink history did not reach the saved fleet cursor');
      return { rows, head: rows.length ? head : null };
    }
    const last = page.at(-1).signature;
    if (last === before) throw Error('z.ink returned the same fleet history page twice');
    before = last;
  }
}

async function decodeEvidence(row, response) {
  const result = response.result;
  if (result?.slot !== row.slot || result.transaction?.[1] !== 'base64') {
    throw Error(`Finalized transaction ${row.signature} is unavailable or has a different slot`);
  }
  const responseText = JSON.stringify(response);
  const decoded = await decodeRecord({
    submission: { id: row.signature, signature: row.signature, wire: result.transaction[0] },
    responses: [{ response_text: responseText }],
  });
  const expected = row.err === null ? 'Success' : 'Failed';
  if (decoded.execution !== expected) throw Error(`Unable to verify transaction ${row.signature}`);
  return { signature: row.signature, slot: row.slot, responseText, decoded };
}

function sharesFleet(rows) {
  const seen = new Set();
  for (const tx of rows) {
    const addresses = new Set(tx.decoded.events.map(event => event.fleetAddress).filter(Boolean));
    for (const fleet of addresses) {
      if (seen.has(fleet)) return true;
      seen.add(fleet);
    }
  }
  return false;
}

async function resolveBlockOrder(rpc, store, profile, includePending = false, history = store.history(profile, includePending)) {
  const slots = new Map();
  for (const tx of history) {
    if (!slots.has(tx.slot)) slots.set(tx.slot, []);
    slots.get(tx.slot).push(tx);
  }
  // A block read is only needed when same-slot ordering can affect the same fleet.
  for (const [slot, rows] of slots) {
    if (rows.length < 2 || rows.every(tx => tx.block_index !== null) || !sharesFleet(rows)) continue;
    const block = await rpc.call('getBlock', [
      slot, { commitment: COMMITMENT, transactionDetails: 'signatures', rewards: false },
    ]);
    const order = block?.signatures;
    if (!Array.isArray(order) || rows.some(tx => !order.includes(tx.signature))) {
      throw Error(`Unable to verify transaction order in slot ${slot}`);
    }
    store.saveBlockOrder(profile, slot, order);
    const positions = new Map(order.map((signature, index) => [signature, index]));
    for (const row of rows) row.block_index = positions.get(row.signature);
  }
}

function projectFleetHistory(store, profile, history = store.history(profile)) {
  const fleetLabels = new Map(store.fleets(profile).map(fleet => [fleet.address, fleet.label]));
  const active = new Map();
  const instances = [];
  const transactions = [];
  for (const { signature, slot, decoded } of history) {
    const events = [];
    const instructions = decoded.events.slice().sort((a, b) =>
      a.instructionIndex - b.instructionIndex || (a.innerIndex ?? -1) - (b.innerIndex ?? -1));
    for (const event of instructions) {
      const fleet = event.fleetAddress;
      if (!fleetLabels.has(fleet)) continue;
      if (decoded.execution === 'Success' && event.action === 'CreateFleet') {
        const instance = {
          address: fleet, label: event.parameters.fleetLabel, creationSignature: signature,
          createdSlot: slot, createdAt: decoded.time, closedAt: null, closedSlot: null,
          closedSignature: null,
        };
        instances.push(instance);
        active.set(fleet, instance);
      }
      const instance = active.get(fleet);
      events.push({
        ...event, address: fleet, label: instance?.label ?? fleetLabels.get(fleet) ?? fleet,
        creationSignature: instance?.creationSignature ?? null, createdSlot: instance?.createdSlot ?? null,
      });
      if (decoded.execution === 'Success' && event.action === 'DisbandFleet' && instance) {
        instance.closedAt = decoded.time;
        instance.closedSlot = slot;
        instance.closedSignature = signature;
        active.delete(fleet);
      }
    }
    const scanFeeEligible = instructions.every(event => event.fleetAddress
      ? fleetLabels.has(event.fleetAddress)
      : event.program === 'ComputeBudget111111111111111111111111111111' ||
        (event.action === 'DrainSolVault' && event.innerIndex != null));
    transactions.push({
      signature, slot, time: decoded.time, execution: decoded.execution, events,
      feeRaw: decoded.feeRaw, scanFeeEligible,
    });
  }
  return { instances, transactions, fleetCount: fleetLabels.size };
}

function snapshot(store, profile, recentLimit) {
  const { instances, transactions, fleetCount } = projectFleetHistory(store, profile);
  const recent = transactions.slice(-recentLimit);
  const recentSet = new Set(recent);
  const rolesByEvent = new Map();
  projectFleetActivity(transactions, {
    onRoleEvidence(tx, event, evidence) {
      if (recentSet.has(tx)) rolesByEvent.set(event, evidence.role);
    },
  });
  return {
    startSlot: PTR_START_SLOT, profile, checkedAt: store.checkedAt(profile),
    fleetCount, transactionCount: transactions.length, instances,
    failed: transactions.filter(tx => tx.execution === 'Failed').length,
    recent: recent.reverse().map(tx => ({
      ...tx, events: tx.events.map(event => {
        const { address, label, action, creationSignature, createdSlot } = event;
        return { address, label, action, creationSignature, createdSlot, actionRole: rolesByEvent.get(event) ?? null };
      }),
    })),
  };
}

export function createPtrSync(store, { rpc = createPtrRpc(), loadClaimStakeBuildingCatalog } = {}) {
  const pending = new Map();
  const syncFailures = new Map();
  const activityByProfile = new Map();
  const scanActivityByProfile = new Map();
  const readScanReceipts = createScanReceiptReader(store, rpc);
  const websocketUrl = PTR_RPC_URL.replace(/^https:/, 'wss:');
  const receiptWatcher = createScanReceiptWatcher(store, websocketUrl);
  const craftingWatcher = createCraftingProcessWatcher(store, { rpc, url: websocketUrl });
  const claimStakeProcessing = createClaimStakeProcessing(store, {
    rpc, url: websocketUrl, decodeEvidence, loadCatalog: loadClaimStakeBuildingCatalog,
  });
  const activityConsumption = createActivityConsumption(store, {
    rpc, url: websocketUrl, decodeEvidence, readHistory, startSlot: PTR_START_SLOT,
  });
  const syncScanning = createScanningSync(store, {
    rpc, decodeEvidence, discoverFleets, commitment: COMMITMENT, startSlot: PTR_START_SLOT, batchSize: TRANSACTION_BATCH_SIZE,
  });
  const syncCrafting = createCraftingHistory(store, {
    rpc, decodeEvidence, commitment: COMMITMENT, startSlot: PTR_START_SLOT,
    game: ZINK_PTR_GAME_ADDRESS, batchSize: TRANSACTION_BATCH_SIZE,
  });
  const readCraftingBaseline = createCraftingBaseline(store, {
    rpc, decodeEvidence, commitment: COMMITMENT, startSlot: PTR_START_SLOT, game: ZINK_PTR_GAME_ADDRESS,
  });
  const recentFleetRoles = createRecentFleetRoles(store, {
    rpc, decodeEvidence, commitment: COMMITMENT, startSlot: PTR_START_SLOT, batchSize: TRANSACTION_BATCH_SIZE,
  });
  async function sync(profile) {
    store.rememberFleets(profile, await discoverFleets(rpc, profile));
    const fleets = store.fleets(profile);
    const candidates = new Map();
    const cursors = new Map();
    // Fetch one fleet page at a time and commit evidence in small RPC batches.
    for (const fleet of fleets) {
      const { rows, head } = await readNewSignatures(rpc, fleet);
      cursors.set(fleet.address, head);
      for (const row of rows) candidates.set(row.signature, row);
    }
    const known = store.signatures(profile);
    const rows = [...candidates.values()].filter(row => !known.has(row.signature));
    for (let offset = 0; offset < rows.length; offset += TRANSACTION_BATCH_SIZE) {
      const group = rows.slice(offset, offset + TRANSACTION_BATCH_SIZE);
      const replies = await rpc.transactions(group.map(row => row.signature));
      const records = await Promise.all(group.map((row, i) => decodeEvidence(row, replies[i])));
      store.saveTransactions(profile, records);
    }
    await resolveBlockOrder(rpc, store, profile, true);
    store.finish(profile, cursors, new Date().toISOString());
    activityByProfile.delete(profile);
    return rows.length;
  }

  async function readHistory(owner) {
    await resolveBlockOrder(rpc, store, owner);
    return { ...projectFleetHistory(store, owner), checkedAt: store.checkedAt(owner) };
  }

  return {
    read(profile, recentLimit = 100) {
      return snapshot(store, address(profile), recentLimit);
    },
    readHistory(profile) { return readHistory(address(profile)); },
    async readActivity(profile) {
      const owner = address(profile);
      if (!activityByProfile.has(owner)) {
        await resolveBlockOrder(rpc, store, owner);
        const { transactions } = projectFleetHistory(store, owner);
        activityByProfile.set(owner, {
          ...projectFleetActivity(transactions), checkedAt: store.checkedAt(owner),
        });
      }
      return activityByProfile.get(owner);
    },
    cachedActivity(profile) {
      return activityByProfile.get(address(profile));
    },
    readCraftingBaseline,
    readCraftingActivity(profile, loadBudget, options) {
      return syncCrafting(address(profile), loadBudget, options);
    },
    async readScanningActivity(profile, options = {}) {
      const owner = address(profile);
      const cached = scanActivityByProfile.get(owner);
      const revision = receiptWatcher.revision(owner);
      const refreshHead = !options.backfill && revision > (cached?.receiptRevision ?? 0);
      const scanSync = await syncScanning(owner, { ...options, force: options.force || refreshHead });
      const archivedAt = store.checkedAt(owner);
      if (cached?.scanSync === scanSync && cached.archivedAt === archivedAt) return cached;
      const bySignature = new Map(store.scanHistory(owner).map(row => [row.signature, row]));
      for (const row of store.history(owner)) {
        row.block_index ??= bySignature.get(row.signature)?.block_index ?? null;
        bySignature.set(row.signature, row);
      }
      const history = [...bySignature.values()];
      await resolveBlockOrder(rpc, store, owner, false, history);
      history.sort((a, b) => a.slot - b.slot || (a.block_index ?? 0) - (b.block_index ?? 0));
      const { transactions } = projectFleetHistory(store, owner, history);
      const checkedAt = [archivedAt, scanSync.checkedAt, ...[...scanSync.states.values()].map(state => state.checkedAt)]
        .filter(Boolean).sort().at(-1);
      const receiptRevision = options.backfill ? cached?.receiptRevision : revision;
      const { scans, awards } = projectFleetActivity(transactions);
      const result = { scans, awards, checkedAt, scanSync, archivedAt, receiptRevision };
      scanActivityByProfile.set(owner, result);
      return result;
    },
    readScanReceipts,
    readScanXp(profile, awards) { return attachScanXp(awards, store.scanReceiptObservations(profile)); },
    captureCraftingProcesses(profile, options) {
      return craftingWatcher.capture(address(profile), options);
    },
    async readClaimStakeResources(profile, loadCatalog, { force = false, kind = 'production' } = {}) {
      const owner = address(profile);
      if (force) await claimStakeProcessing.capture(owner, { force });
      return claimStakeProcessing.read(owner, loadCatalog, kind);
    },
    readActivityConsumption(profile, fleets) { return activityConsumption.read(address(profile), fleets); },
    watchProductionAccounts(profile) {
      const owner = profile ? address(profile) : null;
      receiptWatcher.watch(owner);
      craftingWatcher.watch(owner);
      claimStakeProcessing.watch(owner);
      activityConsumption.watch(owner);
    },
    scanReceiptStatus: receiptWatcher.status,
    dispose() { receiptWatcher.dispose(); craftingWatcher.dispose(); claimStakeProcessing.dispose(); activityConsumption.dispose(); },
    recentFleetRoles(profile, fleets, archivedRoles, { refresh = false, force = false } = {}) {
      const owner = address(profile);
      return refresh || force
        ? recentFleetRoles.refresh(owner, fleets, archivedRoles, force)
        : { snapshots: store.recentRoles(owner), failed: [] };
    },
    sync(profile, { force = true } = {}) {
      const owner = address(profile);
      if (pending.has(owner)) return pending.get(owner);
      if (!force) {
        const now = Date.now();
        const failure = syncFailures.get(owner);
        if (failure && now - failure.at < FLEET_HISTORY_RETRY_MS) return Promise.reject(failure.error);
        if (now - Date.parse(store.checkedAt(owner)) < FLEET_HISTORY_MAX_AGE_MS) return Promise.resolve(null);
      }
      pending.set(owner, sync(owner).then(count => {
        syncFailures.delete(owner);
        return count;
      }, error => {
        syncFailures.set(owner, { at: Date.now(), error });
        throw error;
      }).finally(() => pending.delete(owner)));
      return pending.get(owner);
    },
  };
}
