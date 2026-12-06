const C4ClaimStakeNames = (() => {
  const keyFor = address => `c4-claim-stake-name:${address}`;

  function get(address) {
    try { return localStorage.getItem(keyFor(address)) ?? ''; }
    catch { return ''; }
  }

  return {
    get,
    displayName: stake => get(stake.key) || stake.name,
    save(address, value) {
      const name = value.trim();
      if (name) localStorage.setItem(keyFor(address), name);
      else localStorage.removeItem(keyFor(address));
      return name;
    },
  };
})();
