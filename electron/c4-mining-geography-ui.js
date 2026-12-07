(function(root){
 function extractionGeography(geography, stakes, measured) {
  const regions = new Map([...geography.regions, ...(measured?.regions ?? [])].map(row => [row.id, row]));
  const systems = new Map([...geography.systems, ...(measured?.systems ?? [])].map(row => [row.id, row]));
  const planets = new Map([...geography.planets, ...(measured?.planets ?? [])].map(row => [row.id, row]));
  for (const stake of stakes) {
   const region = stake.region ?? 'unresolved';
   if (!regions.has(region)) regions.set(region, { id: region, label: stake.regionLabel ?? (stake.region == null ? 'Unresolved region' : 'Region ' + stake.region) });
   if (!systems.has(stake.systemId)) systems.set(stake.systemId, { id: stake.systemId, region, label: stake.system ?? 'Unresolved system' });
   if (!planets.has(stake.planetId)) planets.set(stake.planetId, { id: stake.planetId, system: stake.systemId, label: stake.planet ?? stake.planetId });
  }
  return { regions: [...regions.values()], systems: [...systems.values()], planets: [...planets.values()] };
 }

 function claimStakeBarChart(rates) {
  const chart = document.createElement('ul');
  chart.className = 'claim-stake-rate-bars';
  const highest = Math.max(...rates.map(rate => rate.total));
  for (const { name, total, color } of rates) {
   const row = document.createElement('li');
   const label = document.createElement('span');
   label.textContent = name;
   const track = document.createElement('span');
   track.className = 'claim-stake-rate-track';
   track.setAttribute('aria-hidden', 'true');
   const bar = document.createElement('span');
   bar.style.width = `${100 * total / highest}%`;
   bar.style.backgroundColor = color;
   track.append(bar);
   const amount = document.createElement('span');
   amount.textContent = `${root.formatDecimal(total)} units/h`;
   row.append(label, track, amount);
   chart.append(row);
  }
  return chart;
 }

 function appendConsumptionRates(grid, snapshot, stakes, selected, stake, chartMode) {
  const details = document.createElement('details');
  details.className = 'resource-card claim-stake-rates';
  details.open = selected;
  const summary = document.createElement('summary');
  const ratesLabel = 'Consumption Rates';
  summary.textContent = stake ? C4ClaimStakeNames.displayName(stake) + ' · ' + ratesLabel : 'Claim Stake ' + ratesLabel;
  const note = document.createElement('p');
  note.className = 'activity-filter-note';
  note.textContent = snapshot?.ok
   ? `Current configured net rates from z.ink · Snapshot ${new Date(snapshot.checkedAt).toLocaleString()}`
     + (snapshot.cacheWarning ? ` · ${snapshot.cacheWarning}` : '')
   : 'Claim Stake rates unavailable. Select Refresh data to retry.';
  details.append(summary, note);
  const rates = new Map();
  for (const stake of stakes) {
   for (const rate of stake.rates ?? []) {
    const quantity = -rate.unitsPerHour;
    if (!(quantity > 0)) continue;
    const current = rates.get(rate.resource);
    rates.set(rate.resource, { name: rate.name, total: (current?.total ?? 0) + quantity });
   }
  }
  if (rates.size) {
   const resources = [...rates.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
    .map((rate, index) => ({ ...rate, color: root.C4ResourceColors?.[rate.name]?.color || root.getAssetChartColor(rate.name, index) }));
   if (chartMode === 'bar') {
    details.append(claimStakeBarChart(resources));
   } else {
    const pie = root.createCraftingPieCard({
     starbase: 'Resource mix',
     unit: 'units/h',
     ariaLabel: summary.textContent,
     total: resources.reduce((sum, rate) => sum + rate.total, 0),
     slices: resources.map(({ name, total, color }) => ({ label: name, total, color })),
    });
    details.append(pie);
   }
  } else if (snapshot?.ok) {
   const empty = document.createElement('p');
   empty.textContent = stakes.length ? 'No active rates for this selection.' : 'No Claim Stakes for this selection.';
   details.append(empty);
  }
  grid.append(details);
 }

 function appendDailyBars(grid, entries, geography, filter, period, prefix, consumption) {
  for (const material of root.C4MiningCharts.dailyMiningMaterials(entries, geography, filter, period)) {
   const card = root.createMiningDailyBarCard({
    ...material, signed: consumption, color: root.C4ResourceColors?.[material.resource]?.color, periodLabel: period.label,
   });
   card.classList.add('c4-' + prefix + '-card');
   grid.append(card);
  }
 }

 function appendMeasuredExtraction(grid, extraction, entries, geography, period, selected, stake, chartMode) {
  const details = document.createElement('details');
  details.className = 'resource-card claim-stake-rates';
  details.open = selected;
  const summary = document.createElement('summary');
  summary.textContent = stake ? C4ClaimStakeNames.displayName(stake) + ' · Extraction' : 'Claim Stake Extraction';
  details.append(summary);
  const note = document.createElement('p');
  note.className = 'activity-filter-note';
  note.textContent = `${period.label} · UTC · Measured net increases in Claim Stake inventory. Days without verified measurements are gaps.`;
  if (extraction?.warning) note.title = extraction.warning;
  details.append(note);
  const materials = root.C4MiningCharts.dailyMiningMaterials(entries, geography, {}, period, { partialCoverage: true });
  if (!materials.length) {
   const empty = document.createElement('p');
   empty.className = 'chart-empty';
   empty.textContent = extraction?.warning ? 'Claim Stake extraction verification is incomplete.'
    : extraction?.pending ? 'Verifying Claim Stake inventory changes…' : 'No measured extraction for this selection.';
   details.append(empty);
  } else if (chartMode === 'pie') {
   const slices = materials.map(({ resource: label, total }, index) => ({
    label, total: BigInt(total), color: root.C4ResourceColors?.[label]?.color || root.getAssetChartColor(label, index),
   }));
   details.append(root.createCraftingPieCard({
    starbase: 'Measured Extraction', unit: 'units', ariaLabel: summary.textContent,
    total: slices.reduce((sum, slice) => sum + slice.total, 0n), slices,
   }));
  } else {
   const charts = document.createElement('div');
   charts.className = 'resource-chart-grid';
   for (const [index, material] of materials.entries()) {
    charts.append(root.createMiningDailyBarCard({
     ...material, color: root.C4ResourceColors?.[material.resource]?.color, periodLabel: period.label,
    }, index));
   }
   details.append(charts);
  }
  grid.append(details);
 }

 function createView(prefix,consumption){
 let state={region:'',system:'',planet:'',source:'',chart:'pie',period:'30'},lastIdentity='';
 let lastResult;
 const node=(tag,text)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;return e;};
 function render(result){
  if(!result.geography)return;
  lastResult = result;
  if(consumption&&!result.geography.regions.some(r=>r.id==='__unattributed__')){
   const unknown='__unattributed__';
   const entries=result.entries.map(e=>result.geography.planets.some(p=>p.id===e.planet&&p.system===e.system)?e:{...e,planet:unknown,system:unknown});
   result={...result,entries,geography:{...result.geography,regions:[...result.geography.regions,{id:unknown,label:'Unattributed'}],systems:[...result.geography.systems,{id:unknown,region:unknown,label:'Unattributed'}],planets:[...result.geography.planets,{id:unknown,system:unknown,label:'Unattributed'}]}};
  }
  const miningGeo = root.C4MiningCharts.activeGeography(result.entries,result.geography);
  const extraction = result.stakeExtraction;
  const measured = consumption ? [] : extraction?.rows ?? [];
  const stakeByKey = new Map((result.claimStakes?.stakes ?? []).map(stake => [
   stake.key, { ...stake, systemId: stake.systemId ?? '__unknown_claim_stake_system__' },
  ]));
  const planetNames = new Map((extraction?.geography?.planets ?? []).map(({ id, label }) => [id, label]));
  for (const row of measured) {
   if (!stakeByKey.has(row.stake)) stakeByKey.set(row.stake, {
    key: row.stake, name: 'Claim Stake', planetId: row.planet, planet: planetNames.get(row.planet), systemId: row.system,
   });
  }
  const stakes = [...stakeByKey.values()];
  const geo = extractionGeography(miningGeo, stakes, extraction?.geography);
  if(lastIdentity!==(result.identity||JSON.stringify(geo.regions))){state={...state,region:'',system:'',planet:'',source:''};lastIdentity=result.identity||JSON.stringify(geo.regions);}
  const old=document.getElementById(prefix+'-starbase-filter').closest('.activity-filter-row')||document.getElementById(prefix+'-starbase-filter').parentElement.parentElement;old.style.display='none';
  let filters=document.getElementById('c4-'+prefix+'-filters');if(!filters){filters=node('div');filters.id='c4-'+prefix+'-filters';filters.style.cssText='display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin:12px 0';old.after(filters);}filters.replaceChildren();
  const systems=geo.systems.filter(s=>!state.region||s.region===state.region);
  if(state.system&&!systems.some(s=>s.id===state.system))state.system='';
  const planets=geo.planets.filter(p=>systems.some(s=>s.id===p.system)&&(!state.system||p.system===state.system));
  if(state.planet&&!planets.some(p=>p.id===state.planet))state.planet='';
  const locationRows=result.entries.filter(e=>(!state.system||e.system===state.system)&&(!state.planet||e.planet===state.planet)&&systems.some(s=>s.id===e.system));
  const period = root.C4MiningCharts.miningPeriod(result.checkedAt, state.period);
  const inPeriod = entry => {
   const time = Date.parse(entry.time);
   return time >= period.start && time <= period.end;
  };
  const entries = result.entries.filter(inPeriod);
  const rows = locationRows.filter(inPeriod);
  for(const [key,label,items] of [['region','regions',geo.regions],['system','systems',systems],['planet','planets',planets]]){
   const select=node('select');select.style.cssText='width:auto;min-width:130px;max-width:210px;flex:0 1 170px';select.id='c4-'+prefix+'-'+key;select.setAttribute('aria-label',key);select.append(new Option('All '+label,''));for(const item of items)select.append(new Option(item.label,item.id));select.value=state[key];
   select.onchange=()=>{state[key]=select.value;if(key==='region'){state.system='';state.planet='';}if(key==='system')state.planet='';render(result);};filters.append(select);
  }
  const visibleStakes = stakes.filter(stake => systems.some(system => system.id === stake.systemId)
   && (!state.system || stake.systemId === state.system) && (!state.planet || stake.planetId === state.planet));
  // The filter groups fleet lifetimes by name. Transfer evidence keeps each lifetime's slot.
  const fleetNames = [...new Set(locationRows.map(entry => entry.fleetName))]
   .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const source = node('select');
  source.id = 'c4-' + prefix + '-fleet';
  source.className = 'mining-source-filter';
  source.setAttribute('aria-label', 'Fleets and Claim Stakes');
  source.append(new Option('All fleets & claim stakes', ''));
  if (fleetNames.length) {
   const group = node('optgroup');
   group.label = 'Fleets';
   group.append(new Option('All fleets', 'fleets'));
   for (const name of fleetNames) group.append(new Option(name, 'fleet:' + name));
   source.append(group);
  }
  if (visibleStakes.length) {
   const group = node('optgroup');
   group.label = 'Claim Stakes';
   group.append(new Option('All claim stakes', 'stakes'));
   for (const [key, label] of C4ClaimStakeNames.optionLabels(visibleStakes)) {
    group.append(new Option(label, 'stake:' + key));
   }
   source.append(group);
  }
  source.value = state.source;
  if (source.selectedIndex < 0) source.value = state.source = '';
  source.onchange = () => { state.source = source.value; render(result); };
  filters.append(source);
  const onlyStakes = state.source === 'stakes' || state.source.startsWith('stake:');
  const onlyFleets = state.source === 'fleets' || state.source.startsWith('fleet:');
  const fleet = state.source.startsWith('fleet:') ? state.source.slice(6) : '';
  const filter = { ...state, fleet };
  const periodSelect = node('select');
  periodSelect.className = 'mining-source-filter';
  periodSelect.id = 'c4-' + prefix + '-period';
  periodSelect.setAttribute('aria-label', 'History period');
  for (const [value, label] of root.C4MiningCharts.periods) periodSelect.append(new Option(label, value));
  periodSelect.value = state.period;
  periodSelect.disabled = onlyStakes && consumption;
  periodSelect.title = periodSelect.disabled ? 'Claim Stake rates show the current snapshot.' : 'History period (UTC)';
  periodSelect.onchange = () => { state.period = periodSelect.value; render(result); };
  filters.append(periodSelect);
  const toggle = node('div');
  toggle.id = 'c4-' + prefix + '-chart';
  toggle.className = 'earnings-chart-mode-switch';
  toggle.style.marginLeft = 'auto';
  toggle.setAttribute('role', 'group');
  toggle.setAttribute('aria-label', 'Chart type');
  for (const mode of ['pie', 'bar']) {
   const button = node('button', mode === 'pie' ? 'Pie' : 'Bar');
   button.type = 'button';
   button.className = 'earnings-chart-mode-btn';
   button.classList.toggle('active', state.chart === mode);
   button.setAttribute('aria-pressed', String(state.chart === mode));
   button.setAttribute('data-c4-' + prefix + '-chart', mode);
   button.onclick = () => { state.chart = mode; render(result); };
   toggle.append(button);
  }
  filters.append(toggle);
  const grid = document.getElementById(prefix + '-chart-grid');
  grid.replaceChildren();
  grid.classList.toggle('crafting-chart-grid-detail', !onlyStakes && state.chart === 'bar');
  const metrics = document.getElementById(prefix + '-total-value').closest('.dashboard-grid');
  metrics.classList.toggle('mining-fleet-metrics-hidden', onlyStakes);
  if (!onlyFleets) {
   const stake = visibleStakes.find(stake => 'stake:' + stake.key === state.source);
   if (!consumption) {
    const addresses = new Set((stake ? [stake] : visibleStakes).map(item => item.key));
    const entries = measured.filter(row => addresses.has(row.stake) && inPeriod(row)
     && systems.some(system => system.id === row.system)
     && (!state.system || row.system === state.system) && (!state.planet || row.planet === state.planet))
     .map(row => ({ ...row, resource: row.cargoId, resourceName: extraction.resources?.[row.cargoId] ?? `Cargo #${row.cargoId}` }));
    appendMeasuredExtraction(grid, extraction, entries, geo, period, onlyStakes, stake, state.chart);
   } else {
    appendConsumptionRates(grid, result.claimStakes, stake ? [stake] : visibleStakes, onlyStakes, stake, state.chart);
   }
  }
  if (onlyStakes) return;
  const issues = result.issues.filter(inPeriod);
  const note=node('p',result.warning+' Daily averages use each resource’s recorded activity days (UTC) in the selected period.'+(issues.length?' '+issues.length+' unresolved cargo attribution(s).':''));note.style.gridColumn='1 / -1';grid.append(note);
  const cards=root.C4MiningCharts.groupMining(entries,miningGeo,filter);
  const format=value=>new Intl.NumberFormat(undefined,{maximumFractionDigits:0}).format(value);
  const colorFor=(segment,index)=>{
   const base=root.C4ResourceColors?.[segment.resourceName]?.color||root.getAssetChartColor(segment.resourceName,index);
   if(!state.planet)return base;
   // Fleet contributions retain the resource hue, with stable lightness variations.
   const n=[...segment.id].reduce((n,c)=>n+c.charCodeAt(0),0)%5;
   return '#'+[1,3,5].map(i=>Math.round(parseInt(base.slice(i,i+2),16)*(0.65+n*0.12)).toString(16).padStart(2,'0')).join('');
  };
  if(!cards.length)grid.append(node('p','No recorded mining activity for this selection.'));
  if(state.chart==='pie')for(const card of cards){
   const positive=card.segments.filter(s=>s.dailyAverage>0);
   const pie={starbase:card.label,total:positive.reduce((n,s)=>n+s.dailyAverage,0),dailyAverage:card.dailyAverage,slices:positive.map((s,i)=>({...s,total:s.dailyAverage,color:colorFor(s,i)}))};
   const element=positive.length?root.createCraftingPieCard(pie):node('section');
   if(!positive.length){element.className='resource-card';element.append(node('h3',card.label),node('strong',format(card.dailyAverage)));}
   for(const s of card.segments.filter(s=>s.dailyAverage<=0))element.append(node('p',s.label+': '+format(s.dailyAverage)+' daily net (not a positive pie slice)'));
   if(consumption&&card.segments.some(s=>s.dailyAverage<0))element.append(node('p','Percentages describe positive net resources only; returns remain in the aggregate.'));
   element.classList.add('c4-'+prefix+'-card');element.querySelector('svg')?.setAttribute('aria-label',card.label+' daily-average shares');
   element.title=`Average per resource-active UTC day · ${period.label}`;
   grid.append(element);
  }
  if (state.chart === 'bar') appendDailyBars(grid, entries, miningGeo, filter, period, prefix, consumption);
  const scoped = rows.filter(entry => !fleet || entry.fleetName === fleet);
  const totals=new Map();for(const e of scoped){const r=totals.get(e.resource)||{name:e.resourceName,n:0n,days:new Set()};r.n+=BigInt(e.quantity);r.days.add(new Date(e.time).toISOString().slice(0,10));totals.set(e.resource,r);}
  const stats=[...totals.values()].map(r=>({...r,average:Number(r.n)/r.days.size}));
  const average=stats.reduce((n,r)=>n+r.average,0),total=stats.reduce((n,r)=>n+r.n,0n);
  document.getElementById(prefix+'-avg-value').textContent=stats.length?format(average):'—';
  document.getElementById(prefix+'-avg-note').textContent='Sum of per-resource active-day averages (UTC)';
  document.getElementById(prefix+'-total-value').textContent=stats.length?format(total):'—';
  document.getElementById(prefix+'-total-note').textContent=period.label+' · '+result.basis;
  const top=stats.sort((a,b)=>b.average-a.average)[0];
  document.getElementById(prefix+'-top-value').textContent=top?.name||'—';
  document.getElementById(prefix+'-top-note').textContent='Largest daily-average resource';
  const countMetric=prefix+(consumption?'-asset-count':'-material-count');
  document.getElementById(countMetric+'-value').textContent=String(totals.size);
  document.getElementById(countMetric+'-note').textContent='Recorded resources';
  if(scoped.length)root.C4MiningAccountingUI.appendEvidence(grid,scoped);
 }
 return {render, refreshStakeNames() { if (lastResult) render(lastResult); }};
 }
 const mining=createView('mining',false),consumption=createView('consumption-mining',true);
 root.C4MiningGeographyUI={
  render:result=>(result.kind==='consumption'?consumption:mining).render(result),
  refreshStakeNames() { mining.refreshStakeNames(); consumption.refreshStakeNames(); },
 };
})(globalThis);
