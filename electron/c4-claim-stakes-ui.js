(() => {
  const body = document.getElementById('claim-stake-table-body');
  const status = document.getElementById('claim-stake-sync-status');
  const headings = body.closest('table').querySelector('thead tr');
  const storageKey = 'c4-claim-stakes-columns';
  const sort = createC4TableSort();
  let shownIdentity;
  let replacingRows = false;
  let stakes = [];
  let emptyMessage = 'Awaiting Claim Stake data';

  const exactNumber = value => value == null ? '—' : BigInt(value).toLocaleString();
  const capacityText = (current, capacity) => `${exactNumber(current)} / ${exactNumber(capacity)}`;
  const buildingPrefixes = new Map([
    ['Crystal Resonator', 'Ext.'],
    ['Exotic Matter', 'Ext.'],
    ['Fluid Extraction', 'Ext.'],
    ['Gas Condenser', 'Cond.'],
    ['Mineral Laser', 'Ext.'],
    ['Ore Breaker', 'Ext.'],
    ['Vapor Beam', 'Ext.'],
  ]);
  const buildingSuffixes = { Extractor: 'Ext.', Farm: 'Ext.', Processor: 'Proc.' };

  function shortBuildingName(name) {
    const match = /^(.*?) Tier (\d+)$/.exec(name);
    if (!match) return name;
    const [, label, tier] = match;
    const [family, resource] = label.split(' - ', 2);
    const prefix = buildingPrefixes.get(family);
    const shortLabel = prefix && resource
      ? `${resource} ${prefix}`
      : label.replace(/ (Extractor|Farm|Processor)$/, (_, type) => ` ${buildingSuffixes[type]}`);
    return `${shortLabel} T${tier}`;
  }

  function createNameCell(stake) {
    const cell = document.createElement('td');
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'claim-stake-name';
    input.dataset.stake = stake.key;
    input.maxLength = 40;
    input.autocomplete = 'off';
    input.setAttribute('aria-label', `Name for ${stake.name} at ${stake.planet ?? 'unknown planet'} · ${stake.key.slice(-6)}`);
    input.placeholder = stake.name;
    input.title = 'Enter a custom name or clear the field to restore the default.';
    let savedName = C4ClaimStakeNames.get(stake.key);
    input.value = savedName;
    input.addEventListener('blur', () => {
      if (replacingRows) return;
      if (input.value.trim() === savedName) {
        input.value = savedName;
        return;
      }
      try {
        savedName = C4ClaimStakeNames.save(stake.key, input.value);
      } catch {
        status.textContent = 'Could not save this Claim Stake name.';
        input.value = savedName;
        return;
      }
      input.value = savedName;
      window.C4MiningGeographyUI.refreshStakeNames();
    });
    input.addEventListener('keydown', event => {
      if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === 'Escape') input.value = savedName;
      input.blur();
    });
    cell.append(input);
    return cell;
  }

  const columns = [
    ['name', 'Name', createNameCell, C4ClaimStakeNames.displayName],
    ['buildings', 'Buildings', stake => {
      if (!stake.buildings?.length) return createTextCell(stake.buildings ? 'None' : '—');
      const entries = stake.buildings.map(({ name, quantity }) => `${formatWholeNumber(quantity)} x ${shortBuildingName(name)}`);
      const cell = createTextCell(entries.join('\n'));
      cell.classList.add('claim-stake-buildings');
      cell.title = stake.buildings.map(({ name, quantity }) => `${formatWholeNumber(quantity)} x ${name}`).join('\n');
      return cell;
    }, stake => stake.buildings?.reduce((total, building) => total + building.quantity, 0), 'total listed buildings'],
    ['region', 'Region', stake => createTextCell(stake.regionLabel ?? (stake.region ? `Region ${stake.region}` : '—')),
      stake => stake.region ?? null],
    ['planet', 'Planet', stake => {
      const cell = createTextCell(stake.planet ?? '—');
      cell.title = stake.system ?? stake.planetId;
      return cell;
    }, stake => stake.planet],
    ['tier', 'Tier', stake => createTextCell(stake.tier ?? '—'), stake => stake.tier],
    ['crew', 'Crew', stake => createTextCell(stake.crew == null ? '—' : formatWholeNumber(stake.crew)),
      stake => c4SortableQuantity(stake.crew)],
    ['fuel', 'Fuel', stake => createTextCell(capacityText(stake.fuel, stake.fuelCapacity)),
      stake => c4SortableQuantity(stake.fuel), 'current fuel'],
    ['cargoCapacity', 'Cargo', stake => createTextCell(capacityText(stake.cargoUsed, stake.cargoCapacity)),
      stake => c4SortableQuantity(stake.cargoUsed), 'current cargo'],
    ['status', 'Status', stake => createTextCell(stake.status), stake => stake.status],
    ['account', 'Account', stake => createC4AccountCell(stake.key, 'Claim Stake'), stake => stake.key],
  ];
  let saved;
  try { saved = JSON.parse(localStorage.getItem(storageKey)); }
  catch { /* Use all columns if preferences cannot be read. */ }
  const visible = new Set(Array.isArray(saved) ? saved : columns.map(([id]) => id));

  function render() {
    const shown = columns.filter(([id]) => visible.has(id));
    headings.replaceChildren(...shown.map(([id, label, , , meaning]) => sort.header(id, label, render, meaning)));
    let rows;
    if (!shown.length || !stakes.length) {
      const row = document.createElement('tr');
      row.className = 'empty-row';
      const cell = createTextCell(shown.length ? emptyMessage : 'Select columns in the sidebar');
      cell.colSpan = Math.max(shown.length, 1);
      row.append(cell);
      rows = [row];
    } else {
      rows = sort.rows(stakes, shown, column => column[3]).map(stake => {
        const row = document.createElement('tr');
        row.append(...shown.map(([, , createCell]) => createCell(stake)));
        return row;
      });
    }
    const active = document.activeElement;
    const draft = active?.classList.contains('claim-stake-name') && body.contains(active)
      ? { key: active.dataset.stake, value: active.value, start: active.selectionStart, end: active.selectionEnd }
      : null;
    // Replacing a focused editor fires blur while a snapshot is rendering.
    replacingRows = true;
    body.replaceChildren(...rows);
    replacingRows = false;
    if (draft) {
      const input = body.querySelector(`.claim-stake-name[data-stake="${CSS.escape(draft.key)}"]`);
      if (input) {
        input.value = draft.value;
        input.focus({ preventScroll: true });
        input.setSelectionRange(draft.start, draft.end);
      }
    }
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
