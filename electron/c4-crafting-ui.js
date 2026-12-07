window.enableC4CraftingUI = () => {
  const panel = document.querySelector('[data-production-panel="crafting"]');
  const controls = panel.querySelector('#c4-crafting-controls');
  const region = controls.querySelector('#c4-crafting-region');
  const system = controls.querySelector('#c4-crafting-system');
  const recipe = controls.querySelector('#c4-crafting-recipe');
  const source = controls.querySelector('#c4-crafting-source');
  const period = controls.querySelector('#c4-crafting-period');
  const avgLabel = panel.querySelector('#crafting-avg-label');
  const totalLabel = panel.querySelector('#crafting-total-label');
  const chartButtons = controls.querySelectorAll('[data-c4-crafting-chart]');
  const dayMs = 86_400_000;
  const utcDay = time => Math.floor(time / dayMs) * dayMs;
  let chart = 'pie';
  let identity, result, error, timer, request;

  function setOptions(select, entries, allLabel) {
    const selected = select.value;
    const sorted = [...entries].sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
    select.replaceChildren(new Option(allLabel, ''), ...sorted.map(({ id, label }) => new Option(label, id)));
    if (entries.some(({ id }) => id === selected)) select.value = selected;
  }

  const average = (units, days) => days ? (units + BigInt(Math.floor(days / 2))) / BigInt(days) : 0n;
  const byQuantity = (a, b) => a[1] > b[1] ? -1 : a[1] < b[1] ? 1 : a[0].localeCompare(b[0]);

  function render() {
    const { start, end, label } = C4MiningCharts.miningPeriod(new Date().toISOString(), period.value);
    const { regions = [], systems = [] } = result?.geography ?? {};
    const bySystem = new Map(systems.map(entry => [entry.id, entry]));
    setOptions(region, regions, 'All regions');
    const selectedRegion = region.value;
    const visibleSystems = selectedRegion ? systems.filter(entry => entry.region === selectedRegion) : systems;
    setOptions(system, visibleSystems, 'All systems');

    const selectedSystem = system.value;
    const selectedSource = source.value;
    const processing = selectedSource === 'processing';
    const matchesLocationAndSource = row =>
      (!selectedRegion || bySystem.get(row.system)?.region === selectedRegion) &&
      (!selectedSystem || row.system === selectedSystem) &&
      (!selectedSource || row.source === selectedSource);

    const processingReport = result?.processing;
    const locatedOutput = [...(result?.baselines ?? []), ...(processingReport?.rows ?? [])]
      .filter(matchesLocationAndSource);
    const recipes = new Map(locatedOutput.map(row => [row.recipe,
      row.source === 'processing' && !processing ? `${row.recipeName} (Claim Stake)` : row.recipeName]));
    setOptions(recipe, [...recipes].map(([id, label]) => ({ id, label })), 'All recipes');
    const selectedRecipe = recipe.value;
    const matchesRecipeAndPeriod = row => {
      const time = Date.parse(row.time);
      return time >= start && time <= end && (!selectedRecipe || row.recipe === selectedRecipe);
    };
    const sourceOutputs = locatedOutput.filter(matchesRecipeAndPeriod);
    const hasProcessing = sourceOutputs.some(row => row.source === 'processing');
    const hasCrafting = sourceOutputs.some(row => row.source !== 'processing');
    const stakeLabels = C4ClaimStakeNames.optionLabels([...new Map(sourceOutputs.filter(row => row.stake)
      .map(row => [row.stake, { key: row.stake, planet: processingReport.planets?.[row.planet], name: 'Claim Stake' }])).values()]);
    const gaps = new Map();
    for (const row of result?.baselineUnavailable ?? []) {
      if (!matchesLocationAndSource(row) || !matchesRecipeAndPeriod(row)) continue;
      const missingDays = gaps.get(row.recipe) ?? new Set();
      missingDays.add(utcDay(Date.parse(row.time)));
      gaps.set(row.recipe, missingDays);
    }
    const notes = ['UTC'];
    if (error || result?.warning) {
      notes.push(error && !result ? error : 'History import paused. Select Refresh data to retry.');
    } else if (!processing && (result?.needsBackfill || (request && !result))) {
      notes.push('Importing crafting history…');
    }
    if (!processing) {
      notes.push('Submitted batch quantities × current recipe yield');
      if (result?.baselineWarning) notes.push('Base output backfill paused. Select Refresh data to retry.');
      else if (result?.baselinePending) notes.push('Backfilling base recipe output…');
      else if (gaps.size && hasCrafting) notes.push('Base output is missing for some jobs.');
    }
    if (processing || !selectedSource) {
      notes.push('Claim Stake processing covers Fuel, Food, and Ammunition');
      const firstRecorded = sourceOutputs.reduce((first, row) =>
        row.source === 'processing' && (!first || row.time < first) ? row.time : first, null);
      notes.push(!firstRecorded ? 'Partial Claim Stake history' :
        `Partial Claim Stake history · first recorded ${firstRecorded.slice(0, 10)} UTC`);
      if (processingReport?.warning) notes.push('Output verification paused. Select Refresh data to retry.');
      else if (processingReport?.pending) notes.push('Verifying processing observations…');
      if (processing && processingReport?.status && processingReport.status !== 'watching') {
        notes.push('Waiting for finalized account updates');
      }
    }
    craftingFilterNote.textContent = notes.join(' · ');
    craftingFilterNote.title = error ?? (processing
      ? processingReport?.warning ?? 'Net output is measured from finalized balance changes. Earlier balances, unobserved periods and intervals with cargo transfers can leave gaps.'
      : result?.warning ?? result?.baselineWarning ??
        'Base recipe output excludes efficiency modifiers. Values are grouped by the UTC day each job was finalized.');

    const output = new Map();
    const sites = new Map();
    const days = new Set();
    const processingRecipes = new Set();
    let total = 0n;
    for (const row of sourceOutputs) {
      if (row.source === 'processing') processingRecipes.add(row.recipe);
      const day = utcDay(Date.parse(row.time));
      const units = BigInt(row.quantity);
      days.add(day);
      total += units;
      const daily = output.get(row.recipe) ?? { total: 0n, days: new Map() };
      daily.total += units;
      daily.days.set(day, (daily.days.get(day) ?? 0n) + units);
      output.set(row.recipe, daily);
      const siteId = row.stake ?? row.system;
      const site = sites.get(siteId) ?? { total: 0n, days: new Set(), recipes: new Map() };
      site.total += units;
      site.days.add(day);
      site.recipes.set(row.recipe, (site.recipes.get(row.recipe) ?? 0n) + units);
      sites.set(siteId, site);
    }

    const order = [...output].map(([id, item]) => [id, item.total]).sort(byQuantity);
    const showTotals = output.size > 0;
    const processingOnly = processing || (hasProcessing && !hasCrafting);
    setText(avgLabel, processingOnly ? 'Avg. per Recorded Day' : 'Daily Average');
    setText(craftingAvgValue, showTotals ? formatWholeNumber(average(total, days.size)) : '—');
    setText(craftingAvgNote, showTotals ? `Across ${days.size} UTC ${days.size === 1 ? 'day' : 'days'} with output` : 'Output per day with recorded output');
    setText(craftingTotalValue, showTotals ? formatWholeNumber(total) : '—');
    setText(totalLabel, processingOnly ? 'Recorded Net Output' : hasProcessing ? 'Total Output' : 'Base Recipe Output');
    setText(craftingTotalNote, processingOnly ? 'From verified Claim Stake settlements' :
      hasProcessing ? 'Base recipe output and observed net processing output' : 'Before efficiency modifiers');
    setText(craftingTopValue, order.length ? recipes.get(order[0][0]) : '—');
    setText(craftingTopNote, 'Largest output share');
    setText(craftingCountValue, showTotals ? formatWholeNumber(output.size) : '—');
    setText(craftingCountNote, hasProcessing || processing ? 'Recipes with recorded output' : 'Recipes with base output');

    craftingChartGrid.replaceChildren();
    craftingChartGrid.classList.toggle('crafting-chart-grid-detail', chart === 'bar');
    for (const button of chartButtons) {
      const active = button.dataset.c4CraftingChart === chart;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    if (!showTotals) {
      const empty = document.createElement('div');
      empty.className = 'chart-empty';
      if (processing) empty.textContent = 'No verified processing output in this period. History starts when the app begins observing.';
      else empty.textContent = result?.baselinePending && !result.baselineWarning
        ? 'Looking up the submitted batches for completed jobs…' : 'No base recipe output for this selection.';
      craftingChartGrid.append(empty);
      return;
    }
    if (chart === 'pie') {
      const sorted = [...sites].map(([id, site]) => [id, site.total]).sort(byQuantity);
      for (const [id] of sorted) {
        const site = sites.get(id);
        const slices = [...site.recipes].sort(byQuantity).map(([id, quantity]) => ({
          label: recipes.get(id), total: Number(quantity), dailyAverage: average(quantity, site.days.size),
        }));
        craftingChartGrid.append(createCraftingPieCard({
          starbase: stakeLabels.get(id) ?? bySystem.get(id)?.label ?? id,
          total: Number(site.total), dailyAverage: average(site.total, site.days.size), slices,
        }));
      }
      return;
    }
    for (const [index, [id]] of order.entries()) {
      const series = output.get(id);
      const bars = [];
      for (let day = utcDay(start); day <= end; day += dayMs) {
        const incomplete = processingRecipes.has(id) || gaps.get(id)?.has(day) ||
          (result?.needsBackfill && (result.catchingUp || result.oldestAt == null || day < utcDay(result.oldestAt)));
        bars.push({
          label: new Date(day).toISOString().slice(0, 10) + ' UTC',
          value: series.days.get(day) ?? (incomplete ? null : 0n),
          incomplete,
        });
      }
      craftingChartGrid.append(createMiningDailyBarCard({
        resource: recipes.get(id), total: series.total, days: bars, periodLabel: label,
      }, index));
    }
  }

  async function refresh({ force = false, backfill = false } = {}) {
    clearTimeout(timer);
    const context = getRefreshContext();
    const key = JSON.stringify(context);
    if (request?.key === key && !force) return;
    if (identity !== key) {
      identity = key;
      result = null;
      region.value = '';
      system.value = '';
      recipe.value = '';
      source.value = '';
    }
    error = null;
    if (!context.playerProfile) {
      request = null;
      error = 'Configure a C4 player profile in Settings.';
      render();
      craftingFilterNote.textContent = error;
      return;
    }
    const token = { key };
    request = token;
    render();
    let scheduleBackfill = false;
    const isCurrent = () => request === token && key === JSON.stringify(getRefreshContext());
    try {
      const response = await api.getDailyCrafting({ faction: context.faction, force, backfill });
      if (!isCurrent()) return;
      if (response?.error || !response) throw Error(response?.error ?? 'Crafting history is unavailable.');
      result = response;
      scheduleBackfill = (result.needsBackfill && !result.warning) ||
        (result.baselinePending && !result.baselineWarning) || result.processing?.pending;
    } catch (failure) {
      if (isCurrent()) error = failure.message;
    } finally {
      if (isCurrent()) {
        request = null;
        render();
        if (scheduleBackfill) timer = setTimeout(() => {
          if (key === JSON.stringify(getRefreshContext())) {
            void refresh({ backfill: true });
          }
        }, 1500);
      } else if (request === token) {
        request = null;
      }
    }
  }

  region.addEventListener('change', () => {
    system.value = '';
    render();
  });
  system.addEventListener('change', render);
  recipe.addEventListener('change', render);
  source.addEventListener('change', render);
  period.addEventListener('change', render);
  for (const button of chartButtons) {
    button.addEventListener('click', () => {
      chart = button.dataset.c4CraftingChart;
      render();
    });
  }
  period.append(...C4MiningCharts.periods.map(([id, label]) => new Option(label, id)));
  period.value = 'launch';
  document.querySelector('[data-subtab="crafting"]').textContent = 'Crafting & Processing';
  totalLabel.textContent = 'Base Recipe Output';
  panel.classList.add('c4-crafting-layout');
  controls.hidden = false;
  window.C4CraftingUI = { refresh };
};
