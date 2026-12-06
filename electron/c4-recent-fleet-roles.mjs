import { projectFleetActivity } from './c4-fleet-activity.js';

const FIRST_WINDOW = 24;
const MAX_WINDOW = 80;
const CONCURRENT_FLEETS = 4;
const FRESH_FOR_MS = 30 * 60_000;

export function fleetRoleCheckDue(snapshot, now = Date.now()) {
  return !(now - Date.parse(snapshot?.checkedAt) < FRESH_FOR_MS);
}

export function mostRecentFleetRole(snapshot, archived) {
  const recent = snapshot?.evidence;
  const boundary = snapshot?.boundarySlot;
  const validArchived = archived && (boundary == null || archived.slot > boundary);
  if (recent && (!validArchived || recent.slot >= archived.slot)) return recent;
  return validArchived ? archived : null;
}

export function createRecentFleetRoles(store, { rpc, decodeEvidence, commitment, startSlot, batchSize }) {
  const pending = new Map();
  const transactionsByProfile = new Map();

  async function refresh(profile, fleets, archivedRoles, force) {
    const saved = store.recentRoles(profile);
    const now = Date.now();
    const toCheck = fleets.filter(fleet => force || fleetRoleCheckDue(saved.get(fleet.key), now));
    if (!toCheck.length) return { snapshots: saved, failed: [] };

    if (!transactionsByProfile.has(profile)) transactionsByProfile.set(profile, new Map());
    const recentTransactions = transactionsByProfile.get(profile);
    const checked = new Map();
    const failed = [];
    const orders = new Map();
    const seenSignatures = new Set();
    for (let offset = 0; offset < toCheck.length; offset += CONCURRENT_FLEETS) {
      const batch = toCheck.slice(offset, offset + CONCURRENT_FLEETS);
      const results = await Promise.allSettled(batch.map(async fleet => {
        const page = await rpc.call('getSignaturesForAddress', [
          fleet.key, { commitment, limit: MAX_WINDOW },
        ]);
        if (!Array.isArray(page)) throw Error('Invalid finalized signature list');
        const rows = page.filter(row => row.slot >= startSlot && row.err === null);
        for (const row of rows) seenSignatures.add(row.signature);
        const prior = saved.get(fleet.key);
        const first = await projectWindow(profile, fleet, rows.slice(0, FIRST_WINDOW), orders, recentTransactions);
        const priorRole = mostRecentFleetRole(prior, archivedRoles.get(fleet.key));
        // Search farther when the recent window cannot establish a role and an
        // older fallback does not already bridge its lower boundary.
        const floor = rows[FIRST_WINDOW - 1]?.slot;
        const needsMore = rows.length > FIRST_WINDOW && first.boundarySlot == null && !first.evidence
          && (!priorRole || priorRole.slot < floor);
        const latest = needsMore ? await projectWindow(profile, fleet, rows, orders, recentTransactions) : first;
        const boundarySlot = Math.max(latest.boundarySlot ?? 0, prior?.boundarySlot ?? 0) || null;
        const previous = prior?.evidence;
        const keepPrevious = previous && (boundarySlot == null || previous.slot > boundarySlot);
        const observed = latest.evidence;
        const evidence = observed && observed.slot >= boundarySlot && (!keepPrevious || observed.slot >= previous.slot)
          ? observed
          : keepPrevious ? previous : null;
        return { evidence, boundarySlot, checkedAt: new Date().toISOString() };
      }));
      for (const [index, result] of results.entries()) {
        const fleet = batch[index];
        if (result.status === 'fulfilled') checked.set(fleet.key, result.value);
        else failed.push({ fleet: fleet.label || fleet.key, error: result.reason?.message ?? String(result.reason) });
      }
    }
    if (checked.size) store.saveRecentRoles(profile, checked);
    for (const signature of recentTransactions.keys()) {
      if (!seenSignatures.has(signature)) recentTransactions.delete(signature);
    }
    return { snapshots: store.recentRoles(profile), failed };
  }

  async function projectWindow(profile, fleet, rows, orders, recentTransactions) {
    const available = new Map(store.findTransactions(profile, rows.map(row => row.signature))
      .map(row => [row.signature, row]));
    const missing = rows.filter(row => !available.has(row.signature) && !recentTransactions.has(row.signature));
    for (let offset = 0; offset < missing.length; offset += batchSize) {
      const group = missing.slice(offset, offset + batchSize);
      const replies = await rpc.transactions(group.map(row => row.signature));
      const decoded = await Promise.all(group.map((row, index) => decodeEvidence(row, replies[index])));
      for (const { responseText: _raw, ...record } of decoded) recentTransactions.set(record.signature, record);
    }
    const inOrder = rows.map(row => {
      const record = available.get(row.signature) ?? recentTransactions.get(row.signature);
      if (!record || record.slot !== row.slot || record.decoded.execution !== 'Success') {
        throw Error('A finalized fleet transaction could not be verified');
      }
      return {
        signature: row.signature, slot: row.slot, time: record.decoded.time, execution: 'Success',
        blockIndex: record.block_index,
        events: record.decoded.events.filter(event => event.fleetAddress === fleet.key)
          .sort((a, b) => a.instructionIndex - b.instructionIndex || (a.innerIndex ?? -1) - (b.innerIndex ?? -1))
          .map(event => ({ ...event, label: fleet.label })),
      };
    }).filter(row => row.events.length);
    const bySlot = Map.groupBy(inOrder, row => row.slot);
    for (const [slot, group] of bySlot) {
      if (group.length < 2 || group.every(row => Number.isInteger(row.blockIndex))) continue;
      if (!orders.has(slot)) {
        const order = rpc.call('getBlock', [slot, { commitment, transactionDetails: 'signatures', rewards: false }])
          .then(block => new Map((block?.signatures ?? []).map((signature, index) => [signature, index])));
        orders.set(slot, order);
      }
      const order = await orders.get(slot);
      for (const row of group) {
        row.blockIndex = order.get(row.signature);
        if (row.blockIndex == null) throw Error(`Unable to verify fleet transaction order in slot ${slot}`);
      }
    }
    inOrder.sort((a, b) => a.slot - b.slot || a.blockIndex - b.blockIndex);
    const boundary = inOrder.findLast(tx => tx.events.some(event =>
      event.action === 'CreateFleet' || event.action === 'DisbandFleet'));
    return {
      evidence: projectFleetActivity(inOrder).roles.get(fleet.key) ?? null,
      boundarySlot: boundary?.slot ?? null,
    };
  }

  return {
    refresh(profile, fleets, archivedRoles, force) {
      const active = pending.get(profile);
      if (active && (!force || active.force)) return active.promise;
      const run = () => refresh(profile, fleets, archivedRoles, force);
      const promise = (active ? active.promise.then(run, run) : run()).finally(() => {
        if (pending.get(profile)?.promise === promise) pending.delete(profile);
      });
      pending.set(profile, { force, promise });
      return promise;
    },
  };
}
