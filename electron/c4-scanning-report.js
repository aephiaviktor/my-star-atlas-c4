const DAY_MS = 86_400_000;

function scanningReport({ scans, checkedAt }, requestedFleet = '', now = Date.now()) {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const cutoff = today - 29 * DAY_MS;
  const fleets = new Map();
  for (const event of scans) {
    const time = Date.parse(event.time);
    if (!Number.isFinite(time) || time < cutoff || time > now) continue;
    const value = JSON.stringify([event.fleetAddress, event.lifetimeId]);
    if (!fleets.has(value)) {
      fleets.set(value, {
        value, label: event.label, instanceSlot: event.createdSlot ?? event.observedFromSlot,
        total: 0, recoveries: 0, daily: new Map(),
      });
    }
    const fleet = fleets.get(value);
    if (event.kind === 'recovery') {
      fleet.recoveries += 1;
    } else {
      const day = Math.floor(time / DAY_MS) * DAY_MS;
      fleet.total += 1;
      fleet.daily.set(day, (fleet.daily.get(day) ?? 0) + 1);
    }
  }
  const selectedFleet = fleets.has(requestedFleet) ? requestedFleet : '';
  const included = selectedFleet ? [fleets.get(selectedFleet)] : [...fleets.values()];
  const labels = new Map();
  for (const { label } of fleets.values()) labels.set(label, (labels.get(label) ?? 0) + 1);
  const dateLabel = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const days = [];
  if (included.length) {
    for (let day = cutoff; day <= today; day += DAY_MS) {
      days.push({
        isoDate: new Date(day).toISOString().slice(0, 10),
        label: dateLabel.format(day),
        value: included.reduce((sum, fleet) => sum + (fleet.daily.get(day) ?? 0), 0),
      });
    }
  }
  return {
    ok: true, scanActivity: true, checkedAt, days, selectedFleet,
    total: included.reduce((sum, fleet) => sum + fleet.total, 0),
    recoveries: included.reduce((sum, fleet) => sum + fleet.recoveries, 0),
    fleets: [...fleets.values()].map(({ value, label, total, instanceSlot }) => ({
      value, label: labels.get(label) > 1 ? `${label} · ${instanceSlot}` : label, total,
    })).sort((a, b) => a.label.localeCompare(b.label)),
  };
}

module.exports = { scanningReport };
