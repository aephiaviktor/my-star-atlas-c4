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

const CARGO_BREAKS = new Set([
  'ForceExitClaimStakesFleetTransfer',
  'RecoverClaimStakesFleetTransfer', 'TransferCargoWithinFleet', 'RetrieveLoot',
  'MineAsteroidToRespawn', 'DockedToRespawn', 'RespawnToDocked', 'PaidRespawnToDocked',
]);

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
  const changes = [];
  const scans = [];
  for (const tx of transactions) {
    if (tx.execution !== 'Success') continue;
    for (const event of tx.events) {
      const { action, fleetAddress, creationSignature } = event;
      if (!fleetAddress) continue;
      if (action === 'DisbandFleet') {
        roles.delete(fleetAddress);
        lifetimes.delete(fleetAddress);
        continue;
      }

      const previousLifetime = lifetimes.get(fleetAddress);
      if (action === 'CreateFleet' || !previousLifetime || previousLifetime.creationSignature !== creationSignature) {
        roles.delete(fleetAddress);
        lifetimes.set(fleetAddress, {
          creationSignature,
          // A successful observed action remains evidence even if the import
          // does not contain this fleet's creation. Never invent a creation.
          lifetimeId: creationSignature ?? `observed:${tx.signature}:${event.instructionIndex ?? 0}:${event.innerIndex ?? 'outer'}`,
          observedFromSlot: tx.slot,
          cargo: new Map(),
        });
      }
      if (action === 'CreateFleet') continue;
      const { lifetimeId, observedFromSlot, cargo } = lifetimes.get(fleetAddress);
      const evidence = {
        action, fleetAddress, creationSignature, lifetimeId, observedFromSlot,
        label: event.label || fleetAddress, createdSlot: event.createdSlot,
        signature: tx.signature, slot: tx.slot, time: tx.time,
        instructionIndex: event.instructionIndex, innerIndex: event.innerIndex,
      };
      if (action === 'Scan' || action === 'DetectSignal') scans.push({ ...evidence, kind: 'attempt' });
      if (action === 'RecoverSignal') scans.push({ ...evidence, kind: 'recovery' });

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
  }
  return { roles, changes, scans };
}

module.exports = { projectFleetActivity, currentFleetRole };
