window.enableC4CraftingUI = () => {
  const panel = document.getElementById('c4-crafting-panel');
  const buttons = [...panel.querySelectorAll('[data-c4-crafting-source]')];
  const title = document.getElementById('c4-crafting-title');
  const status = document.getElementById('c4-crafting-status');
  const headings = document.getElementById('c4-crafting-headings');
  const body = document.getElementById('c4-crafting-rows');
  const habSection = document.getElementById('c4-crafting-habs');
  const habBody = document.getElementById('c4-crafting-hab-rows');
  const jobStatus = { scheduled: 'Scheduled', 'in-progress': 'In progress', complete: 'Ready to collect' };
  const date = value => new Date(value).toLocaleString();
  let source = 'starbase';
  let identity;
  let snapshots = {};

  const dataset = () => source === 'processing' ? 'processing' : 'crafting';
  const rateList = rates => rates.map(rate => `${formatDecimal(rate.unitsPerHour)} ${rate.name}`).join('\n') || '—';

  function renderRows(target, rows, columns, emptyMessage) {
    if (!rows.length) {
      const row = document.createElement('tr');
      row.className = 'empty-row';
      const cell = createTextCell(emptyMessage);
      cell.colSpan = columns;
      row.append(cell);
      target.replaceChildren(row);
      return;
    }
    target.replaceChildren(...rows.map(values => {
      const row = document.createElement('tr');
      row.append(...values.map(createTextCell));
      return row;
    }));
  }

  function render() {
    if (identity !== JSON.stringify(getRefreshContext())) return;
    const snapshot = snapshots[dataset()];
    const result = snapshot?.result;
    const processing = source === 'processing';
    const hab = source === 'hab';
    let rows = [];
    let empty = processing ? 'No installed Claim Stake processors found.' : 'No open crafting jobs found.';
    const notes = [];
    if (processing) {
      title.textContent = 'Installed Processors';
      notes.push('Configured inputs and outputs per hour at full operation.');
      if (result?.stakes) {
        rows = result.stakes.flatMap(stake => (stake.processors ?? []).map(processor => [
          C4ClaimStakeNames.displayName(stake), [stake.planet, stake.system].filter(Boolean).join(' · '),
          `${formatWholeNumber(processor.quantity)} × ${processor.name}`, rateList(processor.inputs),
          rateList(processor.outputs), stake.status,
        ]));
        if (result.stakes.some(stake => stake.processors == null)) {
          notes.push('Some Claim Stake processor data is unavailable.');
          empty = 'No processor data available for this snapshot.';
        }
      }
    } else {
      title.textContent = hab ? 'Current Crafting Hab Jobs' : 'Current Starbase Jobs';
      const habsByAddress = new Map((result?.habs ?? []).map(item => [item.key, item]));
      rows = (result?.jobs ?? []).filter(job => Boolean(job.hab) === hab).map(job => [
        job.recipe, ...(hab ? [habsByAddress.get(job.hab)?.name ?? job.hab] : []), job.system,
        job.batches == null ? '—' : BigInt(job.batches).toLocaleString(), job.crew?.toLocaleString() ?? '—',
        jobStatus[job.state], job.endsAt > 0 ? date(job.endsAt) : '—',
      ]);
      empty = result?.jobsError ? 'Crafting jobs could not be loaded.' : empty;
    }
    const columns = processing ? ['Claim Stake', 'Location', 'Processor', 'Inputs / hour', 'Outputs / hour', 'Status']
      : ['Recipe', ...(hab ? ['Crafting Hab'] : []), hab ? 'System' : 'Starbase', 'Batches', 'Crew', 'Status', 'Ends'];
    headings.replaceChildren(...columns.map(label => {
      const th = document.createElement('th');
      th.scope = 'col';
      th.textContent = label;
      return th;
    }));

    if (!result) empty = snapshot?.error ?? (snapshot?.loading ? 'Loading from z.ink…' : 'Awaiting C4 data');
    if (snapshot?.loading && result) notes.push('Refreshing…');
    if (result?.checkedAt) notes.push(`Snapshot ${date(result.checkedAt)}`);
    if (result?.cacheWarning) notes.push(result.cacheWarning);
    if (snapshot?.error && result) notes.push('Refresh failed. Showing the saved snapshot.');
    status.textContent = notes.join(' · ');
    renderRows(body, rows, columns.length, empty);

    habSection.hidden = !hab;
    if (hab) {
      const habRows = (result?.habs ?? []).map(item => [item.name, item.system,
        `${formatWholeNumber(item.available)} / ${formatWholeNumber(item.capacity)}`]);
      renderRows(habBody, habRows, 3, result?.habsError ? 'Crafting Habs could not be loaded.'
        : result ? 'No owned Crafting Habs found.' : empty);
    }
  }

  async function refresh({ force = false } = {}) {
    const context = getRefreshContext();
    const activeIdentity = JSON.stringify(context);
    if (identity !== activeIdentity) {
      identity = activeIdentity;
      snapshots = {};
    }
    const key = dataset();
    const previous = snapshots[key];
    if (previous?.loading && !force) {
      render();
      return;
    }
    const snapshot = { result: previous?.result, loading: Boolean(context.playerProfile) };
    snapshots[key] = snapshot;
    if (!context.playerProfile) {
      snapshot.error = `No ${context.faction} player profile configured`;
      render();
      return;
    }
    render();
    try {
      const result = await api.getDailyCrafting({ faction: context.faction, source: key, force });
      if (result?.error || !result) throw new Error(result?.error ?? 'C4 data unavailable');
      snapshot.result = result;
    } catch (error) {
      snapshot.error = error.message || 'C4 data unavailable';
    } finally {
      snapshot.loading = false;
      if (snapshots[key] === snapshot) render();
    }
  }

  for (const button of buttons) {
    button.addEventListener('click', () => {
      source = button.dataset.c4CraftingSource;
      for (const option of buttons) option.setAttribute('aria-pressed', String(option === button));
      if (snapshots[dataset()]?.result && identity === JSON.stringify(getRefreshContext())) render();
      else void refresh();
    });
  }
  document.querySelector('[data-subtab="crafting"]').textContent = 'Crafting & Processing';
  panel.hidden = false;
  window.C4CraftingUI = { refresh };
};
