(function (root) {
  const sources = [
    { id: 'scanning', label: 'Scanning' },
    { id: 'mining', label: 'Mining' },
    { id: 'extraction', label: 'Claim Stake Extraction' },
    { id: 'starbase', label: 'Starbase Crafting' },
    { id: 'hab', label: 'Crafting Habs' },
    { id: 'processing', label: 'Claim Stake Processing' },
  ];
  const feeAsset = 'network-fees';
  const fuelAsset = '2';
  const claimStakesSource = 'claim-stakes';
  const claimStakeTags = {
    'shared-fuel': 'Shared Fuel',
    'processor-input': 'Processor input',
    unattributed: 'Unattributed',
  };
  const consumptionSources = [
    ...sources.filter(source => source.id !== 'extraction' && source.id !== 'processing'),
    { id: claimStakesSource, label: 'Claim Stakes' },
    { id: 'cargo', label: 'Cargo' },
    { id: 'combat', label: 'Combat' },
    { id: 'maintenance', label: 'Maintenance' },
    { id: 'upgrading', label: 'Upgrading' },
  ];

  function productionReport({ scanning, mining, crafting, stakeProduction, activityConsumption, regionLabels = new Map(), signed = false }) {
    const rows = new Map();
    const regions = new Map(regionLabels);
    const systems = new Map();
    const planets = new Map();
    for (const geography of [mining?.geography, crafting?.geography, stakeProduction?.geography, activityConsumption?.geography]) {
      for (const { id, label } of geography?.regions ?? []) regions.set(id, label);
      for (const system of geography?.systems ?? []) systems.set(system.id, system);
      for (const planet of geography?.planets ?? []) planets.set(planet.id, planet.label);
    }
    const stakes = new Map();
    for (const stake of mining?.claimStakes?.stakes ?? []) {
      stakes.set(stake.key, stake);
      if (stake.region && stake.regionLabel) regions.set(stake.region, stake.regionLabel);
      if (stake.systemId && stake.system) {
        systems.set(stake.systemId, {
          id: stake.systemId, label: stake.system, region: stake.region ?? systems.get(stake.systemId)?.region,
        });
      }
      if (stake.planetId && stake.planet) planets.set(stake.planetId, stake.planet);
    }

    function add({ date, cargoId, name, quantity, region, system, planet, source, recipe, recipeName, fleet, stake, basis, attribution }) {
      const units = BigInt(quantity);
      if (signed ? units === 0n : units <= 0n) return;
      const item = String(cargoId);
      const regionId = region ?? systems.get(system)?.region;
      const location = regionId != null && regionId !== 'unresolved' ? String(regionId) : null;
      const entity = stake ? 'stake:' + stake : fleet ? 'fleet:' + fleet : null;
      const key = JSON.stringify([date, item, location, system, planet, source, recipe, entity, basis, attribution]);
      const row = rows.get(key);
      if (row) row.quantity += units;
      else rows.set(key, {
        date, cargoId: item, name, quantity: units, source,
        region: location, system: system ?? null, planet: planet ?? null,
        recipe: recipe ?? null, recipeName: recipeName ?? null, entity,
        entityName: stake ? stakes.get(stake)?.name ?? 'Claim Stake' : fleet ?? null,
        ...(basis ? { basis } : {}),
        ...(attribution ? { attribution } : {}),
      });
    }

    const lootNames = new Map((scanning?.loot ?? []).map(item => [String(item.cargoId), item.label]));
    for (const row of scanning?.dailyLoot ?? []) add({
      date: row.isoDate, cargoId: row.cargoId, name: lootNames.get(String(row.cargoId)),
      quantity: row.quantity, region: row.regionId, source: 'scanning', fleet: row.fleetName || row.fleetAddress,
    });
    for (const row of mining?.entries ?? []) add({
      date: new Date(row.time).toISOString().slice(0, 10), cargoId: row.resource, name: row.resourceName,
      quantity: row.quantity, system: row.system, planet: row.planet, source: 'mining',
      fleet: row.fleetName || row.fleetAddress,
    });
    for (const row of crafting?.baselines ?? []) {
      const date = new Date(row.time).toISOString().slice(0, 10);
      for (const item of row.items) add({
        ...item, date, system: row.system, source: row.source, recipe: row.recipe, recipeName: row.recipeName, basis: row.basis,
      });
    }
    for (const evidence of [stakeProduction, activityConsumption]) {
      for (const row of evidence?.rows ?? []) add({
        ...row,
        date: new Date(row.time).toISOString().slice(0, 10),
        name: row.recipeName ?? row.name ?? evidence.resources?.[row.cargoId],
      });
    }

    const labels = { region: Object.fromEntries(regions), system: {}, planet: Object.fromEntries(planets) };
    for (const [id, system] of systems) labels.system[id] = system.label;
    return {
      rows: [...rows.values()].filter(row => row.quantity !== 0n).map(row => ({ ...row, quantity: row.quantity.toString() })),
      labels,
    };
  }

  function consumptionReport({ mining, scanning, crafting, stakeConsumption, activityConsumption }) {
    const miningSupplies = mining && {
      ...mining, entries: mining.entries?.filter(row => String(row.resource) !== fuelAsset),
    };
    const stakeUsage = stakeConsumption && { ...stakeConsumption, rows: (stakeConsumption.rows ?? []).map(row => ({
      ...row,
      source: claimStakesSource,
      attribution: String(row.cargoId) === fuelAsset ? 'shared-fuel' :
        row.source === 'processing' ? 'processor-input' : 'unattributed',
    })) };
    const craftingInputs = crafting && { geography: crafting.geography, baselines: crafting.inputs };
    const report = productionReport({
      mining: miningSupplies, crafting: craftingInputs, stakeProduction: stakeUsage, activityConsumption, signed: true,
    });
    report.claimStakeCosts = allocateClaimStakeCosts(report.rows, stakeConsumption?.productionRows);
    for (const row of scanning?.dailyFees ?? []) {
      report.rows.push({
        date: row.isoDate, cargoId: feeAsset, name: 'Network Fees (nZINK)',
        quantity: row.quantity, source: 'scanning', region: null, system: null, planet: null,
        entity: 'fleet:' + row.fleetName, entityName: row.fleetName,
      });
    }
    report.fleets = activityConsumption?.fleets ?? [];
    return report;
  }

  const claimStakeCostKey = ({ date, entity, cargoId, attribution }) => JSON.stringify([date, entity, cargoId, attribution]);

  function allocateClaimStakeCosts(rows, productionRows = []) {
    const output = new Map();
    for (const { stake, time, quantity, source } of productionRows) {
      if (!stake || (source !== 'extraction' && source !== 'processing')) continue;
      const key = JSON.stringify([new Date(time).toISOString().slice(0, 10), stake]);
      if (!output.has(key)) output.set(key, { extraction: 0n, processing: 0n });
      output.get(key)[source] += BigInt(quantity);
    }

    // Earnings can price these allocations by asset and UTC day without changing observed consumption totals.
    const daily = new Map();
    for (const row of rows) {
      if (row.source !== claimStakesSource || !row.entity?.startsWith('stake:')) continue;
      const key = claimStakeCostKey(row);
      if (!daily.has(key)) daily.set(key, { ...row, quantity: 0n });
      daily.get(key).quantity += BigInt(row.quantity);
    }
    return [...daily.values()].map(({ date, entity, cargoId, attribution, quantity }) => {
      const stake = entity.slice('stake:'.length);
      const recorded = output.get(JSON.stringify([date, stake]));
      let extraction = 0n;
      let processing = 0n;
      let basis = 'unallocated';
      if (attribution === 'processor-input') {
        processing = quantity;
        basis = 'direct-processor-input';
      } else if (attribution === 'shared-fuel' && recorded) {
        const total = recorded.extraction + recorded.processing;
        if (total > 0n) {
          // Round once per stake and UTC day, and carry the remainder to Processing.
          extraction = (quantity * recorded.extraction + total / 2n) / total;
          processing = quantity - extraction;
          basis = 'fuel-allocated-by-output';
        }
      }
      return {
        date, entity, stake, cargoId, attribution, basis,
        quantity: String(quantity),
        extraction: String(extraction),
        processing: String(processing),
        unallocated: String(quantity - extraction - processing),
        ...(basis === 'fuel-allocated-by-output' && {
          extractionOutput: String(recorded.extraction),
          processingOutput: String(recorded.processing),
        }),
      };
    });
  }

  const isAssetName = name => Boolean(name) && !/^(?:Cargo|Resource) #/.test(name);

  function assetOptions(rows) {
    const entries = new Map();
    for (const { cargoId, name } of rows) {
      if (!entries.has(cargoId) || isAssetName(name)) {
        entries.set(cargoId, name ?? `Cargo #${cargoId}`);
      }
    }
    return [...entries].map(([id, label]) => ({ id, label }));
  }

  function isAssetFlowRow(row, firstDay, lastDay) {
    return row.cargoId !== feeAsset && row.date >= firstDay && row.date <= lastDay && BigInt(row.quantity) !== 0n;
  }

  function assetFlowOptions(produced, consumed, firstDay, lastDay) {
    return assetOptions([produced, consumed].flatMap(report =>
      (report?.rows ?? []).filter(row => isAssetFlowRow(row, firstDay, lastDay)),
    )).sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
  }

  function assetFlowReport(produced, consumed, cargoId, firstDay, lastDay) {
    function summarize(report, processes) {
      if (!report) return { total: null, groups: [] };
      const bySource = new Map();
      let total = 0n;
      for (const row of report.rows) {
        if (row.cargoId !== cargoId || !isAssetFlowRow(row, firstDay, lastDay)) continue;
        const quantity = BigInt(row.quantity);
        if (!bySource.has(row.source)) {
          bySource.set(row.source, {
            id: row.source, label: processes.find(source => source.id === row.source)?.label ?? 'Unknown process',
            quantity: 0n, rows: [],
          });
        }
        const group = bySource.get(row.source);
        group.quantity += quantity;
        group.rows.push(row);
        total += quantity;
      }
      const magnitude = value => value < 0n ? -value : value;
      const groups = [...bySource.values()].sort((a, b) => {
        const difference = magnitude(b.quantity) - magnitude(a.quantity);
        return difference > 0n ? 1 : difference < 0n ? -1 : a.label.localeCompare(b.label);
      });
      return { total, groups };
    }

    const production = summarize(produced, sources);
    const consumption = summarize(consumed, consumptionSources);
    const net = production.total === null || consumption.total === null ? null : production.total - consumption.total;
    return { production, consumption, net };
  }

  function assetRecipeFlow(jobs, cargoId, firstDay, lastDay) {
    function relatedAssets(selectedJobs, relatedJobs) {
      const byId = new Map(relatedJobs.map(job => [job.id, job]));
      const groups = new Map();
      const linkedJobs = new Set();
      for (const job of selectedJobs) {
        const date = job.time.slice(0, 10);
        if (date < firstDay || date > lastDay ||
            !job.items.some(item => item.cargoId === cargoId && BigInt(item.quantity) > 0n)) continue;
        const counterpart = byId.get(job.id);
        for (const item of counterpart?.items ?? []) {
          const quantity = BigInt(item.quantity);
          if (quantity <= 0n || item.cargoId === cargoId) continue;
          if (!groups.has(item.cargoId)) {
            groups.set(item.cargoId, { id: item.cargoId, label: item.name ?? `Cargo #${item.cargoId}`, quantity: 0n, rows: [] });
          }
          const group = groups.get(item.cargoId);
          group.quantity += quantity;
          group.rows.push({
            ...item, date, system: job.system, source: job.source, recipe: job.recipe, recipeName: job.recipeName,
          });
          linkedJobs.add(job.id);
        }
      }
      return {
        count: linkedJobs.size,
        groups: [...groups.values()].sort((a, b) => a.quantity === b.quantity ? a.label.localeCompare(b.label)
          : a.quantity > b.quantity ? -1 : 1),
      };
    }

    return {
      production: relatedAssets(jobs?.outputs ?? [], jobs?.inputs ?? []),
      consumption: relatedAssets(jobs?.inputs ?? [], jobs?.outputs ?? []),
    };
  }

  function summarizeProduction(rows) {
    const items = new Map();
    const activeDays = new Set();
    let total = 0n;
    for (const row of rows) {
      const units = BigInt(row.quantity);
      if (!items.has(row.cargoId)) items.set(row.cargoId, {
        name: row.name ?? `Cargo #${row.cargoId}`, total: 0n, days: new Map(), sources: new Map(),
      });
      const item = items.get(row.cargoId);
      if (isAssetName(row.name)) item.name = row.name;
      item.total += units;
      item.days.set(row.date, (item.days.get(row.date) ?? 0n) + units);
      item.sources.set(row.source, (item.sources.get(row.source) ?? 0n) + units);
      total += units;
      activeDays.add(row.date);
    }
    return {
      items: [...items.values()].sort((a, b) => a.total > b.total ? -1
        : a.total < b.total ? 1 : a.name.localeCompare(b.name)),
      total,
      activeDays: activeDays.size,
    };
  }

  function claimStakeRateReport(snapshot, consumption) {
    const labels = { region: {}, system: {}, planet: {} };
    const rows = [];
    const failures = [];
    let activeStakes = 0;
    let mismatches = 0;
    for (const stake of snapshot.stakes) {
      if (stake.status !== 'Active') continue;
      activeStakes += 1;
      const { grossRates, region, systemId: system, planetId: planet } = stake;
      if (!grossRates?.resources) {
        failures.push(grossRates?.error ?? 'Missing rate breakdown.');
        continue;
      }
      if (!grossRates.matchesStoredRates) mismatches += 1;
      if (region && stake.regionLabel) labels.region[region] = stake.regionLabel;
      if (system && stake.system) labels.system[system] = stake.system;
      if (planet && stake.planet) labels.planet[planet] = stake.planet;
      for (const resource of grossRates.resources) {
        const buildingRate = consumption ? resource.consumption : resource.production;
        const planetRate = consumption ? resource.fuelDraw : resource.extraction;
        if (buildingRate === '0' && planetRate === '0') continue;
        rows.push({
          cargoId: resource.cargoId, name: resource.name, buildingRate, planetRate,
          region, system, planet, entity: 'stake:' + stake.key, entityName: stake.name,
        });
      }
    }
    return { rows, labels, activeStakes, failures, mismatches, checkedAt: snapshot.checkedAt, warning: snapshot.cacheWarning };
  }

  function summarizeClaimStakeRates(rows) {
    const items = new Map();
    for (const row of rows) {
      if (!items.has(row.cargoId)) items.set(row.cargoId, {
        name: row.name ?? `Cargo #${row.cargoId}`, buildingRate: 0n, planetRate: 0n, total: 0n,
      });
      const item = items.get(row.cargoId);
      const buildingRate = BigInt(row.buildingRate);
      const planetRate = BigInt(row.planetRate);
      if (isAssetName(row.name)) item.name = row.name;
      item.buildingRate += buildingRate;
      item.planetRate += planetRate;
      item.total += buildingRate + planetRate;
    }
    return [...items.values()].sort((a, b) => a.total > b.total ? -1
      : a.total < b.total ? 1 : a.name.localeCompare(b.name));
  }

  // Atlas Kit reports Claim Stake rates in units per second with 10 fractional bits.
  const claimStakeUnitsPerHour = raw => Number(raw) * 3600 / 1024;
  const model = {
    productionReport, consumptionReport, summarizeProduction, assetOptions, assetFlowOptions, assetFlowReport, assetRecipeFlow,
    sources, consumptionSources, feeAsset, fuelAsset,
    claimStakesSource, claimStakeTags, claimStakeCostKey,
    claimStakeRateReport, summarizeClaimStakeRates, claimStakeUnitsPerHour,
  };
  if (typeof module === 'object') module.exports = model;
  else root.C4Production = model;
})(globalThis);
