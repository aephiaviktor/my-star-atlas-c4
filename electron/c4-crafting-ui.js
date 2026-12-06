window.enableC4CraftingUI = () => {
  const panel = document.querySelector('[data-production-panel="crafting"]');
  const source = document.getElementById('c4-crafting-source');
  const period = document.getElementById('c4-crafting-period');
  const quantity = document.getElementById('c4-crafting-quantity');
  const totalLabel = document.getElementById('crafting-total-label');
  const dayMs = 86_400_000;
  const utcDay = time => Math.floor(time / dayMs) * dayMs;
  let identity, result, error, timer, request;

  function setOptions(select, entries, allLabel) {
    const selected = select.value;
    const sorted = [...entries].sort((a, b) => a[1].localeCompare(b[1]));
    select.replaceChildren(new Option(allLabel, ''), ...sorted.map(([id, name]) => new Option(name, id)));
    if (entries.has(selected)) select.value = selected;
  }

  const average = (units, days) => days ? (units + BigInt(Math.floor(days / 2))) / BigInt(days) : 0n;
  const byQuantity = (a, b) => a[1] > b[1] ? -1 : a[1] < b[1] ? 1 : a[0].localeCompare(b[0]);

  function render() {
    const { start, end, label } = C4MiningCharts.miningPeriod(new Date().toISOString(), period.value);
    const systemName = id => result?.systemNames?.[id] ?? id;
    const scoped = row => !source.value || row.source === source.value;
    const inPeriod = row => {
      const time = Date.parse(row.time);
      return time >= start && time <= end;
    };
    const base = quantity.value === 'base';
    const sourceOutputs = (base ? result?.baselines ?? [] : result?.outputs ?? []).filter(scoped);
    totalLabel.textContent = base ? 'Base Recipe Output' : 'Crafted Output';
    const locations = new Map(sourceOutputs.map(row => [row.system, systemName(row.system)]));
    const recipes = new Map(sourceOutputs.map(row => [row.recipe, row.recipeName]));
    setOptions(craftingStarbaseFilter, locations, 'All starbases');
    setOptions(craftingRecipeFilter, recipes, 'All recipes');
    const station = craftingStarbaseFilter.value;
    const recipe = craftingRecipeFilter.value;
    const filtered = row => inPeriod(row) && (!station || row.system === station) && (!recipe || row.recipe === recipe);
    const processing = source.value === 'processing';
    const gaps = new Map();
    for (const row of (base ? result?.baselineUnavailable : result?.unavailable) ?? []) {
      if (!scoped(row) || !filtered(row)) continue;
      const missingDays = gaps.get(row.recipe) ?? new Set();
      missingDays.add(utcDay(Date.parse(row.time)));
      gaps.set(row.recipe, missingDays);
    }
    const notes = [label, 'UTC'];
    if (error || result?.warning) {
      notes.push(error && !result ? error : 'History import paused. Select Refresh data to retry.');
    } else if (result?.needsBackfill || (request && !result)) {
      notes.push('Importing crafting history…');
    }
    if (base) {
      notes.push('Submitted batch quantities × current recipe yield');
      if (result?.baselineWarning) notes.push('Base output backfill paused. Select Refresh data to retry.');
      else if (result?.baselinePending) notes.push('Backfilling base recipe output…');
      else if (gaps.size && sourceOutputs.some(filtered)) notes.push('Base output is missing for some jobs.');
    } else if (gaps.size && sourceOutputs.some(filtered)) {
      notes.push('Totals cover jobs with captured output quantities.');
    }
    if (!source.value) notes.push('Claim Stake processing totals unavailable.');
    craftingFilterNote.textContent = notes.join(' · ');
    craftingFilterNote.title = error ?? result?.warning ?? (base ? result?.baselineWarning : null) ??
      (base ? 'Efficiency modifiers are excluded. Values are grouped by the UTC day each job was finalized.'
        : 'Output is reported on the UTC day the job was finalized.');

    const output = new Map();
    const sites = new Map();
    const days = new Set();
    let total = 0n;
    for (const row of sourceOutputs.filter(filtered)) {
      const day = utcDay(Date.parse(row.time));
      const units = BigInt(row.quantity);
      days.add(day);
      total += units;
      const daily = output.get(row.recipe) ?? { total: 0n, days: new Map() };
      daily.total += units;
      daily.days.set(day, (daily.days.get(day) ?? 0n) + units);
      output.set(row.recipe, daily);
      const site = sites.get(row.system) ?? { total: 0n, days: new Set(), recipes: new Map() };
      site.total += units;
      site.days.add(day);
      site.recipes.set(row.recipe, (site.recipes.get(row.recipe) ?? 0n) + units);
      sites.set(row.system, site);
    }

    const order = [...output].map(([id, item]) => [id, item.total]).sort(byQuantity);
    const showTotals = output.size > 0;
    setText(craftingAvgValue, showTotals ? formatWholeNumber(average(total, days.size)) : '—');
    setText(craftingAvgNote, showTotals ? `Across ${days.size} active UTC ${days.size === 1 ? 'day' : 'days'}` : 'Output per active day');
    setText(craftingTotalValue, showTotals ? formatWholeNumber(total) : '—');
    setText(craftingTotalNote, base ? 'Before efficiency modifiers' : 'Recorded output units by finalization date');
    setText(craftingTopValue, order.length ? recipes.get(order[0][0]) : '—');
    setText(craftingTopNote, 'Largest output share');
    setText(craftingCountValue, showTotals ? formatWholeNumber(output.size) : '—');
    setText(craftingCountNote, base ? 'Recipes with base output' : 'Recipes with recorded output');

    const detail = Boolean(station || recipe);
    craftingChartGrid.replaceChildren();
    craftingChartGrid.classList.toggle('crafting-chart-grid-detail', detail);
    if (!showTotals) {
      const empty = document.createElement('div');
      empty.className = 'chart-empty';
      if (processing) empty.textContent = 'Historical Claim Stake processing output is unavailable.';
      else if (base) empty.textContent = result?.baselinePending && !result.baselineWarning
        ? 'Looking up the submitted batches for completed jobs…' : 'No base recipe output for this selection.';
      else empty.textContent = gaps.size
        ? 'C4 has no recorded output for these completed jobs. Select Base recipe output to view the historical backfill.'
        : 'No recorded output units for this selection.';
      craftingChartGrid.append(empty);
      return;
    }
    if (!detail) {
      const sorted = [...sites].map(([id, site]) => [id, site.total]).sort(byQuantity);
      for (const [id] of sorted) {
        const site = sites.get(id);
        const slices = [...site.recipes].sort(byQuantity).map(([id, quantity]) => ({
          label: recipes.get(id), total: Number(quantity), dailyAverage: average(quantity, site.days.size),
        }));
        craftingChartGrid.append(createCraftingPieCard({
          starbase: systemName(id), total: Number(site.total), dailyAverage: average(site.total, site.days.size), slices,
        }));
      }
      return;
    }
    for (const [index, [id]] of order.entries()) {
      const series = output.get(id);
      const bars = [];
      for (let day = utcDay(start); day <= end; day += dayMs) {
        const incomplete = gaps.get(id)?.has(day) ||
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
      scheduleBackfill = (result.needsBackfill && !result.warning) || (result.baselinePending && !result.baselineWarning);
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

  source.addEventListener('change', render);
  period.addEventListener('change', render);
  quantity.addEventListener('change', render);
  document.querySelector('[data-subtab="crafting"]').textContent = 'Crafting & Processing';
  totalLabel.textContent = 'Base Recipe Output';
  panel.classList.add('c4-crafting-layout');
  for (const filter of panel.querySelectorAll('[data-c4-crafting-filter]')) filter.hidden = false;
  window.C4CraftingUI = { refresh, render };
};
