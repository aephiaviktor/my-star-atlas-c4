window.enableC4ProductionUI = ({ consumption = false } = {}) => {
  const report = consumption ? 'consumption' : 'production';
  const panel = document.querySelector(`[data-production-panel="${report}"]`);
  const prefix = consumption ? 'consumption-overview' : 'production';
  const element = field => panel.querySelector(`#${prefix}-${field}`);
  const controls = consumption
    ? document.querySelector('#c4-production-controls').cloneNode(true)
    : panel.querySelector('#c4-production-controls');
  if (consumption) {
    controls.id = 'c4-consumption-controls';
    for (const select of controls.querySelectorAll('[data-production-filter]')) select.replaceChildren();
    controls.querySelector('[data-production-filter="asset"]').setAttribute('aria-label', 'Consumed asset');
    element('filter-note').before(controls);
    panel.querySelector('#c4-consumption-overview').hidden = false;
  }
  const filtersFrom = container => Object.fromEntries([...container.querySelectorAll('[data-production-filter]')].map(select =>
    [select.dataset.productionFilter, select]));
  const filters = filtersFrom(controls);
  const buttons = controls.querySelectorAll('[data-c4-production-chart]');
  const chartGrid = element('chart-grid');
  const filterNote = element('filter-note');
  const rateSection = document.querySelector('#c4-claim-stake-rates').content.firstElementChild.cloneNode(true);
  chartGrid.after(rateSection);
  const costSection = consumption
    ? document.querySelector('#c4-claim-stake-costs').content.firstElementChild.cloneNode(true)
    : null;
  if (costSection) rateSection.before(costSection);
  const rateFilters = filtersFrom(rateSection);
  const rateNote = rateSection.querySelector('[role="status"]');
  const rateContent = rateSection.querySelector('.claim-stake-gross-content');
  const availableProcesses = consumption ? C4Production.consumptionSources : C4Production.sources;
  const processNames = new Map(availableProcesses.map(({ id, label }) => [id, label]));
  const stakeProcesses = new Set(consumption ? [C4Production.claimStakesSource] : ['extraction', 'processing']);
  const activityProcesses = new Set(['cargo', 'combat', 'maintenance', 'upgrading']);
  const fleetActivityAssets = {
    combat: [{ id: '0', label: 'Ammunition' }, { id: '2', label: 'Fuel' }, { id: '3', label: 'Repair Kit' }],
    maintenance: [{ id: '2', label: 'Fuel' }],
  };
  let chart = 'bar';
  let identity, result, error, request, timer;
  let rateResult, rateError, rateRequest;
  let visibleStakeCosts = [];

  function setOptions(select, entries, allLabel) {
    const selected = select.value;
    select.replaceChildren(new Option(allLabel, ''));
    const byName = (a, b) => a.label.localeCompare(b.label, undefined, { numeric: true });
    for (const { id, label } of entries.sort(byName)) select.append(new Option(label, id));
    if (entries.some(({ id }) => id === selected)) select.value = selected;
  }

  function matchingRows(result, filters) {
    let rows = result?.rows ?? [];
    for (const [key, allLabel] of [
      ['region', 'All regions'], ['system', 'All systems'], ['planet', 'All planets'],
    ]) {
      const entries = new Map();
      for (const row of rows) {
        const id = row[key];
        if (!id || entries.has(id)) continue;
        const label = result.labels?.[key]?.[id];
        entries.set(id, { id, label: label ?? (key === 'region' ? `Region ${id}` : id) });
      }
      const select = filters[key];
      setOptions(select, [...entries.values()], allLabel);
      if (select.value) rows = rows.filter(row => row[key] === select.value);
    }
    const rates = !filters.process;
    const process = filters.process?.value;
    if (process) rows = rows.filter(row => row.source === process);
    const canShowFleetFuel = consumption && !rates &&
      (!process || process === 'mining' || process === 'cargo' || fleetActivityAssets[process]);
    const assets = C4Production.assetOptions(rows);
    if (canShowFleetFuel && !assets.some(asset => asset.id === C4Production.fuelAsset)) {
      assets.push({ id: C4Production.fuelAsset, label: 'Fuel' });
    }
    if (consumption) {
      for (const asset of fleetActivityAssets[process] ?? []) {
        if (!assets.some(entry => entry.id === asset.id)) assets.push(asset);
      }
    }
    setOptions(filters.asset, assets, consumption ? 'All assets' : 'All outputs');
    if (filters.asset.value) rows = rows.filter(row => row.cargoId === filters.asset.value);

    const entities = new Map(rows.filter(row => row.entity).map(row => [row.entity, row]));
    const fleets = new Map();
    const stakes = [];
    for (const [id, row] of entities) {
      if (id.startsWith('fleet:')) fleets.set(row.entityName, row.entityName);
      else stakes.push({ key: id.slice(6), name: row.entityName, planet: result.labels?.planet?.[row.planet] });
    }
    if (consumption && !rates && !filters.region.value && !filters.system.value && !filters.planet.value) {
      for (const { label, source } of result?.fleets ?? []) {
        if ((!process || source === process) && (!filters.asset.value ||
            fleetActivityAssets[source]?.some(asset => asset.id === filters.asset.value))) fleets.set(label, label);
      }
    }
    const select = filters.entity;
    const selected = select.value;
    select.replaceChildren(new Option(rates ? 'All claim stakes' : 'All fleets & claim stakes', ''));
    for (const { label, prefix, entries } of [
      { label: 'Fleets', prefix: 'fleet:', entries: fleets },
      { label: 'Claim Stakes', prefix: 'stake:', entries: C4ClaimStakeNames.optionLabels(stakes) },
    ]) {
      if (!entries.size && !(prefix === 'fleet:' && canShowFleetFuel && filters.asset.value === C4Production.fuelAsset)) continue;
      const group = document.createElement('optgroup');
      group.label = label;
      if (!rates) group.append(new Option('All ' + label.toLowerCase(), prefix));
      for (const [id, name] of [...entries].sort((a, b) => a[1].localeCompare(b[1], undefined, { numeric: true }))) {
        group.append(new Option(name, prefix + id));
      }
      select.append(group);
    }
    if ([...select.options].some(option => option.value === selected)) select.value = selected;
    if (select.value === 'fleet:' || select.value === 'stake:') return rows.filter(row => row.entity?.startsWith(select.value));
    return select.value ? rows.filter(row => row.entity === select.value) : rows;
  }

  function renderStatus(rows) {
    const coverage = result?.coverage;
    const source = filters.process.value;
    const asset = filters.asset.value;
    const fleetFuel = (!asset || asset === C4Production.fuelAsset) && !filters.entity.value.startsWith('stake:');
    const miningFuel = fleetFuel && (!source || source === 'mining');
    const notes = ['UTC'];
    const details = [];
    if (error) notes.push(error);
    else if (request && !result) notes.push(`Loading ${report}…`);
    if (result?.rawMaterialIds === null) notes.push('Cargo catalog unavailable · Asset categories incomplete');
    if (coverage && (!source || source === 'scanning')) {
      const scan = coverage.scanning;
      if (scan.error) notes.push(consumption ? 'Scanning fees unavailable' : 'Scan loot unavailable');
      if (scan.importing) notes.push('Importing scan history…');
      if (scan.verified < scan.recoveries) notes.push(`${scan.verified} of ${scan.recoveries} scan recovery receipts verified`);
      if (scan.error) details.push(scan.error);
    }
    if (coverage && (!source || source === 'mining')) {
      const mining = coverage.mining;
      if (mining.error) {
        notes.push('Mining history incomplete');
        details.push(mining.error);
      } else if (!mining.checkedAt) notes.push('Fleet transaction history has not synced yet');
      else notes.push(`Fleet history synced ${mining.checkedAt.slice(0, 16).replace('T', ' ')} UTC`);
      if (mining.missingDates?.length) notes.push('Ambiguous mining unloads excluded');
    }
    if (consumption && coverage) {
      if ((!source || source === 'mining') && (!asset || asset === '0' || asset === '1') &&
          !filters.entity.value.startsWith('stake:')) notes.push('Mining Food and Ammo use supply loads minus attributable returns');
      if (miningFuel) notes.push('Partial Mining Fuel history · verified asteroid exits and travel');
      if (!source || source === 'scanning') notes.push('Scanning coverage includes network fees only');
      if (!source || activityProcesses.has(source) || miningFuel) {
        const activity = coverage.activities;
        if (source !== 'mining') notes.push(source
          ? `Partial ${processNames.get(source)} history` : 'Partial fleet and Upgrading history');
        if (activity?.warning) {
          notes.push('Consumption verification paused');
          details.push(activity.warning);
        } else if (activity?.pending) notes.push('Verifying consumption…');
        else if (activity?.status?.some(status => status !== 'watching')) notes.push('Waiting for finalized account updates');
        if (source === 'cargo') {
          notes.push('Verified Fuel burn on matched deliveries');
          if (!activity?.fleetHistory) notes.push('Fleet transaction history has not synced yet');
        }
        if (source === 'upgrading') notes.push('Verified materials installed at starbases');
        if (source === 'combat') notes.push('Verified travel Fuel, Ammunition and Repair Kits');
        if (source === 'maintenance') notes.push('Verified travel Fuel');
        if (miningFuel) details.push('Mining Fuel includes verified tank decreases from asteroid exits and travel linked to recent mining activity. Fuel is recorded on the transaction date. Days with missing observations may be incomplete.');
        if (!source || source === 'cargo') details.push('Cargo uses observed Fuel tank decreases on trips with a matched freight delivery.');
        if (!source || source === 'combat') details.push('Combat tracks FF fleet travel, ammunition spent in attacks and verified repairs from fleet or Starbase inventory.');
        if (!source || source === 'maintenance') details.push('Maintenance tracks travel Fuel used by CFMF and CSMF fleets.');
        if (!source || source === 'upgrading') details.push('Upgrading uses observed contributions and installation refunds.');
      }
    }
    if (coverage?.crafting && (!source || source === 'starbase' || source === 'hab')) {
      const crafting = coverage.crafting;
      if (consumption) {
        notes.push('Crafting inputs estimated from confirmed completed jobs');
        details.push('Inputs use current recipe ingredients times the submitted batch count and are dated to the UTC start of each confirmed completed job.');
      } else {
        notes.push('Crafting uses current recipe yields and estimates output from submitted batches when capture is unavailable');
      }
      if (crafting.error) {
        notes.push('Crafting history incomplete');
        details.push(crafting.error);
      }
      if (crafting.importing) notes.push(consumption ? 'Importing crafting inputs…' : 'Importing crafting output…');
      else if (consumption && crafting.unresolvedSources?.some(process => !source || source === process)) {
        notes.push('Some crafting inputs could not be resolved');
      }
      else if (crafting.missingDates?.length) notes.push('Some crafting output quantities are unavailable');
    }
    if (coverage?.stakes && (!source || stakeProcesses.has(source))) {
      const stakes = coverage.stakes;
      const firstRecorded = rows.reduce((first, row) =>
        stakeProcesses.has(row.source) && (!first || row.date < first) ? row.date : first, null);
      notes.push(firstRecorded ? `Partial Claim Stake history · first recorded ${firstRecorded} UTC` : 'Partial Claim Stake history');
      notes.push(consumption ? 'Claim Stake usage measured from net decreases' : 'Claim Stake output measured from net increases');
      if (stakes.warning) {
        notes.push('Claim Stake verification paused');
        details.push(stakes.warning);
      } else if (stakes.pending) notes.push('Verifying Claim Stake settlements…');
      else if (stakes.status && stakes.status !== 'watching' && source) notes.push('Waiting for finalized account updates');
      details.push(consumption
        ? 'Verified net inventory decreases are counted as usage. Open the Claim Stake cost allocation table to see attribution and allocated units.'
        : 'Verified net inventory increases are counted as extraction or processing based on the installed buildings.');
      details.push('Missing observations or multiple writes between snapshots can leave gaps.');
    }
    filterNote.textContent = notes.join(' · ');
    filterNote.title = details.join('\n');
  }

  function renderRates() {
    const items = C4Production.summarizeClaimStakeRates(matchingRows(rateResult, rateFilters));
    const notes = ['Configured rates'];
    if (rateResult?.checkedAt) notes.push(`Snapshot ${rateResult.checkedAt.slice(0, 16).replace('T', ' ')} UTC`);
    if (rateResult?.warning) notes.push(rateResult.warning);
    if (rateError && rateResult) notes.push(rateError);
    if (rateResult?.failures.length) notes.push(`${rateResult.failures.length} of ${rateResult.activeStakes} active stakes unavailable`);
    if (rateResult?.mismatches) notes.push(`${rateResult.mismatches} differ from stored net rates`);
    rateNote.textContent = notes.join(' · ');
    rateNote.title = [
      'Actual quantities depend on uptime, building inputs and available storage.',
      ...new Set(rateResult?.failures ?? []),
    ].join('\n');

    rateContent.replaceChildren();
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'chart-empty';
      empty.textContent = rateError || (rateRequest && !rateResult ? 'Loading Claim Stake rates…' : 'No rates available for this selection.');
      rateContent.append(empty);
      return;
    }

    const table = document.createElement('table');
    table.className = 'fleet-table claim-stake-gross-table';
    table.setAttribute('aria-label', `Gross Claim Stake ${report} rates`);
    const header = table.createTHead().insertRow();
    const columns = consumption
      ? ['Asset', 'Building consumption (units/h)', 'Extraction Fuel draw (units/h)', 'Gross consumption (units/h)']
      : ['Asset', 'Building output (units/h)', 'Planetary extraction (units/h)', 'Gross production (units/h)'];
    columns.push(`Gross ${report} (units/d)`);
    for (const label of columns) {
      const cell = document.createElement('th');
      cell.scope = 'col';
      cell.textContent = label;
      header.append(cell);
    }
    const body = table.createTBody();
    for (const { name, buildingRate, planetRate, total } of items) {
      const row = body.insertRow();
      row.insertCell().textContent = name;
      for (const rate of [buildingRate, planetRate, total]) {
        row.insertCell().textContent = formatDecimal(C4Production.claimStakeUnitsPerHour(rate));
      }
      row.insertCell().textContent = formatDecimal(C4Production.claimStakeUnitsPerHour(total) * 24);
    }
    header.lastElementChild.title = 'Current gross hourly rate × 24';
    rateContent.append(table);
  }

  function renderStakeCosts() {
    if (!costSection?.open || costSection.hidden) return;
    const body = costSection.querySelector('tbody');
    const assetNames = new Map(C4Production.assetOptions(visibleStakeCosts.map(({ row }) => row)).map(({ id, label }) => [id, label]));
    const tableRows = visibleStakeCosts.map(({ cost, row }) => {
      const tr = document.createElement('tr');
      const stake = row.entityName === 'Claim Stake' ? `Claim Stake · ${cost.stake.slice(0, 8)}` : row.entityName;
      const values = [cost.date, stake, assetNames.get(cost.cargoId), C4Production.claimStakeTags[cost.attribution],
        ...[cost.quantity, cost.extraction, cost.processing, cost.unallocated].map(units => formatWholeNumber(BigInt(units)))];
      for (const value of values) tr.insertCell().textContent = value;
      tr.cells[1].title = cost.stake;
      if (cost.basis === 'fuel-allocated-by-output') {
        tr.cells[3].title = `Fuel allocated by output · ${formatWholeNumber(BigInt(cost.extractionOutput))} Extraction units · ${formatWholeNumber(BigInt(cost.processingOutput))} Processing units`;
      }
      return tr;
    });
    body.replaceChildren(...tableRows);
  }

  costSection?.addEventListener('toggle', renderStakeCosts);

  function renderHistory() {
    const period = C4MiningCharts.miningPeriod(new Date().toISOString(), filters.period.value);
    const dates = C4ReportCharts.datesInPeriod(period);
    const rows = matchingRows(result, filters).filter(row => row.date >= dates[0] && row.date <= dates.at(-1));
    if (costSection) {
      const visible = new Map(rows.filter(row => row.source === C4Production.claimStakesSource)
        .map(row => [C4Production.claimStakeCostKey(row), row]));
      visibleStakeCosts = (result?.claimStakeCosts ?? []).flatMap(cost => {
        const row = visible.get(C4Production.claimStakeCostKey(cost));
        return row ? [{ cost, row }] : [];
      }).sort((a, b) => b.cost.date.localeCompare(a.cost.date) || a.row.entityName.localeCompare(b.row.entityName));
      costSection.hidden = !visibleStakeCosts.length;
      renderStakeCosts();
    }
    const process = filters.process.value;
    const stakeOnly = stakeProcesses.has(process);
    const coverage = result?.coverage;
    const scan = !process || process === 'scanning' ? coverage?.scanning : null;
    const mining = !process || process === 'mining' ? coverage?.mining : null;
    const crafting = !process || process === 'starbase' || process === 'hab' ? coverage?.crafting : null;
    const missingDates = new Set([
      ...(scan?.missingLootDates ?? []), ...(mining?.missingDates ?? []), ...(crafting?.missingDates ?? []),
    ]);
    const incomplete = scan?.importing || scan?.error || (mining && (mining.error || !mining.checkedAt)) ||
      crafting?.importing || crafting?.error || crafting?.unresolvedSources?.some(source => !process || process === source);
    const fleetSyncDay = mining?.checkedAt?.slice(0, 10);
    const chartRows = rows.map(row => ({
      ...row, partial: stakeProcesses.has(row.source) || activityProcesses.has(row.source) ||
        (consumption && row.source === 'mining' && row.cargoId === C4Production.fuelAsset),
    }));
    const materialRows = chartRows.filter(row => row.cargoId !== C4Production.feeAsset);
    const fees = chartRows.filter(row => row.cargoId === C4Production.feeAsset);
    const { items, total, activeDays } = C4Production.summarizeProduction(materialRows);
    renderStatus(materialRows);

    const dayLabel = `${dates.length} UTC ${dates.length === 1 ? 'date' : 'dates'}`;
    setText(element('avg-label'), 'Daily Average');
    setText(element('avg-value'), activeDays ? formatDecimal(Number(total) / dates.length) : '—');
    setText(element('avg-note'), 'Recorded units over ' + dayLabel);
    setText(element('total-value'), activeDays ? formatWholeNumber(total) : '—');
    const totalLabel = consumption
      ? stakeOnly ? 'Recorded Net Consumption' : 'Recorded Resource Consumption'
      : stakeOnly ? 'Recorded Net Output' : 'Production';
    setText(element('total-label'), totalLabel);
    setText(element('total-note'), period.label);
    setText(element('top-value'), items[0]?.name ?? '—');
    setText(element('top-note'), 'Highest recorded volume');
    setText(element('count-value'), formatWholeNumber(items.length));
    setText(element('count-note'), consumption ? 'Resources with recorded usage' : 'Items with recorded output');

    for (const button of buttons) {
      const active = button.dataset.c4ProductionChart === chart;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    const labels = C4ReportCharts.reportLabels(rows, result?.labels);
    const rawIds = new Set(result?.rawMaterialIds ?? []);
    const rawMaterials = materialRows.filter(row => rawIds.has(row.cargoId));
    const otherAssets = materialRows.filter(row => !rawIds.has(row.cargoId));
    const series = (rows, field, labelsForField, unknown, unit) => ({
      rows, field, labels: labelsForField, regions: labels.region, unknown, unit,
    });
    const assetSeries = rows => series(rows, 'cargoId', labels.asset, 'Unknown asset');
    const other = [assetSeries(otherAssets)];
    if (fees.length) other.push(series(fees, 'cargoId', labels.asset, 'Network Fees', 'nZINK'));
    C4ReportCharts.renderSections(chartGrid, [
      { title: 'Raw Materials', series: [assetSeries(rawMaterials)] },
      { title: 'Sources', series: [series(materialRows, 'entity', labels.entity, 'No fleet or Claim Stake')] },
      { title: 'Processes', series: [series(materialRows, 'source', processNames, 'Unknown process')] },
      { title: consumption ? 'Other Assets' : 'Other Outputs', series: other },
      { title: 'Planets', series: [series(materialRows, 'planet', labels.planet, 'Unknown planet')] },
      { title: 'Systems', series: [series(materialRows, 'system', labels.system, 'Unknown system')] },
    ], period, chart, {
      signed: consumption, isIncomplete: date => incomplete || missingDates.has(date) ||
        (fleetSyncDay && date > fleetSyncDay),
      empty: error && !result ? error : request && !result ? `Loading ${report}…` : 'No recorded units for this selection.',
    });
  }

  const readReport = consumption ? options => api.getDailyConsumptionTotal(options) : options => api.getDailyProduction(options);

  async function refreshRates(faction, key) {
    if (rateRequest?.key === key) return;
    const token = { key };
    rateRequest = token;
    rateError = null;
    renderRates();
    const isCurrent = () => rateRequest === token && key === JSON.stringify(getRefreshContext());
    try {
      const response = await readReport({ faction, claimStakeRates: true });
      if (!isCurrent()) return;
      if (!response || response.error) throw Error(response?.error ?? 'Unable to load Claim Stake rates.');
      rateResult = response;
    } catch (failure) {
      if (isCurrent()) rateError = failure.message;
    } finally {
      if (isCurrent()) {
        rateRequest = null;
        renderRates();
      } else if (rateRequest === token) {
        rateRequest = null;
      }
    }
  }

  async function refresh({ force = false, backfill = false } = {}) {
    const { faction, playerProfile } = getRefreshContext();
    const key = JSON.stringify({ faction, playerProfile });
    if (request?.key === key && !force) return;
    clearTimeout(timer);
    if (identity !== key) {
      identity = key;
      result = null;
      rateResult = rateRequest = rateError = null;
      for (const [field, select] of Object.entries(filters)) {
        if (field !== 'period') select.value = '';
      }
      for (const select of Object.values(rateFilters)) select.value = '';
      renderRates();
    }
    error = null;
    if (!playerProfile) {
      request = null;
      error = 'Configure a C4 player profile in Settings.';
      rateError = error;
      renderHistory();
      renderRates();
      return;
    }
    if (!backfill) void refreshRates(faction, key);
    const token = { key };
    request = token;
    renderHistory();
    let continueImport = false;
    const isCurrent = () => request === token && key === JSON.stringify(getRefreshContext());
    try {
      const response = await readReport({ faction, force, backfill });
      if (!isCurrent()) return;
      if (!response || response.error) throw Error(response?.error ?? `Unable to load ${report} history.`);
      result = response;
      continueImport = result.coverage?.scanning.importing || result.coverage?.crafting?.importing ||
        result.coverage?.stakes?.pending || result.coverage?.activities?.pending;
    } catch (failure) {
      if (isCurrent()) error = failure.message;
    } finally {
      if (isCurrent()) {
        request = null;
        renderHistory();
        if (continueImport) timer = setTimeout(() => {
          if (key === JSON.stringify(getRefreshContext())) void refresh({ backfill: true });
        }, result.coverage.scanning.retry ? 8000 : 1500);
      } else if (request === token) {
        request = null;
      }
    }
  }

  for (const select of Object.values(filters)) select.addEventListener('change', renderHistory);
  for (const select of Object.values(rateFilters)) select.addEventListener('change', renderRates);
  for (const button of buttons) button.addEventListener('click', () => {
    chart = button.dataset.c4ProductionChart;
    renderHistory();
  });
  filters.process.append(new Option('All processes', ''), ...availableProcesses.map(({ id, label }) => new Option(label, id)));
  filters.period.append(...C4MiningCharts.periods.map(([id, label]) => new Option(label, id)));
  filters.period.value = 'launch';
  panel.classList.add('c4-production-layout');
  controls.hidden = false;
  if (consumption) window.C4ConsumptionUI = { refresh };
  else window.C4ProductionUI = { refresh };
  renderHistory();
  renderRates();
};
