import { createSageContext } from '@aephia/atlas-kit/client';
import { listCargoDefinitions } from '@aephia/atlas-kit/cargo';
import { getClaimStakesByProfile, listClaimStakeBuildingDefinitions, listClaimStakeDefinitions } from '@aephia/atlas-kit/claim-stakes';
import { deriveCraftingProcessState, getCraftingHabsByProfile, getCraftingProcessesByProfile } from '@aephia/atlas-kit/crafting';
import { getStarSystem, getCelestialBody } from '@aephia/atlas-kit/world';
import { getScanPatterns } from '@aephia/atlas-kit/scanning';
import { address, createSolanaRpc } from '@solana/kit';

const UNKNOWN_REGION = 'unresolved';
const OPTIONS = { commitment: 'finalized' };
const TIERS = ['one', 'two', 'three', 'four', 'five'];
const FUEL_ID = 2;
const CLAIM_STAKE_HUB_TAG = 40001;
const STORAGE_MODULE_TAG = 40002;
// PTR 3.2 hub fuel limits inferred from the on-chain catalog and observed balances.
const HUB_FUEL_CAPACITY = { one: 169n, two: 844n, three: 3291n, four: 10885n, five: 22950n };

function isProductionBuilding(definition) {
  // Extractors include Ore Breakers, Gas Condensers and other building families.
  return !/\bhub\b/i.test(definition.name) &&
    (definition.resourceExtraction.some(({ rate }) => rate.raw > 0n) ||
      definition.netResourceProduction.some(({ rate }) => rate.raw > 0n));
}

function processorRates(placed, resources) {
  return placed.map(({ definition, quantity }) => {
    const inputs = [];
    const outputs = [];
    for (const { cargoId, rate } of definition.netResourceProduction) {
      if (rate.raw === 0n) continue;
      const direction = rate.raw < 0n ? inputs : outputs;
      direction.push({ name: resources[cargoId] ?? `Resource #${cargoId}`, unitsPerHour: Math.abs(rate.value) * quantity * 3600 });
    }
    return { name: definition.name, quantity, inputs, outputs };
  });
}

function claimStakeFuelCapacity(buildings) {
  let capacity = 0n;
  for (const { definition, quantity } of buildings) {
    if (!definition) return null;
    if (definition.hubValue > 0 && definition.providedTagIds.includes(CLAIM_STAKE_HUB_TAG)) {
      const hubCapacity = HUB_FUEL_CAPACITY[definition.minimumTier];
      if (hubCapacity === undefined) return null;
      capacity += hubCapacity;
    }
    if (definition.providedTagIds.includes(STORAGE_MODULE_TAG)) {
      capacity += definition.resourceStorageRaw * BigInt(quantity);
    }
  }
  return capacity.toString();
}

export function createMiningReferenceData() {
  const context = createSageContext({ cluster: 'zink-ptr', rpc: createSolanaRpc('https://testnet-rpc.z.ink') });
  const systems = new Map();
  const bodies = new Map();
  let cargo, scanPatterns;

  function memo(map, key, load) {
    if (!map.has(key)) {
      map.set(key, load().catch(() => {
        map.delete(key);
        return null;
      }));
    }
    return map.get(key);
  }

  function loadResources() {
    cargo ??= listCargoDefinitions(context).then(definitions =>
      Object.fromEntries(definitions.map(definition => [definition.id, definition.name]))).catch(() => {
      cargo = undefined;
      return {};
    });
    return cargo;
  }

  const readSystem = id => memo(systems, id, () => getStarSystem(context, id, OPTIONS));
  const readBody = id => memo(bodies, id, () => getCelestialBody(context, id, OPTIONS));

  return {
    loadResources,
    async loadCrafting(profile) {
      const owner = address(profile);
      const [processes, habs] = await Promise.allSettled([
        getCraftingProcessesByProfile(context, owner, OPTIONS),
        getCraftingHabsByProfile(context, owner, OPTIONS),
      ]);
      const now = new Date();
      const unixSeconds = BigInt(Math.floor(now.getTime() / 1000));
      const [jobs, ownedHabs] = await Promise.all([
        Promise.all((processes.value ?? []).map(async process => {
          const system = await readSystem(process.system.address);
          return {
            recipe: process.recipe.name,
            system: system?.name ?? process.system.address,
            hab: process.craftingHab?.address ?? null,
            batches: process.completion.fundedQuantity > 0n ? process.completion.fundedQuantity.toString() : null,
            crew: process.numCrew,
            state: deriveCraftingProcessState(process, unixSeconds).kind,
            endsAt: Number(process.endsAtUnixSeconds) * 1000,
          };
        })),
        Promise.all((habs.value ?? []).map(async hab => {
          const system = await readSystem(hab.system.address);
          return { key: hab.address, name: hab.definition.name, system: system?.name ?? hab.system.address,
            capacity: hab.jobCapacity, available: hab.availableJobSlots };
        })),
      ]);
      return {
        checkedAt: now.toISOString(), jobs: jobs.sort((a, b) => a.endsAt - b.endsAt), habs: ownedHabs,
        jobsError: processes.reason?.message, habsError: habs.reason?.message,
      };
    },
    async loadClaimStakes(profile) {
      const stakes = await getClaimStakesByProfile(context, address(profile), OPTIONS);
      const checkedAt = new Date().toISOString();
      if (!stakes.length) return { ok: true, checkedAt, stakes: [] };
      const [stakeDefinitions, buildingDefinitions] = await Promise.all([
        listClaimStakeDefinitions(context),
        listClaimStakeBuildingDefinitions(context).catch(() => null),
      ]);
      const definitions = new Map(stakeDefinitions.map(row => [row.id, row]));
      const buildingById = new Map(buildingDefinitions?.map(row => [row.id, row]) ?? []);
      const rows = await Promise.all(stakes.map(async stake => {
        const definition = definitions.get(stake.claimStakeDefinitionId);
        const body = await readBody(stake.body.address);
        const systemId = body?.system.address ?? null;
        const system = systemId ? await readSystem(systemId) : null;
        // A v0 instance's crew field is a nominal value rather than committed crew.
        const status = stake.state.kind === 'active' && stake.constructionRemainingSeconds > 0n
          ? 'Under construction' : stake.state.kind === 'active' ? 'Active'
            : stake.state.kind === 'design' ? 'Design' : 'Deactivated';
        const placed = stake.buildings.filter(building => building.quantity > 0)
          .map(({ buildingId, quantity }) => ({ definition: buildingById.get(buildingId), quantity }));
        const allBuildingsResolved = placed.every(building => building.definition);
        const buildings = allBuildingsResolved
          ? placed.filter(building => isProductionBuilding(building.definition))
            .map(({ definition, quantity }) => ({ name: definition.name, quantity }))
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
          : null;
        const processors = placed.filter(building => /\bProcessor Tier \d+$/i.test(building.definition?.name ?? ''));
        return {
          key: stake.address,
          name: definition?.name ?? 'Claim Stake',
          region: system?.regionId == null ? null : String(system.regionId),
          systemId, system: system?.name ?? null,
          planetId: stake.body.address, planet: body?.name ?? null,
          tier: definition ? TIERS.indexOf(definition.tier) + 1 || null : null,
          crew: stake.version >= 1 ? stake.neededCrew : null,
          buildings,
          processors: allBuildingsResolved ? processorRates(processors, processors.length ? await loadResources() : {}) : null,
          fuel: (stake.resources.inventory.items.find(item => item.id === FUEL_ID)?.quantityRaw ?? 0n).toString(),
          fuelCapacity: claimStakeFuelCapacity(placed),
          cargoUsed: stake.resources.capacity.usedRaw.toString(),
          cargoCapacity: stake.resources.capacity.totalRaw.toString(),
          status,
          rates: status === 'Active' ? stake.resources.netProduction.map(rate => ({
            resource: String(rate.id), name: rate.name, unitsPerHour: rate.ratePerSecond * 3600,
          })) : [],
        };
      }));
      return { ok: true, checkedAt, stakes: rows.sort((a, b) =>
        (a.planet ?? '').localeCompare(b.planet ?? '') || (a.tier ?? 0) - (b.tier ?? 0) || a.key.localeCompare(b.key)) };
    },
    loadScanPatterns() {
      scanPatterns ??= getScanPatterns(context, OPTIONS).then(patterns =>
        Object.fromEntries(patterns.map(({ id, name }) => [id, name]))).catch(() => {
        scanPatterns = undefined;
        return {};
      });
      return scanPatterns;
    },
    async load(entries) {
      if (!entries.length) return { resources: {}, geography: { regions: [], systems: [], planets: [] } };
      const systemIds = [...new Set(entries.map(entry => entry.system))];
      const bodyIds = [...new Set(entries.map(entry => entry.planet))];
      const [resources, resolvedSystems, resolvedBodies] = await Promise.all([
        loadResources(),
        Promise.all(systemIds.map(readSystem)),
        Promise.all(bodyIds.map(readBody)),
      ]);
      const systemRows = systemIds.map((id, i) => ({
        id, label: resolvedSystems[i]?.name ?? id,
        region: String(resolvedSystems[i]?.regionId ?? UNKNOWN_REGION),
      }));
      const regionIds = [...new Set(systemRows.map(row => row.region))];
      const names = new Map(bodyIds.map((id, i) => [id, resolvedBodies[i]?.name ?? id]));
      const byLocation = new Map(entries.map(({ planet, system }) =>
        [JSON.stringify([system, planet]), { id: planet, system, label: names.get(planet) }]));
      return {
        resources,
        geography: {
          regions: regionIds.map(id => ({ id, label: id === UNKNOWN_REGION ? 'Unresolved region' : 'Region ' + id })),
          systems: systemRows, planets: [...byLocation.values()],
        },
      };
    },
    dispose: () => context.dispose(),
  };
}
