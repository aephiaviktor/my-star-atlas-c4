import { createSageContext, readMeta, ZINK_PTR_GAME_ADDRESS, ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';
import { preloadDefinitions } from '@aephia/atlas-kit';
import { listCargoDefinitions } from '@aephia/atlas-kit/cargo';
import { deriveClaimStakeProductionBreakdown, getClaimStakesByProfile, listClaimStakeBuildingDefinitions, listClaimStakeDefinitions } from '@aephia/atlas-kit/claim-stakes';
import { getRecipe } from '@aephia/atlas-kit/crafting';
import { getTerritoryRegions } from '@aephia/atlas-kit/factions';
import { getCareerXpBudgetForProfile, getCharacterForProfile } from '@aephia/atlas-kit/identity';
import { getStarbasePlayersByCharacter } from '@aephia/atlas-kit/starbases';
import { getStarSystem, getCelestialBody } from '@aephia/atlas-kit/world';
import { getScanPatterns } from '@aephia/atlas-kit/scanning';
import { address, createSolanaRpc, getAddressEncoder, getProgramDerivedAddress, getU16Encoder } from '@solana/kit';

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

export function createMiningReferenceData({ rpc = createSolanaRpc('https://testnet-rpc.z.ink') } = {}) {
  const context = createSageContext({ cluster: 'zink-ptr', rpc });
  const systems = new Map();
  const bodies = new Map();
  const recipes = new Map();
  const careerBudgets = new Map();
  let cargo, scanPatterns, regionLabels, scanRegions;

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

  function loadRegionLabels() {
    regionLabels ??= getTerritoryRegions(context, OPTIONS).then(({ regions }) =>
      new Map(regions.map(({ id, name }) => [String(id), name ? `${id} - ${name}` : `Region ${id}`]))).catch(() => {
      regionLabels = undefined;
      return new Map();
    });
    return regionLabels;
  }

  function regionLabel(labels, id) {
    return id === UNKNOWN_REGION ? 'Unresolved region' : labels.get(id) ?? `Region ${id}`;
  }

  async function loadSystemGeography(entries) {
    const ids = [...new Set(entries.map(row => row.system).filter(Boolean))];
    const [resolved, labels] = await Promise.all([
      Promise.all(ids.map(readSystem)),
      ids.length ? loadRegionLabels() : new Map(),
    ]);
    const systems = ids.map((id, index) => ({
      id, label: resolved[index]?.name ?? id,
      region: String(resolved[index]?.regionId ?? UNKNOWN_REGION),
    }));
    const regions = [...new Set(systems.map(row => row.region))]
      .map(id => ({ id, label: regionLabel(labels, id) }));
    return { regions, systems };
  }

  return {
    loadResources,
    loadRegionLabels,
    async loadRawMaterialIds() {
      const definitions = await listCargoDefinitions(context);
      // The C4 cargo catalog assigns minerals and gases to category 2, cultivation resources to 3.
      return definitions.filter(({ categoryId }) => categoryId === 2 || categoryId === 3).map(({ id }) => String(id));
    },
    async loadStarbaseInventory(profile) {
      const character = await getCharacterForProfile(context, address(profile), OPTIONS);
      const starbases = await getStarbasePlayersByCharacter(context, character.address, { ...OPTIONS, refresh: true });
      return Promise.all(starbases.map(async ({ system, cargo }) => ({
        id: system.address,
        label: (await readSystem(system.address))?.name ?? system.address,
        items: cargo.items.map(({ id, name, quantityRaw }) => ({
          id, label: name, quantity: quantityRaw.toString(),
        })),
      })));
    },
    async loadScanRegions() {
      const regionLabels = await loadRegionLabels();
      if (!regionLabels.size) return { regionLabels, regionByLootProfile: new Map() };
      const game = getAddressEncoder().encode(ZINK_PTR_GAME_ADDRESS);
      const encodeRegion = getU16Encoder();
      scanRegions ??= Promise.all([...regionLabels.keys()].map(async id => {
        const [key] = await getProgramDerivedAddress({
          programAddress: ZINK_PTR_PROGRAM_ADDRESSES.sage,
          seeds: ['ScanLootProfile', game, encodeRegion.encode(Number(id))],
        });
        return [key, Number(id)];
      })).then(entries => new Map(entries)).catch(error => {
        scanRegions = undefined;
        throw error;
      });
      return { regionLabels, regionByLootProfile: await scanRegions };
    },
    async loadClaimStakeBuildingCatalog() {
      const loaded = await preloadDefinitions(context, ['buildings']);
      const section = readMeta(loaded)?.sections.find(section => section.section === 'buildings');
      if (!section) throw Error('Claim Stake building catalog version unavailable');
      const definitions = await listClaimStakeBuildingDefinitions(context);
      return { sequence: section.sequenceId, definitions: new Map(definitions.map(row => [row.id, row])) };
    },
    async loadCraftingBudget(profile) {
      const budget = await memo(careerBudgets, profile, () => getCareerXpBudgetForProfile(context, profile, OPTIONS));
      if (!budget) throw Error('Could not read the Career XP Budget for this profile.');
      return budget.address;
    },
    async loadCraftingRecipes(recipeIds) {
      const definitions = new Map();
      for (let offset = 0; offset < recipeIds.length; offset += 8) {
        await Promise.all(recipeIds.slice(offset, offset + 8).map(async id => {
          const recipe = await memo(recipes, id, () => getRecipe(context, id, OPTIONS));
          if (recipe?.game.address === ZINK_PTR_GAME_ADDRESS) definitions.set(id, recipe);
        }));
      }
      return definitions;
    },
    loadSystemGeography,
    async loadPlanetLabels(entries) {
      const ids = [...new Set(entries.map(row => row.planet))];
      const bodies = await Promise.all(ids.map(readBody));
      return Object.fromEntries(ids.map((id, index) => [id, bodies[index]?.name ?? null]));
    },
    async loadClaimStakes(profile, { includeGrossRates = false } = {}) {
      const stakes = await getClaimStakesByProfile(context, address(profile), OPTIONS);
      const checkedAt = new Date().toISOString();
      if (!stakes.length) return { ok: true, checkedAt, stakes: [] };
      const [stakeDefinitions, buildingDefinitions, labels, resources] = await Promise.all([
        listClaimStakeDefinitions(context),
        listClaimStakeBuildingDefinitions(context).catch(() => null),
        loadRegionLabels(),
        includeGrossRates ? loadResources() : {},
      ]);
      const definitions = new Map(stakeDefinitions.map(row => [row.id, row]));
      const buildingById = new Map(buildingDefinitions?.map(row => [row.id, row]) ?? []);
      const rows = await Promise.all(stakes.map(async stake => {
        const definition = definitions.get(stake.claimStakeDefinitionId);
        const body = await readBody(stake.body.address);
        const systemId = body?.system.address ?? null;
        const system = systemId ? await readSystem(systemId) : null;
        const region = system?.regionId == null ? null : String(system.regionId);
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
        let grossRates;
        if (includeGrossRates && status === 'Active') {
          try {
            if (!definition || !buildingDefinitions || body?.kind !== 'planet') {
              throw Error('The deed, building catalog, or planet is unavailable.');
            }
            const breakdown = deriveClaimStakeProductionBreakdown({
              stake, stakeDefinition: definition, buildingDefinitions, planet: body, fuel: { id: FUEL_ID },
            });
            grossRates = {
              matchesStoredRates: breakdown.matchesStoredRates,
              resources: breakdown.resources.map(row => ({
                cargoId: String(row.cargoId),
                name: resources[row.cargoId] ?? stake.resources.netProduction.find(rate => rate.id === row.cargoId)?.name,
                production: row.production.ratePerSecondRaw.toString(),
                extraction: row.extraction.ratePerSecondRaw.toString(),
                consumption: row.consumption.ratePerSecondRaw.toString(),
                fuelDraw: row.fuelDraw.ratePerSecondRaw.toString(),
              })),
            };
          } catch (error) {
            grossRates = { error: error.message };
          }
        }
        return {
          key: stake.address,
          name: definition?.name ?? 'Claim Stake',
          region, regionLabel: region === null ? null : regionLabel(labels, region),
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
          ...(grossRates && { grossRates }),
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
      const bodyIds = [...new Set(entries.map(entry => entry.planet).filter(Boolean))];
      const resourcesRequest = loadResources();
      const resolvedBodies = await Promise.all(bodyIds.map(readBody));
      const bodiesById = new Map(bodyIds.map((id, i) => [id, resolvedBodies[i]]));
      const locations = entries.map(({ planet, system }) => ({
        planet, system: system ?? bodiesById.get(planet)?.system.address,
      }));
      const [resources, geography] = await Promise.all([resourcesRequest, loadSystemGeography(locations)]);
      const byLocation = new Map(locations.filter(({ planet }) => planet).map(({ planet, system }) =>
        [JSON.stringify([system, planet]), { id: planet, system, label: bodiesById.get(planet)?.name ?? planet }]));
      return {
        resources,
        geography: { ...geography, planets: [...byLocation.values()] },
      };
    },
    dispose: () => context.dispose(),
  };
}
