const ROLE_BY_ACTION = new Map([
  ['StartMiningAsteroid', 'Mining'],
  ['StopMiningAsteroid', 'Mining'],
  ['OpenScanSignal', 'Scanning'],
  ['Scan', 'Scanning'],
  ['DetectSignal', 'Scanning'],
  ['RecoverSignal', 'Scanning'],
  ['AttackFleet', 'Combat'],
  ['AttackStarbase', 'Combat'],
  ['ExitClaimStakesFleetTransfer', 'Maintenance'],
]);

const CARGO_BREAKS = new Set([
  'StartClaimStakesFleetTransfer', 'ForceExitClaimStakesFleetTransfer',
  'RecoverClaimStakesFleetTransfer', 'TransferCargoWithinFleet', 'RetrieveLoot',
  'MineAsteroidToRespawn', 'DockedToRespawn', 'RespawnToDocked', 'PaidRespawnToDocked',
]);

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
function projectFleetActivity(transactions) {
  const roles = new Map();
  const cargoByFleet = new Map();
  const changes = [];
  const scans = [];
  for (const tx of transactions) {
    if (tx.execution !== 'Success') continue;
    for (const event of tx.events) {
      const { action, fleetAddress, creationSignature } = event;
      if (!fleetAddress || !creationSignature) continue;
      if (action === 'CreateFleet' || action === 'DisbandFleet') {
        roles.delete(fleetAddress);
        cargoByFleet.delete(fleetAddress);
        continue;
      }

      const evidence = {
        action, fleetAddress, creationSignature,
        label: event.label || fleetAddress, createdSlot: event.createdSlot,
        signature: tx.signature, slot: tx.slot, time: tx.time,
        instructionIndex: event.instructionIndex, innerIndex: event.innerIndex,
      };
      if (action === 'Scan' || action === 'DetectSignal') scans.push({ ...evidence, kind: 'attempt' });
      if (action === 'RecoverSignal') scans.push({ ...evidence, kind: 'recovery' });

      let role = ROLE_BY_ACTION.get(action);
      if (role || CARGO_BREAKS.has(action)) {
        cargoByFleet.delete(fleetAddress);
      } else if (action === 'TransferCargoToFleet') {
        if (!cargoByFleet.has(fleetAddress)) cargoByFleet.set(fleetAddress, new Map());
        if (cargoDelivery(cargoByFleet.get(fleetAddress), event)) role = 'Cargo';
      }
      if (!role) continue;
      const previous = roles.get(fleetAddress);
      const observed = { ...evidence, role };
      if (previous?.role !== role || previous.creationSignature !== creationSignature) changes.push(observed);
      roles.set(fleetAddress, observed);
    }
  }
  return { roles, changes, scans };
}

module.exports = { projectFleetActivity };
