window.enableC4CraftingUI = () => {
  const panel = document.getElementById('c4-crafting-panel');
  const source = document.getElementById('c4-crafting-source');
  const period = document.getElementById('c4-crafting-period');
  const status = document.getElementById('c4-crafting-status');
  const processingNote = document.getElementById('c4-processing-history-note');
  const chart = document.getElementById('c4-crafting-chart');
  const title = document.getElementById('c4-crafting-title');
  const body = document.getElementById('c4-crafting-rows');
  const headings = body.closest('table').tHead;
  const sourceLabels = { starbase: 'Starbase Crafting', hab: 'Crafting Habs' };
  const dayMs = 86_400_000;
  let identity, result, error, timer, request;

  function render() {
    const { start, end, label } = C4MiningCharts.miningPeriod(new Date().toISOString(), period.value);
    const processing = source.value === 'processing';
    processingNote.hidden = Boolean(source.value && !processing);
    title.textContent = processing ? 'Claim Stake Processing' : 'Collected Crafting by Recipe';
    headings.hidden = processing;
    const summary = new Map();
    const counts = new Map();
    let total = 0;
    for (const entry of result?.collections ?? []) {
      const time = Date.parse(entry.time);
      if (time < start || time > end || (source.value && entry.source !== source.value)) continue;
      const key = JSON.stringify([entry.recipe, entry.source, entry.system]);
      const row = summary.get(key) ?? { ...entry, count: 0, closedCount: 0 };
      row.count += 1;
      if (entry.closed === true) row.closedCount += 1;
      summary.set(key, row);
      const day = Math.floor(time / dayMs) * dayMs;
      counts.set(day, (counts.get(day) ?? 0) + 1);
      total += 1;
    }

    const notes = [label, 'UTC'];
    if (!processing && (error || result?.warning)) {
      notes.push('History import paused. Select Refresh data to retry.');
    } else if (!processing && result?.needsBackfill && !result.catchingUp && result.oldestAt != null && result.oldestAt <= start) {
      notes.push('Importing older crafting history…');
    } else if (!processing && (result?.needsBackfill || request)) {
      notes.push('Importing crafting history… Totals may be partial.');
    }
    status.textContent = notes.join(' · ');
    status.title = error ?? result?.warning ?? '';
    chart.replaceChildren();
    if (total) {
      const days = [];
      for (let day = Math.floor(start / dayMs) * dayMs; day <= end; day += dayMs) {
        days.push({ label: new Date(day).toISOString().slice(0, 10) + ' UTC', value: counts.get(day) ?? 0 });
      }
      chart.append(createMiningDailyBarCard({ resource: 'Crafting Collections per Day', total, days, periodLabel: label }));
    }

    const rows = [...summary.values()].sort((a, b) => b.count - a.count);
    body.replaceChildren(...rows.map(entry => {
      const row = document.createElement('tr');
      row.append(...[
        result.recipeNames?.[entry.recipe] ?? entry.recipe, sourceLabels[entry.source],
        result.systemNames?.[entry.system] ?? entry.system,
        formatWholeNumber(entry.count), formatWholeNumber(entry.closedCount),
      ].map(createTextCell));
      return row;
    }));
    if (!rows.length) {
      const row = document.createElement('tr');
      row.className = 'empty-row';
      const cell = createTextCell(processing ? 'Historical Claim Stake processing totals are unavailable.'
        : result && !result.needsBackfill ? 'No confirmed collections in this period.'
          : 'No collections imported for this selection yet.');
      cell.colSpan = 5;
      row.append(cell);
      body.append(row);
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
      status.textContent = error;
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
      scheduleBackfill = result.needsBackfill && !result.warning;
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
  document.querySelector('[data-subtab="crafting"]').textContent = 'Crafting & Processing';
  panel.hidden = false;
  window.C4CraftingUI = { refresh };
};
