window.enableC4AssetFlowUI = () => {
  const panel = document.querySelector('#asset-flow-panel');
  const assetFilter = panel.querySelector('#asset-flow-asset');
  const periodFilter = panel.querySelector('#asset-flow-period');
  const status = panel.querySelector('#asset-flow-status');
  const empty = panel.querySelector('#asset-flow-empty');
  const chart = panel.querySelector('#asset-flow-chart');
  const svg = chart.querySelector('svg');
  const balance = chart.querySelector('.asset-flow-balance');
  const assetName = chart.querySelector('#asset-flow-name');
  const netValue = chart.querySelector('#asset-flow-net');
  const caption = chart.querySelector('#asset-flow-caption');
  const detail = panel.querySelector('#asset-flow-detail');
  const viewButtons = [...panel.querySelectorAll('[data-asset-flow-view]')];
  const sides = [...chart.querySelectorAll('[data-flow-side]')].map(section => ({
    id: section.dataset.flowSide,
    title: section.querySelector('h3'),
    total: section.querySelector('[data-flow-total]'),
    list: section.querySelector('[data-flow-sources]'),
  }));
  const whole = number => formatWholeNumber(number);
  const magnitude = number => number < 0n ? -number : number;
  const keyFor = (side, id) => JSON.stringify([side, id]);
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const fuel = C4Production.fuelAsset;
  const processNames = new Map(C4Production.consumptionSources.map(({ id, label }) => [id, label]));
  let state = {}, timer, selected, focused, geometry = new Map(), frame;
  let model, dates, period, view = 'processes';
  const isRecipeView = () => view === 'recipes';

  function updateOptions() {
    const current = assetFilter.value;
    const entries = C4Production.assetFlowOptions(
      state.reports?.production, state.reports?.consumption, dates[0], dates.at(-1),
    );
    assetFilter.disabled = entries.length === 0;
    assetFilter.replaceChildren(...(entries.length
      ? entries.map(({ id, label }) => new Option(label, id))
      : [new Option('No recorded assets', '')]));
    assetFilter.value = entries.find(({ id }) => id === current)?.id
      ?? entries.find(({ id }) => id === fuel)?.id ?? entries[0]?.id ?? '';
    if (assetFilter.value !== current) selected = null;
  }

  function highlight() {
    const active = focused || selected?.key;
    for (const path of svg.children) {
      path.classList.toggle('flow-muted', Boolean(active) && path.dataset.key !== active);
      path.classList.toggle('flow-highlighted', path.dataset.key === active);
    }
    for (const button of chart.querySelectorAll('button[data-flow-key]')) {
      button.setAttribute('aria-pressed', String(button.dataset.flowKey === selected?.key));
    }
  }

  function draw() {
    const bounds = chart.getBoundingClientRect();
    svg.replaceChildren();
    if (chart.hidden || !bounds.width || getComputedStyle(svg).display === 'none') return;
    const center = balance.getBoundingClientRect();
    const centerY = (center.top + center.height / 2) - bounds.top;
    svg.setAttribute('viewBox', `0 0 ${bounds.width} ${bounds.height}`);

    const volume = groups => groups.reduce((sum, group) => sum + magnitude(group.quantity), 0n);
    const maxVolume = Math.max(1, ...sides.map(({ id }) => Number(volume(model[id].groups))));
    const nextGeometry = new Map();
    for (const { id, list } of sides) {
      const groups = model[id].groups;
      const scale = isRecipeView() ? Math.max(1, Number(volume(groups))) : maxVolume;
      const cap = Math.min(center.height, bounds.height * 0.44);
      const widths = groups.map(({ quantity }) => quantity === 0n ? 0
        : Math.max(isRecipeView() ? 3 : 1, cap * Number(magnitude(quantity)) / scale));
      const left = id === 'production';
      const endX = (left ? center.left - 10 : center.right + 10) - bounds.left;
      let endY = centerY - widths.reduce((sum, width) => sum + width, 0) / 2;
      for (const [index, group] of groups.entries()) {
        const height = widths[index];
        if (!height) continue;
        const button = list.children[index].firstElementChild;
        const node = button.getBoundingClientRect();
        const startX = (left ? node.right + 4 : node.left - 4) - bounds.left;
        const nodeHeight = Math.min(height, node.height * 0.75);
        const startY = node.top + node.height / 2 - bounds.top - nodeHeight / 2;
        const control = (startX + endX) / 2;
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        const d = `M ${startX} ${startY} C ${control} ${startY} ${control} ${endY} ${endX} ${endY}
          L ${endX} ${endY + height} C ${control} ${endY + height} ${control} ${startY + nodeHeight} ${startX} ${startY + nodeHeight} Z`;
        const key = button.dataset.flowKey;
        path.setAttribute('d', d);
        path.classList.add('asset-flow-ribbon', left ? 'flow-produced' : 'flow-consumed');
        if (group.quantity < 0n) path.classList.add('flow-returned');
        path.dataset.key = key;
        path.addEventListener('pointerenter', () => { focused = key; highlight(); });
        path.addEventListener('pointerleave', () => { focused = null; highlight(); });
        path.addEventListener('click', () => selectGroup(id, group.id));
        svg.append(path);

        const previous = geometry.get(key);
        if (previous && previous !== d && !reducedMotion.matches) {
          path.animate([{ d: `path("${previous.replace(/\s+/g, ' ')}")` }, { d: `path("${d.replace(/\s+/g, ' ')}")` }],
            { duration: 240, easing: 'ease-out' });
        }
        nextGeometry.set(key, d);
        endY += height;
      }
    }
    geometry = nextGeometry;
    highlight();
  }

  function scheduleDraw() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(draw);
  }

  function renderDetails() {
    const group = selected && model[selected.side].groups.find(group => group.id === selected.id);
    detail.hidden = !group;
    detail.replaceChildren();
    if (!group) return;
    const recipeView = isRecipeView();
    const labels = C4ReportCharts.reportLabels(group.rows, state.reports[recipeView ? 'consumption' : selected.side]?.labels);
    const contributorNames = new Map();
    const rows = group.rows.map(row => {
      const entity = labels.entity.get(row.entity);
      const system = labels.system.get(row.system);
      const process = recipeView ? processNames.get(row.source) : null;
      const contributor = JSON.stringify([process, row.entity ?? row.system, row.recipe ?? row.recipeName]);
      contributorNames.set(contributor, [process, entity ?? system, row.recipeName].filter(Boolean).join(' · ') || 'Unattributed');
      return { ...row, contributor };
    });
    const contributors = C4ReportCharts.groupRows(rows, 'contributor', contributorNames, 'Unattributed');
    const daily = C4ReportCharts.groupRows(rows, 'cargoId', new Map(), group.label)[0].days;
    const title = document.createElement('h3');
    title.textContent = group.label + ' · ' + assetName.textContent;
    const left = selected.side === 'production';
    const chart = createMiningDailyBarCard({
      resource: recipeView ? (left ? 'Inputs by production day' : 'Outputs by input day')
        : (left ? 'Daily production' : 'Daily consumption'),
      periodLabel: period.label, color: getMiningAssetColor(recipeView ? group.label : assetName.textContent),
      signed: !recipeView && !left, total: group.quantity, unit: 'units',
      days: dates.map(date => ({ label: date + ' UTC', value: daily.get(date) ?? null })),
    });
    const table = document.createElement('table');
    table.className = 'fleet-table asset-flow-table';
    table.setAttribute('aria-label', group.label + ' contributors');
    const headers = table.createTHead().insertRow();
    for (const label of [recipeView ? 'Process, system and recipe' : 'Fleet, Claim Stake, system or recipe', 'Units']) {
      const cell = document.createElement('th');
      cell.scope = 'col';
      cell.textContent = label;
      headers.append(cell);
    }
    const body = table.createTBody();
    for (const contributor of contributors) {
      const row = body.insertRow();
      row.insertCell().textContent = contributor.label;
      row.insertCell().textContent = whole(contributor.total);
    }
    detail.append(title, chart, table);
  }

  function selectGroup(side, id) {
    const key = keyFor(side, id);
    selected = selected?.key === key ? null : { side, id, key };
    highlight();
    renderDetails();
  }

  function renderStatus() {
    const notes = [];
    if (state.request && !chart.hidden) notes.push('Loading recorded flows…');
    notes.push(...Object.values(state.errors ?? {}));
    if (state.reports?.production) {
      const { scanning, mining, crafting, stakes } = state.reports.production.coverage ?? {};
      if (scanning?.importing || scanning?.error || scanning?.verified < scanning?.recoveries ||
          mining?.error || mining?.missingDates?.length || crafting?.importing || crafting?.error ||
          crafting?.missingDates?.length || stakes?.pending || stakes?.warning) notes.push('Partial production history');
    }
    if (state.reports?.consumption) {
      const { crafting } = state.reports.consumption.coverage ?? {};
      notes.push('Partial consumption history');
      if (crafting?.importing) notes.push('Importing crafting inputs…');
      else if (crafting?.error || crafting?.unresolvedSources?.length) notes.push('Some crafting inputs could not be resolved');
      if (crafting && !isRecipeView()) notes.push('Crafting inputs estimated from confirmed completed jobs');
    }
    if (isRecipeView()) notes.push('Matched completed crafting jobs · Dates follow the selected asset');
    else {
      let observed = 0n, estimated = 0n;
      for (const group of model.production.groups) {
        for (const row of group.rows) {
          if (row.basis === 'observed') observed += BigInt(row.quantity);
          if (row.basis === 'submitted') estimated += BigInt(row.quantity);
        }
      }
      if (observed || estimated) {
        notes.push(`Crafting output: ${whole(observed)} units from observed jobs · ${whole(estimated)} units at base recipe yield`);
      }
    }
    status.title = isRecipeView()
      ? 'Each amount is from a recipe job linked to this asset. For a job spanning multiple dates, the period is based on the selected asset’s production or usage date.'
      : 'Only recorded production and usage are included. Opening stock, purchases and transfers can supply assets used during this period.';
    status.textContent = [period.label + ' (UTC)', ...notes].join(' · ');
  }

  function render() {
    period = C4MiningCharts.miningPeriod(new Date().toISOString(), periodFilter.value);
    dates = C4ReportCharts.datesInPeriod(period);
    updateOptions();
    const asset = assetFilter.value;
    const recipeView = isRecipeView();
    model = recipeView
      ? C4Production.assetRecipeFlow(state.reports?.consumption?.craftingJobs, asset, dates[0], dates.at(-1))
      : C4Production.assetFlowReport(state.reports?.production, state.reports?.consumption, asset, dates[0], dates.at(-1));
    chart.hidden = !sides.some(({ id }) => model[id].groups.length);
    empty.hidden = !chart.hidden;
    if (chart.hidden) {
      empty.textContent = state.noProfile ? 'Configure a C4 player profile in Settings.'
        : state.request ? 'Loading recorded flows…'
          : Object.keys(state.errors ?? {}).length ? 'Some flows could not be loaded for this selection.'
            : recipeView ? 'No matched crafting inputs or outputs for this selection.'
              : 'No recorded production or consumption for this selection.';
    }
    assetName.textContent = asset ? assetFilter.selectedOptions[0].textContent : '';
    netValue.hidden = recipeView;
    netValue.textContent = model.net == null ? '—' : (model.net > 0n ? '+' : '') + whole(model.net) + ' units';
    netValue.dataset.sign = model.net > 0n ? 'positive' : model.net < 0n ? 'negative' : 'neutral';
    caption.textContent = recipeView ? 'Linked crafting recipes' : 'Net recorded flow';

    for (const { id, title, total, list } of sides) {
      const { groups, count, total: quantity } = model[id];
      const left = id === 'production';
      title.textContent = recipeView ? (left ? 'Inputs' : 'Outputs') : (left ? 'Produced by' : 'Used by');
      total.textContent = recipeView ? `${whole(count)} linked ${count === 1 ? 'job' : 'jobs'}`
        : quantity == null ? 'Data unavailable' : groups.length ? whole(quantity) + ' recorded units'
          : left ? 'No production recorded' : 'No usage recorded';
      list.replaceChildren(...groups.map(group => {
        const item = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        const key = keyFor(id, group.id);
        button.dataset.flowKey = key;
        button.className = 'asset-flow-source';
        const name = document.createElement('span');
        name.textContent = group.label;
        const value = document.createElement('small');
        value.textContent = whole(magnitude(group.quantity)) + (group.quantity < 0n ? ' units returned (net)' : ' units');
        button.append(name, value);
        button.addEventListener('pointerenter', () => { focused = key; highlight(); });
        button.addEventListener('pointerleave', () => { focused = null; highlight(); });
        button.addEventListener('focus', () => { focused = key; highlight(); });
        button.addEventListener('blur', () => { focused = null; highlight(); });
        button.addEventListener('click', () => selectGroup(id, group.id));
        item.append(button);
        return item;
      }));
    }
    focused = null;
    highlight();
    renderStatus();
    renderDetails();
    scheduleDraw();
  }

  function reset() {
    clearTimeout(timer);
    state = {};
    selected = focused = null;
    geometry.clear();
    render();
  }

  function refresh({ force = false, backfill = false } = {}) {
    const { faction, playerProfile } = getRefreshContext();
    const key = JSON.stringify({ faction, playerProfile });
    if (state.key !== key) reset();
    if (state.request && !force) return state.request;
    clearTimeout(timer);
    state.key = key;
    state.noProfile = !playerProfile;
    if (!playerProfile) {
      render();
      return Promise.resolve();
    }

    const options = { faction, force, backfill };
    const request = Promise.allSettled([
      api.getDailyProduction(options), api.getDailyConsumptionTotal({ ...options, assetFlow: true }),
    ]).then(responses => {
      if (state.request !== request || key !== JSON.stringify(getRefreshContext())) return;
      state.request = null;
      state.reports = {};
      state.errors = {};
      for (const [index, response] of responses.entries()) {
        const { id } = sides[index];
        const report = response.value;
        if (Array.isArray(report?.rows) && !report.error && report.ok !== false) state.reports[id] = report;
        else state.errors[id] = (id === 'production' ? 'Production' : 'Consumption') + ' unavailable';
      }
      render();
      const coverage = Object.values(state.reports).flatMap(report => Object.values(report.coverage ?? {}));
      if (coverage.some(({ importing, pending }) => importing || pending)) {
        timer = setTimeout(() => {
          if (currentSection === 'production' && currentSubtab === 'asset-flow' && key === JSON.stringify(getRefreshContext())) {
            void refresh({ backfill: true });
          }
        }, coverage.some(({ retry }) => retry) ? 8000 : 1500);
      }
    });
    state.request = request;
    renderStatus();
    if (chart.hidden) render();
    return request;
  }

  for (const select of [assetFilter, periodFilter]) select.addEventListener('change', () => {
    selected = null;
    render();
  });
  for (const button of viewButtons) button.addEventListener('click', () => {
    if (view === button.dataset.assetFlowView) return;
    view = button.dataset.assetFlowView;
    selected = null;
    geometry.clear();
    for (const item of viewButtons) {
      item.classList.toggle('active', item === button);
      item.setAttribute('aria-pressed', String(item === button));
    }
    render();
  });
  periodFilter.append(...C4MiningCharts.periods.map(([id, label]) => new Option(label, id)));
  periodFilter.value = 'launch';
  document.querySelector('#asset-flow-tab').hidden = false;
  new ResizeObserver(scheduleDraw).observe(chart);
  window.C4AssetFlowUI = { refresh, reset };
  reset();
};
