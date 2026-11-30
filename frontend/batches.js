// Batch creation: pick pending embryos and make a WGA batch or a sequencing run of them. A batch is saved on the
// server, written to the edits sheet (WGA Batches / Sequencing Batches tab) and downloaded as an .xlsx laid out like
// the live batch record sheets, which the lab pastes in itself. The same embryo can go into a WGA batch and then a
// sequencing run - they are the two steps of PGT-A.
// Entry point: window.renderBatchCreationView(container). Uses app.js globals (allEmbryos, embryoRowsOf, field, …).
(function(){
'use strict';
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const KIND={wga:{label:'WGA batch',noun:'WGA batch',plural:'WGA batches',noLabel:'WGA batch no',dateLabel:'Processing date',instLabel:'Instrument name',instDefault:'EFFENDORF'},
 seq:{label:'Sequencing batch',noun:'Sequencing run',plural:'Sequencing runs',noLabel:'Run ID',dateLabel:'Run date',instLabel:'Seq platform',instDefault:'GENOLAB M'}};
const SKIP_PATIENT=/^(buffer|ntc|nc|blank|control|neg|pos)\b/i;
const key=(patient,tag)=>`${String(patient||'').toUpperCase().replace(/[^A-Z]/g,'')}|${cleanId(tag)}`;
const dmy=iso=>{const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(iso||'');return m?`${m[3]}-${m[2]}-${m[1]}`:iso||''};
const dmyKey=v=>{const m=/(\d{1,2})\D(\d{1,2})\D(\d{4})/.exec(v||'');return m?`${m[3]}${m[2].padStart(2,'0')}${m[1].padStart(2,'0')}`:'00000000'};
// Kit expiry is written dd.mm.yyyy in the batch sheet; the date picker works in yyyy-mm-dd.
const toIso=v=>{const m=/^(\d{1,2})\D(\d{1,2})\D(\d{2}|\d{4})$/.exec(String(v||'').trim());return m?`${m[3].length===2?'20'+m[3]:m[3]}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}`:''};
const dotted=iso=>{const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(iso||'');return m?`${m[3]}.${m[2]}.${m[1]}`:iso||''};
const today=()=>new Date().toLocaleDateString('en-CA');
let root=null,kind='wga',list=[],sheetWga=[],sheetSeq=[],picked=new Set,q='',fOpen=false,sortBy='newest',lastKey='',idxStart=1,seqIdxStart='',sampleType='EMBRYO BIOPSY D-5',_bxSheetUrl='',_bxSheetUrlFetching=false;
// WGA barcodes are written V001, V002…; sequencing index IDs are plain numbers (321, 322…).
const idxLabel=n=>`V${String(n).padStart(3,'0')}`,seqIdx=n=>String(n);
// Filter strip under the search bar. Received is a preset (or a custom from/to range); the rest are pick-lists
// built from the pending rows.
const flt={recv:'',from:'',to:'',test:'',client:'',embryologist:'',receivedBy:'',kit:'',wgaBy:'',platform:'',wgaState:''};
const FLT={wga:[['test','Test'],['client','Client'],['embryologist','Embryologist'],['receivedBy','Received by'],['kit','Kit']],
 seq:[['test','Test'],['client','Client'],['embryologist','Embryologist'],['kit','Kit'],['wgaBy','WGA by'],['wgaState','WGA'],['platform','Sequencer']]};
const RECV=[['','Any time'],['0','Today'],['3','Last 3 days'],['7','Last 7 days'],['30','Last 30 days'],['older7','Older than 7 days'],['custom','Custom range…']];
const isoKey=iso=>(iso||'').replace(/-/g,'');
// Whole days since the sample was received (dd-mm-yyyy), or null when the date can't be read.
const waitDays=v=>{const k=dmyKey(v);if(k==='00000000')return null;const d=new Date(+k.slice(0,4),+k.slice(4,6)-1,+k.slice(6,8)),t=new Date;t.setHours(0,0,0,0);return Math.round((t-d)/864e5)};
const waitChip=n=>n==null?'<span class="muted">—</span>':`<span class="bx-wait ${n>=7?'late':n>=4?'warn':''}">${n} day${n===1?'':'s'}</span>`;
const blankish=v=>!v||/^(not assigned|not recorded|na|n\/a|nil|—|-)$/i.test(String(v).trim())?'':String(v).trim();
// The sheet spells the same kit or sequencer several ways (SINGLE SEQ / SINGLESEQ, GENOLABM / GenoLab-M):
// group by letters and digits only and show the commonest spelling.
function unifySpellings(rows,f){const ck=v=>v.toUpperCase().replace(/[^A-Z0-9]/g,''),n={};
 rows.forEach(r=>{if(r[f])((n[ck(r[f])]=n[ck(r[f])]||{})[r[f]]=(n[ck(r[f])][r[f]]||0)+1)});
 const best={};Object.entries(n).forEach(([k,v])=>best[k]=Object.entries(v).sort((a,b)=>b[1]-a[1])[0][0]);
 rows.forEach(r=>{if(r[f])r[f]=best[ck(r[f])]})}

async function load(){
 const [mine,w,s]=await Promise.all([fetch('/api/batches').then(r=>r.ok?r.json():[]).catch(()=>[]),
  (typeof wgaCache!=='undefined'&&wgaCache?.length)?wgaCache:kvGet('embryomatrix-wga-batches'),
  (typeof seqRunsCache!=='undefined'&&seqRunsCache?.length)?seqRunsCache:kvGet('embryomatrix-sequencing-runs')]);
 list=Array.isArray(mine)?mine:[];sheetWga=w||[];sheetSeq=s||[]}

// Where each embryo already sits: {key -> label} for sheet batches and the batches made here.
// An embryo is "placed" once it's in a batch of this kind (sheet batches + batches here, incl. imported ones).
// Recompute the key the same way pending() does (via key()/cleanId) so both sides normalise tags identically -
// otherwise a batched embryo whose stored key differs (e.g. imported, or a _L1_R1 suffix) stays in the list.
function placed(k){const m=new Map,add=(arr,lab)=>arr.forEach(b=>(b.samples||[]).forEach(x=>{const kk=(x.patient||x.embryo)?key(x.patient,x.embryo):x.key;if(kk&&!m.has(kk))m.set(kk,lab(b))}));
 if(k==='wga'){add(sheetWga,b=>`WGA batch ${b.runId}`);add(list.filter(b=>b.kind==='wga'),b=>`WGA batch ${b.meta.batchNo} (here)`)}
 else{add(sheetSeq,b=>`Run ${b.runId}`);add(list.filter(b=>b.kind==='seq'),b=>`Run ${b.meta.batchNo} (here)`)}
 return m}

// One row per embryo still waiting for this step, in the same order they appear in the Google Sheet.
function pending(k){
 const done=placed(k),inWga=placed('wga'),out=[],wgaVals=new Map;
 // WGA results uploaded to a batch made here fill the concentrations the tracker doesn't have yet.
 list.filter(b=>b.kind==='wga').forEach(b=>b.samples.forEach(x=>wgaVals.set(x.key,x)));
 for(const [eIdx,e] of allEmbryos().entries()){
  if(e._stale||field(e,['ngs report'])||field(e,['seq date']))continue;
  if(k==='wga'&&field(e,['wga done on']))continue;
  const patient=e._case?.patient||field(e,['patient name']),received=field(e,['date sample received']);
  if(!patient||!received||SKIP_PATIENT.test(patient))continue;
  const sid=field(e,['sample id']);
  const units=embryoRowsOf(e),names=units.map(u=>field(u,['embryo id','sample name','embryo name','embryo'])||sid),dup=new Set(names).size<names.length;
  units.forEach((u,i)=>{const tag=dup?`${names[i]||'E'}#${i+1}`:names[i]||'',kk=key(patient,tag);if(!tag||done.has(kk))return;
   const wv=wgaVals.get(kk)||{};
   out.push({key:kk,editSid:editSampleId(e),editTag:editEmbryoTag(names[i]),patient,embryo:tag,caseRef:e._case,sampleId:field(e,['sample id']),test:canonicalTestName(field(e,['test name']))||e._case?.test||'',
    received,biopsy:field(e,['date of biopsy']),
    remarks:blankish(field(e,['remarks'])),
    dnaConc:ownDnaValue(field(e,['dna conc unpurified','wga conc unpurified','wga conc']),names[i])||wv.dnaConc||'',
    purified:String((e._embryoResults||{})[cleanId(names[i])]?.['wga conc']||'').trim()||wv.purified||'',
    wga:field(e,['wga done on'])||inWga.get(kk)||'',
    client:blankish(e._case?.client||field(e,['center name'])),embryologist:blankish(e._case?.embryologist||field(e,['embryologist name'])),
    receivedBy:blankish(field(e,['received by'])),kit:blankish(field(e,['kit detail'])),wgaBy:blankish(field(e,['wga done by'])),platform:blankish(field(e,['seq platform'])),
    _order:eIdx*100+i})})}
 ['client','embryologist','receivedBy','kit','wgaBy','platform'].forEach(f=>unifySpellings(out,f));
 return out.sort((a,b)=>a._order-b._order)}

function render(){
 const prevScroll=$('#bxTable')?.scrollTop||0;
 const all=pending(kind),needle=q.trim().toLowerCase();
 const defs=FLT[kind],val=(r,k)=>k==='wgaState'?(r.wga?'Done':'Not yet'):r[k],
  optsOf=k=>k==='wgaState'?['Done','Not yet']:[...new Set(all.map(r=>r[k]).filter(Boolean))].sort((a,b)=>a.localeCompare(b));
 defs.forEach(([k])=>{if(flt[k]&&!optsOf(k).includes(flt[k]))flt[k]=''});
 const custom=flt.recv==='custom',fromK=custom?isoKey(flt.from):'',toK=custom?isoKey(flt.to):'',nFlt=defs.filter(([k])=>flt[k]).length+(flt.recv?1:0);
 const recvOk=r=>{if(!flt.recv)return true;if(custom)return(!fromK||dmyKey(r.received)>=fromK)&&(!toK||dmyKey(r.received)<=toK);const w=waitDays(r.received);return w!=null&&(flt.recv==='older7'?w>7:w<=+flt.recv)};
 const rows=all.filter(r=>recvOk(r)&&defs.every(([k])=>!flt[k]||val(r,k)===flt[k])&&(!needle||[r.patient,r.embryo,r.sampleId,r.test].join(' ').toLowerCase().includes(needle)));
 rows.sort((a,b)=>{const ka=dmyKey(a.received),kb=dmyKey(b.received);return sortBy==='newest'?(kb.localeCompare(ka)||a._order-b._order):(ka.localeCompare(kb)||a._order-b._order)});
 const keys=new Set(all.map(r=>r.key));picked.forEach(k=>{if(!keys.has(k))picked.delete(k)});
 const sel=all.filter(r=>picked.has(r.key)),selPatients=new Set(sel.map(r=>r.patient)).size,noWga=kind==='seq'?sel.filter(r=>!r.wga).length:0,
  selTests=Object.entries(sel.reduce((m,r)=>(m[r.test||'No test']=(m[r.test||'No test']||0)+1,m),{})).map(([t,n])=>`${t}: ${n}`).join(' · '),
  made=list.filter(b=>b.kind===kind).length,
  // IT's total batch count (sheetWga/sheetSeq come from IT when SHEET_ENABLED=false)
  itTotal=(kind==='wga'?sheetWga:sheetSeq).length,
  // only count "already batched" when there are pending embryos to compare against
  inBatch=all.length?placed(kind).size:0;
 // Columns: the WGA tab follows the WGA batch sheet's Sample Details (the barcode fills in for the embryos picked,
 // in the order they'll be written; S. No. is only in the sheet), then a few columns that help choose.
 const selNo=new Map(sel.map((r,i)=>[r.key,i])),dash='<span class="muted">—</span>',td=(v,cls='')=>`<td class="${cls}">${v?esc(v):dash}</td>`;
 const C={biopsy:['Biopsy Date',r=>td(r.biopsy,'muted')],received:['Received Date',r=>td(r.received,'muted')],
  type:['Sample Type',r=>`<td class="bx-type">${esc(sampleType)}</td>`],patient:['Patient Name','patient'],embryo:['Embryo Tag',r=>td(r.embryo,'mono')],
  index:['Barcode / Index',r=>`<td class="mono">${selNo.has(r.key)?esc(idxLabel(idxStart+selNo.get(r.key))):dash}</td>`],
  seqIndex:['INDEX ID',r=>`<td class="mono">${selNo.has(r.key)&&seqIdxStart!==''?esc(seqIdx(+seqIdxStart+selNo.get(r.key))):dash}</td>`],
  dna:['DNA Conc. (ng/µL)',r=>td(r.dnaConc,'mono')],pur:['Purified WGA Conc. (ng/µL)',r=>td(r.purified,'mono')],
  sid:['Sample ID',r=>td(r.sampleId,'mono')],test:['Test',r=>td(r.test)],client:['Client',r=>`<td class="bx-client" title="${esc(r.client)}">${r.client?esc(r.client):dash}</td>`],
  wait:['Waiting',r=>`<td>${waitChip(waitDays(r.received))}</td>`],
  wga:['WGA',r=>`<td>${r.wga?`<span class="bx-wga ok">${esc(r.wga)}</span>`:'<span class="bx-wga">Not yet</span>'}</td>`],
  remarks:['Remarks',r=>r.remarks?`<td class="bx-remarks" title="${esc(r.remarks)}">${esc(r.remarks)}</td>`:`<td>${dash}</td>`]};
 const cols=(kind==='wga'?['biopsy','received','type','patient','embryo','index','dna','pur','sid','test','client','wait','remarks']
  :['received','patient','embryo','dna','seqIndex','sid','test','client','wait','wga','remarks']).map(k=>C[k]);
 const groups=[];rows.forEach(r=>{const g=groups[groups.length-1];if(g&&g.patient===r.patient)g.rows.push(r);else groups.push({patient:r.patient,rows:[r]})});
 root.innerHTML=`<div class="bx">
  <div class="bx-top"><div class="prep-segments bx-kind" role="tablist">${Object.entries(KIND).map(([k,v])=>`<button type="button" class="prep-seg${k===kind?' active':''}" data-kind="${k}" role="tab" aria-selected="${k===kind}">${v.label}</button>`).join('')}</div>
   <div class="search-wrap bx-search"><span>⌕</span><input id="bxSearch" placeholder="Search patient, embryo or sample ID…" value="${esc(q)}"></div>
   <button type="button" class="secondary compact${fOpen?' active':''}" id="bxFltToggle" aria-expanded="${fOpen}"><span class="btn-ico"><img class="ico" src="/static/assets/icons/navigation__filter.svg" alt=""></span> Filters <b class="filters-badge${nFlt?' has-active':''}">${nFlt}</b></button>
   <button type="button" class="secondary compact" id="bxSortToggle" title="Toggle sort order">${sortBy==='newest'?'↓ Newest first':'↑ Oldest first'}</button>
   <a class="text-button bx-sheet-link" id="bxSheetLink" href="#" target="_blank" rel="noopener" title="Open the Edited samples Google Sheet">↗ Edits sheet</a></div>
  <div class="bx-filters${fOpen?'':' hidden'}">
   <select class="bx-pill${flt.recv?' on':''}" data-flt="recv" aria-label="Received">${RECV.map(([v,l])=>`<option value="${v}"${flt.recv===v?' selected':''}>Received: ${l}</option>`).join('')}</select>
   ${custom?`<span class="bx-range"><input type="date" data-flt="from" value="${esc(flt.from)}" aria-label="Received from"${flt.to?` max="${esc(flt.to)}"`:''}><span>to</span><input type="date" data-flt="to" value="${esc(flt.to)}" aria-label="Received to"${flt.from?` min="${esc(flt.from)}"`:''}></span>`:''}
   ${defs.map(([k,l])=>{const o=optsOf(k);return `<select class="bx-pill${flt[k]?' on':''}" data-flt="${k}" aria-label="${l}"${o.length?'':' disabled title="Not filled in the sheet for these embryos yet"'}><option value="">${l}: ${o.length?'All':'No data'}</option>${o.map(v=>`<option value="${esc(v)}"${flt[k]===v?' selected':''}>${flt[k]===v?`${esc(l)}: `:''}${esc(v)}</option>`).join('')}</select>`}).join('')}
   ${nFlt?'<button type="button" class="text-button bx-fclear" id="bxFltClear">Clear all</button>':''}</div>
  <div class="bx-bar"><div><strong>${all.length}</strong> embryos waiting for ${kind==='wga'?'WGA':'sequencing'}${rows.length!==all.length?` · ${rows.length} shown`:''}${inBatch?` <span class="muted bx-in-batch" title="${inBatch} embryo${inBatch===1?'':'s'} already in ${kind==='wga'?'WGA batches':'sequencing runs'}">· ${inBatch} already batched</span>`:''}<button type="button" class="text-button bx-made-btn" id="bxMade">${KIND[kind].plural} (${itTotal>made?`${itTotal} in DB`:made})</button></div>
   <div class="bx-bar-act"><span class="bx-count" title="${esc(selTests)}">${picked.size} selected${picked.size?` <small>· ${selPatients} patient${selPatients>1?'s':''}</small>`:''}</span>${noWga?`<span class="bx-warn" title="These embryos have no WGA date yet">${noWga} without WGA</span>`:''}<button type="button" class="secondary compact bx-up" id="bxUpload" title="Upload a batch file you downloaded here, after filling in the results at the bench">⇪ Upload results</button><input type="file" id="bxUploadFile" accept=".xlsx" hidden><button type="button" class="secondary compact" id="bxClear"${picked.size?'':' disabled'}>Clear</button><button type="button" class="primary" id="bxMake"${picked.size?'':' disabled'}>Create ${kind==='wga'?'WGA batch':'sequencing run'}</button></div></div>
  <div class="bx-table-wrap" id="bxTable">${groups.length?`<table class="prep-table bx-table bx-t-${kind}"><thead><tr><th class="bx-ck"><input type="checkbox" id="bxAll" aria-label="Select all shown"${rows.length&&rows.every(r=>picked.has(r.key))?' checked':''}></th>${cols.map(c=>`<th>${c[0]}</th>`).join('')}</tr></thead><tbody>${groups.map(g=>{const on=g.rows.every(r=>picked.has(r.key));return g.rows.map((r,i)=>`<tr class="${picked.has(r.key)?'on':''}${i===0?' bx-first':''}" data-key="${esc(r.key)}"><td class="bx-ck"><input type="checkbox"${picked.has(r.key)?' checked':''} aria-label="Select ${esc(r.patient)} ${esc(r.embryo)}"></td>${cols.map(c=>c[1]!=='patient'?c[1](r):i===0?`<td class="strong bx-pat" rowspan="${g.rows.length}"><div class="bx-pat-in"><label><input type="checkbox" class="bx-pck" data-patient="${esc(g.patient)}"${on?' checked':''}> ${esc(g.patient)}</label><small>${g.rows.length} embryo${g.rows.length>1?'s':''}</small></div></td>`:'').join('')}</tr>`).join('')}).join('')}</tbody></table>`:`<div class="chart-empty">No embryos waiting for ${kind==='wga'?'WGA':'sequencing'}${needle||nFlt?' match these filters':''}.</div>`}</div>
 </div>`;
 root._rows=rows;
 const tw=$('#bxTable');fitTableHeight(tw);if(tw)tw.scrollTop=prevScroll;
 // Populate edits-sheet link from API (cached after first call)
 const bxLink=$('#bxSheetLink');
 if(bxLink){if(_bxSheetUrl){bxLink.href=_bxSheetUrl;bxLink.style.display=''}else{bxLink.style.display='none';
  if(!_bxSheetUrlFetching){_bxSheetUrlFetching=true;fetch('/api/edits-sheet').then(r=>r.ok?r.json():{}).then(d=>{if(d.url){_bxSheetUrl=d.url;const l=$('#bxSheetLink');if(l){l.href=d.url;l.style.display=''}}}).catch(()=>{})}}}}

function nextNo(k){const nums=[...(k==='wga'?sheetWga:sheetSeq).map(b=>b.runId),...list.filter(b=>b.kind===k).map(b=>b.meta.batchNo)].map(v=>/^\d+$/.test(String(v||'').trim())?+v:0);return String(Math.max(0,...nums)+1)}
// The kit, instrument and the people preparing/checking barely change from one batch to the next,
// so a new batch opens on whatever was entered last time instead of an empty form. Kept per kind,
// because a WGA batch and a sequencing run use different kits and instruments.
const BX_LAST='em-batch-last';
function lastEntry(k){try{return (JSON.parse(localStorage.getItem(BX_LAST)||'{}')||{})[k]||{}}catch{return{}}}
function rememberEntry(k,vals){try{const all=JSON.parse(localStorage.getItem(BX_LAST)||'{}')||{};all[k]={...all[k],...vals};localStorage.setItem(BX_LAST,JSON.stringify(all))}catch{}}
function lastKit(k){const mine=list.filter(b=>b.kind===k&&b.kit?.name).pop();if(mine)return mine.kit;const s=[...(k==='wga'?sheetWga:sheetSeq)].reverse().find(b=>b.kit?.name);return s?.kit||{}}
// Every distinct kit used before for this batch kind, with its most recently seen manufacturer/lot/expiry -
// backs the Kit field's dropdown and the manufacturer/lot auto-fill when a kit is picked from it.
function kitCatalog(k){const by=new Map,add=kit=>{const name=kit?.name?.trim();if(!name)return;const row=by.get(name.toUpperCase())||{name,manufacturer:'',lot:'',expiry:'',count:0};
  row.count++;row.name=name;row.manufacturer=kit.manufacturer||row.manufacturer;row.lot=kit.lot||row.lot;row.expiry=kit.expiry||row.expiry;by.set(name.toUpperCase(),row)};
 (k==='wga'?sheetWga:sheetSeq).forEach(b=>add(b.kit));list.filter(b=>b.kind===k).forEach(b=>add(b.kit));
 return [...by.values()].sort((a,b)=>b.count-a.count||a.name.localeCompare(b.name))}

// All batches of this kind: local ones (made here, with full actions) + IT's DB batches (read-only).
function openMade(){
 const K=KIND[kind],d=document.createElement('dialog');d.className='vu-dialog fu-dialog bx-dlg';document.body.append(d);d.addEventListener('close',()=>d.remove());
 const itBatches=kind==='wga'?sheetWga:sheetSeq; // from IT's DB via the store
 const draw=()=>{
  const mine=list.filter(b=>b.kind===kind).slice().reverse();
  const localIds=new Set(mine.map(b=>String(b.meta?.batchNo||b.id)));
  // IT batches not already represented as local ones
  const itOnly=itBatches.filter(b=>!localIds.has(String(b.runId)));
  const localHtml=mine.length?mine.map(b=>`<div class="bx-card"><div><strong>${esc(K.noun)} ${esc(b.meta.batchNo)}</strong><small>${esc(b.meta.date||'')} · ${b.samples.length} sample${b.samples.length>1?'s':''} · ${esc(b.createdBy)} · ${esc(b.createdAt)}${b.samplesEditedAt?` · edited ${esc(b.samplesEditedAt)}`:''}</small></div>${b.resultsAt?`<span class="bx-res">Results in · ${esc(b.resultsAt)} · ${esc(b.resultsBy||'')}</span>`:''}<span class="bx-sent ${b.imported||(b.sent&&b.layout==='block')?'ok':''}" title="${esc(b.imported?'Historical batch imported from the WGA record sheet - kept here only':b.error||'')}">${b.imported?'Imported':b.sent&&b.layout==='block'?'In edits sheet':b.error?'Not in edits sheet yet':'Sending to edits sheet…'}</span><button type="button" class="text-button bx-view" data-id="${esc(b.id)}" title="See the samples in this batch">View</button><button type="button" class="text-button bx-add" data-id="${esc(b.id)}" title="Add a sample that was missed">＋ Add sample</button><a class="secondary compact" href="/api/batches/${encodeURIComponent(b.id)}/xlsx" download>Download</a><button type="button" class="text-button bx-del" data-id="${esc(b.id)}">Delete</button></div>`).join(''):'';
  const itHtml=itOnly.map(b=>`<div class="bx-card bx-card-it"><div><strong>${esc(K.noun)} ${esc(b.runId)}</strong><small>${b.samples.length} sample${b.samples.length>1?'s':''}</small></div><span class="bx-sent ok">In IT's database</span><button type="button" class="text-button bx-view-it" data-rid="${esc(b.runId)}" title="See the samples in this batch">View</button></div>`).join('');
  const empty=!mine.length&&!itOnly.length;
  d.innerHTML=`<div class="vu-dhead"><h3>${K.plural} <span class="bx-dlg-counts">${mine.length} local · ${itBatches.length} in DB</span></h3><button type="button" class="secondary compact" data-close>Close</button></div><div class="vu-dbody"><div class="bx-made">${empty?`<p class="muted">None yet.</p>`:localHtml+itHtml}</div></div>`};
 draw();
 d.addEventListener('click',e=>{if(e.target===d||e.target.closest('[data-close]')){d.close();return}
  const view=e.target.closest('.bx-view');if(view){const b=list.find(x=>x.id===view.dataset.id);if(b)openViewBatch(b);return}
  const viewIt=e.target.closest('.bx-view-it');if(viewIt){const b=itBatches.find(x=>String(x.runId)===viewIt.dataset.rid);if(b)openViewBatch({kind,meta:{batchNo:b.runId},kit:b.kit||{},samples:b.samples||[]});return}
  const add=e.target.closest('.bx-add');if(add){const b=list.find(x=>x.id===add.dataset.id);if(b)openAddSample(b,draw);return}
  const del=e.target.closest('.bx-del');if(!del)return;const b=list.find(x=>x.id===del.dataset.id);
  const msg=b&&b.imported?`Remove imported ${KIND[b.kind].noun} ${b.meta.batchNo} from this list? It stays in the WGA record sheet and can be re-imported anytime.`:`Delete ${KIND[b.kind].noun} ${b?b.meta.batchNo:''}? Its embryos go back to the pending list and its rows leave the edits sheet. The live batch sheet is not touched.`;
  if(b&&confirm(msg))
   fetch(`/api/batches/${encodeURIComponent(b.id)}`,{method:'DELETE'}).then(r=>{if(!r.ok)throw 0;toast('Batch deleted');return load()}).then(()=>{draw();render()}).catch(()=>toast('Could not delete'))});
 d.showModal()}

// Read-only view of a batch laid out exactly like the downloaded batch sheet:
// Batch identification → Kit/reagent → Sample details (columns match the xlsx).
function openViewBatch(b){
 const K=KIND[b.kind],d=document.createElement('dialog');d.className='vu-dialog fu-dialog bx-dlg bx-sheet-dlg';document.body.append(d);d.addEventListener('close',()=>d.remove());
 const n=(b.samples||[]).length,m=b.meta||{},k=b.kit||{};
 // Batch identification rows (per kind, same order as META in batches.py)
 const metaRows=b.kind==='wga'
  ?[['WGA Batch No',m.batchNo],['Processing Date',m.date],['Instrument Name',m.instrument],['Instrument ID',m.instrumentId]]
  :[['Run ID',m.batchNo],['Run Date',m.date],['Seq Type',m.seqType],['Seq Platform',m.instrument],['Instrument ID',m.instrumentId],['Operator',m.operator]];
 const kitRows=[['Process',k.process],['Kit / Reagent',k.name],['Manufacturer',k.manufacturer],['Lot No.',k.lot],['Expiry Date',k.expiry],['Qty Used',k.qty],['Prepared By',k.preparedBy],['Checked By',k.checkedBy]];
 const kv=(rows)=>rows.map(([l,v])=>`<div class="bsv-row"><span class="bsv-label">${esc(l)}</span><span class="bsv-val">${esc(v||'—')}</span></div>`).join('');
 // Sample columns per kind (same order as SAMPLE in batches.py)
 const wgaCols=[['#','sno'],['Biopsy Date','biopsy'],['Received Date','received'],['Sample Type','sampleType'],['Patient Name','patient'],['Embryo Tag','embryo'],['Barcode / Index','index'],['DNA Conc. (ng/µL)','dnaConc'],['Purified WGA Conc. (ng/µL)','purified']];
 const seqCols=[['#','sno'],['Received Date','received'],['Patient Name','patient'],['Embryo Tag','embryo'],['DNA Conc. (ng/µL)','dnaConc'],['Volume','volume'],['Pool No.','pool'],['INDEX ID','index'],['I7','i7'],['I5','i5']];
 const cols=b.kind==='wga'?wgaCols:seqCols;
 const sampleRows=(b.samples||[]).map((s,i)=>`<tr>${cols.map(([,k])=>`<td>${esc(k==='sno'?String(i+1):s[k]||'')}</td>`).join('')}</tr>`).join('');
 d.innerHTML=`<div class="vu-dhead"><h3>${esc(K.noun)} ${esc(m.batchNo||'')} · ${n} sample${n===1?'':'s'}</h3><button type="button" class="secondary compact" data-close>Close</button></div>
 <div class="vu-dbody bsv-body">
  <div class="bsv-sections">
   <section class="bsv-section"><h4 class="bsv-sh">Batch identification</h4><div class="bsv-grid">${kv(metaRows)}</div></section>
   <section class="bsv-section"><h4 class="bsv-sh">Kit / reagent</h4><div class="bsv-grid">${kv(kitRows)}</div></section>
  </div>
  <section class="bsv-section bsv-samples"><h4 class="bsv-sh">Sample details <span class="bsv-count">${n}</span></h4>
   <div class="bx-view-wrap"><table class="bx-view-table bsv-table">
    <thead><tr>${cols.map(([l])=>`<th>${esc(l)}</th>`).join('')}</tr></thead>
    <tbody>${sampleRows||`<tr><td colspan="${cols.length}" class="muted">No samples in this batch.</td></tr>`}</tbody>
   </table></div>
  </section>
 </div>`;
 d.addEventListener('click',e=>{if(e.target===d||e.target.closest('[data-close]'))d.close()});
 d.showModal()}

// Fields shown when adding a sample that was missed from a batch, per kind (match the batch block's columns).
// Dates are text so a value pulled from the registry (dd-mm-yyyy, or a two-day span) passes through unchanged.
const ADD_FIELDS={
 wga:[['patient','Patient name','text'],['embryo','Embryo tag','text'],['biopsy','Biopsy date','text'],['received','Received date','text'],['sampleType','Sample type','text'],['index','Barcode / Index','text'],['dnaConc','DNA conc. (ng/µL)','text'],['purified','Purified WGA conc. (ng/µL)','text']],
 seq:[['patient','Patient name','text'],['embryo','Embryo tag','text'],['received','Received date','text'],['dnaConc','DNA conc. (ng/µL)','text'],['volume','Volume','text'],['pool','Pool number','text'],['index','Index ID','text'],['i7','I7','text'],['i5','I5','text'],['remarks','Remarks','text']]};

// Candidate embryos from the patient registry for the Add-sample picker (the same source as the batch page,
// but unfiltered - any embryo can be added, including ones already processed). Returns up to 40 matches.
function registrySampleCandidates(q){
 const needle=(q||'').toLowerCase().trim();if(needle.length<2)return[];
 const out=[];
 for(const e of allEmbryos()){
  if(e._stale)continue;
  const patient=e._case?.patient||field(e,['patient name']);if(!patient||SKIP_PATIENT.test(patient))continue;
  const sid=field(e,['sample id']);
  const units=embryoRowsOf(e),names=units.map(u=>field(u,['embryo id','sample name','embryo name','embryo'])||sid),dup=new Set(names).size<names.length;
  for(let i=0;i<units.length;i++){const tag=dup?`${names[i]||'E'}#${i+1}`:names[i]||'';if(!tag)continue;
   if(![patient,tag,sid,field(e,['test name'])].join(' ').toLowerCase().includes(needle))continue;
   out.push({patient,embryo:tag,sampleId:sid,test:canonicalTestName(field(e,['test name']))||e._case?.test||'',
    received:field(e,['date sample received']),biopsy:field(e,['date of biopsy']),
    dnaConc:ownDnaValue(field(e,['dna conc unpurified','wga conc unpurified','wga conc']),names[i])||'',
    purified:String((e._embryoResults||{})[cleanId(names[i])]?.['wga conc']||'').trim()||'',
    editSid:editSampleId(e),editTag:editEmbryoTag(names[i]),key:key(patient,tag)});
   if(out.length>=40)return out}}
 return out}

// Add one missed sample to an existing batch - pick it from the registry (pre-fills, then editable) or type it.
// It is appended (S. No. renumbered) and the batch re-saved; registry picks carry their edit links for results.
function openAddSample(b,onDone){
 const K=KIND[b.kind],d=document.createElement('dialog');d.className='vu-dialog fu-dialog bx-dlg';document.body.append(d);d.addEventListener('close',()=>d.remove());
 const F=ADD_FIELDS[b.kind]||ADD_FIELDS.wga;let pick=null;
 d.innerHTML=`<div class="vu-dhead"><h3>Add sample to ${esc(K.noun)} ${esc(b.meta.batchNo)}</h3><button type="button" class="secondary compact" data-close>Close</button></div>
  <div class="vu-dbody"><p class="fu-note" style="margin-top:0">Find it in the patient registry (it fills the fields below, editable), or type it in. It becomes sample #${(b.samples?.length||0)+1}. ${b.imported?'This imported batch is updated here only (not the live record sheet).':'The batch block is re-sent to the edits sheet.'}</p>
  <div class="search-wrap bx-search bx-as-search"><span>⌕</span><input id="asSearch" placeholder="Find patient, embryo or sample ID in the registry…" autocomplete="off"><div id="asResults" class="bx-pick-list" hidden></div></div>
  <div class="fu-grid">${F.map(([k,lab,t])=>`<label class="fu-f"><span>${esc(lab)}</span><input data-k="${esc(k)}" type="${t}" autocomplete="off"></label>`).join('')}</div>
  <div class="fu-actions"><button type="button" class="primary" id="asGo">Add sample</button></div><p class="fu-note" id="asErr" role="alert" style="color:#b3261e;font-weight:600;margin:12px 0 0"></p></div>`;
 const setF=(k,v)=>{const i=d.querySelector(`input[data-k="${k}"]`);if(i)i.value=v||''};
 const res=d.querySelector('#asResults'),search=d.querySelector('#asSearch');
 const fill=c=>{pick={editSid:c.editSid,editTag:c.editTag,key:c.key,test:c.test,sampleId:c.sampleId};
  ['patient','embryo','biopsy','received','dnaConc','purified'].forEach(k=>setF(k,c[k]));
  if(b.kind==='wga'&&!d.querySelector('input[data-k="sampleType"]').value)setF('sampleType',sampleType);
  res.hidden=true;search.value=`${c.patient} · ${c.embryo}`};
 search.addEventListener('input',()=>{pick=null;const cs=registrySampleCandidates(search.value);res._cs=cs;
  if(!cs.length){res.hidden=true;res.innerHTML='';return}
  res.innerHTML=cs.map((c,i)=>`<button type="button" class="bx-pick" data-i="${i}"><strong>${esc(c.patient)}</strong> · <span class="mono">${esc(c.embryo)}</span><small>${esc(c.sampleId||'')}${c.test?' · '+esc(c.test):''}${c.received?' · received '+esc(c.received):''}${c.dnaConc?' · DNA '+esc(c.dnaConc):''}</small></button>`).join('');res.hidden=false});
 res.addEventListener('click',e=>{const btn=e.target.closest('.bx-pick');if(btn&&res._cs)fill(res._cs[+btn.dataset.i])});
 d.addEventListener('click',e=>{if(e.target===d||e.target.closest('[data-close]')){d.close();return}if(!e.target.closest('.bx-as-search'))res.hidden=true});
 d.querySelector('#asGo').addEventListener('click',async()=>{
  const err=d.querySelector('#asErr');err.textContent='';
  const s={};d.querySelectorAll('input[data-k]').forEach(i=>{const v=i.value.trim();if(v)s[i.dataset.k]=v});
  if(!s.patient&&!s.embryo){err.textContent='Enter at least a patient name or an embryo tag';return}
  if(pick){['editSid','editTag','key','test','sampleId'].forEach(k=>{if(pick[k])s[k]=pick[k]})}
  try{const r=await fetch(`/api/batches/${encodeURIComponent(b.id)}/samples`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sample:s})});
   if(!r.ok){const j=await r.json().catch(()=>({}));throw new Error(j.detail||'Could not add the sample')}
   toast(`Sample added to ${K.noun} ${b.meta.batchNo}`);d.close();await load();if(onDone)onDone();render()}
  catch(ex){err.textContent=ex.message||'Could not add the sample'}});
 d.showModal()}

function openCreate(){
 const K=KIND[kind],sel=pending(kind).filter(r=>picked.has(r.key)),kit=lastKit(kind),kits=kitCatalog(kind),d=document.createElement('dialog');
 const prev=lastEntry(kind),was=(a,b)=>a||b||'';
 d.className='vu-dialog fu-dialog bx-dlg';document.body.append(d);d.addEventListener('close',()=>d.remove());
 const f=(name,label,val='',type='text',extra='')=>`<label class="fu-f"><span>${label}</span><input name="${name}" type="${type}" value="${esc(val)}" autocomplete="off"${extra}></label>`;
 d.innerHTML=`<div class="vu-dhead"><h3>Create ${kind==='wga'?'WGA batch':'sequencing run'}</h3><button type="button" class="secondary compact" data-close>Close</button></div><div class="vu-dbody">
  <p class="fu-note" style="margin-top:0">${sel.length} embryo${sel.length>1?'s':''} from ${new Set(sel.map(r=>r.patient)).size} patient${new Set(sel.map(r=>r.patient)).size>1?'s':''}. It is saved here and in the edits sheet; download it to paste into the live batch sheet.</p>
  <h4 class="bx-sec">Batch identification</h4><div class="fu-grid">${f('batchNo',K.noLabel+' *',nextNo(kind))}${f('date',K.dateLabel,today(),'date')}${f('instrument',K.instLabel,was(prev.instrument,K.instDefault))}${f('instrumentId','Instrument ID',was(prev.instrumentId))}${kind==='seq'?f('seqType','Seq type',was(prev.seqType))+f('operator','Operator',was(prev.operator)):''}</div>
  ${`<h4 class="bx-sec">Kit / reagent</h4><div class="fu-grid">${f('k_name','Kit / reagent',was(prev.k_name,kit.name),'text',' list="bxKitDL"')}${f('k_manufacturer','Manufacturer',was(prev.k_manufacturer,kit.manufacturer))}${f('k_lot','Lot no.',was(prev.k_lot,kit.lot))}${f('k_expiry','Expiry date',was(prev.k_expiry,toIso(kit.expiry)),'date')}${f('k_qty','Qty used',String(sel.length),'number',' min="0"')}${f('k_preparedBy','Prepared by',was(prev.k_preparedBy,kit.preparedBy))}${f('k_checkedBy','Checked by',was(prev.k_checkedBy,kit.checkedBy))}</div>
  <datalist id="bxKitDL">${kits.map(it=>`<option value="${esc(it.name)}">`).join('')}</datalist>`}
  <h4 class="bx-sec">Samples</h4><div class="fu-grid">${kind==='wga'?f('sampleType','Sample type',was(prev.sampleType,sampleType))+f('indexStart','First barcode number (e.g. 1 → V001, V002…)',String(idxStart),'number',' min="1"'):f('indexStart','First index ID (e.g. 321 → 321, 322…; blank = leave empty)',seqIdxStart,'number',' min="1"')}</div>
  <div class="fu-actions"><button type="button" class="primary" id="bxGo">Create and download</button></div><p class="fu-note" id="bxErr" role="alert" style="color:#b3261e;font-weight:600;margin:12px 0 0"></p></div>`;
 d.addEventListener('click',e=>{if(e.target===d||e.target.closest('[data-close]'))d.close()});
 // Picking a known kit from the dropdown fills in its last manufacturer/lot/expiry too.
 d.querySelector('[name="k_name"]')?.addEventListener('input',e=>{
  const match=kits.find(it=>it.name.toUpperCase()===e.target.value.trim().toUpperCase());if(!match)return;
  const mf=d.querySelector('[name="k_manufacturer"]'),lt=d.querySelector('[name="k_lot"]'),ex=d.querySelector('[name="k_expiry"]');
  if(mf)mf.value=match.manufacturer||mf.value;if(lt)lt.value=match.lot||lt.value;if(ex&&match.expiry)ex.value=toIso(match.expiry)});
 d.querySelector('#bxGo').onclick=async ev=>{const b=ev.currentTarget,v=n=>d.querySelector(`[name="${n}"]`)?.value.trim()||'',err=d.querySelector('#bxErr');
  const start=parseInt(v('indexStart'),10),meta={batchNo:v('batchNo'),date:dmy(v('date')),instrument:v('instrument'),instrumentId:v('instrumentId'),seqType:v('seqType'),operator:v('operator')};
  if(!meta.batchNo){err.textContent=K.noLabel+' is required';return}
  const kitOut={process:kind==='wga'?'WGA':'SEQUENCING',name:v('k_name'),manufacturer:v('k_manufacturer'),lot:v('k_lot'),expiry:dotted(v('k_expiry')),qty:v('k_qty'),preparedBy:v('k_preparedBy'),checkedBy:v('k_checkedBy')};
  const samples=sel.map((r,i)=>({key:r.key,editSid:r.editSid,editTag:r.editTag,patient:r.patient,embryo:r.embryo,sampleId:r.sampleId,test:r.test,biopsy:r.biopsy,received:r.received,sampleType:kind==='wga'?v('sampleType'):'',
   dnaConc:r.dnaConc,purified:kind==='wga'?r.purified:'',index:Number.isFinite(start)?(kind==='wga'?idxLabel(start+i):seqIdx(start+i)):''}));
  b.disabled=true;err.textContent='';
  try{const r=await fetch('/api/batches',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind,meta,kit:kitOut,samples})}),j=await r.json().catch(()=>({}));
   if(!r.ok)throw new Error(typeof j.detail==='string'?j.detail:'Could not create (error '+r.status+')');
   const a=document.createElement('a');a.href=`/api/batches/${encodeURIComponent(j.id)}/xlsx`;a.download='';document.body.append(a);a.click();a.remove();
   toast(`${K.noun} ${j.meta.batchNo} created - ${j.samples.length} samples`);if(Number.isFinite(start)){if(kind==='wga')idxStart=start+samples.length;else seqIdxStart=String(start+samples.length)}if(v('sampleType'))sampleType=v('sampleType');
   rememberEntry(kind,{instrument:v('instrument'),instrumentId:v('instrumentId'),seqType:v('seqType'),operator:v('operator'),
    k_name:v('k_name'),k_manufacturer:v('k_manufacturer'),k_lot:v('k_lot'),k_expiry:v('k_expiry'),
    k_preparedBy:v('k_preparedBy'),k_checkedBy:v('k_checkedBy'),sampleType:v('sampleType')});
   picked.clear();d.close();await load();render()}
  catch(x){err.textContent=x.message;b.disabled=false}};
 d.showModal()}

// The batch file filled in at the bench: the server finds the batch by its number, saves the values, re-writes
// its block in the edits sheet and puts the WGA concentrations on the embryos.
async function uploadResults(file){
 const fd=new FormData;fd.append('file',file);toast('Reading '+file.name+'…');
 try{const r=await fetch('/api/batches/results',{method:'POST',body:fd}),j=await r.json().catch(()=>({}));
  if(!r.ok)throw new Error(typeof j.detail==='string'?j.detail:'Upload failed (error '+r.status+')');
  const K=KIND[j.batch.kind];
  toast(`${K.noun} ${j.batch.meta.batchNo}: results for ${j.matched} embryo${j.matched===1?'':'s'}${j.unmatched.length?` · ${j.unmatched.length} not matched (${j.unmatched.slice(0,3).join(', ')}${j.unmatched.length>3?'…':''})`:''}`);
  await load();if(typeof loadCellEdits==='function')await loadCellEdits();render()}
 catch(x){toast(x.message)}}

function onClick(e){
 const t=e.target;
 const kb=t.closest('[data-kind]');if(kb){if(kb.dataset.kind!==kind){kind=kb.dataset.kind;picked.clear();render()}return}
 if(t.closest('#bxFltToggle')){fOpen=!fOpen;render();return}
 if(t.id==='bxSortToggle'){sortBy=sortBy==='newest'?'oldest':'newest';render();return}
 if(t.id==='bxFltClear'){Object.keys(flt).forEach(k=>flt[k]='');render();return}
 if(t.id==='bxClear'){picked.clear();render();return}
 if(t.id==='bxMake'){openCreate();return}
 if(t.id==='bxMade'){openMade();return}
 if(t.id==='bxUpload'){$('#bxUploadFile')?.click();return}
 if(t.id==='bxAll'){(root._rows||[]).forEach(r=>t.checked?picked.add(r.key):picked.delete(r.key));render();return}
 if(t.classList.contains('bx-pck')){(root._rows||[]).filter(r=>r.patient===t.dataset.patient).forEach(r=>t.checked?picked.add(r.key):picked.delete(r.key));render();return}
 const tr=t.closest('tbody tr[data-key]');if(tr&&!t.closest('a,button,label')){const k=tr.dataset.key,on=t.type==='checkbox'?t.checked:!picked.has(k);
  // Shift-click selects (or clears) every shown row between the last one clicked and this one.
  const rs=root._rows||[],i=rs.findIndex(r=>r.key===k),j=rs.findIndex(r=>r.key===lastKey);
  (e.shiftKey&&j>=0?rs.slice(Math.min(i,j),Math.max(i,j)+1):[{key:k}]).forEach(r=>on?picked.add(r.key):picked.delete(r.key));
  lastKey=k;render()}}

window.addEventListener('resize',()=>fitTableHeight($('#bxTable')));
window.renderBatchCreationView=async function(container){
 root=container;root.innerHTML='<div class="chart-empty">Loading…</div>';
 if(!container._bxWired){container._bxWired=true;container.addEventListener('click',onClick);
  container.addEventListener('input',e=>{if(e.target.id==='bxSearch'){q=e.target.value;const pos=e.target.selectionStart;render();const s=$('#bxSearch');s.focus();s.setSelectionRange(pos,pos)}});
  container.addEventListener('change',e=>{if(e.target.id==='bxUploadFile'){const f=e.target.files?.[0];e.target.value='';if(f)uploadResults(f)}else if(e.target.dataset.flt){flt[e.target.dataset.flt]=e.target.value;render()}})}
 await load();if(root===container)render()};
// Called by app.js after a sheet sync brings in new samples — re-renders in place if the view is open.
window.refreshBatchView=function(){if(root&&root.isConnected)load().then(render)};
})();
