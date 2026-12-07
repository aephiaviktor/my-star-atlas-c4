(function(root){
 const DAY_MS = 86_400_000;
 // ActivateFreshSelectedGame, slot 69,275,840.
 const PTR_LAUNCH_AT = Date.UTC(2026, 10, 21, 20, 43);
 const periods = [
  ['7', 'Last 7 days'], ['14', 'Last 14 days'], ['30', 'Last 30 days'], ['launch', 'Since PTR 3.2 launch'],
 ];
 function miningPeriod(checkedAt, range = '30') {
  const end = Date.parse(checkedAt);
  const today = Math.floor(end / DAY_MS) * DAY_MS;
  const [id, label] = periods.find(([value]) => value === range) ?? periods[2];
  const start = id === 'launch' ? PTR_LAUNCH_AT : Math.max(PTR_LAUNCH_AT, today - (Number(id) - 1) * DAY_MS);
  return { start, end, label };
 }
 function activeGeography(entries,geo){
  const active=entries.filter(e=>BigInt(e.quantity)!==0n);
  const planets=geo.planets.filter(p=>active.some(e=>e.planet===p.id&&e.system===p.system));
  const systems=geo.systems.filter(s=>planets.some(p=>p.system===s.id));
  return {...geo,regions:geo.regions.filter(r=>systems.some(s=>s.region===r.id)),systems,planets};
 }
 function groupMining(entries,geo,filter={}){
  geo=activeGeography(entries,geo);
  const systems=geo.systems.filter(s=>!filter.region||s.region===filter.region);
  const planets=geo.planets.filter(p=>systems.some(s=>s.id===p.system)&&(!filter.system||p.system===filter.system));
  const rows = entries.filter(entry =>
   systems.some(system => system.id === entry.system) &&
   planets.some(planet => planet.id === entry.planet) &&
   (!filter.system || entry.system === filter.system) &&
   (!filter.planet || entry.planet === filter.planet) &&
   (!filter.fleet || entry.fleetName === filter.fleet));
  const cards=filter.planet?[...new Set(rows.map(e=>e.resource))].map(id=>({id,label:rows.find(e=>e.resource===id).resourceName})):filter.system?planets:filter.region?systems:geo.regions;
  return cards.map(card=>{const selected=rows.filter(e=>filter.planet?e.resource===card.id:filter.system?e.planet===card.id:filter.region?e.system===card.id:systems.find(s=>s.id===e.system)?.region===card.id);const values=new Map();
   for (const entry of selected) {
    const id = filter.planet ? entry.fleetName : entry.resource;
    const label = filter.planet ? entry.fleetName : entry.resourceName;
    const segment = values.get(id) ?? { id, label, quantity: '0' };
    segment.quantity = (BigInt(segment.quantity) + BigInt(entry.quantity)).toString();
    values.set(id, segment);
   }
   const resourceDays=new Set(selected.map(e=>e.time&&new Date(e.time).toISOString().slice(0,10)).filter(Boolean));
   const segments=[...values.values()].map(segment=>{
    const days=filter.planet?resourceDays:new Set(selected.filter(e=>e.resource===segment.id).map(e=>e.time&&new Date(e.time).toISOString().slice(0,10)).filter(Boolean));
    return {...segment,resourceName:filter.planet?card.label:segment.label,days:days.size,dailyAverage:days.size?Number(segment.quantity)/days.size:0};
   });
   return {...card,segments,dailyAverage:segments.reduce((n,s)=>n+s.dailyAverage,0)};}).filter(c=>c.segments.length);
 }
 function dailyMiningMaterials(entries, geo, filter, { start, end }, { partialCoverage = false } = {}) {
  const active=activeGeography(entries,geo);
  const systems=active.systems.filter(s=>!filter.region||s.region===filter.region);
  const dates = [];
  for (let day = Math.floor(start / DAY_MS) * DAY_MS; day <= end; day += DAY_MS) {
   dates.push(new Date(day).toISOString().slice(0,10));
  }
  const availableDays = new Set(dates);
  const resources=new Map();
  for(const e of entries){
   if (!systems.some(system => system.id === e.system) || !active.planets.some(planet => planet.id === e.planet) ||
       (filter.system && e.system !== filter.system) || (filter.planet && e.planet !== filter.planet) ||
       (filter.fleet && e.fleetName !== filter.fleet)) continue;
   const day=new Date(e.time).toISOString().slice(0,10);if(!availableDays.has(day))continue;
   const r=resources.get(e.resource)||{resource:e.resourceName,total:0n,byDay:new Map()};
   r.total+=BigInt(e.quantity);r.byDay.set(day,(r.byDay.get(day)||0n)+BigInt(e.quantity));resources.set(e.resource,r);
  }
  return [...resources.values()].map(r => ({
   resource: r.resource,
   total: r.total.toString(),
   days: dates.map(date => ({
    label: date + ' UTC',
    value: r.byDay.get(date)?.toString() ?? (partialCoverage ? null : '0'),
    ...(partialCoverage ? { incomplete: true } : {}),
   })),
  }));
 }
 const charts = { groupMining, activeGeography, dailyMiningMaterials, miningPeriod, periods };
 if(typeof module==='object')module.exports=charts;else root.C4MiningCharts=charts;
})(globalThis);
