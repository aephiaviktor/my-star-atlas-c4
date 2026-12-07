const RARITIES = ['Common', 'Uncommon', 'Rare', 'Epic', 'Legendary', 'Anomalous', 'Unknown'];
const RARE_OR_BETTER = new Set(['Rare', 'Epic', 'Legendary', 'Anomalous']);
const NANO_PER_XP = 1_000_000_000n;
const SCAN_PATTERNS = [
  'Broad Spectrum Pattern',
  'Focused Array Pattern',
  'Enhanced Signal Pattern',
  'Deep Resonance Pattern',
  'Spatial Anomaly Pattern',
];

const scanRarity = value => RARITIES.includes(value) ? value : 'Unknown';
const scanPatternLabel = (value, names) =>
  value === '' ? 'All patterns' : value === 'unknown' ? 'Unknown pattern'
    : names[value] ?? SCAN_PATTERNS[value] ?? `Pattern ${value}`;

function requestedXp(nanoXp) {
  const fraction = String(nanoXp % NANO_PER_XP).padStart(9, '0').replace(/0+$/, '');
  return String(nanoXp / NANO_PER_XP) + (fraction ? `.${fraction}` : '');
}

function buildScanBreakdowns({ events, xpAwards, days, receipts, resources, patternNames }) {
  const groups = new Map();
  const attemptIds = new Set(events.filter(({ event }) => event.kind === 'attempt' && event.attemptId)
    .map(({ event }) => event.attemptId));

  function group(key) {
    if (!groups.has(key)) groups.set(key, {
      attempts: 0, recoveries: 0, verifiedReceipts: 0,
      drops: new Map(), lootDays: new Map(), xpDays: new Map(),
      linkedXp: 0n, linkedXpReceipts: 0, knownLinkedDrops: 0, rareLinkedDrops: 0,
    });
    return groups.get(key);
  }

  const all = group('');
  const patternGroups = id => [all, group(id == null ? 'unknown' : String(id))];

  for (const { event, day } of events) {
    if (event.kind === 'attempt') {
      for (const current of patternGroups(event.patternId)) current.attempts += 1;
    }
    if (event.kind !== 'recovery') continue;
    const receipt = receipts.get(event.id);
    for (const current of patternGroups(receipt?.patternId ?? event.patternId)) {
      current.recoveries += 1;
      if (!receipt) continue;
      current.verifiedReceipts += 1;
      const quantity = BigInt(receipt.quantity);
      if (quantity <= 0n) continue;
      const rarity = scanRarity(receipt.rarity);
      current.drops.set(rarity, (current.drops.get(rarity) ?? 0) + 1);
      if (attemptIds.has(event.attemptId) && rarity !== 'Unknown') {
        current.knownLinkedDrops += 1;
        if (RARE_OR_BETTER.has(rarity)) current.rareLinkedDrops += 1;
      }
      const isoDate = new Date(day).toISOString().slice(0, 10);
      if (!current.lootDays.has(isoDate)) current.lootDays.set(isoDate, new Map());
      const daily = current.lootDays.get(isoDate);
      if (!daily.has(rarity)) daily.set(rarity, { count: 0, items: new Map() });
      const stack = daily.get(rarity);
      stack.count += 1;
      stack.items.set(receipt.cargoId, quantity + (stack.items.get(receipt.cargoId) ?? 0n));
    }
  }

  for (const award of xpAwards) {
    const isoDate = new Date(award.time).toISOString().slice(0, 10);
    for (const current of patternGroups(award.patternId)) {
      if (!current.xpDays.has(isoDate)) current.xpDays.set(isoDate, { requested: 0n, awarded: 0n, verified: 0, unverified: 0 });
      const daily = current.xpDays.get(isoDate);
      if (award.xpRequestedNano == null || award.xpAwarded == null) daily.unverified += 1;
      else {
        daily.requested += BigInt(award.xpRequestedNano);
        daily.awarded += BigInt(award.xpAwarded);
        daily.verified += 1;
        if (attemptIds.has(award.attemptId)) {
          current.linkedXp += BigInt(award.xpAwarded);
          current.linkedXpReceipts += 1;
        }
      }
    }
  }

  return [...groups].map(([value, current]) => {
    const { attempts, recoveries, verifiedReceipts, drops, lootDays, xpDays } = current;
    const knownDrops = RARITIES.slice(0, -1).reduce((sum, rarity) => sum + (drops.get(rarity) ?? 0), 0);
    const rarities = RARITIES.map(label => {
      const count = drops.get(label) ?? 0;
      return { label, count, share: label !== 'Unknown' && knownDrops ? count / knownDrops : null };
    });
    let requested = 0n, awarded = 0n, verified = 0, unverified = 0;
    const rows = days.map(({ isoDate, label }) => {
      const dailyLoot = lootDays.get(isoDate);
      const stacks = RARITIES.filter(rarity => dailyLoot?.has(rarity)).map(rarity => {
        const { count, items } = dailyLoot.get(rarity);
        return { rarity, count, items: [...items].map(([cargoId, quantity]) => ({
          label: resources[cargoId] || `Cargo #${cargoId}`, quantity: String(quantity),
        })).sort((a, b) => a.label.localeCompare(b.label)) };
      });
      const xp = xpDays.get(isoDate);
      requested += xp?.requested ?? 0n;
      awarded += xp?.awarded ?? 0n;
      verified += xp?.verified ?? 0;
      unverified += xp?.unverified ?? 0;
      return {
        label, stacks, requested: xp?.verified ? requestedXp(xp.requested) : null,
        awarded: xp?.verified ? String(xp.awarded) : null, unverified: xp?.unverified ?? 0,
      };
    });
    return {
      value, label: scanPatternLabel(value, patternNames),
      attempts, attemptShare: all.attempts ? attempts / all.attempts : null, recoveries, verifiedReceipts, rarities, rows,
      requested: requestedXp(requested), awarded: String(awarded), verified, unverified,
      xpPerAttempt: attempts && current.linkedXpReceipts ? Number(current.linkedXp) / attempts : null,
      rareDropsPer100Attempts: attempts && current.knownLinkedDrops ? current.rareLinkedDrops * 100 / attempts : null,
    };
  });
}

module.exports = { buildScanBreakdowns, scanRarity, scanPatternLabel, SCAN_PATTERNS };
