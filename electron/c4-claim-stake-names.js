const C4ClaimStakeNames = (() => {
  const keyFor = address => `c4-claim-stake-name:${address}`;

  function get(address) {
    try { return localStorage.getItem(keyFor(address)) ?? ''; }
    catch { return ''; }
  }

  const displayName = stake => get(stake.key) || stake.name;

  return {
    get,
    displayName,
    optionLabels(stakes) {
      const entries = stakes.map(stake => [
        stake.key, (stake.planet ?? 'Unknown planet') + ' · ' + displayName(stake),
      ]);
      const counts = new Map();
      for (const [, label] of entries) counts.set(label, (counts.get(label) ?? 0) + 1);
      return new Map(entries.map(([key, label]) => [
        key, counts.get(label) > 1 ? label + ' · …' + key.slice(-6) : label,
      ]));
    },
    save(address, value) {
      const name = value.trim();
      if (name) localStorage.setItem(keyFor(address), name);
      else localStorage.removeItem(keyFor(address));
      return name;
    },
  };
})();
