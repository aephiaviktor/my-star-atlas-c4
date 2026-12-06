import { createSageContext } from '@aephia/atlas-kit/client';
import { listCargoDefinitions } from '@aephia/atlas-kit/cargo';
import { getClaimStakesByProfile, listClaimStakeBuildingDefinitions, listClaimStakeDefinitions } from '@aephia/atlas-kit/claim-stakes';
import { getRecipe } from '@aephia/atlas-kit/crafting';
import { getCareerXpBudgetForProfile } from '@aephia/atlas-kit/identity';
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
  const recipes = new Map();
  const careerBudgets = new Map();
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
    async loadCraftingBudget(profile) {
      const budget = await memo(careerBudgets, profile, () => getCareerXpBudgetForProfile(context, profile, OPTIONS));
      if (!budget) throw Error('Could not read the Career XP Budget for this profile.');
      return budget.address;
    },
    async loadCraftingLabels(collections) {
      const recipeIds = [...new Set(collections.map(row => row.recipe))];
      const systemIds = [...new Set(collections.map(row => row.system))];
      const recipeNames = {};
      for (let offset = 0; offset < recipeIds.length; offset += 8) {
        await Promise.all(recipeIds.slice(offset, offset + 8).map(async id => {
          const recipe = await memo(recipes, id, () => getRecipe(context, id, OPTIONS).then(row => ({ name: row.name })));
          recipeNames[id] = recipe?.name ?? id;
        }));
      }
      const systemNames = Object.fromEntries(await Promise.all(systemIds.map(async id => [
        id, (await readSystem(id))?.name ?? id,
      ])));
      return { recipeNames, systemNames };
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
        const buildings = placed.every(building => building.definition)
          ? placed.filter(building => isProductionBuilding(building.definition))
            .map(({ definition, quantity }) => ({ name: definition.name, quantity }))
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
          : null;
        return {
          key: stake.address,
          name: definition?.name ?? 'Claim Stake',
          region: system?.regionId == null ? null : String(system.regionId),
          systemId, system: system?.name ?? null,
          planetId: stake.body.address, planet: body?.name ?? null,
          tier: definition ? TIERS.indexOf(definition.tier) + 1 || null : null,
          crew: stake.version >= 1 ? stake.neededCrew : null,
          buildings,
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
