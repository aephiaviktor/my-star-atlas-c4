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
  const filters = Object.fromEntries([...controls.querySelectorAll('[data-production-filter]')].map(select =>
    [select.dataset.productionFilter, select]));
  const view = controls.querySelector('[data-c4-production-view]');
  const buttons = controls.querySelectorAll('[data-c4-production-chart]');
  const chartMode = buttons[0].parentElement;
  const metrics = panel.querySelector('.dashboard-grid');
  const chartGrid = element('chart-grid');
  const filterNote = element('filter-note');
  const availableSources = consumption ? C4Production.consumptionSources : C4Production.sources;
  const sourceNames = new Map(availableSources.map(({ id, label }) => [id, label]));
  const sourceColors = new Map(availableSources.map(({ id }, index) => [id, getPieColor(index, null)]));
  const stakeSources = new Set(consumption ? ['processing', 'stake-operations'] : ['extraction', 'processing']);
  const activitySources = new Set(['cargo', 'upgrading']);
  const dayMs = 86_400_000;
  let chart = 'bar';
  let identity, result, error, request, timer;

  function setOptions(select, entries, allLabel) {
    const selected = select.value;
    select.replaceChildren(new Option(allLabel, ''));
    const byName = (a, b) => a.label.localeCompare(b.label, undefined, { numeric: true });
    for (const { id, label } of entries.sort(byName)) select.append(new Option(label, id));
    if (entries.some(({ id }) => id === selected)) select.value = selected;
  }

  function matchingRows() {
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
    const rates = view.value === 'rates';
    if (!rates && filters.source.value) rows = rows.filter(row => row.source === filters.source.value);
    setOptions(filters.asset, C4Production.assetOptions(rows), consumption ? 'All assets' : 'All outputs');
    if (filters.asset.value) rows = rows.filter(row => row.cargoId === filters.asset.value);

    const entities = new Map(rows.filter(row => row.entity).map(row => [row.entity, row]));
    const fleets = new Map();
    const stakes = [];
    for (const [id, row] of entities) {
      if (id.startsWith('fleet:')) fleets.set(row.entityName, row.entityName);
      else stakes.push({ key: id.slice(6), name: row.entityName, planet: result.labels.planet[row.planet] });
    }
    const select = filters.entity;
    const selected = select.value;
    select.replaceChildren(new Option(rates ? 'All claim stakes' : 'All fleets & claim stakes', ''));
    for (const { label, prefix, entries } of [
      { label: 'Fleets', prefix: 'fleet:', entries: fleets },
      { label: 'Claim Stakes', prefix: 'stake:', entries: C4ClaimStakeNames.optionLabels(stakes) },
    ]) {
      if (!entries.size) continue;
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
    const source = filters.source.value;
    const notes = ['UTC'];
    const details = [];
    if (error) notes.push(error);
    else if (request && !result) notes.push(`Loading ${report}…`);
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
      } else if (!mining.imported) notes.push('Select Refresh data to import fleet history');
    }
    if (consumption && coverage) {
      if (!source || source === 'mining') notes.push('Mining uses allocated supply loads minus attributable returns');
      if (!source || source === 'scanning') notes.push('Scanning coverage includes network fees only');
      if (!source || activitySources.has(source)) {
        const activity = coverage.activities;
        notes.push(`Partial ${source ? sourceNames.get(source) : 'Cargo and Upgrading'} history`);
        if (activity?.warning) {
          notes.push('Consumption verification paused');
          details.push(activity.warning);
        } else if (activity?.pending) notes.push('Verifying consumption…');
        else if (activity?.status?.some(status => status !== 'watching')) notes.push('Waiting for finalized account updates');
        if (source === 'cargo') {
          notes.push('Verified Fuel burn on matched deliveries');
          if (!activity?.fleetHistory) notes.push('Select Refresh data to import fleet history');
        }
        if (source === 'upgrading') notes.push('Verified materials installed at starbases');
        details.push('Cargo uses observed Fuel tank decreases on trips with a matched freight delivery. Upgrading uses observed contributions and installation refunds. Earlier account balances can leave gaps.');
      }
      if (!source) notes.push('Starbase and Crafting Hab consumption unavailable');
      else if (['starbase', 'hab', 'extraction'].includes(source)) notes.push(`${sourceNames.get(source)} consumption data unavailable`);
    } else if (coverage && (!source || source === 'starbase' || source === 'hab')) {
      const crafting = coverage.crafting;
      notes.push('Crafting uses base recipe yields');
      if (crafting.error) {
        notes.push('Crafting history incomplete');
        details.push(crafting.error);
      }
      if (crafting.importing) notes.push('Importing crafting output…');
      else if (crafting.missing) notes.push('Some crafting output quantities are unavailable');
    }
    if (coverage?.stakes && (!source || stakeSources.has(source))) {
      const stakes = coverage.stakes;
      const firstRecorded = rows.reduce((first, row) =>
        stakeSources.has(row.source) && (!first || row.date < first) ? row.date : first, null);
      notes.push(firstRecorded ? `Partial Claim Stake history · first recorded ${firstRecorded} UTC` : 'Partial Claim Stake history');
      notes.push(consumption ? 'Claim Stake usage measured from net decreases' : 'Claim Stake output measured from net increases');
      if (stakes.warning) {
        notes.push('Claim Stake verification paused');
        details.push(stakes.warning);
      } else if (stakes.pending) notes.push('Verifying Claim Stake settlements…');
      else if (stakes.status && stakes.status !== 'watching' && source) notes.push('Waiting for finalized account updates');
      details.push(consumption
        ? 'Verified net inventory decreases are counted as usage. Fuel and other shared inputs appear under Claim Stake Operations.'
        : 'Verified net inventory increases are counted as extraction or processing based on the installed buildings.');
      details.push('Missing observations or multiple writes between snapshots can leave gaps.');
    }
    filterNote.textContent = notes.join(' · ');
    filterNote.title = details.join('\n');
  }

  function renderRates(rows) {
    const items = C4Production.summarizeClaimStakeRates(rows);
    const notes = [];
    if (result?.checkedAt) notes.push(`Snapshot ${result.checkedAt.slice(0, 16).replace('T', ' ')} UTC`);
    if (result?.warning) notes.push(result.warning);
    if (error) notes.push(error);
    if (result?.failures.length) notes.push(`${result.failures.length} of ${result.activeStakes} active stakes unavailable`);
    if (result?.mismatches) notes.push(`${result.mismatches} differ from stored net rates`);
    if (request && !result) notes.push('Loading Claim Stake rates…');
    filterNote.textContent = ['Configured hourly rates', ...notes].join(' · ');
    filterNote.title = [
      'Actual quantities depend on uptime, building inputs and available storage.',
      ...new Set(result?.failures ?? []),
    ].join('\n');

    chartGrid.replaceChildren();
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'chart-empty';
      empty.textContent = error || (request && !result ? 'Loading Claim Stake rates…' : 'No rates available for this selection.');
      chartGrid.append(empty);
      return;
    }

    const table = document.createElement('table');
    table.className = 'fleet-table claim-stake-gross-table';
    table.setAttribute('aria-label', `Gross Claim Stake ${report} rates in units per hour`);
    const header = table.createTHead().insertRow();
    const columns = consumption
      ? ['Asset', 'Building consumption (units/h)', 'Extraction Fuel draw (units/h)', 'Gross consumption (units/h)']
      : ['Asset', 'Building output (units/h)', 'Planetary extraction (units/h)', 'Gross production (units/h)'];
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
    }
    chartGrid.append(table);
  }

  function render() {
    const rates = view.value === 'rates';
    metrics.hidden = chartMode.hidden = filters.source.hidden = filters.period.hidden = rates;
    filters.entity.setAttribute('aria-label', rates ? 'Claim stakes' : 'Fleets & claim stakes');
    if (rates) {
      renderRates(matchingRows());
      return;
    }
    const { start, end, label } = C4MiningCharts.miningPeriod(new Date().toISOString(), filters.period.value);
    const first = new Date(start).toISOString().slice(0, 10);
    const last = new Date(end).toISOString().slice(0, 10);
    const rows = matchingRows().filter(row => row.date >= first && row.date <= last);
    const feeRows = rows.filter(row => row.cargoId === C4Production.feeAsset);
    const { items, total, activeDays } = C4Production.summarizeProduction(rows.filter(row => row.cargoId !== C4Production.feeAsset));
    const { items: feeItems } = C4Production.summarizeProduction(feeRows);
    renderStatus(rows);
    const source = filters.source.value;
    const stakeOnly = stakeSources.has(source);
    const rounding = BigInt(Math.floor(activeDays / 2)) * (total < 0n ? -1n : 1n);
    const average = activeDays ? (total + rounding) / BigInt(activeDays) : 0n;
    setText(element('avg-label'), stakeOnly || consumption ? 'Avg. per Recorded Day' : 'Daily Average');
    setText(element('avg-value'), activeDays ? formatWholeNumber(average) : '—');
    setText(element('avg-note'), activeDays ? `Across ${activeDays} active UTC ${activeDays === 1 ? 'day' : 'days'}` : 'Units per active day');
    setText(element('total-value'), activeDays ? formatWholeNumber(total) : '—');
    const totalLabel = consumption
      ? stakeOnly ? 'Recorded Net Consumption' : 'Recorded Resource Consumption'
      : stakeOnly ? 'Recorded Net Output' : 'Production';
    setText(element('total-label'), totalLabel);
    setText(element('total-note'), label);
    setText(element('top-value'), items[0]?.name ?? '—');
    setText(element('top-note'), 'Highest recorded volume');
    setText(element('count-value'), formatWholeNumber(items.length));
    setText(element('count-note'), consumption ? 'Resources with recorded usage' : 'Items with recorded output');

    chartGrid.replaceChildren();
    for (const button of buttons) {
      const active = button.dataset.c4ProductionChart === chart;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    if (!items.length && !feeItems.length) {
      const empty = document.createElement('div');
      empty.className = 'chart-empty';
      empty.textContent = error && !result ? error : request && !result
        ? `Loading ${report}…` : `No recorded ${consumption ? 'consumption' : 'output'} for this selection.`;
      chartGrid.append(empty);
      return;
    }
    const dates = [];
    for (let day = Math.floor(start / dayMs) * dayMs; day <= end; day += dayMs) {
      dates.push(new Date(day).toISOString().slice(0, 10));
    }
    const coverage = result.coverage;
    const partialSources = new Set();
    if (coverage?.scanning.importing || coverage?.scanning.error) partialSources.add('scanning');
    if (coverage?.mining.error) partialSources.add('mining');
    if (coverage?.crafting?.importing || coverage?.crafting?.error) { partialSources.add('starbase'); partialSources.add('hab'); }
    const incomplete = source ? partialSources.has(source) : partialSources.size > 0;
    const cards = [...items, ...feeItems].map(({ name, total: quantity, days, sources }, index) => {
      if (chart === 'pie' && quantity > 0n && [...sources.values()].every(value => value >= 0n)) return createCraftingPieCard({
        starbase: name, ariaLabel: `${name} by source`, total: quantity, unit: index >= items.length ? 'nZINK' : 'units',
        slices: [...sources].map(([id, total]) => ({ total, label: sourceNames.get(id), color: sourceColors.get(id) })),
      });
      const partial = incomplete || [...sources.keys()].some(id => stakeSources.has(id) || activitySources.has(id));
      return createMiningDailyBarCard({
        resource: name, total: quantity, periodLabel: label, signed: consumption,
        days: dates.map(date => ({ label: date + ' UTC', value: days.get(date) ?? (partial ? null : 0n), incomplete: partial })),
      }, index);
    });
    chartGrid.append(...cards);
  }

  async function refresh({ force = false, backfill = false } = {}) {
    const { faction, playerProfile } = getRefreshContext();
    const key = JSON.stringify({ faction, playerProfile });
    const rates = view.value === 'rates';
    if (request?.key === key && request.rates === rates && !force) return;
    clearTimeout(timer);
    if (identity !== key) {
      identity = key;
      result = null;
      for (const [field, select] of Object.entries(filters)) {
        if (field !== 'period') select.value = '';
      }
    }
    error = null;
    if (!playerProfile) {
      request = null;
      error = 'Configure a C4 player profile in Settings.';
      render();
      return;
    }
    const token = { key, rates };
    request = token;
    render();
    let continueImport = false;
    const isCurrent = () => request === token && key === JSON.stringify(getRefreshContext());
    try {
      const options = { faction, force, backfill, claimStakeRates: rates };
      const response = await (consumption ? api.getDailyConsumptionTotal(options) : api.getDailyProduction(options));
      if (!isCurrent()) return;
      if (!response || response.error) throw Error(response?.error ?? `Unable to load ${rates ? 'Claim Stake rates' : report + ' history'}.`);
      result = response;
      continueImport = result.coverage?.scanning.importing || result.coverage?.crafting?.importing ||
        result.coverage?.stakes?.pending || result.coverage?.activities?.pending;
    } catch (failure) {
      if (isCurrent()) error = failure.message;
    } finally {
      if (isCurrent()) {
        request = null;
        render();
        if (continueImport) timer = setTimeout(() => {
          if (key === JSON.stringify(getRefreshContext())) void refresh({ backfill: true });
        }, result.coverage.scanning.retry ? 8000 : 1500);
      } else if (request === token) {
        request = null;
      }
    }
  }

  for (const select of Object.values(filters)) select.addEventListener('change', render);
  view.addEventListener('change', () => {
    result = null;
    void refresh();
  });
  for (const button of buttons) button.addEventListener('click', () => {
    chart = button.dataset.c4ProductionChart;
    render();
  });
  filters.source.append(new Option('All sources', ''), ...availableSources.map(({ id, label }) => new Option(label, id)));
  filters.period.append(...C4MiningCharts.periods.map(([id, label]) => new Option(label, id)));
  filters.period.value = 'launch';
  panel.classList.add('c4-production-layout');
  controls.hidden = false;
  if (consumption) window.C4ConsumptionUI = { refresh };
  else window.C4ProductionUI = { refresh };
  render();
};
