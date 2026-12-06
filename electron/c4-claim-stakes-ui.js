(() => {
  const body = document.getElementById('claim-stake-table-body');
  const status = document.getElementById('claim-stake-sync-status');
  let shownIdentity;

  function showEmpty(message) {
    const row = document.createElement('tr');
    row.className = 'empty-row';
    const cell = createTextCell(message);
    cell.colSpan = 7;
    row.append(cell);
    body.replaceChildren(row);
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
      shownIdentity = identity;
      status.textContent = `${result.stakes.length} Claim Stakes · Snapshot ${new Date(result.checkedAt).toLocaleString()}`
        + (result.cacheWarning ? ` · ${result.cacheWarning}` : '');
      if (!result.stakes.length) {
        showEmpty('No Claim Stakes found');
        return;
      }
      body.replaceChildren(...result.stakes.map(stake => {
        const row = document.createElement('tr');
        const name = createTextCell(stake.name);
        name.classList.add('fleet-name');
        const planet = createTextCell(stake.planet ?? '—');
        planet.title = stake.system ?? stake.planetId;
        const crew = createTextCell(stake.crew == null ? '—' : formatWholeNumber(stake.crew));
        row.append(name, createTextCell(stake.region == null ? '—' : 'Region ' + stake.region),
          planet, createTextCell(stake.tier ?? '—'), crew, createTextCell(stake.status), createC4AccountCell(stake.key, 'Claim Stake'));
        return row;
      }));
    } catch (error) {
      if (!requestGuard.isCurrent(request, getRefreshContext())) return;
      status.textContent = 'Claim Stake data unavailable';
      if (shownIdentity !== identity) showEmpty(error.message || 'Claim Stake refresh failed');
    }
  };
})();
