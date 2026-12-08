(function (root) {
  const dayMs = 86_400_000;
  const isoDay = time => new Date(time).toISOString().slice(0, 10);

  function datesInPeriod({ start, end }) {
    const dates = [];
    for (let day = Math.floor(start / dayMs) * dayMs; day <= end; day += dayMs) {
      dates.push(isoDay(day));
    }
    return dates;
  }

  function groupRows(rows, field, labels, unknownLabel) {
    const groups = new Map();
    for (const row of rows) {
      const id = row[field] ?? null;
      if (!groups.has(id)) groups.set(id, {
        label: labels.get(id) ?? (id == null ? unknownLabel : String(id)),
        total: 0n, days: new Map(), missing: new Set(), partial: false,
      });
      const group = groups.get(id);
      group.partial ||= Boolean(row.partial);
      if (row.quantity == null) {
        group.missing.add(row.date);
        continue;
      }
      const units = BigInt(row.quantity);
      group.total += units;
      group.days.set(row.date, (group.days.get(row.date) ?? 0n) + units);
    }
    return [...groups.values()].sort((a, b) => a.total > b.total ? -1
      : a.total < b.total ? 1 : a.label.localeCompare(b.label, undefined, { numeric: true }));
  }

  function reportLabels(rows, geography) {
    const stakes = new Map();
    const entities = new Map();
    for (const row of rows) {
      if (row.entity?.startsWith('stake:')) {
        const key = row.entity.slice(6);
        stakes.set(key, { key, name: row.entityName ?? 'Claim Stake', planet: geography?.planet?.[row.planet] });
      } else if (row.entity) {
        entities.set(row.entity, row.entityName ?? row.entity);
      }
    }
    for (const [key, label] of C4ClaimStakeNames.optionLabels([...stakes.values()])) entities.set('stake:' + key, label);
    return {
      asset: new Map(C4Production.assetOptions(rows).map(({ id, label }) => [id, label])),
      entity: entities,
      system: new Map(Object.entries(geography?.system ?? {})),
      planet: new Map(Object.entries(geography?.planet ?? {})),
      region: new Map(Object.entries(geography?.region ?? {})),
    };
  }

  function renderSections(container, sections, period, chart, { empty, isIncomplete = () => false, signed = false } = {}) {
    const open = new Map([...container.querySelectorAll('details[data-report-section]')]
      .map(details => [details.dataset.reportSection, details.open]));
    const dates = datesInPeriod(period);
    const pie = chart === 'pie';
    container.classList.add('c4-report-sections');
    const details = sections.map((section, index) => {
      const panel = document.createElement('details');
      panel.className = 'resource-card c4-report-section';
      panel.dataset.reportSection = section.title;
      panel.open = open.get(section.title) ?? index === 0;
      const title = document.createElement('summary');
      title.textContent = section.title + (pie ? ' Distribution' : ' Aggregation');
      const grid = document.createElement('div');
      grid.className = 'crafting-chart-grid';
      panel.append(title, grid);

      function draw() {
        if (!panel.open || grid.childElementCount) return;
        const cards = section.series.flatMap(series => pie
          ? regionPies(series, dates.length, period.label)
          : dailyBars(series, dates, period.label, isIncomplete, signed));
        if (cards.length) grid.append(...cards);
        else {
          const message = document.createElement('div');
          message.className = 'chart-empty';
          message.textContent = empty;
          grid.append(message);
        }
      }

      panel.addEventListener('toggle', draw);
      draw();
      return panel;
    });
    container.replaceChildren(...details);
  }

  function regionPies({ rows, field, labels, regions, unknown, unit = 'units' }, days, periodLabel) {
    if (!days) return [];
    return [...Map.groupBy(rows, row => row.region ?? null)].sort(([a], [b]) =>
      String(a ?? '~').localeCompare(String(b ?? '~'), undefined, { numeric: true }))
      .flatMap(([region, entries]) => {
        const groups = groupRows(entries, field, labels, unknown).filter(group => group.days.size);
        if (!groups.length) return [];
        const unitsPerDay = units => Number(units) / days;
        const negative = groups.filter(group => group.total < 0n);
        const positive = groups.filter(group => group.total > 0n);
        const total = groups.reduce((sum, group) => sum + group.total, 0n);
        const regionLabel = regions.get(region) ?? (region == null ? 'Unknown region' : 'Region ' + region);
        const title = unit === 'nZINK' ? (region == null ? 'Network Fees' : regionLabel + ' · Network Fees') : regionLabel;
        const card = root.createCraftingPieCard({
          starbase: title,
          ariaLabel: regionLabel + ' distribution',
          unit, averageUnit: unit + '/day', dailyAverage: unitsPerDay(total),
          total: positive.reduce((sum, group) => sum + group.total, 0n),
          slices: positive.map(group => ({
            label: group.label, total: group.total, dailyAverage: unitsPerDay(group.total),
            color: root.getMiningAssetColor(group.label),
          })),
        });
        card.title = periodLabel + ' · ' + days + ' UTC dates';
        if (negative.length) {
          const returns = document.createElement('div');
          returns.className = 'activity-filter-note';
          returns.textContent = 'Net returns · ' + negative.map(group =>
            group.label + ' ' + root.formatDecimal(unitsPerDay(group.total)) + ' ' + unit + '/day').join(' · ');
          card.append(returns);
        }
        return [card];
      });
  }

  function dailyBars({ rows, field, labels, unknown, unit }, dates, periodLabel, isIncomplete, signed) {
    return groupRows(rows, field, labels, unknown).map(group => root.createMiningDailyBarCard({
      resource: group.label, total: group.total, unit, periodLabel, signed,
      color: root.getMiningAssetColor(group.label),
      days: dates.map(date => {
        const incomplete = group.partial || group.missing.has(date) || isIncomplete(date);
        return { label: date + ' UTC', value: group.days.get(date) ?? (incomplete ? null : 0n), incomplete };
      }),
    }));
  }

  const charts = { datesInPeriod, groupRows, reportLabels, renderSections };
  if (typeof module === 'object') module.exports = charts;
  else root.C4ReportCharts = charts;
})(globalThis);
