(() => {
  const body = document.getElementById('claim-stake-table-body');
  const status = document.getElementById('claim-stake-sync-status');
  const headings = body.closest('table').querySelector('thead tr');
  const storageKey = 'c4-claim-stakes-columns';
  let shownIdentity;
  let stakes = [];
  let emptyMessage = 'Awaiting Claim Stake data';

  const exactNumber = value => value == null ? '—' : BigInt(value).toLocaleString();
  const capacityText = (current, capacity) => `${exactNumber(current)} / ${exactNumber(capacity)}`;
  const columns = [
    ['name', 'Name', stake => createTextCell(stake.name)],
    ['buildings', 'Buildings', stake => {
      if (!stake.buildings?.length) return createTextCell(stake.buildings ? 'None' : '—');
      const entries = stake.buildings.map(building => `${formatWholeNumber(building.quantity)} × ${building.name}`);
      const cell = createTextCell(entries.join(', '));
      cell.classList.add('claim-stake-buildings');
      cell.title = entries.join('\n');
      return cell;
    }],
    ['region', 'Region', stake => createTextCell([stake.region, stake.system].filter(Boolean).join(' - ') || '—')],
    ['planet', 'Planet', stake => {
      const cell = createTextCell(stake.planet ?? '—');
      cell.title = stake.system ?? stake.planetId;
      return cell;
    }],
    ['tier', 'Tier', stake => createTextCell(stake.tier ?? '—')],
    ['crew', 'Crew', stake => createTextCell(stake.crew == null ? '—' : formatWholeNumber(stake.crew))],
    ['fuel', 'Fuel', stake => createTextCell(capacityText(stake.fuel, stake.fuelCapacity))],
    ['cargoCapacity', 'Cargo', stake => createTextCell(capacityText(stake.cargoUsed, stake.cargoCapacity))],
    ['status', 'Status', stake => createTextCell(stake.status)],
    ['account', 'Account', stake => createC4AccountCell(stake.key, 'Claim Stake')],
  ];
  let saved;
  try { saved = JSON.parse(localStorage.getItem(storageKey)); }
  catch { /* Use all columns if preferences cannot be read. */ }
  const visible = new Set(Array.isArray(saved) ? saved : columns.map(([id]) => id));

  function render() {
    const shown = columns.filter(([id]) => visible.has(id));
    headings.replaceChildren(...shown.map(([, label]) => {
      const heading = document.createElement('th');
      heading.scope = 'col';
      heading.textContent = label;
      return heading;
    }));
    if (!shown.length || !stakes.length) {
      const row = document.createElement('tr');
      row.className = 'empty-row';
      const cell = createTextCell(shown.length ? emptyMessage : 'Select columns in the sidebar');
      cell.colSpan = Math.max(shown.length, 1);
      row.append(cell);
      body.replaceChildren(row);
      return;
    }
    body.replaceChildren(...stakes.map(stake => {
      const row = document.createElement('tr');
      row.append(...shown.map(([, , createCell]) => createCell(stake)));
      return row;
    }));
  }

  function showEmpty(message) {
    stakes = [];
    emptyMessage = message;
    render();
  }

  function showSnapshot(result, identity) {
    shownIdentity = identity;
    status.textContent = `${result.stakes.length} Claim Stakes · Snapshot ${new Date(result.checkedAt).toLocaleString()}`
      + (result.cacheWarning ? ` · ${result.cacheWarning}` : result.needsColumns ? ' · Updating columns in the background…' : '');
    stakes = result.stakes;
    emptyMessage = 'No Claim Stakes found';
    render();
  }

  window.refreshClaimStakes = async ({ force = false } = {}) => {
    const context = getRefreshContext();
    const request = requestGuard.begin('claim-stakes', context);
    const identity = JSON.stringify(context);
    if (!context.playerProfile) {
      status.textContent = 'Awaiting player profile';
      showEmpty(`No ${context.faction} player profile configured`);
      return;
    }

    if (identity !== shownIdentity) showEmpty('Loading Claim Stakes…');
    status.textContent = force ? 'Refreshing Claim Stakes from z.ink…' : 'Loading Claim Stakes…';
    try {
      const result = await api.getClaimStakes({ faction: context.faction, force });
      if (!requestGuard.isCurrent(request, getRefreshContext())) return;
      if (!result.ok) throw Error(result.error);
      showSnapshot(result, identity);
      if (result.needsColumns) {
        void api.getClaimStakes({ faction: context.faction, refreshColumns: true }).then(fresh => {
          if (!fresh?.ok) throw Error(fresh?.error || 'Claim Stake refresh failed');
          if (requestGuard.isCurrent(request, getRefreshContext())) showSnapshot(fresh, identity);
        }).catch(() => {
          if (requestGuard.isCurrent(request, getRefreshContext())) {
            showSnapshot({ ...result, cacheWarning: 'Refresh failed. Showing the saved snapshot.' }, identity);
          }
        });
      }
    } catch (error) {
      if (!requestGuard.isCurrent(request, getRefreshContext())) return;
      status.textContent = 'Claim Stake data unavailable';
      if (shownIdentity !== identity) showEmpty(error.message || 'Claim Stake refresh failed');
    }
  };

  addC4ColumnControls('claim-stakes', columns, visible, storageKey, render);
  render();
})();
