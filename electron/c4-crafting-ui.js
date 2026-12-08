window.enableC4CraftingUI = () => {
  const panel = document.querySelector('[data-production-panel="crafting"]');
  const controls = panel.querySelector('#c4-crafting-controls');
  const region = controls.querySelector('#c4-crafting-region');
  const system = controls.querySelector('#c4-crafting-system');
  const process = controls.querySelector('#c4-crafting-process');
  const period = controls.querySelector('#c4-crafting-period');
  const avgLabel = panel.querySelector('#crafting-avg-label');
  const totalLabel = panel.querySelector('#crafting-total-label');
  const chartButtons = controls.querySelectorAll('[data-c4-crafting-chart]');
  const dayMs = 86_400_000;
  const utcDay = time => Math.floor(time / dayMs) * dayMs;
  const processLabels = new Map([...process.options].filter(option => option.value).map(option => [option.value, option.text]));
  let chart = 'pie';
  let identity, result, error, timer, request;

  function setOptions(select, entries, allLabel) {
    const selected = select.value;
    const sorted = [...entries].sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
    select.replaceChildren(new Option(allLabel, ''), ...sorted.map(({ id, label }) => new Option(label, id)));
    if (entries.some(({ id }) => id === selected)) select.value = selected;
  }

  function render() {
    const range = C4MiningCharts.miningPeriod(new Date().toISOString(), period.value);
    const { start, end } = range;
    const { regions = [], systems = [] } = result?.geography ?? {};
    const bySystem = new Map(systems.map(entry => [entry.id, entry]));
    setOptions(region, regions, 'All regions');
    const selectedRegion = region.value;
    const visibleSystems = selectedRegion ? systems.filter(entry => entry.region === selectedRegion) : systems;
    setOptions(system, visibleSystems, 'All systems');

    const selectedSystem = system.value;
    const selectedProcess = process.value;
    const processing = selectedProcess === 'processing';
    const matchesSelection = row =>
      (!selectedRegion || bySystem.get(row.system)?.region === selectedRegion) &&
      (!selectedSystem || row.system === selectedSystem) &&
      (!selectedProcess || row.source === selectedProcess) &&
      Date.parse(row.time) >= start && Date.parse(row.time) <= end;

    const processingReport = result?.processing;
    const sourceOutputs = [...(result?.baselines ?? []), ...(processingReport?.rows ?? [])].filter(matchesSelection);
    const missing = (result?.baselineUnavailable ?? []).filter(matchesSelection);
    const hasProcessing = sourceOutputs.some(row => row.source === 'processing');
    const hasCrafting = sourceOutputs.some(row => row.source !== 'processing');
    const notes = ['UTC'];
    if (error || result?.warning) {
      notes.push(error && !result ? error : 'History import paused. Select Refresh data to retry.');
    } else if (!processing && (result?.needsBackfill || (request && !result))) {
      notes.push('Importing crafting history…');
    }
    if (!processing) {
      if (sourceOutputs.some(row => row.basis === 'observed')) notes.push('Captured batches × current recipe yield');
      if (sourceOutputs.some(row => row.basis === 'submitted')) notes.push('Submitted batches used where capture is unavailable');
      if (result?.baselineWarning) notes.push('Output backfill paused. Select Refresh data to retry.');
      else if (result?.baselinePending) notes.push('Backfilling crafting output…');
      else if (missing.length) notes.push('Output quantities are missing for some jobs.');
    }
    if (processing || !selectedProcess) {
      notes.push('Claim Stake processing uses verified net inventory increases');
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
      ? processingReport?.warning ?? 'Net output is measured from finalized balance changes. Missing observations or multiple writes between snapshots can leave gaps.'
      : result?.warning ?? result?.baselineWarning ??
        'Captured job batches include crafting efficiency. Submitted batch estimates use the base yield. Output is grouped by the UTC day each job was finalized.');

    const reportRows = [
      ...sourceOutputs,
      ...missing.map(row => ({ ...row, quantity: null })),
    ].map(row => ({
      ...row,
      date: row.time.slice(0, 10),
      region: bySystem.get(row.system)?.region ?? null,
      partial: row.source === 'processing',
    }));
    const recipeLabels = new Map(sourceOutputs.filter(row => row.recipeName).map(row => [row.recipe,
      row.source === 'processing' && !processing ? `${row.recipeName} (Claim Stake)` : row.recipeName]));
    const regionsById = new Map(regions.map(({ id, label }) => [id, label]));
    const systemLabels = new Map(systems.map(({ id, label }) => [id, label]));
    const output = C4ReportCharts.groupRows(reportRows, 'recipe', recipeLabels, 'Unknown recipe').filter(group => group.days.size);
    const days = C4ReportCharts.datesInPeriod(range).length;
    const total = output.reduce((sum, group) => sum + group.total, 0n);
    const processingOnly = processing || (hasProcessing && !hasCrafting);
    setText(avgLabel, 'Daily Average');
    setText(craftingAvgValue, output.length ? formatDecimal(Number(total) / days) : '—');
    setText(craftingAvgNote, `Selected period · ${days} UTC ${days === 1 ? 'date' : 'dates'}`);
    setText(craftingTotalValue, output.length ? formatWholeNumber(total) : '—');
    setText(totalLabel, processingOnly ? 'Recorded Net Output' : hasProcessing ? 'Total Output' : 'Base Recipe Output');
    setText(craftingTotalNote, processingOnly ? 'From verified Claim Stake settlements' :
      hasProcessing ? 'Base recipe output and observed net processing output' : 'Before efficiency modifiers');
    setText(craftingTopValue, output[0]?.label ?? '—');
    setText(craftingTopNote, 'Largest output share');
    setText(craftingCountValue, output.length ? formatWholeNumber(output.length) : '—');
    setText(craftingCountNote, hasProcessing || processing ? 'Recipes with recorded output' : 'Recipes with base output');

    for (const button of chartButtons) {
      const active = button.dataset.c4CraftingChart === chart;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    const series = (field, labels, unknown) => [{ rows: reportRows, field, labels, unknown, regions: regionsById }];
    C4ReportCharts.renderSections(craftingChartGrid, [
      { title: 'Recipes', series: series('recipe', recipeLabels, 'Unknown recipe') },
      { title: 'Processes', series: series('source', processLabels, 'Unknown process') },
      { title: 'Systems', series: series('system', systemLabels, 'Unknown system') },
    ], range, chart, {
      empty: error || (processing ? 'No verified processing output in this period.'
        : result?.baselinePending && !result.baselineWarning ? 'Looking up the submitted batches for completed jobs…'
          : 'No recorded output for this selection.'),
      isIncomplete: date => !processing && Boolean(result?.warning || result?.baselineWarning ||
        result?.needsBackfill && (result.catchingUp || result.oldestAt == null || Date.parse(date) <= utcDay(result.oldestAt))),
    });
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
      process.value = '';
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
  process.addEventListener('change', render);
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
