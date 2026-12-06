const CARGO_HOLD = 1;
const UNKNOWN_CARGO_SOURCES = new Set([
  'AdminDepositCargoToFleet', 'MineAsteroidToRespawn', 'MigrateMiningSession',
  'StartMiningAsteroid', 'StopMiningAsteroid', 'RecoverSignal', 'RetrieveLoot', 'ResolveCombatRewards',
]);

// An exit can succeed without moving cargo. A queued pickup is only an upper
// bound until a later starbase unload proves that some of its cargo was delivered.
function accountClaimStakeDeliveries(transactions) {
  const fleets = new Map();
  const possibleDeposits = new Map();
  const seen = new Set();
  const entries = [];

  function addCargo(fleet, id, amount, stake = null) {
    const resource = String(id);
    if (!fleet.cargo.has(resource)) fleet.cargo.set(resource, new Map());
    const sources = fleet.cargo.get(resource);
    sources.set(stake, (sources.get(stake) ?? 0n) + BigInt(amount));
  }

  for (const tx of transactions) {
    if (tx.execution !== 'Success' || !Number.isFinite(Date.parse(tx.time))) continue;
    for (const event of tx.events) {
      const eventId = JSON.stringify([tx.signature, event.instructionIndex, event.innerIndex ?? null]);
      if (seen.has(eventId)) continue;
      seen.add(eventId);
      const stake = event.accounts?.claimStakeInstance;
      if (stake && event.action === 'StartClaimStakesFleetTransfer') {
        for (const [id, amount] of event.parameters?.toUnload ?? []) {
          // A queued deposit may have landed. Reserve the full amount until
          // a later delivery proves more was picked up than could be returned stock.
          const key = JSON.stringify([stake, String(id)]);
          possibleDeposits.set(key, (possibleDeposits.get(key) ?? 0n) + BigInt(amount));
        }
      }
      if (!event.creationSignature || !event.fleetAddress) continue;
      const instance = `${event.fleetAddress}:${event.creationSignature}`;
      if (event.action === 'CreateFleet') {
        fleets.set(instance, { cargo: new Map(), pending: null, untracked: new Set() });
        continue;
      }
      const fleet = fleets.get(instance);
      if (!fleet) continue;
      if (UNKNOWN_CARGO_SOURCES.has(event.action) || event.action === 'DisbandFleet') {
        fleets.delete(instance);
        continue;
      }

      if (event.action === 'StartClaimStakesFleetTransfer') {
        fleet.pending = { stake, loads: event.parameters?.toLoad ?? [] };
      } else if (event.action === 'ExitClaimStakesFleetTransfer') {
        if (!stake || fleet.pending?.stake !== stake) {
          fleets.delete(instance);
          continue;
        }
        // An early exit may leave the transfer queued for a later retry.
        for (const [id, amount] of fleet.pending.loads) addCargo(fleet, id, amount, stake);
        fleet.pending.loads = [];
      } else if (event.action === 'RecoverClaimStakesFleetTransfer' || event.action === 'ForceExitClaimStakesFleetTransfer') {
        fleet.pending = null;
      } else if (event.action === 'TransferCargoWithinFleet') {
        const { cargoPodTo, cargoId, amount } = event.parameters;
        if (cargoPodTo === CARGO_HOLD) addCargo(fleet, cargoId, amount);
      } else if (event.action === 'TransferCargoToFleet') {
        const hold = event.parameters?.cargoHold;
        if (hold?.__option !== 'Some') continue;
        for (const [id, amount] of hold.value.toLoad ?? []) addCargo(fleet, id, amount);
        for (const [id, amount] of hold.value.toUnload ?? []) {
          const resource = String(id);
          const sources = fleet.cargo.get(resource);
          const quantity = BigInt(amount);
          if (quantity <= 0n || fleet.untracked.has(resource)) continue;
          const upperBound = [...(sources?.values() ?? [])].reduce((total, upper) => total + upper, 0n);
          if (quantity > upperBound) {
            // The archive cannot account for this resource's carried stock.
            fleet.cargo.delete(resource);
            fleet.untracked.add(resource);
            continue;
          }
          const remaining = upperBound - quantity;
          for (const [source, upper] of sources) {
            const delivered = upper - remaining;
            if (source && delivered > 0n) {
              const depositKey = JSON.stringify([source, resource]);
              const deposited = possibleDeposits.get(depositKey) ?? 0n;
              const returned = deposited < delivered ? deposited : delivered;
              if (returned) possibleDeposits.set(depositKey, deposited - returned);
              entries.push({
                claimStake: source, resource, quantity: delivered.toString(),
                netQuantity: (delivered - returned).toString(),
                signature: tx.signature, time: tx.time, slot: tx.slot,
                fleetAddress: event.fleetAddress, fleetName: event.label,
                fleetCreatedSlot: event.createdSlot, fleetInstance: instance,
              });
            }
            if (!remaining) sources.delete(source);
            else if (remaining < upper) sources.set(source, remaining);
          }
        }
      }
    }
  }
  return entries;
}

module.exports = { accountClaimStakeDeliveries };
