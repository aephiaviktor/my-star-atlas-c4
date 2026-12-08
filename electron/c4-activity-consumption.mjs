import { getBase58Decoder } from '@solana/kit';
import { sage } from '@aephia/atlas-kit/bindings';
import { ZINK_PTR_GAME_ADDRESS as game, ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';
import { createFinalizedAccountWatcher } from './c4-finalized-account-watcher.mjs';
import { miningTravelSite, projectFleetFuel } from './c4-fleet-activity.js';

const program = ZINK_PTR_PROGRAM_ADDRESSES.sage;
const computeBudget = 'ComputeBudget111111111111111111111111111111';
const signatureLimit = 32;
const contextBatchSize = 10;
const contextCacheLimit = 512;
const movement = new Set(['WarpLane', 'WarpToCoordinate', 'StartSubwarp', 'StopSubwarp']);
const travelStates = new Set(['MoveWarp', 'MoveSubwarp']);
const docking = new Set(['DockedToIdle', 'IdleToDocked']);
const transitions = new Set([...docking, 'TheOneFleetStateHandler']);
const arrival = new Set(['IdleToDocked', 'TheOneFleetStateHandler']);
const miningStates = new Set(['MineAsteroid', 'MiningSession']);
const stopMining = 'StopMiningAsteroid';
const contribute = 'ContributeToStarbaseUpgrade';
const install = 'InstallStarbaseUpgradeResource';

const accountTypes = {
  cargo: {
    discriminator: sage.getFleetDiscriminatorBytes(), decoder: sage.getFleetDecoder(),
    ownerOffset: 42, gameOffset: 10,
    snapshot(fleet, owner) {
      if (fleet.ownerProfile !== owner || fleet.gameId !== game || fleet.npcFactionId !== 0 ||
          fleet.fuelTank.cargoId !== 2) return null;
      return {
        fuel: String(fleet.fuelTank.amount), state: fleet.state.__kind,
        fleetName: fleet.fleetLabel.replace(/\0+$/, '').trim(),
        ...(miningStates.has(fleet.state.__kind) && { asteroid: fleet.state.fields[0].asteroid }),
      };
    },
  },
  upgrading: {
    discriminator: sage.getStarbasePlayerDiscriminatorBytes(), decoder: sage.getStarbasePlayerDecoder(),
    ownerOffset: 9,
    snapshot(player, owner) {
      if (player.playerProfile !== owner) return null;
      return {
        system: player.system, sequence: String(player.seqId), crew: player.busyCrew,
        cargo: Object.fromEntries([...player.cargoPod.amounts].map(([id, amount]) => [String(id), String(amount)])),
      };
    },
  },
};

export function activityInterval(before, after) {
  if (!before || after.slot <= before.slot) return null;
  if (after.source === 'cargo') {
    const quantity = BigInt(before.fuel) - BigInt(after.fuel);
    if (miningStates.has(before.state) && !miningStates.has(after.state) && before.asteroid) {
      return { previousSlot: before.slot, after, quantity: String(quantity), asteroid: before.asteroid };
    }
    if (!(travelStates.has(before.state) || travelStates.has(after.state))) return null;
    if (quantity === 0n && before.state === after.state) return null;
    return { previousSlot: before.slot, after, quantity: String(quantity), previousState: before.state };
  }
  // Upgrade contributions assign crew. Installation releases it even when the refund is zero.
  if (before.sequence !== after.sequence || before.system !== after.system || before.crew === after.crew) return null;
  const changes = [];
  for (const id of new Set([...Object.keys(before.cargo), ...Object.keys(after.cargo)])) {
    const quantity = BigInt(after.cargo[id] ?? '0') - BigInt(before.cargo[id] ?? '0');
    if (quantity !== 0n) changes.push([id, String(quantity)]);
  }
  if (changes.length > 1 || (changes.length && (BigInt(changes[0][1]) < 0n) !== (after.crew > before.crew))) return null;
  return {
    previousSlot: before.slot, after: { source: after.source, key: after.key, slot: after.slot, system: after.system },
    changes, crewDelta: after.crew - before.crew,
  };
}

function tankTransferAmount(event) {
  const transfer = event.parameters?.fuelTank;
  if (transfer?.__option === 'None') return 0n;
  if (transfer?.__option === 'Some' && /^-?\d+$/.test(transfer.value)) return BigInt(transfer.value);
  return null;
}

export function activityConsumptionEvidence(decoded, interval, owner, { signature, slot }) {
  if (decoded.execution !== 'Success' || !Number.isFinite(Date.parse(decoded.time))) return null;
  const { after } = interval;
  // Every SAGE invocation must be understood. Only trusted, account-local actions
  // may explain the balance change, even if the signer uses a CPI wrapper.
  const events = decoded.events.filter(event => event.kind !== 'balance-effect');
  const instructions = events.filter(event => event.program === program);
  if (instructions.some(event => !event.accounts) || events.some(event =>
    event.innerIndex == null && event.program !== program && event.program !== computeBudget)) return null;
  const evidence = { signature, slot, time: decoded.time, source: after.source };
  if (after.source === 'cargo') {
    const fleetActions = instructions.filter(event => Object.values(event.accounts).includes(after.key));
    if (fleetActions.some(event => event.fleetAddress !== after.key || event.accounts.game !== game)) return null;
    const transfers = fleetActions.filter(event => event.action === 'TransferCargoToFleet').map(tankTransferAmount);
    if (transfers.some(amount => amount === null)) return null;
    // A positive transfer adds Fuel to the tank and can mask some or all of a debit.
    const consumed = transfers.reduce((quantity, amount) => quantity + amount, BigInt(interval.quantity));
    if (consumed <= 0n) return null;
    const fuel = { ...evidence, fleet: after.key, cargoId: '2', quantity: String(consumed) };
    if (interval.asteroid) {
      const [stop, duplicate] = fleetActions.filter(event => event.action === stopMining);
      if (!stop || duplicate || stop.accounts.asteroid !== interval.asteroid ||
          stop.accounts.profileValidationProfile !== owner ||
          fleetActions.some(event => event !== stop && !docking.has(event.action) &&
            !movement.has(event.action) && event.action !== 'TransferCargoToFleet')) return null;
      return { ...fuel, source: 'mining', fleet: after.fleetName || after.key, planet: interval.asteroid };
    }
    if (fleetActions.some(event => !movement.has(event.action) && !transitions.has(event.action) &&
      event.action !== 'TransferCargoToFleet')) return null;
    if (!fleetActions.some(event => movement.has(event.action)) &&
        !(travelStates.has(interval.previousState) && fleetActions.some(event => arrival.has(event.action)))) return null;
    return fuel;
  }
  const [action, duplicate] = instructions.filter(event => Object.values(event.accounts).includes(after.key));
  if (!action || duplicate) return null;
  const { starbasePlayer, starSystem, upgradeProcess, profileValidationProfile, game: actionGame } = action.accounts;
  if (starbasePlayer !== after.key || starSystem !== after.system || !upgradeProcess ||
      profileValidationProfile !== owner || actionGame !== game) return null;
  const [cargoId, quantity = '0'] = interval.changes[0] ?? [];
  if (action.action === contribute && interval.crewDelta > 0 && BigInt(quantity) < 0n &&
      String(action.parameters.resourceId) === cargoId && Number(action.parameters.crew) === interval.crewDelta &&
      BigInt(quantity) + BigInt(action.parameters.quantity) >= 0n) {
    return { ...evidence, process: upgradeProcess, system: starSystem, player: starbasePlayer,
      action: contribute, cargoId, quantity: String(-BigInt(quantity)) };
  }
  if (action.action === install && interval.crewDelta < 0 && BigInt(quantity) >= 0n) {
    return { ...evidence, process: upgradeProcess, system: starSystem, player: starbasePlayer, action: install, cargoId, quantity };
  }
  return null;
}

export function installedUpgradeResources(records) {
  const contributions = new Map();
  const rows = [];
  // Upgrade process addresses are created per contribution. Match its verified
  // escrow amount to the verified inventory refund on successful installation.
  for (const record of records) {
    if (record.action === contribute) {
      contributions.set(record.process, record);
      continue;
    }
    const contribution = contributions.get(record.process);
    if (!contribution || contribution.signature !== record.creationSignature || contribution.slot >= record.slot || contribution.player !== record.player ||
        contribution.system !== record.system || (record.cargoId && record.cargoId !== contribution.cargoId)) continue;
    contributions.delete(record.process);
    const installed = BigInt(contribution.quantity) - BigInt(record.quantity);
    if (installed > 0n) rows.push({ ...record, cargoId: contribution.cargoId, quantity: String(installed) });
  }
  return rows;
}

function fleetContextTransaction(row, decoded, fleet) {
  return {
    signature: row.signature, slot: row.slot, execution: decoded.execution, time: decoded.time,
    blockIndex: row.block_index,
    events: decoded.events.filter(event => event.fleetAddress === fleet && event.kind !== 'balance-effect')
      .sort((a, b) => a.instructionIndex - b.instructionIndex || (a.innerIndex ?? -1) - (b.innerIndex ?? -1)),
  };
}

export function createActivityConsumption(store, { rpc, url, decodeEvidence, readHistory, startSlot }) {
  let activeOwner, timer, disposed;
  const pending = new Map();
  const recentTransactions = new Map();
  const watchers = Object.entries(accountTypes).map(([source, type]) => {
    const discriminator = getBase58Decoder().decode(type.discriminator);
    return createFinalizedAccountWatcher({
      rpc, url, program, description: source + ' consumption accounts',
      filtersFor: owner => [
        { memcmp: { offset: 0, bytes: discriminator } },
        { memcmp: { offset: type.ownerOffset, bytes: owner } },
        ...(type.gameOffset == null ? [] : [{ memcmp: { offset: type.gameOffset, bytes: game } }]),
      ],
      observe({ account, pubkey }, slot, owner) {
        if (!Number.isSafeInteger(slot) || account?.owner !== program || account.data?.[1] !== 'base64') return;
        const bytes = Buffer.from(account.data[0], 'base64');
        if (!bytes.subarray(0, 8).equals(Buffer.from(type.discriminator))) return;
        const snapshot = type.snapshot(type.decoder.decode(bytes), owner);
        if (!snapshot) return;
        const before = store.consumptionObservation(owner, source, pubkey);
        if (before && slot <= before.slot) return;
        const after = { ...snapshot, source, key: pubkey, slot };
        const interval = activityInterval(before, after);
        store.saveConsumptionObservation(owner, after, interval);
        if (interval) schedule(owner);
      },
    });
  });

  async function readTravelContext(owner, fleet, signatures) {
    const records = new Map(store.findTransactions(owner, signatures.map(row => row.signature))
      .map(record => [record.signature, record]));
    for (const { signature } of signatures) {
      if (!records.has(signature) && recentTransactions.has(signature)) {
        records.set(signature, recentTransactions.get(signature));
      }
    }
    const missing = signatures.filter(row => !records.has(row.signature));
    for (let offset = 0; offset < missing.length && !disposed; offset += contextBatchSize) {
      const batch = missing.slice(offset, offset + contextBatchSize);
      const replies = await rpc.transactions(batch.map(row => row.signature));
      for (const [index, row] of batch.entries()) {
        const { decoded } = await decodeEvidence(row, replies[index]);
        const record = { ...row, decoded };
        records.set(row.signature, record);
        recentTransactions.set(row.signature, record);
        if (recentTransactions.size > contextCacheLimit) {
          recentTransactions.delete(recentTransactions.keys().next().value);
        }
      }
    }
    if (disposed) return [];
    const history = signatures.map(row => records.get(row.signature))
      .map(row => fleetContextTransaction(row, row.decoded, fleet)).filter(row => row.events.length);
    for (const [slot, rows] of Map.groupBy(history, row => row.slot)) {
      if (rows.length < 2 || rows.every(row => Number.isInteger(row.blockIndex))) continue;
      const block = await rpc.call('getBlock', [slot, {
        commitment: 'finalized', transactionDetails: 'signatures', rewards: false,
      }]);
      const order = new Map((block?.signatures ?? []).map((signature, index) => [signature, index]));
      for (const row of rows) {
        row.blockIndex = order.get(row.signature);
        if (row.blockIndex == null) throw Error('Unable to verify fleet travel transaction order');
      }
    }
    return history.sort((a, b) => a.slot - b.slot || a.blockIndex - b.blockIndex);
  }

  async function verify(owner, interval) {
    const { after, previousSlot } = interval;
    const signatures = await rpc.call('getSignaturesForAddress', [after.key, {
      commitment: 'finalized', limit: signatureLimit, minContextSlot: after.slot,
    }]);
    if (!Array.isArray(signatures)) throw Error('Consumption transaction history unavailable');
    if (signatures.length === signatureLimit && signatures.at(-1).slot >= previousSlot) return null;
    const successful = signatures.filter(row => row.err === null);
    const candidates = successful.filter(row => row.slot > previousSlot && row.slot <= after.slot);
    if (candidates.length > 1 || successful.filter(row => row.slot === previousSlot).length > 1) return null;
    const [row] = candidates;
    if (!row) {
      if (signatures[0]?.slot > after.slot) return null;
      throw Error('Consumption transaction is not indexed yet');
    }
    if (disposed) return null;
    const cached = store.consumptionTransaction(owner, row.signature) ?? recentTransactions.get(row.signature)?.decoded;
    const decoded = cached ?? (await decodeEvidence(row, (await rpc.transactions([row.signature]))[0])).decoded;
    const record = activityConsumptionEvidence(decoded, interval, owner, row);
    if (record?.source === 'cargo' && !disposed) {
      // Reuse the verification window for activity context without importing older Fuel debits.
      const earlier = successful.filter(entry => entry.slot < row.slot && entry.slot >= startSlot);
      const history = await readTravelContext(owner, record.fleet, earlier);
      history.push(fleetContextTransaction(row, decoded, record.fleet));
      const site = miningTravelSite(history, record.fleet);
      return site ? { ...record, miningSite: site, fleetName: after.fleetName } : record;
    }
    if (record?.action !== install) return record;
    const processHistory = await rpc.call('getSignaturesForAddress', [record.process, {
      commitment: 'finalized', before: row.signature, limit: 8, minContextSlot: row.slot,
    }]);
    if (!Array.isArray(processHistory)) throw Error('Starbase upgrade process history unavailable');
    const creation = processHistory.find(entry => entry.err === null);
    return creation ? { ...record, creationSignature: creation.signature } : null;
  }

  function verifyPending(owner) {
    if (pending.has(owner)) return pending.get(owner);
    const task = (async () => {
      let warning;
      const intervals = store.pendingConsumptionIntervals(owner, 24);
      for (let offset = 0; offset < intervals.length && !disposed; offset += 4) {
        const settled = await Promise.allSettled(intervals.slice(offset, offset + 4).map(async interval => {
          const record = await verify(owner, interval);
          if (!disposed) store.finishConsumptionInterval(owner, interval.after, record);
        }));
        warning ??= settled.find(result => result.status === 'rejected')?.reason?.message;
      }
      return { remaining: !disposed && store.pendingConsumptionIntervals(owner, 1).length > 0, warning };
    })().finally(() => pending.delete(owner));
    pending.set(owner, task);
    return task;
  }

  function schedule(owner, delay = 4000) {
    if (disposed || owner !== activeOwner || timer) return;
    timer = setTimeout(async () => {
      timer = null;
      const { remaining, warning } = await verifyPending(owner);
      if (remaining) schedule(owner, warning ? 60_000 : 4000);
    }, delay);
    timer.unref();
  }

  let cachedTravel;
  return {
    watch(owner) {
      if (owner === activeOwner) return;
      clearTimeout(timer);
      timer = null;
      activeOwner = owner;
      for (const watcher of watchers) watcher.watch(owner);
      if (owner && store.pendingConsumptionIntervals(owner, 1).length) schedule(owner);
    },
    async read(owner) {
      const { remaining, warning } = await verifyPending(owner);
      const records = disposed ? [] : store.consumptionEvidence(owner);
      const fuel = records.filter(record => record.source === 'cargo');
      const checkedAt = store.checkedAt(owner);
      const travelKey = JSON.stringify([owner, checkedAt, fuel.length]);
      let travel;
      let travelWarning;
      if (cachedTravel?.key !== travelKey) {
        try {
          travel = projectFleetFuel(checkedAt && fuel.length ? (await readHistory(owner)).transactions : [], fuel);
          cachedTravel = { key: travelKey, travel };
        } catch (error) {
          travel = projectFleetFuel([], fuel);
          travelWarning = error.message;
        }
      } else {
        travel = cachedTravel.travel;
      }
      return {
        rows: [
          ...records.filter(record => record.source === 'mining'),
          ...travel,
          ...installedUpgradeResources(records.filter(record => record.source === 'upgrading')),
        ],
        pending: remaining && !warning, warning: warning ?? travelWarning, fleetHistory: Boolean(checkedAt),
        status: watchers.map(watcher => watcher.status()),
      };
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      for (const watcher of watchers) watcher.dispose();
    },
  };
}
