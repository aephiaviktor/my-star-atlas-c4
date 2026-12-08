const ROLE_BY_ACTION = new Map([
  ['StartMiningAsteroid', 'Mining'],
  ['StopMiningAsteroid', 'Mining'],
  ['Scan', 'Scanning'],
  ['DetectSignal', 'Scanning'],
  ['RecoverSignal', 'Scanning'],
  ['AttackFleet', 'Combat'],
  ['AttackStarbase', 'Combat'],
  ['StartClaimStakesFleetTransfer', 'Maintenance'],
  ['ExitClaimStakesFleetTransfer', 'Maintenance'],
]);

function fleetConsumptionSource(label) {
  if (/^FF(?:[-\s|]|$)/i.test(label ?? '')) return 'combat';
  if (/^(?:CFMF|CSMF)(?:[-\s|]|$)/i.test(label ?? '')) return 'maintenance';
  return null;
}

const CARGO_BREAKS = new Set([
  'ForceExitClaimStakesFleetTransfer',
  'RecoverClaimStakesFleetTransfer', 'TransferCargoWithinFleet', 'RetrieveLoot',
  'MineAsteroidToRespawn', 'DockedToRespawn', 'RespawnToDocked', 'PaidRespawnToDocked',
]);

const CONTACT_ACTIONS = new Set(['RecoverSignal', 'AbandonSignal', 'ExpireSignal']);
const SCAN_ACTIONS = new Set([
  'Scan', 'OpenScanSignal', 'DetectSignal', 'ResolveSignal', 'RecoverSignal', 'AbandonSignal',
  'ExpireSignal', 'ForfeitScanSignalEntropy', 'AcknowledgeScanResult', 'CloseScanSignal',
  'RefreshScanSignalWitnesses',
]);

function scanSequence(event) {
  const sequence = event.parameters?.expectedSequence;
  return /^\d+$/.test(sequence ?? '') ? BigInt(sequence) : null;
}

function recordScan(scans, awards, lifetime, event, evidence) {
  const { action } = event;
  const signal = event.accounts?.scanSignal;
  const sequence = scanSequence(event);
  if (action === 'Scan' || action === 'DetectSignal') {
    const attempt = { ...evidence, kind: 'attempt', completed: action === 'Scan', outcome: null,
      patternId: event.parameters?.scanPatternId ?? null,
      scanLootProfile: event.accounts?.scanLootProfile ?? null,
      attemptId: `${evidence.signature}:${evidence.instructionIndex}:${evidence.innerIndex ?? 'outer'}`,
    };
    scans.push(attempt);
    lifetime.scan = signal && sequence !== null ? { signal, sequence, attempt } : null;
    return;
  }
  const scan = lifetime.scan;
  const offset = scan && scan.signal === signal && sequence !== null ? sequence - scan.sequence : null;
  if (offset === 1n && action === 'ResolveSignal') scan.attempt.completed = true;
  if ((offset === 1n && action === 'ForfeitScanSignalEntropy') ||
      (offset === 2n && action === 'AcknowledgeScanResult' && scan.attempt.completed)) {
    scan.attempt.completed = true;
    scan.attempt.outcome = 'miss';
  }
  if (offset === 2n && CONTACT_ACTIONS.has(action)) {
    scan.attempt.completed = true;
    scan.attempt.outcome = 'hit';
    if (scan.miss) scan.miss.skip = true;
  }
  if (offset === 1n && (action === 'ResolveSignal' || action === 'ForfeitScanSignalEntropy')) {
    scan.miss = {
      ...evidence, status: 'no-contact', patternId: scan.attempt.patternId,
      attemptId: scan.attempt.attemptId, scanLootProfile: scan.attempt.scanLootProfile,
      receipt: { signal, sequence: String(sequence + 1n), attemptSlot: scan.attempt.slot },
    };
    awards.push(scan.miss);
  }
  if (action === 'RecoverSignal') {
    const attempt = offset === 2n ? scan.attempt : null;
    const recovery = {
      ...evidence, kind: 'recovery', status: 'recovered', id: `${evidence.signature}:${evidence.instructionIndex}:${evidence.innerIndex ?? 'outer'}`,
      patternId: attempt?.patternId ?? null,
      attemptId: attempt?.attemptId ?? null, scanLootProfile: attempt?.scanLootProfile ?? null,
      receipt: attempt ? { signal, sequence: String(sequence + 1n), attemptSlot: attempt.slot } : null,
    };
    scans.push(recovery);
    awards.push(recovery);
    if (recovery.receipt) scan.recovery = recovery;
  }
  if (offset === 2n && action === 'AcknowledgeScanResult' && scan.miss) scan.miss.receiptCleared = true;
  if (offset === 3n && action === 'AcknowledgeScanResult' && scan.recovery) scan.recovery.receiptCleared = true;
  if (action === 'AcknowledgeScanResult' || action === 'OpenScanSignal' || action === 'CloseScanSignal') {
    lifetime.scan = null;
  }
}

function recordScanTransaction(scans, lifetimes, tx) {
  const byFleet = new Map();
  for (const event of tx.events) {
    if (event.fleetAddress && SCAN_ACTIONS.has(event.action)) byFleet.set(event.fleetAddress, event);
  }
  if (!byFleet.size) return;
  for (const [fleetAddress, event] of byFleet) {
    const lifetime = lifetimes.get(fleetAddress);
    const evidence = {
      fleetAddress, label: event.label || fleetAddress, createdSlot: event.createdSlot,
      lifetimeId: lifetime?.lifetimeId ?? event.creationSignature ?? `failed:${fleetAddress}`,
      observedFromSlot: lifetime?.observedFromSlot ?? tx.slot, time: tx.time,
    };
    if (tx.execution === 'Failed') {
      const detect = tx.events.find(item => item.fleetAddress === fleetAddress && item.action === 'DetectSignal');
      scans.push({ ...evidence, kind: 'failure', patternId: detect?.parameters?.scanPatternId ?? null });
    }
    if (byFleet.size === 1 && /^\d+$/.test(tx.feeRaw ?? '') && tx.scanFeeEligible !== false &&
        tx.events.every(item => SCAN_ACTIONS.has(item.action) && item.fleetAddress === fleetAddress)) {
      scans.push({ ...evidence, kind: 'fee', quantity: tx.feeRaw });
    }
  }
}

const ROLE_BY_ACTIVE_STATE = new Map([
  ['mining', 'Mining'],
  ['claimStakeTransfer', 'Maintenance'],
]);

function currentFleetRole(fleet, evidence) {
  const activeRole = ROLE_BY_ACTIVE_STATE.get(fleet.activity);
  const snapshotIsCurrent = !evidence || (
    Number.isSafeInteger(fleet.observedSlot) && fleet.observedSlot >= evidence.slot
  );
  if (activeRole && snapshotIsCurrent && activeRole !== evidence?.role) {
    return {
      role: activeRole, source: 'fleet-state', action: fleet.activity,
      slot: fleet.observedSlot, time: fleet.updatedAt,
    };
  }
  return evidence ?? null;
}

function cargoDelivery(lots, event) {
  const starbase = event.accounts?.systemAndStarbasePlayerSystem;
  const hold = event.parameters?.cargoHold;
  if (!starbase || hold?.__option !== 'Some') return false;
  let delivered = false;
  for (const [asset, raw] of hold.value.toUnload ?? []) {
    const quantity = BigInt(raw);
    if (quantity <= 0n) continue;
    const lot = lots.get(String(asset));
    if (!lot) continue;
    if (lot.source && lot.source !== starbase && lot.quantity >= quantity) delivered = true;
    lot.quantity -= quantity;
    if (lot.quantity <= 0n) lots.delete(String(asset));
  }
  for (const [asset, raw] of hold.value.toLoad ?? []) {
    const quantity = BigInt(raw);
    if (quantity <= 0n) continue;
    const key = String(asset);
    const lot = lots.get(key);
    lots.set(key, {
      source: !lot || lot.source === starbase ? starbase : null,
      quantity: (lot?.quantity ?? 0n) + quantity,
    });
  }
  return delivered;
}

// PTR history is ordered by finalized block, transaction and instruction.
function projectFleetActivity(transactions, { onRoleEvidence } = {}) {
  const roles = new Map();
  const lifetimes = new Map();
  const lastDisband = new Map();
  const changes = [];
  const scans = [];
  const awards = [];
  for (const tx of transactions) {
    if (tx.execution === 'Failed') {
      recordScanTransaction(scans, lifetimes, tx);
      continue;
    }
    if (tx.execution !== 'Success') continue;
    for (const event of tx.events) {
      const { action, fleetAddress, creationSignature } = event;
      if (!fleetAddress) continue;
      if (action === 'DisbandFleet') {
        roles.delete(fleetAddress);
        lifetimes.delete(fleetAddress);
        lastDisband.set(fleetAddress, `${tx.signature}:${event.instructionIndex ?? 0}:${event.innerIndex ?? 'outer'}`);
        continue;
      }

      const previousLifetime = lifetimes.get(fleetAddress);
      if (action === 'CreateFleet' || !previousLifetime || previousLifetime.creationSignature !== creationSignature) {
        roles.delete(fleetAddress);
        lifetimes.set(fleetAddress, {
          creationSignature,
          // A successful observed action remains evidence even if the import
          // does not contain this fleet's creation. Never invent a creation.
          lifetimeId: creationSignature ?? `observed:${lastDisband.get(fleetAddress) ?? 'first'}`,
          observedFromSlot: tx.slot,
          cargo: new Map(),
        });
      }
      if (action === 'CreateFleet') continue;
      const lifetime = lifetimes.get(fleetAddress);
      const { lifetimeId, observedFromSlot, cargo } = lifetime;
      const evidence = {
        action, fleetAddress, creationSignature, lifetimeId, observedFromSlot,
        label: event.label || fleetAddress, createdSlot: event.createdSlot,
        signature: tx.signature, slot: tx.slot, time: tx.time,
        instructionIndex: event.instructionIndex, innerIndex: event.innerIndex,
      };
      if (SCAN_ACTIONS.has(action)) recordScan(scans, awards, lifetime, event, evidence);

      let role = ROLE_BY_ACTION.get(action);
      if (role || CARGO_BREAKS.has(action)) {
        cargo.clear();
      } else if (action === 'TransferCargoToFleet') {
        if (cargoDelivery(cargo, event)) role = 'Cargo';
      }
      if (!role) continue;
      const previous = roles.get(fleetAddress);
      const observed = { ...evidence, role, source: 'transaction' };
      if (previous?.role !== role) changes.push(observed);
      roles.set(fleetAddress, observed);
      onRoleEvidence?.(tx, event, observed);
    }
    recordScanTransaction(scans, lifetimes, tx);
  }
  return { roles, changes, scans, awards: awards.filter(award => !award.skip) };
}

function miningTravelSite(transactions, fleet) {
  let site;
  const { roles } = projectFleetActivity(transactions, {
    onRoleEvidence(_tx, event, evidence) {
      if (event.fleetAddress === fleet && evidence.role === 'Mining') {
        site = { planet: event.accounts?.asteroid, system: event.accounts?.starSystem };
      }
    },
  });
  return roles.get(fleet)?.role === 'Mining' ? site : undefined;
}

function projectFleetFuel(transactions, fuelRecords) {
  const keyForFuel = record => record.signature + ':' + record.fleet;
  const fuelByTransaction = new Map(fuelRecords.map(record => [keyForFuel(record), record]));
  const miningTravel = new Map([...fuelByTransaction].filter(([, record]) => record.miningSite));
  const trips = new Map();
  const rows = [];
  for (const tx of transactions) {
    if (tx.execution !== 'Success') continue;
    for (const event of tx.events) {
      const { fleetAddress, action, creationSignature } = event;
      if (!fleetAddress) continue;
      const trip = trips.get(fleetAddress);
      if (action === 'CreateFleet' || action === 'DisbandFleet' || ROLE_BY_ACTION.has(action) ||
          SCAN_ACTIONS.has(action) || CARGO_BREAKS.has(action) || trip?.creationSignature !== creationSignature) {
        trips.delete(fleetAddress);
      }
      const key = tx.signature + ':' + fleetAddress;
      const fuel = fuelByTransaction.get(key);
      if (fuel) {
        trips.get(fleetAddress)?.fuel.push(fuel);
        fuelByTransaction.delete(key);
      }
      if (action !== 'TransferCargoToFleet') continue;
      const hold = event.parameters?.cargoHold;
      const system = event.accounts?.systemAndStarbasePlayerSystem;
      if (!system || hold?.__option !== 'Some') continue;
      let current = trips.get(fleetAddress);
      if (current && hold.value.toUnload?.length) {
        if (cargoDelivery(current.lots, event)) {
          for (const record of current.fuel) {
            miningTravel.delete(keyForFuel(record));
            const { miningSite, fleetName, ...debit } = record;
            rows.push({ ...debit, fleet: event.label || fleetAddress, system });
          }
        }
        trips.delete(fleetAddress);
        current = null;
        // A partial unload can leave freight of unknown origin on board.
        // Wait for a later observed load before starting a new trip.
        continue;
      }
      if (!hold.value.toLoad?.length) continue;
      if (!current || current.system !== system) {
        current = { system, creationSignature, lots: new Map(), fuel: [] };
        trips.set(fleetAddress, current);
      }
      cargoDelivery(current.lots, event);
    }
  }
  for (const { miningSite, fleetName, ...debit } of miningTravel.values()) {
    rows.push({ ...debit, ...miningSite, source: 'mining', fleet: fleetName || debit.fleet });
  }
  return rows;
}

module.exports = { projectFleetActivity, currentFleetRole, miningTravelSite, projectFleetFuel, fleetConsumptionSource, SCAN_ACTIONS };
