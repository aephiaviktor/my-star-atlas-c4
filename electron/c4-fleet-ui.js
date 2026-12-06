// C4-only navigation placement and persistent My Fleets column controls.
const c4FleetColumns = [['fleet','Fleet'],['ownership','Ownership'],['ships','Ships'],['requiredCrew','Required Crew'],['role','Role'],['state','State'],['account','Account'],['updated','Updated']];
let c4FleetVisible;
const c4FleetColumnKey = 'c4-fleet-columns-v4';
try {
 const current = localStorage.getItem(c4FleetColumnKey);
 const previous = localStorage.getItem('c4-fleet-columns-v3');
 const older = localStorage.getItem('c4-fleet-columns-v2') || localStorage.getItem('c4-fleet-columns');
 const saved = JSON.parse(current ?? previous ?? older);
 c4FleetVisible = new Set(Array.isArray(saved) ? saved : c4FleetColumns.map(column => column[0]));
 if (!current) c4FleetVisible.add('role');
 if (!current && !previous) c4FleetVisible.add('updated');
} catch { c4FleetVisible = new Set(c4FleetColumns.map(column => column[0])); }
function createC4AccountCell(address, label) {
 const cell = createAccountCell(address);
 const copy = document.createElement('button');
 copy.type = 'button';
 copy.className = 'c4-copy-address';
 copy.textContent = 'Copy';
 copy.setAttribute('aria-label', `Copy ${label} address ${address}`);
 copy.onclick = async event => {
  event.stopPropagation();
  try {
   await navigator.clipboard.writeText(address);
   copy.textContent = 'Copied';
  } catch {
   copy.textContent = 'Copy failed';
  }
  setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
 };
 cell.append(copy);
 return cell;
}

function renderC4FleetRows(fleets, emptyMessage) {
 const shown=c4FleetColumns.filter(([key])=>c4FleetVisible.has(key));
 const table=fleetTableBody.closest('table'), head=document.createElement('tr');
 for(const [,label] of shown){const th=document.createElement('th');th.textContent=label;head.append(th);}table.querySelector('thead').replaceChildren(head);
 fleetTableBody.replaceChildren();
 for(const fleet of fleets){const row=document.createElement('tr');for(const [key] of shown){let cell;
  if(key==='fleet')cell=createFleetCell(fleet);
  else if(key==='ownership'){cell=document.createElement('td');const pill=document.createElement('span');pill.className='state-pill '+(fleet.ownership==='Owned'?'ready':'warning');pill.textContent=fleet.ownership||'Unverified';cell.append(pill);}
  else if(key==='account')cell=createC4AccountCell(fleet.key, 'fleet');
  else if(key==='updated')cell=createTextCell(fleet.updatedAt?new Date(fleet.updatedAt).toLocaleString():'Update failed');
  else if(key==='requiredCrew')cell=createTextCell(fleet.requiredCrew==null?'Required crew unavailable':BigInt(fleet.requiredCrew).toLocaleString());
  else if (key === 'role') {
   cell = createTextCell(fleet.role ?? 'Unclassified');
   const evidence = fleet.roleEvidence;
   if (evidence?.source === 'fleet-state') {
    cell.title = `Finalized fleet state: ${evidence.action}` + (evidence.slot == null ? '' : ` · slot ${evidence.slot}`);
   } else if (evidence) {
    cell.title = `${evidence.action} · slot ${evidence.slot} · ${evidence.signature}`;
   } else {
    cell.title = 'No confirmed role in the imported history or active fleet state';
   }
  }
  else if(key==='ships'){
   if(fleet.shipsError)cell=createTextCell(fleet.shipsError);
   else if(!fleet.ships?.length)cell=createTextCell('No ships');
   else {cell=document.createElement('td');cell.className='ships-summary-cell';const ships=new Map();for(const s of fleet.ships)ships.set(s.name,(ships.get(s.name)||0n)+BigInt(s.amount));const entries=[...ships].map(([name,n])=>`${n.toLocaleString()}x ${name}`);const span=document.createElement('span');span.className='ships-summary';span.textContent=entries.slice(0,2).join(', ')+(entries.length>2?` +${entries.length-2}`:'');const move=event=>{const tip=ensureShipsHoverTooltip();tip.textContent=entries.join('\n');tip.style.display='block';tip.style.left=`${Math.min(event.clientX+14,innerWidth-340)}px`;tip.style.top=`${event.clientY+16}px`;};span.onmouseenter=move;span.onmousemove=move;span.onmouseleave=()=>{ensureShipsHoverTooltip().style.display='none';};cell.append(span);}
  } else if(key==='state'){let state=fleet.activity;if(state==='mining'&&fleet.targetStop){const date=new Date(Number(BigInt(fleet.targetStop)*1000n));state=`Mining ${String(date.getHours()).padStart(2,'0')}:${String(date.getMinutes()).padStart(2,'0')}`;}cell=createTextCell(state+(fleet.stateWarning?' ⚠':''));cell.title=fleet.stateWarning||fleet.stateUpdatedAt||'';}
  row.append(cell);
 }fleetTableBody.append(row);}
 if(!fleets.length||!shown.length){const row=document.createElement('tr'),cell=createTextCell(!shown.length?'Select columns in the sidebar':emptyMessage);cell.colSpan=Math.max(1,shown.length);row.className='empty-row';row.append(cell);fleetTableBody.append(row);}
}
function addC4ColumnControls(section, columns, visible, storageKey, render) {
 const controls = document.createElement('div');
 controls.id = `c4-${section}-columns`;
 controls.className = 'nav-subsection c4-columns-closed';
 controls.hidden = true;
 const title = document.createElement('span');
 title.className = 'nav-subsection-title';
 title.textContent = 'Columns';
 controls.append(title);
 for (const [key, label] of columns) {
  const field = document.createElement('label');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = visible.has(key);
  input.onchange = () => {
   if (input.checked) visible.add(key);
   else visible.delete(key);
   localStorage.setItem(storageKey, JSON.stringify([...visible]));
   render();
  };
  field.append(input, document.createTextNode(label));
  controls.append(field);
 }
 document.querySelector(`[data-section="${section}"]`).after(controls);
}

addC4ColumnControls('fleet', c4FleetColumns, c4FleetVisible, c4FleetColumnKey, renderFleetSearch);
for(const [section,id] of [['earnings','earnings-column-controls'],['optimization','optimization-column-controls']])document.querySelector(`[data-section="${section}"]`).after(document.getElementById(id));
// First click changes the view; subsequent clicks toggle only its controls.
let c4ColumnsOpen = false;
function applyC4ColumnVisibility() {
 for (const [section,id] of [['fleet','c4-fleet-columns'],['claim-stakes','c4-claim-stakes-columns'],['earnings','earnings-column-controls'],['optimization','optimization-column-controls']]) {
  const controls=document.getElementById(id);
  if (!controls) continue;
  controls.classList.toggle('c4-columns-closed', !c4ColumnsOpen || currentSection!==section);
  if (section === 'fleet' || section === 'claim-stakes') controls.hidden = currentSection !== section;
 }
}
window.addEventListener('c4-section',()=>{c4ColumnsOpen=false;applyC4ColumnVisibility();});
document.querySelector('.primary-tabs').addEventListener('click',event=>{
 const button=event.target.closest('[data-section]');if(!button)return;
 if (button.dataset.section === currentSection) {
  event.stopImmediatePropagation();
  event.preventDefault();
  c4ColumnsOpen = event.detail === 2 || !c4ColumnsOpen;
  applyC4ColumnVisibility();
 }
},true);
applyC4ColumnVisibility();
