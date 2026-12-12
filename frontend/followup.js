// Clinical outcome follow-up: task queue, "Record outcome" dialog, outcomes dashboard and the patient-page section.
// Data comes from /api/followups (a snapshot of each patient's embryos is kept with the record, so these pages work
// for the embryologist role too, which cannot read the sample sheet).
(function(){
const STATUSES=['Not transferred','Transferred','Implantation successful','Implantation unsuccessful','Clinical pregnancy','Miscarriage','Live birth','Outcome unknown'];
// Months from this point require explicit patient consent; earlier months are auto-consented (legacy).
const CONSENT_FROM='2027-01';
const needsConsent=m=>!m||m>=CONSENT_FROM;
const TRANSFERRED=['Transferred','Implantation successful','Implantation unsuccessful','Clinical pregnancy','Miscarriage','Live birth'];
const IMPLANTED=['Implantation successful','Clinical pregnancy','Miscarriage','Live birth'];
const CLINICAL=['Clinical pregnancy','Miscarriage','Live birth'];
const ACTIVE=['Transferred','Implantation successful','Clinical pregnancy'];
const TERMINAL=['Implantation unsuccessful','Miscarriage','Live birth','Outcome unknown'];
const PERIODS=['Within 1 month','1–3 months','3–6 months','6–12 months','Not known'];
const STATUS_LABEL={due:'Follow-up due',overdue:'Overdue',awaiting:'Awaiting clinic update',completed:'Completed',na:'Not applicable',scheduled:'Scheduled'};
const MONTHS=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const norm=s=>String(s||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
const pad=n=>String(n).padStart(2,'0');
const ymd=d=>`${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
const today=()=>ymd(new Date());
const fmtDate=iso=>{const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(iso||'');return m?`${m[3]}-${m[2]}-${m[1]}`:'—'};
const monthLabel=k=>{const m=/^(\d{4})-(\d{2})$/.exec(k||'');return m?`${MONTHS[+m[2]-1]} ${m[1]}`:(k||'—')};
// Follow-ups keep the clinic name as it was typed when they were saved; show the master-list client so spellings of one client count together.
const canonClinic=n=>{try{return(typeof resolveClient==='function'&&n&&resolveClient(n,'','')?.brand)||n}catch{return n}};
// Branches are typed free-text too ("Vellore" / "A4 Vellore" / "VELLORE BRANCH" ...); resolve them
// through the same master-list directory, within the clinic's own brand, so spellings of one
// branch collapse to the directory's one short name (e.g. "Vellore"). Falls back to the raw text
// when the directory has nothing closer (new/unlisted branch) so nothing just disappears.
const canonBranch=(clinic,region)=>{try{if(!region||typeof resolveClient!=='function')return region;const res=resolveClient(clinic,'',region);return res?.branch?.branch||region}catch{return region}};
let FU={items:[],loaded:false};
let taskFilter='all',taskQuery='',subTab='tasks';
const flt={month:'',clinic:'',region:'',embryologist:'',test:'',age:'',result:''};

async function loadFollowups(force){
 if(FU.loaded&&!force)return FU;
 try{const r=await fetch('/api/followups');if(!r.ok)throw 0;const j=await r.json();FU={items:(j.items||[]).map(f=>{const clinic=canonClinic(f.clinic);return{...f,embryologist:typeof canonEmbryologist==='function'?canonEmbryologist(f.embryologist):f.embryologist,clinic,region:canonBranch(clinic,f.region)}}),loaded:true}}catch(e){toast('Could not load follow-up data')}
 return FU}
const outcomeMap=f=>{const m={};(f.outcomes||[]).forEach(o=>{m[norm(o.embryo)]=o});return m};
function taskStatus(f){
 if((f.consent==='No'||f.state==='not_applicable')&&needsConsent(f.month))return'na';
 if(f.state==='completed')return'completed';
 const om=outcomeMap(f),vals=(f.embryos||[]).map(e=>om[norm(e.label)]?.status||'');
 if(vals.some(v=>TERMINAL.includes(v))&&!vals.some(v=>ACTIVE.includes(v)))return'completed';
 return'open'}
const chip=s=>STATUS_LABEL[s]&&s!=='open'?`<span class="fu-chip fu-${s}">${STATUS_LABEL[s]}</span>`:'';
const resChip=r=>r?`<span class="fu-res fu-res-${norm(r).toLowerCase()}">${esc(r)}</span>`:'<span class="fu-res fu-res-none">—</span>';
const OS_ICON={'Not transferred':'not-transferred','Transferred':'transferred','Implantation successful':'implantation-successful','Implantation unsuccessful':'implantation-unsuccessful','Clinical pregnancy':'clinical-pregnancy','Miscarriage':'miscarriage','Live birth':'live-birth','Outcome unknown':'outcome-unknown'};
const osIcon=s=>OS_ICON[s]?`<img class="si" src="/static/assets/icons/outcomes__${OS_ICON[s]}.png" alt="">`:'';
const statusChip=s=>s?`<span class="fu-os fu-os-${norm(s).toLowerCase()}">${esc(s)}</span>`:'<span class="fu-os fu-os-none">Not recorded</span>';
const ageGroup=a=>a==null?'Unknown':a<30?'Under 30':a<=34?'30–34':a<=37?'35–37':a<=40?'38–40':'41 and over';
const AGE_ORDER=['Under 30','30–34','35–37','38–40','41 and over','Unknown'];

// ---------------- Per-embryo outcome editor (shared by the dialog and the patient page) ----------------
const GROUPS=[['Before transfer',['Not transferred']],['Transfer',['Transferred']],['Implantation',['Implantation successful','Implantation unsuccessful']],['Pregnancy',['Clinical pregnancy','Miscarriage','Live birth']],['Other',['Outcome unknown']]];
const histItem=h=>`<li><span class="hi-dot"></span><div><b>${h.status?statusChip(h.status):'<span class="fu-os fu-os-none">Cleared</span>'}</b>${h.previous?`<small>was ${esc(h.previous)}</small>`:'<small>first entry</small>'}${h.date?`<small>outcome date ${fmtDate(h.date)}</small>`:''}${h.note?`<em>${esc(h.note)}</em>`:''}<span class="hi-by">${esc(h.by||'—')} · ${fmtWhen(h.at)}</span></div></li>`;
const fmtWhen=iso=>{if(!iso)return'';const d=new Date(iso);return isNaN(d)?'':d.toLocaleString([],{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'})};
const histHtml=list=>list&&list.length?`<ol class="hist">${[...list].reverse().map(histItem).join('')}</ol>`:'<p class="fu-note" style="margin:0">No changes recorded yet.</p>';
const TERA_RESULTS=['Pre-receptive','Receptive','Post-receptive'];
const FURTHER=[['tera','TERA'],['nips','NIPS']];
// There's no column yet to store TERA/NIPS results, so every TERA/NIPS control and column stays
// hidden until there is one - flip this back to true (say "restore") once that's ready.
const FURTHER_TESTING_ENABLED=false;
const WHERE=[['','— Not recorded —'],['Not done','Not done'],['Anderson','Done at Anderson'],['Other lab','Done at other labs']];
function testsHtml(t){
 if(!FURTHER_TESTING_ENABLED)return '';
 return `<div class="oe-tests"><small class="oe-tests-title">Further testing after PGT-A</small><div class="oe-tests-grid">${FURTHER.map(([k,label])=>{const v=t[k]||{},done=v.where==='Anderson'||v.where==='Other lab';
  return `<div class="oe-test" data-t="${k}"><h5>${label}</h5>
   <label class="fu-f"><span>Status</span><select class="ot-where">${WHERE.map(([val,l])=>`<option value="${esc(val)}"${(v.where||'')===val?' selected':''}>${l}</option>`).join('')}</select></label>
   <label class="fu-f ot-lab-wrap"${v.where==='Other lab'?'':' hidden'}><span>Lab name</span><input class="ot-lab" value="${esc(v.lab||'')}" placeholder="Name of the other lab"></label>
   <div class="ot-done${k==='tera'?' ot-tera':''}"${done?'':' hidden'}><label class="fu-f"><span>Date done</span><input class="ot-date" type="date" value="${esc(v.date||'')}"></label>
   ${k==='tera'?`<label class="fu-f"><span>Biopsy time</span><input class="ot-time" type="time" value="${esc(v.biopsyTime||'')}"></label>
   <label class="fu-f"><span>Result</span><select class="ot-result"><option value="">— Select —</option>${[...TERA_RESULTS,...(v.result&&!TERA_RESULTS.includes(v.result)?[v.result]:[])].map(r=>`<option${v.result===r?' selected':''}>${esc(r)}</option>`).join('')}</select></label>`:`<label class="fu-f"><span>Result</span><input class="ot-result" value="${esc(v.result||'')}" placeholder="Result"></label>`}
   <label class="fu-f"><span>Other details</span><input class="ot-note" value="${esc(v.note||'')}" placeholder="Report no., remarks…"></label></div></div>`}).join('')}</div></div>`}
const isClient=()=>currentUser&&(currentUser.role==='client'||currentUser.role==='embryologist');
const shareCtl=e=>isClient()?`<div class="oe-share${e.share==='Yes'?' yes':e.share==='No'?' no':' unset'}" title="Anderson can see this embryo's follow-up only if you choose Yes"><span class="oe-share-lbl">Share follow-up with Anderson</span><span class="oe-share-seg" role="group" aria-label="Share with Anderson"><button type="button" class="oe-share-btn${e.share==='Yes'?' on':''}" data-share="Yes" aria-pressed="${e.share==='Yes'}">Yes</button><button type="button" class="oe-share-btn${e.share==='No'?' on':''}" data-share="No" aria-pressed="${e.share==='No'}">No</button></span>${e.share?'':'<em class="oe-share-hint">Choose one</em>'}</div>`:'';
let editorSeq=0;
function editorHtml(embryos,om){
 const uid='oe'+(++editorSeq);
 if(!embryos.length)return'<div class="chart-empty">No embryos are listed for this patient.</div>';
 return `<div class="oe-list" data-uid="${uid}">${embryos.map((e,i)=>{const o=om[norm(e.label)]||{};
  return `<div class="oe-card" data-label="${esc(e.label)}"><div class="oe-head"><strong>${esc(e.label)}</strong>${resChip(e.result)}${shareCtl(e)}<button type="button" class="oe-clear" title="Clear this embryo's outcome">Clear</button></div>
  <div class="oe-status"><label class="fu-f"><span>Current status <small>(choose one)</small></span><select class="oe-sel">${`<option value="">— Not recorded —</option>`+GROUPS.map(([g,list])=>`<optgroup label="${g}">${list.map(s=>`<option${o.status===s?' selected':''}>${esc(s)}</option>`).join('')}</optgroup>`).join('')}</select></label><span class="oe-now">${statusChip(o.status||'')}</span></div>
  <div class="oe-extra"><label class="fu-f"><span>Date of this outcome</span><input class="oe-date" type="date" value="${esc(o.date||'')}"></label><label class="fu-f"><span>Note</span><input class="oe-note" value="${esc(o.note||'')}" placeholder="Optional"></label></div>${testsHtml(o.tests||{})}<div class="oe-foot"><button type="button" class="primary compact oe-rec">Record outcome</button><button type="button" class="oe-hist-btn">History <b>${(o.history||[]).length}</b></button><span class="oe-saved"></span></div><div class="oe-hist" hidden>${histHtml(o.history)}</div></div>`}).join('')}</div>`}
const readTests=c=>{const t={};c.querySelectorAll('.oe-test').forEach(b=>{t[b.dataset.t]={where:b.querySelector('.ot-where').value,lab:b.querySelector('.ot-lab').value,date:b.querySelector('.ot-date').value,biopsyTime:b.querySelector('.ot-time')?.value||'',result:b.querySelector('.ot-result').value,note:b.querySelector('.ot-note').value}});return t};
const readCard=c=>({embryo:c.dataset.label,status:c.querySelector('.oe-sel')?.value||'',date:c.querySelector('.oe-date').value,note:c.querySelector('.oe-note').value,tests:readTests(c)});
const readEditor=root=>[...root.querySelectorAll('.oe-card')].map(c=>({embryo:c.dataset.label,status:c.querySelector('.oe-sel')?.value||'',date:c.querySelector('.oe-date').value,note:c.querySelector('.oe-note').value,tests:readTests(c)}));
const setShareUi=(box,v)=>{box.classList.remove('yes','no','unset');box.classList.add(v==='Yes'?'yes':'no');box.querySelectorAll('.oe-share-btn').forEach(b=>{const on=b.dataset.share===v;b.classList.toggle('on',on);b.setAttribute('aria-pressed',String(on))});box.querySelector('.oe-share-hint')?.remove()};
function wireEditor(root,onChange,onRecord,onShare){
 root.addEventListener('click',async e=>{const hb=e.target.closest('.oe-hist-btn');if(hb){const h=hb.closest('.oe-card').querySelector('.oe-hist');h.hidden=!h.hidden;return}const rb=e.target.closest('.oe-rec');if(rb&&onRecord){rb.disabled=true;try{await onRecord(rb.closest('.oe-card'))}finally{rb.disabled=false}}});
 root.addEventListener('click',e=>{const sb=e.target.closest('.oe-share-btn');if(!sb)return;const box=sb.closest('.oe-share');setShareUi(box,sb.dataset.share);if(onShare)onShare(sb.closest('.oe-card').dataset.label,sb.dataset.share)});
 root.addEventListener('change',e=>{const sl=e.target.closest('.oe-sel');if(sl){const c=sl.closest('.oe-card');c.querySelector('.oe-now').innerHTML=statusChip(sl.value)}const w=e.target.closest('.ot-where');if(w){const b=w.closest('.oe-test'),v=w.value;b.querySelector('.ot-lab-wrap').hidden=v!=='Other lab';b.querySelector('.ot-done').hidden=!(v==='Anderson'||v==='Other lab')}onChange&&onChange()});
 root.addEventListener('click',e=>{const b=e.target.closest('.oe-clear');if(!b)return;const c=b.closest('.oe-card');c.querySelector('.oe-sel').value='';c.querySelector('.oe-now').innerHTML=statusChip('');onChange&&onChange()})}
const sumCards=(out)=>{const n=out.length,c=l=>out.filter(x=>l.includes(x.status)).length,rec=out.filter(x=>x.status).length;
 return [['Embryos',n,'embryos-tracked'],['Transferred',c(TRANSFERRED),'transferred'],['Implantation +',c(IMPLANTED),'implantation-successful'],['Clinical pregnancy',c(CLINICAL),'clinical-pregnancy'],['Live birth',c(['Live birth']),'live-birth'],['Not recorded',n-rec,'outcome-unknown']].map(([l,v,i])=>`<div class="fu-sc"><img class="fu-sc-ico" src="/static/assets/icons/outcomes__${i}.png" alt=""><strong>${v}</strong><small>${l}</small></div>`).join('')};

// ---------------- Patient outcome dialog (opened from the task queue and from the patient page) ----------------
// "Add sample": a new sample that isn't in the source sheets yet; the server appends it to the New Samples tab of the PGS & NIPGS updates sheet.
const AS_F=[['sampleId','Anderson ID','req'],['patient','Patient name','req'],['test','Test name','test'],['embryos','Number of embryos','selectreq'],['embryo','Embryo tags','embs'],['receivedDate','Date sample received','datereq'],['receivedBy','Received by','req'],['biopsyDate','Date of biopsy','datereq'],['center','Center name','client'],['embryologist','Embryologist name','emb'],['controlTag','Control tag'],['emptyTubes','Empty tubes','num'],['trfReceived','TRF received','trf'],['remarks','Remarks']];
function asOpts(){return{test:(typeof TEST_CANONICAL!=='undefined'?TEST_CANONICAL.map(x=>x[0]):[]),
 client:(()=>{try{const n=new Set();clientDirectory().forEach(({brand,branches})=>branches.forEach(b=>n.add(b.branch?`${brand} – ${b.branch}`:brand)));return[...n].sort()}catch{return[]}})(),
 emb:[...new Set([...(typeof cases!=='undefined'?cases.map(c=>c.embryologist):[]),...FU.items.map(f=>f.embryologist)].filter(n=>n&&n!=='Not assigned'))].sort()}}
function asFieldsHtml(opts){return AS_F.map(([k,l,t])=>t==='trf'?`<label class="fu-f"><span>${l}<span class="req-star">*</span></span><select name="trfYN" required><option value="">Select…</option><option>Yes</option><option>No</option></select></label><label class="fu-f as-trfdatewrap"><span>Date TRF received</span><input name="trfReceived" type="date" autocomplete="off"></label>`:t==='embs'?`<div class="as-embs as-embs-full"><span class="as-hint">Embryo tags appear here once you choose the number of embryos.</span></div>`:`<label class="fu-f${t==='datereq'?'':t==='selectreq'?' as-fw':''}"><span>${l}${['req','test','selectreq','datereq'].includes(t)?'<span class="req-star">*</span>':''}</span>${t==='selectreq'?`<select name="${k}" required><option value="">Select…</option>${Array.from({length:20},(_,i)=>`<option>${i+1}</option>`).join('')}</select>`:t==='select'?`<select name="${k}"><option value="">Select…</option>${Array.from({length:20},(_,i)=>`<option>${i+1}</option>`).join('')}</select>`:opts[t]?`<div class="as-combo"><input name="${k}" type="text" class="as-cin" autocomplete="off" placeholder="Search or select…" data-opt="${t}"><i class="as-caret">▾</i><div class="as-list hidden"></div></div>`:`<input name="${k}" type="${t==='datereq'||t==='date'?'date':t==='num'?'number':'text'}"${t==='num'?' min="0" step="1" inputmode="numeric"':''} autocomplete="off"${t==='req'||t==='datereq'?' required':''}>`}</label>`).join('')}
function wireAsFields(root){
 root.querySelectorAll('.as-cin').forEach(inp=>{if(inp._wired)return;inp._wired=true;const list=inp.parentNode.querySelector('.as-list'),all=asOpts()[inp.dataset.opt]||[],norm=v=>String(v).toLowerCase().replace(/[^a-z0-9]/g,'');
  const show=()=>{const q=norm(inp.value),hits=all.filter(n=>!q||norm(n).includes(q)),typed=inp.value.trim(),exact=all.some(n=>norm(n)===q);
   const other=typed&&!exact?`<div class="as-opt as-other-opt" data-v="${esc(typed)}">Other: use “${esc(typed)}”</div>`:`<div class="as-opt as-other-opt" data-v="">Other (type it)…</div>`;
   list.innerHTML=other+hits.map(n=>`<div class="as-opt" data-v="${esc(n)}">${esc(n)}</div>`).join('');list.classList.remove('hidden');const r=inp.getBoundingClientRect(),below=innerHeight-r.bottom-16,up=below<200&&r.top>below;list.style.cssText=`position:fixed;left:${r.left}px;width:${r.width}px;${up?`bottom:${innerHeight-r.top+4}px;top:auto;max-height:${Math.min(300,r.top-16)}px`:`top:${r.bottom+4}px;bottom:auto;max-height:${Math.min(300,below)}px`}`};
  inp.addEventListener('focus',show);inp.addEventListener('input',show);
  list.addEventListener('mousedown',e=>{const o=e.target.closest('.as-opt');if(!o)return;e.preventDefault();if(o.dataset.v)inp.value=o.dataset.v;else{inp.value='';inp.focus()}list.classList.add('hidden')});
  inp.addEventListener('blur',()=>list.classList.add('hidden'));
  inp.addEventListener('keydown',e=>{if(e.key==='Escape'){list.classList.add('hidden')}else if(e.key==='Enter'){e.preventDefault();const f=list.querySelector('.as-opt');if(!list.classList.contains('hidden')&&f&&f.dataset.v&&inp.value.trim()&&!all.some(n=>norm(n)===norm(inp.value)))inp.value=f.dataset.v;list.classList.add('hidden')}})});
 const emb=root.querySelector('[name="embryos"]');if(emb&&!emb._wired){emb._wired=true;emb.onchange=e=>{const n=+e.target.value||0,box=root.querySelector('.as-embs'),old=[...box.querySelectorAll('input')].map(i=>i.value);box.innerHTML=n?Array.from({length:n},(_,i)=>`<label class="fu-f"><span>Embryo ${i+1} tag <span class="req-star">*</span></span><input class="as-emb" type="text" autocomplete="off" required placeholder="e.g. AABC-${i+1}" value="${esc(old[i]||'')}"></label>`).join(''):'<span class="as-hint">Embryo tags appear here once you choose the number of embryos.</span>'}}
 const trfYN=root.querySelector('[name="trfYN"]');if(trfYN&&!trfYN._wired){trfYN._wired=true;trfYN.onchange=()=>{if(trfYN.value!=='Yes'){const tr=root.querySelector('[name="trfReceived"]');if(tr)tr.value=''}}}}
function readAsFields(root){const body={};AS_F.forEach(([k,,t])=>{if(t!=='embs'){const v=root.querySelector(`[name="${k}"]`).value.trim();body[k]=k==='trfReceived'&&root.querySelector('[name="trfYN"]').value!=='Yes'?'':v}});const names=[...root.querySelectorAll('.as-emb')].map(i=>i.value.trim());return{body,names}}
function validateAsFields(root){const{body,names}=readAsFields(root);
 if(!body.sampleId||!body.patient||!body.test)return'Anderson ID, patient name and test name are required';
 if(!body.embryos)return'Number of embryos is required';
 if(!body.receivedDate)return'Date sample received is required';
 if(!body.biopsyDate)return'Date of biopsy is required';
 if(!root.querySelector('[name="trfYN"]').value)return'TRF received is required';
 if(!names.length||names.some(n=>!n))return'All embryo tags must be filled in';
 return''}
function openAddSample(){
 const d=document.createElement('dialog');d.className='vu-dialog fu-dialog fu-addsample-dlg';document.body.append(d);d.addEventListener('close',()=>d.remove());
 const opts=asOpts();
 d.innerHTML=`<div class="vu-dhead"><h3>Add sample</h3><div><button type="button" class="secondary compact as-bulkadd-btn" id="asGoBulk">⇅ Bulk add…</button> <button type="button" class="secondary compact" data-close>Close</button></div></div><div class="vu-dbody"><p class="fu-note" style="margin-top:0">Adds a new sample to the <b>New Samples</b> sheet. Fields marked <b>*</b> are required — one row is saved per embryo tag.</p><div class="fu-grid">${asFieldsHtml(opts)}</div><div class="as-trf"><span class="as-trf-l">TRF (PDF or photo of the form)</span><div class="as-trf-row"><button type="button" class="secondary compact" id="asTrfPick">Upload PDF / image</button><button type="button" class="secondary compact" id="asTrfCam">Take photo</button><span class="as-hint" id="asTrfName">No file chosen</span><button type="button" class="secondary compact" id="asTrfClear" hidden>Remove</button></div><img id="asTrfPrev" class="as-trf-prev" alt="" hidden><input type="file" id="asTrfFile" accept="application/pdf,image/*" hidden><input type="file" id="asTrfCamIn" accept="image/*" capture="environment" hidden></div><div class="fu-actions"><button type="button" class="primary" id="asGo">Add sample</button></div><p class="fu-note" id="asErr" role="alert" style="color:#b3261e;font-weight:600;margin:12px 0 0"></p></div>`;
 d.addEventListener('click',e=>{if(e.target===d||e.target.closest('[data-close]'))d.close()});
 wireAsFields(d);
 d.querySelector('#asGoBulk').onclick=()=>{d.close();openBulkAddSample()};
 let trfFile=null;const trfSet=f=>{const prev=d.querySelector('#asTrfPrev');if(prev.src.startsWith('blob:'))URL.revokeObjectURL(prev.src);if(f&&f.size>15*1024*1024){toast('That file is over 15 MB');return}trfFile=f||null;if(f){const tr=d.querySelector('[name="trfReceived"]'),yn=d.querySelector('[name="trfYN"]');if(yn&&yn.value!=='Yes'){yn.value='Yes';yn.onchange()}if(tr&&!tr.value)tr.value=new Date().toLocaleDateString('en-CA')}d.querySelector('#asTrfName').textContent=f?f.name:'No file chosen';d.querySelector('#asTrfClear').hidden=!f;const isImg=f&&f.type.startsWith('image/');prev.hidden=!isImg;if(isImg)prev.src=URL.createObjectURL(f);else prev.removeAttribute('src')};
 d.querySelector('#asTrfPick').onclick=()=>d.querySelector('#asTrfFile').click();d.querySelector('#asTrfCam').onclick=()=>d.querySelector('#asTrfCamIn').click();d.querySelector('#asTrfClear').onclick=()=>{d.querySelector('#asTrfFile').value='';d.querySelector('#asTrfCamIn').value='';trfSet(null)};
 ['#asTrfFile','#asTrfCamIn'].forEach(q=>d.querySelector(q).onchange=e=>{if(e.target.files[0])trfSet(e.target.files[0])});
 d.querySelector('#asGo').onclick=async ev=>{const b=ev.currentTarget,err=d.querySelector('#asErr'),fail=m=>{err.textContent=m;err.scrollIntoView({block:'nearest'});toast(m)};err.textContent='';
  const bad=validateAsFields(d);if(bad){fail(bad);return}
  const{body,names}=readAsFields(d);
  b.disabled=true;
  try{const r=await fetch('/api/new-samples',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,embryoNames:names})});const j=await r.json().catch(()=>({}));if(r.status===401)throw new Error('Your session has expired - refresh the page and sign in again');if(!r.ok)throw new Error(typeof j.detail==='string'?j.detail:r.status===422?'Some fields are invalid — check Anderson ID, patient name and test name':'Could not add (error '+r.status+')');let trfMsg='';if(trfFile){try{const fd=new FormData();fd.append('sampleId',body.sampleId);fd.append('patient',body.patient);fd.append('file',trfFile,trfFile.name);const ur=await fetch('/api/new-samples/trf',{method:'POST',body:fd});if(!ur.ok){const uj=await ur.json().catch(()=>({}));throw new Error(typeof uj.detail==='string'?uj.detail:'error '+ur.status)}trfMsg=' - TRF saved'}catch(ue){trfMsg=' - but the TRF could not be saved ('+ue.message+'), add it again from the TRF page'}}
   toast((j.sheet==='not-configured'?'Saved here - the Google Sheet connection is not set up yet':'Sample added - sending to the New Samples sheet')+trfMsg);d.close();if(typeof loadNoTrfDate==='function')loadNoTrfDate()}catch(err){fail(err.message||'Could not add');b.disabled=false}};
 d.showModal()}
function openBulkAddSample(){
 const d=document.createElement('dialog');d.className='vu-dialog fu-dialog fu-bulkadd-dlg';document.body.append(d);d.addEventListener('close',()=>d.remove());
 d.innerHTML=`<div class="vu-dhead"><h3>Add samples (bulk)</h3><button type="button" class="secondary compact" data-close>Close</button></div><div class="vu-dbody">
  <p class="fu-note" style="margin-top:0">Add several samples at once from a spreadsheet — one row per patient, with every embryo tag for that patient listed together in the Embryo Tags column (comma-separated, e.g. E1, E2, E3).</p>
  <ol class="as-bulk-steps">
   <li><button type="button" class="secondary compact as-step-btn as-step-tmpl" id="asTmplBtn">⭳ Download template (.xlsx)</button><span class="as-hint">Column names must stay as given; row order doesn't matter.</span></li>
   <li><button type="button" class="secondary compact as-step-btn as-step-pick" id="asPickBtn">Choose filled sheet…</button><span class="as-hint" id="asFileName">No file chosen</span><input type="file" id="asXlsxFile" accept=".xlsx" hidden></li>
  </ol>
  <div id="asBulkResults"></div>
  <div class="fu-actions"><button type="button" class="primary" id="asGoXlsx" disabled>Add samples from this sheet</button></div>
  <p class="fu-note" id="asBulkErr" role="alert" style="color:#b3261e;font-weight:600;margin:12px 0 0"></p>
  ${typeof canEditResults==='function'&&canEditResults()?`<div class="as-notinit-wrap"><button type="button" class="secondary compact" id="asCheckIt">⚠ Check for samples stuck "already added" but missing from IT…</button><div id="asNotInIt"></div></div>`:''}
 </div>`;
 d.addEventListener('click',e=>{if(e.target===d||e.target.closest('[data-close]'))d.close()});
 d.querySelector('#asTmplBtn').onclick=()=>{location.href='/api/new-samples/bulk-template'};
 let file=null;
 const fileInput=d.querySelector('#asXlsxFile'),goBtn=d.querySelector('#asGoXlsx');
 d.querySelector('#asPickBtn').onclick=()=>fileInput.click();
 fileInput.onchange=()=>{file=fileInput.files[0]||null;d.querySelector('#asFileName').textContent=file?file.name:'No file chosen';goBtn.disabled=!file;d.querySelector('#asBulkResults').innerHTML='';d.querySelector('#asBulkErr').textContent=''};
 goBtn.onclick=async ev=>{if(!file)return;const b=ev.currentTarget,err=d.querySelector('#asBulkErr'),fail=m=>{err.textContent=m;toast(m)};err.textContent='';d.querySelector('#asBulkResults').innerHTML='';
  b.disabled=true;b.textContent='Adding…';
  try{const fd=new FormData();fd.append('file',file,file.name);const r=await fetch('/api/new-samples/bulk-xlsx',{method:'POST',body:fd});const j=await r.json().catch(()=>({}));if(r.status===401)throw new Error('Your session has expired - refresh the page and sign in again');if(!r.ok)throw new Error(typeof j.detail==='string'?j.detail:'Could not add (error '+r.status+')');
   const rows=(j.results||[]).map(res=>`<div class="as-bulk-row${res.ok?' as-bulk-ok':' as-bulk-bad'}"><b>${esc(res.sampleId)}</b><span>${res.ok?`Added · ${res.added} embryo row(s) ✓`:esc(res.error||'Failed')}</span></div>`).join('');
   d.querySelector('#asBulkResults').innerHTML=rows;
   const failed=j.failed||0;
   if(!failed){toast(`${j.added||0} sample(s) added — sending to the New Samples sheet`);if(typeof loadNoTrfDate==='function')loadNoTrfDate();fileInput.value='';file=null;d.querySelector('#asFileName').textContent='No file chosen'}
   else{fail(`${j.added||0} added, ${failed} failed — see the list below`);if(typeof loadNoTrfDate==='function')loadNoTrfDate()}
  }catch(ex){fail(ex.message||'Could not add')}
  b.disabled=false;b.textContent='Add samples from this sheet'};
 const checkBtn=d.querySelector('#asCheckIt');
 if(checkBtn)checkBtn.onclick=async()=>{
  const box=d.querySelector('#asNotInIt');
  checkBtn.disabled=true;box.innerHTML='<p class="fu-note">Checking against IT…</p>';
  try{
   const r=await fetch('/api/new-samples/not-in-it');const j=await r.json().catch(()=>({}));
   if(!r.ok)throw new Error(typeof j.detail==='string'?j.detail:'Could not check (error '+r.status+')');
   if(!j.count){box.innerHTML='<p class="fu-note">Nothing stuck - every locally-recorded sample is in IT.</p>';checkBtn.disabled=false;return}
   box.innerHTML=`<p class="fu-note"><b>${j.count}</b> sample(s) / <b>${j.embryoCount}</b> embryo row(s) recorded here but missing from IT:</p>
    <div class="as-notinit-list">${j.items.map(g=>`<label class="as-notinit-row"><input type="checkbox" class="as-ni-chk" value="${esc(g.sampleId)}" checked> <b>${esc(g.sampleId)}</b> · ${esc(g.patient)} · ${esc(g.embryos.join(', '))}<span class="as-hint"> — added ${esc(g.addedAt)} by ${esc(g.addedBy)}</span></label>`).join('')}</div>
    <div class="fu-actions"><button type="button" class="secondary compact" id="asNiRetry">Retry push to IT</button><button type="button" class="secondary compact" id="asNiClear">Clear (re-upload myself)</button></div>`;
   const selected=()=>[...box.querySelectorAll('.as-ni-chk:checked')].map(c=>c.value);
   box.querySelector('#asNiRetry').onclick=async ev=>{
    const ids=selected();if(!ids.length)return;
    const b=ev.currentTarget;b.disabled=true;b.textContent='Pushing…';
    try{
     const rr=await fetch('/api/new-samples/not-in-it/retry',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sampleIds:ids})});
     const jj=await rr.json().catch(()=>({}));
     if(!rr.ok)throw new Error(typeof jj.detail==='string'?jj.detail:'Push failed');
     toast(jj.pushed?`Pushed ${jj.pushed} sample(s) / ${jj.rows} row(s) to IT`:jj.message||'Nothing to push');
    }catch(ex){toast(ex.message||'Push failed')}
    checkBtn.disabled=false;checkBtn.click()};
   box.querySelector('#asNiClear').onclick=async ev=>{
    const ids=selected();if(!ids.length)return;
    if(!confirm(`Clear ${ids.length} sample(s) from the local record so they can be re-added from scratch? This never touches IT.`))return;
    const b=ev.currentTarget;b.disabled=true;b.textContent='Clearing…';
    try{
     const rr=await fetch('/api/new-samples/not-in-it/clear',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sampleIds:ids})});
     const jj=await rr.json().catch(()=>({}));
     if(!rr.ok)throw new Error(typeof jj.detail==='string'?jj.detail:'Clear failed');
     toast(`Cleared ${jj.removed} row(s) - ready to re-add`);
    }catch(ex){toast(ex.message||'Clear failed')}
    checkBtn.disabled=false;checkBtn.click()};
  }catch(ex){box.innerHTML=`<p class="fu-note" style="color:#b3261e">${esc(ex.message||'Could not check')}</p>`}
  checkBtn.disabled=false};
 d.showModal()}
function dlgEl(){let d=document.getElementById('fuDialog');if(!d){d=document.createElement('dialog');d.id='fuDialog';d.className='vu-dialog vu-dialog-wide fu-dialog';document.body.append(d);d.addEventListener('click',e=>{if(e.target===d||e.target.closest('[data-close]'))d.close()})}return d}
function openRecordDialog(f,after,focusLabel){
 const d=dlgEl(),om=outcomeMap(f),isNew=!!f._new,emb=f.embryos||[];
 d.innerHTML=`<div class="vu-dhead"><div><h3>${esc(f.patient||'Patient')}</h3><small>${esc(f.clinic||'')}${f.test?' · '+esc(f.test):''}${f.trfRef?' · '+esc(f.trfRef):''}</small></div><div>${isNew?'':chip(taskStatus(f))} <button type="button" class="secondary compact" data-close>Close</button></div></div>
 <div class="vu-dbody fu-body">
  <div class="fu-sum" id="fuSum"></div>
  <section class="fu-block"><div class="fu-block-head"><h4>Individual embryo outcomes</h4><small>Choose what happened to each embryo. Leave an embryo blank if nothing is known yet.</small>${isClient()?'<div class="fu-shareall"><span>Anderson sees the follow-up only for embryos you share.</span><button type="button" class="secondary compact" id="fuShareAll">Share all embryos</button></div>':''}</div><div id="fuEditor">${editorHtml(emb,om)}</div></section>
  <section class="fu-block"><div class="fu-block-head"><h4>Clinic contact &amp; follow-up</h4></div>
  <div class="fu-grid">
   <label class="fu-f"><span>Clinic contact person</span><input id="fuContact" value="${esc(f.contactName)}"></label>
   <label class="fu-f"><span>Follow-up email / phone</span><input id="fuDetail" value="${esc(f.contactDetail)}"></label>
   <label class="fu-f"><span>Expected transfer period</span><select id="fuPeriod"><option value="">—</option>${PERIODS.map(p=>`<option${f.expectedPeriod===p?' selected':''}>${p}</option>`).join('')}</select></label>
   <label class="fu-f"><span>Patient age</span><input id="fuAge" type="number" min="10" max="80" value="${f.age??''}"></label>
   ${needsConsent(f.month)?`<label class="fu-f"><span>Follow-up consent</span><select id="fuConsent"><option${f.consent!=='No'?' selected':''}>Yes</option><option${f.consent==='No'?' selected':''}>No</option></select></label>`:`<label class="fu-f"><span>Follow-up consent</span><span class="fu-consent-locked">Yes <small>(auto — legacy patient)</small></span><input type="hidden" id="fuConsent" value="Yes"></label>`}
  </div>
  <label class="fu-f fu-wide"><span>Follow-up note (calls, clinic replies)</span><textarea id="fuNote" rows="2">${esc(f.note)}</textarea></label></section>
  <div class="fu-actions">
   <button type="button" class="primary" data-act="save">Save outcomes</button>
   <button type="button" class="secondary" data-act="completed">Mark completed</button>
   ${needsConsent(f.month)?'<button type="button" class="secondary" data-act="not_applicable">Not applicable</button>':''}
   ${f.state&&!isNew?'<button type="button" class="secondary" data-act="reopen">Reopen</button>':''}
  </div>
 </div>`;
 const ed=d.querySelector('#fuEditor'),refreshSum=()=>{d.querySelector('#fuSum').innerHTML=sumCards(readEditor(ed))};
 refreshSum();wireEditor(ed,refreshSum,async card=>{
  const meta=isNew?{patient:f.patient,clinic:f.clinic,region:f.region,embryologist:f.embryologist,test:f.test,month:f.month,embryos:f.embryos,consent:'Yes'}:{};
  try{const j=await postSave({caseKey:f.caseKey,followup:meta,outcomes:[readCard(card)]});f._new=false;const om2=outcomeMap(j),o2=om2[norm(card.dataset.label)]||{};
   card.querySelector('.oe-hist').innerHTML=histHtml(o2.history);card.querySelector('.oe-hist-btn b').textContent=(o2.history||[]).length;
   const sv=card.querySelector('.oe-saved');sv.textContent='Saved ✓';setTimeout(()=>{sv.textContent=''},2500);refreshSum();if(after)after(j,true)}catch(err){toast(err.message||'Could not save')}},
  async(label,val)=>{try{const j=await postSave({caseKey:f.caseKey,share:{[label]:val}});(f.embryos||[]).forEach(x=>{if(norm(x.label)===norm(label))x.share=val});toast(val==='Yes'?`${label} shared with Anderson`:`${label} not shared`);if(after)after(j,true)}catch(err){toast(err.message||'Could not save')}});
 const sa=d.querySelector('#fuShareAll');if(sa)sa.onclick=async()=>{const share={};(f.embryos||[]).forEach(x=>{share[x.label]='Yes'});try{const j=await postSave({caseKey:f.caseKey,share});(f.embryos||[]).forEach(x=>{x.share='Yes'});d.querySelectorAll('.oe-share').forEach(l=>setShareUi(l,'Yes'));toast('All embryos shared with Anderson');if(after)after(j,true)}catch(err){toast(err.message||'Could not save')}};
 const collect=state=>{
  const meta={contactName:d.querySelector('#fuContact').value,contactDetail:d.querySelector('#fuDetail').value,expectedPeriod:d.querySelector('#fuPeriod').value,age:d.querySelector('#fuAge').value,consent:d.querySelector('#fuConsent').value,note:d.querySelector('#fuNote').value};
  if(isNew)Object.assign(meta,{patient:f.patient,clinic:f.clinic,region:f.region,embryologist:f.embryologist,test:f.test,month:f.month,embryos:f.embryos});
  if(state!==undefined)meta.state=state;
  return{caseKey:f.caseKey,followup:meta,outcomes:readEditor(ed)}};
 d.querySelector('.fu-actions').onclick=async e=>{const b=e.target.closest('[data-act]');if(!b)return;const act=b.dataset.act;
  const state=act==='save'?undefined:act==='reopen'?'':act;
  if(act==='not_applicable'&&!confirm('Mark this follow-up as not applicable?'))return;
  b.disabled=true;
  try{const j=await postSave(collect(state));toast('Follow-up saved');d.close();if(after)after(j)}catch(err){toast(err.message||'Could not save');b.disabled=false}};
 if(!d.open)d.showModal();
 if(focusLabel){const card=[...d.querySelectorAll('.oe-card')].find(c=>c.dataset.label===focusLabel);if(card){card.classList.add('oe-focus');setTimeout(()=>card.scrollIntoView({block:'center'}),60)}}}
async function postSave(body){
 const r=await fetch('/api/followups/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.detail||'Save failed');
 const i=FU.items.findIndex(x=>x.caseKey===j.caseKey),hidden=!(j.embryos&&j.embryos.length);if(hidden){if(i>=0)FU.items.splice(i,1)}else if(i>=0)FU.items[i]=j;else FU.items.unshift(j);return j}

// ---------------- Shared bits for the redesigned pages ----------------
const IC=(n,ext='png')=>`<img class="ico" src="/static/assets/icons/${n}.${ext}" alt="">`;
const SVG={heart:'<svg viewBox="0 0 24 24" width="30" height="30" fill="#e0457b"><path d="M12 21s-7.5-4.6-9.6-9.2C.9 8.4 2.7 5 6 5c2 0 3.4 1 4 2.2h4C14.600 6 16 5 18 5c3.300 0 5.100 3.400 3.600 6.800C19.500 16.400 12 21 12 21z"/></svg>'};
const TILES=[
 ['all','Total embryos','followup__total-embryos','Every embryo in your list','slate'],
 ['consent','With consent','followup__with-consent','Patient agreed to follow-up','amber'],
 ['recorded','Outcomes recorded','followup__outcomes-recorded','Embryos with a status entered','green'],
 ['pending','Still to record','followup__still-to-record','No outcome entered yet','blue'],
 ['completed','Completed','followup__completed','Final outcome known','teal'],
 ['na','No consent','followup__no-consent','Not followed up','grey']];
let bkQ='',bkKey='n',bkDir=-1,bkAll=false,clQ='',clAll=false,filtersOpen=false,dashHome=false,taskSort='patient',taskView='patient',viewChosen=false,taskEmb='',onlyNeeds=false,taskBranch='',statsPeriod='month';

// ---------------- Tasks (card queue) ----------------
function tasksHtml(){
 const mine=currentUser&&(currentUser.role==='client'||currentUser.role==='embryologist');if(mine&&!viewChosen)taskView='embryo';
 const embs=[...new Set(FU.items.map(f=>f.embryologist).filter(Boolean))].sort();
 const branches=mine?[...new Set(FU.items.map(f=>f.region||'').filter(Boolean))].sort():[];
 const useBranchFilter=mine&&branches.length>1;
 const items=FU.items.filter(f=>!taskEmb||f.embryologist===taskEmb).filter(f=>!useBranchFilter||!taskBranch||(f.region||'')===taskBranch).map(f=>({f,s:taskStatus(f)}));
 const emN=x=>(x.f.embryos||[]).length,recN=x=>{const om=outcomeMap(x.f);return(x.f.embryos||[]).filter(e=>om[norm(e.label)]?.status).length};
 const consent=x=>x.s!=='na',sum=(arr,fn)=>arr.reduce((t,x)=>t+fn(x),0);
 const cnt=k=>k==='all'?sum(items,emN):k==='consent'?sum(items.filter(consent),emN):k==='recorded'?sum(items.filter(consent),recN):k==='pending'?sum(items.filter(consent),x=>emN(x)-recN(x)):k==='completed'?sum(items.filter(x=>x.s==='completed'),emN):sum(items.filter(x=>x.s==='na'),emN);
 const keep=k=>x=>k==='all'||(k==='consent'&&consent(x))||(k==='recorded'&&consent(x)&&recN(x)>0)||(k==='pending'&&consent(x)&&recN(x)<emN(x))||(k==='completed'&&x.s==='completed')||(k==='na'&&x.s==='na');
 const q=taskQuery.trim().toLowerCase();
 if(!TILES.some(t=>t[0]===taskFilter))taskFilter='all';
 let list=items.filter(keep(taskFilter));
 if(q)list=list.filter(x=>`${x.f.patient} ${x.f.clinic} ${x.f.test} ${x.f.trfRef||''} ${x.f.contactName}`.toLowerCase().includes(q));
 const cmp={patient:(a,b)=>a.f.patient.localeCompare(b.f.patient),clinic:(a,b)=>a.f.clinic.localeCompare(b.f.clinic)}[taskSort];
 list=[...list].sort(cmp);
 const attention=items.filter(x=>x.s==='open'&&recN(x)<emN(x)).length;
 const tiles=TILES.map(([k,l,ic,help,tone])=>`<button type="button" class="st-tile st-${tone}${k===taskFilter?' on':''}" data-k="${k}">${IC(ic)}<span class="st-n">${cnt(k)}</span><span class="st-l">${l}</span><small>${help}</small></button>`).join('');
 const card=({f,s})=>{const om=outcomeMap(f),total=(f.embryos||[]).length,rec=(f.embryos||[]).filter(e=>om[norm(e.label)]?.status).length,detail=f.contactDetail||'';
  const link=/@/.test(detail)?`<a href="mailto:${esc(detail)}">${esc(detail)}</a>`:/\d{6,}/.test(detail.replace(/\D/g,''))?`<a href="tel:${esc(detail.replace(/[^\d+]/g,''))}">${esc(detail)}</a>`:esc(detail);
  return `<article class="tk tk-${s}" data-key="${esc(f.caseKey)}" tabindex="0" role="button">
   <div class="tk-top"><div><h3>${esc(f.patient)||'Patient'}</h3><p>${esc(f.clinic)||'—'}${f.test?` · ${esc(f.test)}`:''}</p></div>${chip(s)}</div>
   <div class="tk-grid">
    <div><small>Clinic contact</small><b>${esc(f.contactName)||'—'}</b><em>${link||''}</em></div>
   </div>
   <div class="tk-prog"><div class="tk-prog-bar"><i style="width:${total?rec/total*100:0}%"></i></div><span>${rec} of ${total} embryo${total===1?'':'s'} recorded</span></div>
   <div class="tk-foot"><span class="tk-ref">${esc(f.trfRef||f.caseKey)}</span></div>
  </article>`};
 const empty=FU.items.length?`<div class="tk-empty">${IC('stages-results__qc-pass')}<h3>Nothing here</h3><p>No tasks match this view.</p></div>`:`<div class="tk-empty">${IC('navigation__patient')}<h3>No follow-ups yet</h3><p>A task is created automatically when a TRF with follow-up consent is submitted, or when a team lead starts one from a patient page.</p></div>`;
 const embAll=items.flatMap(({f})=>{const om=outcomeMap(f);return(f.embryos||[]).map(e=>om[norm(e.label)]?.status?1:0)}),needN=embAll.filter(x=>!x).length;
 const hero=mine?``:`<div class="fu-hero"><div><h2>${attention?`${attention} patient${attention===1?'':'s'} with outcomes still to record`:'You are all caught up'}</h2><p>Ask each center what happened to the embryos after transfer, then record it with <b>Record outcome</b>.</p></div>${isStaff()?'<div class="hero-btns"><button type="button" class="hero-btn" id="fuFromSheet">＋ Add patients from the sheet</button></div>':''}</div>`;
 return `${mine?'<div class="fb-page">':''}${hero}
 <div class="st-tiles">${tiles}</div>
 <div class="tk-bar"><div class="seg-toggle" id="fuView"><button type="button" class="${taskView==='patient'?'on':''}" data-v="patient">By patient</button><button type="button" class="${taskView==='embryo'?'on':''}" data-v="embryo">By embryo</button></div><div class="search-wrap fu-search"><span>⌕</span><input id="fuSearch" type="search" placeholder="Search patient, center or contact…" value="${esc(taskQuery)}"></div>${useBranchFilter?`<label class="tk-sort">Branch <select id="fuBranch"><option value="">All branches</option>${branches.map(b=>`<option${taskBranch===b?' selected':''}>${esc(b)}</option>`).join('')}</select></label>`:''}${!mine&&embs.length>1?`<label class="tk-sort">Embryologist <select id="fuEmb"><option value="">All</option>${embs.map(n=>`<option${taskEmb===n?' selected':''}>${esc(n)}</option>`).join('')}</select></label>`:''}</div>
 ${taskView==='embryo'?embryoTable(list,mine,useBranchFilter):`<div class="tk-list">${list.map(card).join('')||empty}</div>`}${mine?'</div>':''}`}
function embryoTable(list,mine,showBranch){
 const rows=[];list.forEach(({f,s})=>{const om=outcomeMap(f);(f.embryos||[]).forEach(e=>{const o=om[norm(e.label)]||{};rows.push({f,s,e,o})})});
 const shown=rows.filter(r=>(!onlyNeeds||!r.o.status)&&(taskFilter!=='recorded'||!!r.o.status)&&(taskFilter!=='pending'||(!r.o.status&&r.s!=='na')));
 const tchip=(t,k)=>{const v=(t||{})[k];if(!v||!v.where)return'<span class="fu-os fu-os-none">—</span>';return v.where==='Not done'?'<span class="fu-os fu-os-none">Not done</span>':`<span class="fu-os">${v.where==='Anderson'?'Anderson':esc(v.lab||'Other lab')}${v.result?' · '+esc(v.result):''}</span>`};
 const shareChip=e=>e.share==='Yes'?'<span class="fu-share fu-share-yes">Shared</span>':e.share==='No'?'<span class="fu-share fu-share-no">Not shared</span>':'<span class="fu-share fu-share-unset">Not set</span>';
 // For a client-admin login whose patients span several branches, a Branch column tells them apart
 // better than the clinic name, which is just this login's own center repeated on every single row.
 // Test fills out a table that was otherwise mostly "Not recorded"/"Not set"; last-updated date/by
 // tell the client when the outcome was last touched and who did it (empty until one is recorded).
 if(mine)return `<div class="fu-table-wrap fu-tasks fb-table"><table class="fu-table"><thead><tr><th>Patient</th>${showBranch?'<th>Branch</th>':''}<th>Test</th><th>Embryo</th><th>PGT-A result</th><th>Outcome</th><th>Last updated</th><th>Last updated by</th><th>Shared with Anderson</th></tr></thead><tbody>${shown.map(({f,e,o})=>`<tr data-key="${esc(f.caseKey)}" data-emb="${esc(e.label)}"><td class="strong">${esc(f.patient)}</td>${showBranch?`<td>${esc(f.region)||'—'}</td>`:''}<td>${esc(f.test)||'—'}</td><td class="strong">${esc(e.label)}</td><td>${resChip(e.result)}</td><td>${statusChip(o.status)}</td><td>${o.at?fmtWhen(o.at):'—'}</td><td>${esc(o.by)||'—'}</td><td>${shareChip(e)}</td></tr>`).join('')||`<tr><td colspan="${showBranch?9:8}" class="chart-empty">No embryos to show.</td></tr>`}</tbody></table></div>`;
 return `<div class="fu-table-wrap fu-tasks"><table class="fu-table"><thead><tr><th>Patient</th><th>Embryo</th><th>PGT-A result</th><th>Outcome</th>${FURTHER_TESTING_ENABLED?'<th>TERA</th><th>NIPS</th>':''}</tr></thead><tbody>${shown.map(({f,s,e,o})=>`<tr data-key="${esc(f.caseKey)}" data-emb="${esc(e.label)}"><td class="strong">${esc(f.patient)}<small>${esc(f.clinic)}</small></td><td class="strong">${esc(e.label)}</td><td>${resChip(e.result)}</td><td>${statusChip(o.status)}</td>${FURTHER_TESTING_ENABLED?`<td>${tchip(o.tests,'tera')}</td><td>${tchip(o.tests,'nips')}</td>`:''}</tr>`).join('')||`<tr><td colspan="${FURTHER_TESTING_ENABLED?6:4}" class="chart-empty">No embryos to show.</td></tr>`}</tbody></table></div>`}

function wireTasks(root,redraw){
 const tg=root.querySelector('#fuView');if(tg)tg.onclick=e=>{const b=e.target.closest('[data-v]');if(!b)return;taskView=b.dataset.v;viewChosen=true;redraw()};
 const ef=root.querySelector('#fuEmb');if(ef)ef.onchange=()=>{taskEmb=ef.value;redraw()};
 const bf=root.querySelector('#fuBranch');if(bf)bf.onchange=()=>{taskBranch=bf.value;redraw()};
 const fs=root.querySelector('#fuFromSheet');if(fs)fs.onclick=()=>openSheetImport(redraw);
 root.querySelector('.st-tiles').onclick=e=>{const b=e.target.closest('[data-k]');if(!b)return;taskFilter=b.dataset.k;redraw()};
 const s=root.querySelector('#fuSearch');s.oninput=()=>{taskQuery=s.value;const pos=s.selectionStart;redraw();const n=root.querySelector('#fuSearch');n.focus();n.setSelectionRange(pos,pos)};
 const open=el=>{const f=FU.items.find(x=>x.caseKey===el.dataset.key);if(f)openRecordDialog(f,()=>redraw())};
 const list=root.querySelector('.tk-list');
 if(list){list.onclick=e=>{if(e.target.closest('a'))return;const t=e.target.closest('.tk');if(t)open(t)};list.onkeydown=e=>{if(e.key==='Enter'){const t=e.target.closest('.tk');if(t)open(t)}}}
 const tbl=root.querySelector('.fu-tasks');
 if(tbl)tbl.onclick=e=>{const tr=e.target.closest('tr[data-key]');if(!tr)return;const f=FU.items.find(x=>x.caseKey===tr.dataset.key);if(f)openRecordDialog(f,()=>redraw(),tr.dataset.emb)}}


// Team lead / admin: start follow-ups for all the patients listed under one embryologist in the sheet.
function openSheetImport(redraw){
 if(typeof cases==='undefined'||!cases.length){toast('Sheet data is still loading');return}
 const names=[...new Set(cases.map(c=>c.embryologist).filter(n=>n&&n!=='Not assigned'))].sort();
 const d=document.createElement('dialog');d.className='vu-dialog fu-dialog';document.body.append(d);d.addEventListener('close',()=>d.remove());
 const monthsOf=n=>[...new Set(cases.filter(c=>c.embryologist===n).flatMap(c=>(c.embryos||[]).map(recordMonth)).filter(m=>/^\d{4}-\d{2}$/.test(m)))].sort().reverse();
 d.innerHTML=`<div class="vu-dhead"><h3>Add patients from the sheet</h3><button type="button" class="secondary compact" data-close>Close</button></div><div class="vu-dbody"><p class="fu-note" style="margin-top:0">Lists every patient of the chosen embryologist in the follow-up queue, so they can open each embryo and fill in the outcome details. Patients already in the queue are skipped.</p>
 <div class="fu-grid"><label class="fu-f"><span>Embryologist</span><select id="siEmb"><option value="">Choose…</option>${names.map(n=>`<option>${esc(n)}</option>`).join('')}</select></label><label class="fu-f"><span>Month</span><select id="siMonth"><option value="">All months</option></select></label></div>
 <p id="siInfo" class="fu-note"></p><div class="fu-actions"><button type="button" class="primary" id="siGo" disabled>Add to follow-up</button></div></div>`;
 const pick=()=>{const n=d.querySelector('#siEmb').value,m=d.querySelector('#siMonth').value;return cases.filter(c=>c.embryologist===n&&(!m||(c.embryos||[]).some(e=>recordMonth(e)===m)))};
 d.querySelector('#siEmb').onchange=e=>{const n=e.target.value;d.querySelector('#siMonth').innerHTML='<option value="">All months</option>'+(n?monthsOf(n).map(m=>`<option value="${m}">${monthLabel(m)}</option>`).join(''):'');upd()};
 d.querySelector('#siMonth').onchange=()=>upd();
 const upd=()=>{const n=d.querySelector('#siEmb').value,list=n?pick():[],have=new Set(FU.items.map(f=>f.caseKey)),fresh=list.filter(c=>!have.has(c.id));d.querySelector('#siInfo').textContent=n?`${list.length} patient${list.length===1?'':'s'} found · ${fresh.length} new, ${list.length-fresh.length} already in the queue.`:'';d.querySelector('#siGo').disabled=!fresh.length};
 d.querySelector('#siGo').onclick=async ev=>{const b=ev.currentTarget;b.disabled=true;
  const items=pick().map(c=>{const emb=resolvedEmbryos(c).map(r=>{const id=resultIdentity(r);return{label:id.patient?`${id.patient}-${id.embryo}`:id.embryo,result:RESULT_NAME[conclusionClass(r)]||'No result'}}).filter(x=>x.label);
   const month=(c.embryos||[]).map(recordMonth).find(m=>/^\d{4}-\d{2}$/.test(m))||'';
   return{caseKey:c.id,followup:{patient:c.patient,clinic:c.client||'',region:c.region||'',embryologist:c.embryologist||'',test:c.test||'',month,embryos:emb.length?emb:Array.from({length:c.samples||0},(_,i)=>({label:`Embryo ${i+1}`,result:'No result'})),dueDate:today()}}});
  try{const r=await fetch('/api/followups/bulk',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({items})});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.detail||'Failed');await loadFollowups(true);toast(`${j.created} patient${j.created===1?'':'s'} added`);d.close();redraw()}catch(err){fail(err.message||'Could not add');b.disabled=false}};
 d.showModal()}
const RESULT_NAME={Normal:'Euploid',Abnormal:'Aneuploid',Mosaic:'Mosaic',Inconclusive:'Inconclusive'};


// Click on the TERA / NIPS chip: every embryo it was done on, at Anderson or at other labs (with the lab name).
function openTestList(k,label,rows){
 const done=rows.filter(r=>['Anderson','Other lab'].includes(r.tests?.[k]?.where));
 let f='all';const d=dlgEl();d.classList.add('vu-dialog-wide');
 const draw=()=>{const list=done.filter(r=>f==='all'||(f==='Anderson'?r.tests[k].where==='Anderson':r.tests[k].where==='Other lab'));
  const nA=done.filter(r=>r.tests[k].where==='Anderson').length,nO=done.length-nA;
  d.innerHTML=`<div class="vu-dhead"><h3>${label} · ${done.length} embryo${done.length===1?'':'s'}</h3><button type="button" class="secondary compact" data-close>Close</button></div><div class="vu-dbody"><div class="seg-toggle" id="ftTog" style="margin-bottom:12px">${[['all',`All (${done.length})`],['Anderson',`At Anderson (${nA})`],['Other lab',`At other labs (${nO})`]].map(([v,l])=>`<button type="button" class="${f===v?'on':''}" data-v="${v}">${l}</button>`).join('')}</div>
  <div class="fu-table-wrap emb-list-wrap"><table class="fu-table"><thead><tr><th>#</th><th>Patient</th><th>Embryo</th><th>Client</th><th>Done at</th>${k==='tera'?'<th>Biopsy time</th>':''}<th>Date</th><th>Result</th><th>Details</th></tr></thead><tbody>${list.map((r,i)=>{const t=r.tests[k];return `<tr><td>${i+1}</td><td class="strong">${esc(r.f.patient)}</td><td class="strong">${esc(r.label)}</td><td>${esc(r.f.clinic)}</td><td>${t.where==='Anderson'?'<span class="fu-os">Anderson</span>':`<span class="fu-os fu-os-lab">${esc(t.lab||'Another lab')}</span>`}</td>${k==='tera'?`<td>${esc(t.biopsyTime||'—')}</td>`:''}<td>${fmtDate(t.date)}</td><td>${t.result?esc(t.result):'—'}</td><td>${esc(t.note||'')}</td></tr>`}).join('')||'<tr><td colspan="9" class="chart-empty">Nothing here.</td></tr>'}</tbody></table></div></div>`;
  d.querySelector('#ftTog').onclick=e=>{const b=e.target.closest('[data-v]');if(!b)return;f=b.dataset.v;draw()}};
 draw();if(!d.open)d.showModal()}

// Click a journey stage tile ("Transferred", "Live birth", ...): every embryo contributing to that
// count, with an Excel export of exactly that list.
function openStageList(label,list){
 const d=dlgEl();d.classList.add('vu-dialog-wide');
 d.innerHTML=`<div class="vu-dhead"><div><h3>${esc(label)} · ${list.length} embryo${list.length===1?'':'s'}</h3></div><div class="vu-dhead-actions"><button type="button" class="secondary compact" id="stageExport">⬇ Export to Excel</button><button type="button" class="secondary compact" data-close>Close</button></div></div>
 <div class="vu-dbody"><div class="fu-table-wrap emb-list-wrap"><table class="fu-table"><thead><tr><th>#</th><th>Patient</th><th>Embryo</th><th>Client</th><th>Embryologist</th><th>Month</th><th>Status</th><th>Result</th></tr></thead><tbody>${list.map((r,i)=>`<tr><td>${i+1}</td><td class="strong">${esc(r.f.patient)}</td><td class="strong">${esc(r.label)}</td><td>${esc(r.f.clinic||'—')}</td><td>${esc(r.f.embryologist||'—')}</td><td>${r.f.month?esc(monthLabel(r.f.month)):'—'}</td><td>${esc(r.status||'—')}</td><td>${esc(r.result||'—')}</td></tr>`).join('')||'<tr><td colspan="8" class="chart-empty">Nothing here.</td></tr>'}</tbody></table></div></div>`;
 d.querySelector('#stageExport').onclick=async ev=>{
  const btn=ev.currentTarget,stamp=new Date().toISOString().slice(0,10),slug=label.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'');
  const headers=['Patient','Embryo','Client','Embryologist','Month','Status','Result'];
  const body=list.map(r=>[r.f.patient||'',r.label||'',r.f.clinic||'',r.f.embryologist||'',r.f.month?monthLabel(r.f.month):'',r.status||'',r.result||'']);
  btn.disabled=true;
  try{
   if(typeof loadXlsxLib==='function'&&typeof XLSX==='undefined')await loadXlsxLib();
   if(typeof XLSX!=='undefined'){const wb=XLSX.utils.book_new(),ws=XLSX.utils.aoa_to_sheet([headers,...body]);XLSX.utils.book_append_sheet(wb,ws,label.slice(0,28));XLSX.writeFile(wb,`${slug}-${stamp}.xlsx`)}
   else downloadRegistry('excel',{headers,rows:body},slug)
  }catch(err){downloadRegistry('excel',{headers,rows:body},slug)}
  finally{btn.disabled=false}
 };
 if(!d.open)d.showModal()}

// ---------------- Dashboard ----------------
function embryoRows(){
 const out=[];
 FU.items.forEach(f=>{if(f.consent==='No'||f.state==='not_applicable')return;const om=outcomeMap(f);
  (f.embryos||[]).forEach(e=>{const result=e.result||'No result';
   out.push({f,label:e.label,result,status:om[norm(e.label)]?.status||'',tests:om[norm(e.label)]?.tests||{},age:ageGroup(f.age),mosaic:result==='Mosaic'?mosaicLevel(karyotypeFor(f.caseKey,e.label)):''})})});
 return out}
// Raw Karyotype (MWF) string for one follow-up embryo, looked up from the live registry by the same
// patient-embryo label used when the follow-up snapshot was built - the snapshot only keeps the plain
// result name ("Mosaic"), not the karyotype detail needed to grade it low/high/complex.
function karyotypeFor(caseKey,label){
 if(typeof cases==='undefined'||!cases.length)return'';
 const c=cases.find(c=>c.id===caseKey);
 if(!c)return'';
 const r=resolvedEmbryos(c).find(r=>{const id=resultIdentity(r);return(id.patient?`${id.patient}-${id.embryo}`:id.embryo)===label});
 return r?field(r,['karyotype mwf']):''}
// Mosaic severity per the lab's convention: 1-2 percentages present with none 51% or over is Low
// level; 1-2 percentages with any one 51% or over is High level; more than 2 percentages present
// (regardless of their values) is Complex mosaic.
function mosaicLevel(k){
 const pcts=[...String(k||'').matchAll(/~?\s*(\d+(?:\.\d+)?)\s*%/g)].map(m=>+m[1]);
 if(!pcts.length)return'';
 if(pcts.length>2)return'Complex';
 return pcts.some(p=>p>=51)?'High':'Low'}
const pct=(n,d)=>d?`${(n/d*100).toFixed(1)}%`:'—';
const ring=(n,d,color)=>{const p=d?n/d:0,r=34,c=2*Math.PI*r;return `<svg class="ring" viewBox="0 0 84 84" width="84" height="84"><circle cx="42" cy="42" r="${r}" fill="none" stroke="#e8efee" stroke-width="9"/>${p>0?`<circle cx="42" cy="42" r="${r}" fill="none" stroke="${color}" stroke-width="9" stroke-linecap="round" stroke-dasharray="${(c*p).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 42 42)"/>`:''}<text x="42" y="47" text-anchor="middle" font-size="15" font-weight="700" fill="#17302f">${d?Math.round(p*100)+'%':'—'}</text></svg>`};
const OS_COLOR={'Not transferred':'#9aa6a0','Transferred':'#3b8fd0','Implantation successful':'#14b8a6','Implantation unsuccessful':'#e57373','Clinical pregnancy':'#7c5cbf','Miscarriage':'#d12f2f','Live birth':'#1f8a52','Outcome unknown':'#6b766f','':'#dfe6e4'};
const tileGrid=(segs,total)=>`<div class="tg">${segs.map(([n,col,l])=>`<div class="tg-t${n?'':' zero'}" style="--c:${col}"><strong>${n}</strong><span>${esc(l)}</span><em>${total?Math.round(n/total*100)+'% of '+total:'—'}</em></div>`).join('')}</div>`;
const donut=(segs,center,sub)=>{const tot=segs.reduce((s,x)=>s+x[0],0),r=52,c=2*Math.PI*r;let off=0;
 const arcs=tot?segs.filter(x=>x[0]).map(([n,col,l])=>{const len=n/tot*c,el=`<circle cx="70" cy="70" r="${r}" fill="none" stroke="${col}" stroke-width="22" stroke-dasharray="${Math.max(len-1.5,0.5).toFixed(2)} ${(c-len+1.5).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" transform="rotate(-90 70 70)"><title>${esc(l)}: ${n}</title></circle>`;off+=len;return el}).join(''):'';
 return `<svg class="dn" viewBox="0 0 140 140" width="150" height="150"><circle cx="70" cy="70" r="${r}" fill="none" stroke="#eef2f1" stroke-width="22"/>${arcs}<text x="70" y="68" text-anchor="middle" font-size="26" font-weight="700" fill="#17302f" font-family="Lora,serif">${center}</text><text x="70" y="86" text-anchor="middle" font-size="10.5" fill="#76868a">${sub}</text></svg>`};
function dashHtml(){
 const all=embryoRows();
 const opts=k=>[...new Set(all.map(r=>k==='age'?r.age:k==='result'?r.result:k==='month'?r.f.month:r.f[k]).filter(Boolean))];
 const sorted={month:opts('month').sort().reverse(),clinic:opts('clinic').sort(),region:opts('region').sort(),embryologist:opts('embryologist').sort(),test:opts('test').sort(),age:AGE_ORDER.filter(a=>opts('age').includes(a)),result:opts('result').sort()};
 const sel=(k,label,fmt=v=>v)=>`<label class="db-f"><span>${label}</span><select data-flt="${k}"${flt[k]?' class="on"':''}><option value="">All</option>${sorted[k].map(v=>`<option value="${esc(v)}"${flt[k]===v?' selected':''}>${esc(fmt(v))}</option>`).join('')}</select></label>`;
 const rows=all.filter(r=>(!flt.month||r.f.month===flt.month)&&(!flt.clinic||r.f.clinic===flt.clinic)&&(!flt.region||r.f.region===flt.region)&&(!flt.embryologist||r.f.embryologist===flt.embryologist)&&(!flt.test||r.f.test===flt.test)&&(!flt.age||r.age===flt.age)&&(!flt.result||r.result===flt.result));
 const inSet=l=>rows.filter(r=>l.includes(r.status)),tr=inSet(TRANSFERRED),im=inSet(IMPLANTED),cp=inSet(CLINICAL),mc=inSet(['Miscarriage']),lb=inSet(['Live birth']),recorded=rows.filter(r=>r.status).length;
 const patients=new Set(rows.map(r=>r.f.caseKey)).size,filtersOn=Object.values(flt).some(Boolean);
 const LBL={month:'Month',clinic:'Center',region:'Region',embryologist:'Embryologist',test:'Test',age:'Age',result:'Result'},nOn=Object.values(flt).filter(Boolean).length,chips=Object.entries(flt).filter(([,v])=>v).map(([k,v])=>`<span class="db-chip">${LBL[k]}: <b>${esc(k==='month'?monthLabel(v):v)}</b><button type="button" data-x="${k}" aria-label="Remove filter">×</button></span>`).join('');
 const rate=(label,n,d,color,sub,help)=>{const p=d?n/d*100:0;return `<article class="db-rate2" style="--c:${color}"><small>${label}</small><div class="rt-n"><strong>${d?Math.round(p)+'<sup>%</sup>':'—'}</strong></div><div class="rt-bar"><i style="width:${p}%"></i></div><p><b>${n}</b> of ${d} ${sub}</p></article>`};
 const stages=[['Embryos tracked',rows,IC('journey__embryos-tracked'),'#0a7180'],['Transferred',tr,IC('journey__transferred'),'#3b8fd0'],['Implantation positive',im,IC('journey__implantation'),'#14b8a6'],['Clinical pregnancy',cp,IC('journey__clinical-pregnancy'),'#7c5cbf'],['Live birth',lb,IC('journey__live-birth'),'#1f8a52']];
 window._stageRows=stages;
 const journey=stages.map(([l,list,ic,col],i)=>`<div class="jy jy-click" data-stage="${i}" tabindex="0" role="button" aria-label="${esc(l)} · click to list these embryos" style="--c:${col}"><div class="jy-ic">${ic}</div><strong>${list.length}</strong><span>${l}</span>${i?`<em>${pct(list.length,stages[i-1][1].length)} of ${stages[i-1][0].toLowerCase()}</em>`:`<em>${patients} patient${patients===1?'':'s'}</em>`}</div>${i<stages.length-1?'<div class="jy-arrow">›</div>':''}`).join('');
 const order=[...STATUSES,''],mix=order.map(s=>[s,rows.filter(r=>r.status===s).length]);
 const cntOf=s=>rows.filter(r=>r.status===s).length,stageCard=(title,list,sub,note)=>{const segs=list.map(s=>[cntOf(s),OS_COLOR[s],s]),tot=segs.reduce((t,x)=>t+x[0],0);return `<article class="db-card"><h3>${title} <small>${sub}</small></h3>${tileGrid(segs,tot)}${note?`<p class="dn-wait">${note}</p>`:''}</article>`};
 const unknownN=cntOf('Outcome unknown'),noOutN=rows.filter(r=>!r.status).length;
 const furtherCard=(k,label)=>{const g=w=>rows.filter(r=>(r.tests?.[k]?.where||'')===w).length,an=g('Anderson'),ot=g('Other lab'),nd=g('Not done'),nr=rows.length-an-ot-nd,labs={};rows.forEach(r=>{const t=r.tests?.[k];if(t?.where==='Other lab'&&t.lab)labs[t.lab]=(labs[t.lab]||0)+1});
  const seg=[[an,'#0a7180','Done at Anderson'],[ot,'#e08a1e','Done at other labs'],[nd,'#9aa6a0','Not done']],done=an+ot,tot=an+ot+nd;
  return `<article class="db-card db-further"><h3>${label} <small>after PGT-A</small></h3>${tileGrid(seg,tot)}<p class="dn-wait"><b>${nr}</b> of ${rows.length} embryos not recorded yet.</p>${Object.keys(labs).length?`<p class="db-labs">Other labs: ${Object.entries(labs).sort((a,b)=>b[1]-a[1]).map(([l,n])=>`<b>${esc(l)}</b> (${n})`).join(', ')}</p>`:''}</article>`};
 const isEmb=currentUser&&currentUser.role==='client';
 const isEmbRole=currentUser&&currentUser.role==='embryologist';
 const clinicQuickSel=isEmbRole&&sorted.clinic.length>1?`<select class="db-quick-clinic${flt.clinic?' on':''}" data-flt="clinic" aria-label="Filter by centre"><option value="">All centres</option>${sorted.clinic.map(v=>`<option value="${esc(v)}"${flt.clinic===v?' selected':''}>${esc(v)}</option>`).join('')}</select>`:'';
 const P=(n,d)=>d?Math.round(n/d*100):null;
 const byM=new Map();rows.forEach(r=>{const m=r.f.month||'';if(!/^\d{4}-\d{2}$/.test(m))return;const x=byM.get(m)||{m,n:0,tr:0,im:0,cp:0,lb:0,st:{}};x.n++;if(TRANSFERRED.includes(r.status)){x.tr++;x.st[r.status]=(x.st[r.status]||0)+1}if(IMPLANTED.includes(r.status))x.im++;if(CLINICAL.includes(r.status))x.cp++;if(r.status==='Live birth')x.lb++;byM.set(m,x)});
 const ms=[...byM.values()].sort((x,y)=>x.m.localeCompare(y.m));
 // headline cards with change against the previous month that has transfers
 const withTr=ms.filter(x=>x.tr>0),cur=withTr[withTr.length-1],prv=withTr[withTr.length-2];
 const delta=(f)=>{if(!cur||!prv)return '';const d=f(cur)-f(prv);if(!isFinite(d)||Math.abs(d)<0.5)return `<em class="dl flat">no change vs ${monthLabel(prv.m)}</em>`;return `<em class="dl ${d>0?'up':'down'}">${d>0?'▲':'▼'} ${Math.abs(Math.round(d))} pts vs ${monthLabel(prv.m)}</em>`};
 const kp=(label,n,d,col,fn)=>`<article class="kp" style="--c:${col}"><small>${label}</small><strong>${d?P(n,d)+'<sup>%</sup>':'—'}</strong><span>${n} of ${d}</span>${fn?delta(fn):''}</article>`;
 const kpis=kp('Live-birth rate',lb.length,tr.length,'#1f8a52',x=>x.tr?x.lb/x.tr*100:0)+kp('Clinical pregnancy',cp.length,tr.length,'#7c5cbf',x=>x.tr?x.cp/x.tr*100:0)+kp('Implantation',im.length,tr.length,'#14b8a6',x=>x.tr?x.im/x.tr*100:0)+kp('Transferred',tr.length,rows.length,'#3b8fd0',x=>x.n?x.tr/x.n*100:0)+kp('Outcomes recorded',recorded,rows.length,'#0a7180',null);
 const gauge=(label,n,d,col,fn)=>{const p=d?n/d:0,R=60,L=Math.PI*R,dash=`${(L*p).toFixed(1)} ${L.toFixed(1)}`;
  return `<div class="gg" style="--c:${col}"><svg viewBox="0 0 150 90" width="100%" class="gg-svg"><path d="M15,80 A60,60 0 0 1 135,80" fill="none" stroke="#e6eeed" stroke-width="14" stroke-linecap="round"/>${p>0?`<path d="M15,80 A60,60 0 0 1 135,80" fill="none" stroke="${col}" stroke-width="14" stroke-linecap="round" stroke-dasharray="${dash}"/>`:''}<text x="75" y="74" text-anchor="middle" font-size="30" font-weight="700" fill="#17302f" font-family="Lora,serif">${d?Math.round(p*100)+'%':'—'}</text></svg><b>${label}</b><span>${n} of ${d}</span></div>`};
 const gauges=`<div class="gg-row">${gauge('Transfer rate',tr.length,rows.length,'#3b8fd0',x=>x.n?x.tr/x.n*100:0)}${gauge('Implantation rate',im.length,tr.length,'#14b8a6',x=>x.tr?x.im/x.tr*100:0)}${gauge('Clinical pregnancy rate',cp.length,tr.length,'#7c5cbf',x=>x.tr?x.cp/x.tr*100:0)}${gauge('Miscarriage rate',mc.length,cp.length,'#d12f2f',null)}${gauge('Live-birth rate',lb.length,tr.length,'#1f8a52',x=>x.tr?x.lb/x.tr*100:0)}</div>`;
 // Plain-language outcome groups for the transferred embryos: one bar per month (or per client).
 const OC=[[['Live birth'],'Live birth','#0a3f47','#fff'],[['Clinical pregnancy'],'Pregnancy','#23898a','#fff'],[['Implantation successful'],'Implanted','#74c6c0','#0b2f35'],[['Implantation unsuccessful','Miscarriage'],'Not successful','#8d9a9f','#fff'],[['Transferred'],'Awaiting result','#dfe5e6','#33474e']];
 const ocCnt=(x,keys)=>keys.reduce((t,k)=>t+(x.st[k]||0),0),ocPl=n=>`${n} embryo${n===1?'':'s'}`;
 const monthTxt=m=>monthLabel(m).replace(' 20',' \u2019');
 // Month by month: one ring (donut) per month - what happened to that month's transferred embryos.
 const donut=x=>{const R=38,C=2*Math.PI*R,gap=x.tr>1?2:0;let off=0;const segs=OC.filter(([k])=>ocCnt(x,k)).map(([k,l,col])=>{const n=ocCnt(x,k),len=n/x.tr*C;const seg=`<circle cx="50" cy="50" r="${R}" fill="none" stroke="${col}" stroke-width="14" stroke-dasharray="${Math.max(len-gap,0.5).toFixed(2)} ${(C-Math.max(len-gap,0.5)).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}"/>`;off+=len;return seg}).join('');
  return `<svg viewBox="0 0 100 100" class="dn-svg" aria-hidden="true"><circle cx="50" cy="50" r="${R}" fill="none" stroke="#eef2f2" stroke-width="14"/><g transform="rotate(-90 50 50)">${segs}</g><text x="50" y="52" text-anchor="middle" font-size="22" font-weight="700" fill="#17302f" font-family="Lora,serif">${x.tr}</text><text x="50" y="65" text-anchor="middle" font-size="7.5" fill="#76868a">transferred</text></svg>`};
 const monthTip=x=>[`${monthLabel(x.m)} \u00b7 ${ocPl(x.tr)} transferred`,...OC.filter(([k])=>ocCnt(x,k)).map(([k,l])=>`${l}|${ocCnt(x,k)} of ${x.tr} (${Math.round(ocCnt(x,k)/x.tr*100)}%)`)].join('~');
 const mpts=ms.filter(x=>x.tr>0).slice(-6);
 const mmax=Math.max(1,...mpts.map(x=>x.tr)),MM=[['Transferred','tr','#8a9296'],['Implanted','im','#2a9d9a'],['Live birth','lb','#0c4f57']];
 const trend=!mpts.length?'<div class="chart-empty">This chart appears once embryo transfers have been recorded.</div>':`<p class="oc-explain">How many embryos were transferred, how many implanted, and how many ended in a live birth. All months use the same scale.</p>${mpts.map(x=>`<section class="mm-month" data-tip="${esc([`${monthLabel(x.m)}`,...MM.map(([l,k])=>`${l}|${x[k]}`)].join('~'))}" tabindex="0"><h4>${esc(monthTxt(x.m))}</h4>${MM.map(([l,k,col])=>`<div class="mm-row"><span class="mm-l">${l}</span><div class="mm-track"><i style="width:${x[k]/mmax*100}%;background:${col}"></i></div><b class="mm-n">${x[k]}</b></div>`).join('')}</section>`).join('')}`;
 // Client by client: the counts are small (often under ten transfers), where a stacked bar cannot be
 // read - exact numbers, with one bar for the rate so clinics stay comparable at a glance.
 const byC=new Map();rows.forEach(r=>{if(!TRANSFERRED.includes(r.status))return;const k=r.f.clinic||'\u2014',x=byC.get(k)||{label:k,tr:0,im:0,lb:0};x.tr++;if(IMPLANTED.includes(r.status))x.im++;if(r.status==='Live birth')x.lb++;byC.set(k,x)});
 const cpts=[...byC.values()].sort((x,y)=>y.tr-x.tr).slice(0,10);
 const clientTrend=!cpts.length?'<div class="chart-empty">No transfers recorded for any client yet.</div>':`<p class="oc-explain">For each center: embryos transferred, how many implanted, and how many reached a live birth. The rate is implanted out of transferred.</p><div class="ocm-wrap"><table class="ocm"><thead><tr><th>Center</th><th class="num">Transferred</th><th class="num">Implanted</th><th class="num">Live births</th><th class="ocm-rate">Implantation rate</th></tr></thead><tbody>${cpts.map(x=>{const pc=P(x.im,x.tr);return `<tr><td class="ocm-name" title="${esc(x.label)}">${esc(x.label)}</td><td class="num">${x.tr}</td><td class="num">${x.im}</td><td class="num">${x.lb}</td><td><span class="ocr"><span class="ocr-track"><i style="width:${pc||0}%"></i></span><b>${pc===null?'\u2014':pc+'%'}</b></span></td></tr>`}).join('')}</tbody></table></div>`;
 const cmap=new Map();rows.forEach(r=>{const k=r.f.clinic||'—',x=cmap.get(k)||{k,n:0,rec:0,tr:0,im:0,lb:0};x.n++;if(r.status)x.rec++;if(TRANSFERRED.includes(r.status))x.tr++;if(IMPLANTED.includes(r.status))x.im++;if(r.status==='Live birth')x.lb++;cmap.set(k,x)});
 const clients=[...cmap.values()].sort((x,y)=>y.n-x.n);
 const attn=[...clients].map(x=>({...x,w:x.n-x.rec})).filter(x=>x.w>0).sort((x,y)=>y.w-x.w).slice(0,6);
 const attention=attn.length?`<ul class="at">${attn.map(x=>`<li data-clinic="${esc(x.k)}"><span class="at-n">${esc(x.k)}</span><div class="at-bar"><i style="width:${x.n?x.rec/x.n*100:0}%"></i></div><b>${x.w}</b><small>waiting</small></li>`).join('')}</ul>`:'<div class="chart-empty">Every embryo has an outcome. Nothing is waiting.</div>';
 const cq=clQ.trim().toLowerCase(),cl=clients.filter(x=>!cq||x.k.toLowerCase().includes(cq)),shownC=cq||clAll?cl:cl.slice(0,10);
 const clientTable=`<div class="fu-table-wrap"><table class="fu-table cl"><thead><tr><th>Client</th><th>Embryos</th><th>Outcomes recorded</th><th>Transferred</th><th>Implantation</th><th>Live birth</th></tr></thead><tbody>${shownC.map(x=>`<tr data-clinic="${esc(x.k)}"><td class="strong">${esc(x.k)}</td><td>${x.n}</td><td><div class="cl-bar"><i style="width:${x.n?x.rec/x.n*100:0}%"></i></div><small>${x.rec} of ${x.n}</small></td><td>${x.tr}</td><td>${x.tr?P(x.im,x.tr)+'%':'—'}</td><td>${x.tr?P(x.lb,x.tr)+'%':'—'}</td></tr>`).join('')||'<tr><td colspan="6" class="chart-empty">No client matches.</td></tr>'}</tbody></table></div>${!cq&&cl.length>10?`<div style="text-align:center;margin-top:10px"><button type="button" class="secondary compact" id="clAllBtn">${clAll?'Show top 10':`Show all ${cl.length} clients`}</button></div>`:''}<p class="fu-note" style="margin:8px 0 0">Click a client to filter the whole dashboard to it.</p>`;
 const ftChip=(k,label)=>{const an=rows.filter(r=>r.tests?.[k]?.where==='Anderson').length,ot=rows.filter(r=>r.tests?.[k]?.where==='Other lab').length;return `<button type="button" class="ft" data-ft="${k}" title="Click to list the embryos"><b>${label}</b><span><strong>${an+ot}</strong> done</span><small>${an} at Anderson · ${ot} at other labs</small><i class="ft-go">View list ›</i></button>`};
 window._ftRows=rows;
 // Embryologist-wise counts: which Anderson embryologists handled this center's own embryos
 // (cross-centre embryologist logins already see only their own work, so this adds nothing for them).
 const embGrp=new Map();rows.forEach(r=>{const k=r.f.embryologist||'—',x=embGrp.get(k)||{k,patients:new Set(),n:0,t:0,i:0,p:0,l:0};x.patients.add(r.f.caseKey);x.n++;if(TRANSFERRED.includes(r.status))x.t++;if(IMPLANTED.includes(r.status))x.i++;if(CLINICAL.includes(r.status))x.p++;if(r.status==='Live birth')x.l++;embGrp.set(k,x)});
 const embList=[...embGrp.values()].sort((a,b)=>b.n-a.n);
 // The mm-month bar-group (one section of 3 full-width bars per embryologist) was mostly empty,
 // zero-width bars whenever outcomes haven't been recorded yet - a single compact horizontal bar
 // per embryologist (same style as the team login's "Top embryologists" chart, .hb-* classes),
 // scaled by embryo volume, with outcome counts as a plain-text subline, reads fine either way.
 // A real vertical bar chart (renderVerticalBarChart, app.js - the same one "Region-wise samples"
 // on the team login's Overview page uses), not another hand-rolled list - embGrp has the numbers,
 // the chart itself is drawn into #embVbarChart by wireDash() once this HTML is actually in the DOM.
 window._embChartEntries=embList.map(x=>[x.k,x.n]);
 const embChart=!embList.length?'<div class="chart-empty">No embryologist recorded yet.</div>':`<p class="oc-explain">Embryos handled by each embryologist, with outcomes recorded so far.</p><div class="chart-container" id="embVbarChart"></div>`;
 return `<div class="db-h-row"><h3 class="db-h">The journey of the embryos</h3><div class="db-h-tools">${clinicQuickSel}${chips}${nOn?'<button type="button" class="db-fclear" id="fuClear">Clear all</button>':''}<button type="button" class="db-ftoggle db-addsample" id="fuAddSample"><b class="db-plus">+</b><span>Add sample</span></button><button type="button" class="db-ftoggle${filtersOpen?' on':''}" id="fuFToggle" aria-expanded="${filtersOpen}">${IC('navigation__filter','svg')}<span>Filters</span>${nOn?`<b>${nOn}</b>`:''}<i>${filtersOpen?'▴':'▾'}</i></button></div>
 <div class="db-pop"${filtersOpen?'':' hidden'}><div class="db-pop-head"><b>Filter the dashboard</b><button type="button" class="secondary compact" id="fuFClose">Done</button></div><div class="db-pop-grid">${sel('month','Month',monthLabel)}${sel('clinic','Center')}${sel('region','Region')}${sel('embryologist','Embryologist')}${sel('test','Test')}${sel('age','Age group')}${sel('result','Embryo result')}</div>${nOn?'<button type="button" class="db-fclear" id="fuClear2">Clear all filters</button>':''}</div>
</div>
 <div class="journey">${journey}</div>
 ${gauges}
 <div class="${isEmb?'mk2 mk2-one':'db-two db-two-eq'}"><article class="db-card"><h3>Month by month <small>${isEmb?'your embryos':filtersOn&&flt.clinic?esc(flt.clinic):'all clients together'}</small></h3>${trend}</article>${isEmb?'':`<article class="db-card"><h3>Client by client <small>top 10 by transfers</small></h3>${clientTrend}</article>`}
</div>
 ${isEmbRole?'':`<article class="db-card"><h3>By embryologist <small>who handled these embryos</small></h3>${embChart}</article>`}
</div>`}
// Monthly Trends: every month's (or year's) patient, embryo, QC and result counts, plus an
// embryologist-wise breakdown, consolidated on one screen for management review - deliberately
// independent of follow-up/outcome tracking data (see trendRows, sourced from /api/my-embryos).
// Its own nav page (renderMonthlyTrends, below), separate from both Embryo tracking and Outcomes.
// Every period is shown at once (not one-at-a-time like the team login's Run summary), because a
// manager comparing months needs them side by side. An Excel and a PDF (browser print) download of
// exactly what's on screen - both tables - are offered too.
let trkItems=[],trendsEmbMonth='';
function monthKeyFromDMY(s){const m=/^(\d{2})-(\d{2})-(\d{4})$/.exec(s||'');return m?`${m[3]}-${m[2]}`:''}
function trendRows(){
 return trkItems.map(i=>({i,month:monthKeyFromDMY(i.received),result:i.result,
  mosaic:i.result==='Mosaic'?mosaicLevel(i.karyotype):'',
  embryologist:i.embryologist||'Not assigned',
  patient:(i.caseId||i.sampleId||'').trim().toUpperCase()||('NAME:'+(i.patient||'').trim().toUpperCase())}))}
const trendBucket=()=>({patients:new Set(),n:0,res:{Euploid:0,Aneuploid:0,MosaicLow:0,MosaicHigh:0,MosaicComplex:0,Inconclusive:0,other:0}});
const TREND_RES=['Euploid','Aneuploid','Inconclusive'];
function trendAdd(x,r){x.patients.add(r.patient);x.n++;
 if(r.result==='Mosaic')x.res[r.mosaic==='High'?'MosaicHigh':r.mosaic==='Complex'?'MosaicComplex':'MosaicLow']++;
 else if(TREND_RES.includes(r.result))x.res[r.result]++;
 else x.res.other++}
// QC pass/fail, without a separate raw QC field: the backend's own _embryo_result already returns
// "Inconclusive" exactly when the sheet's QC column is FAIL (or the text says inconclusive/no DNA),
// so Inconclusive IS the QC-fail count; every other settled result is a QC pass; "No result yet" is
// still awaiting and counted in neither.
const qcPass=x=>x.n-x.res.Inconclusive-x.res.other,qcFail=x=>x.res.Inconclusive;
const trendTotal=list=>{const t={patients:0,n:0,res:{Euploid:0,Aneuploid:0,MosaicLow:0,MosaicHigh:0,MosaicComplex:0,Inconclusive:0,other:0}};list.forEach(x=>{t.patients+=x.patients.size;t.n+=x.n;for(const k in t.res)t.res[k]+=x.res[k]});return t};
const TREND_HEAD=['Patients','Embryos','QC Pass','QC Fail','Euploid','Aneuploid','Low Mosaic','High Mosaic','Complex Mosaic','Inconclusive','No result'];
const trendCells=x=>[x.patients.size??x.patients,x.n,qcPass(x),qcFail(x),x.res.Euploid,x.res.Aneuploid,x.res.MosaicLow,x.res.MosaicHigh,x.res.MosaicComplex,x.res.Inconclusive,x.res.other];
// Subtle, meaning-coded colour per count column (CSS, .trend-table): green = favourable, red/amber =
// mosaic or QC concerns, grey = still awaiting - same traffic-light language as the rest of the app.
const TREND_CLASS=['','','num-pass','num-fail','num-euploid','num-aneuploid','num-lowmosaic','num-highmosaic','num-complexmosaic','num-inconclusive','num-noresult'];
function embBreakdown(rows){const m=new Map();rows.forEach(r=>{const x=m.get(r.embryologist)||{k:r.embryologist,...trendBucket()};trendAdd(x,r);m.set(r.embryologist,x)});return[...m.values()].sort((a,b)=>b.n-a.n)}
function statsHtml(){
 const all=trendRows();
 const keyOf=r=>/^\d{4}-\d{2}$/.test(r.month)?(statsPeriod==='year'?r.month.slice(0,4):r.month):'';
 const m=new Map();
 all.forEach(r=>{const k=keyOf(r);if(!k)return;const x=m.get(k)||{k,...trendBucket()};trendAdd(x,r);m.set(k,x)});
 const list=[...m.values()].sort((a,b)=>b.k.localeCompare(a.k));
 window._statsList=list;
 const label=k=>statsPeriod==='year'?k:monthLabel(k);
 const head=`<div class="bk-head"><h3>Monthly Trends <small>every ${statsPeriod}'s patient, embryo, QC and result counts — for management review</small></h3><div class="seg-toggle" id="statsPerTog">${[['month','Month-wise'],['year','Year-wise']].map(([v,l])=>`<button type="button" class="${statsPeriod===v?'on':''}" data-v="${v}">${l}</button>`).join('')}</div></div>`;
 if(!list.length)return `<article class="db-card db-stats">${head}<div class="chart-empty">No data yet.</div></article>`;
 const cols=[statsPeriod==='year'?'Year':'Month',...TREND_HEAD];
 const row=(l,x,cls)=>`<tr${cls?` class="${cls}"`:''}><td class="strong">${esc(l)}</td>${trendCells(x).map((v,i)=>`<td${TREND_CLASS[i]?` class="${TREND_CLASS[i]}"`:''}>${v}</td>`).join('')}</tr>`;
 const tot=trendTotal(list);
 const table=`<div class="fu-table-wrap trk-wrap"><table class="fu-table trend-table"><thead><tr>${cols.map(h=>`<th>${h}</th>`).join('')}</tr></thead><tbody>${list.map(x=>row(label(x.k),x)).join('')}</tbody><tfoot>${row(`All ${statsPeriod==='year'?'years':'months'}`,tot,'trend-tot')}</tfoot></table></div>`;
 const months=[...new Set(all.map(r=>r.month).filter(Boolean))].sort().reverse();
 if(trendsEmbMonth&&!months.includes(trendsEmbMonth))trendsEmbMonth='';
 const embRows=trendsEmbMonth?all.filter(r=>r.month===trendsEmbMonth):all;
 const embList=embBreakdown(embRows),embTot=trendTotal(embList);
 const embTable=embList.length?`<div class="fu-table-wrap fu-clinics"><table class="fu-table trend-table"><thead><tr><th>Embryologist</th>${TREND_HEAD.map(h=>`<th>${h}</th>`).join('')}</tr></thead><tbody>${embList.map(x=>row(x.k,x)).join('')}</tbody><tfoot>${row('All embryologists',embTot,'trend-tot')}</tfoot></table></div>`:'<div class="chart-empty">No embryologist recorded yet.</div>';
 window._embList=embList;
 const embMonthSel=`<select id="trendEmbMonth" aria-label="Filter by month"><option value="">All months</option>${months.map(k=>`<option value="${esc(k)}"${k===trendsEmbMonth?' selected':''}>${esc(monthLabel(k))}</option>`).join('')}</select>`;
 const dlRow=p=>`<div class="db-stats-actions"><button type="button" class="secondary compact" id="statsXlsx${p}">⬇ Download Excel</button><button type="button" class="secondary compact" id="statsPdf${p}">⬇ Download PDF</button></div>`;
 return `<article class="db-card db-stats">${head}${table}${dlRow('Month')}
 <div class="db-h-row" style="margin-top:22px"><h4 class="tatx-chart-title" style="margin:0">By embryologist</h4>${embMonthSel}</div>${embTable}${dlRow('Emb')}
 <div class="db-stats-actions db-stats-actions-both"><button type="button" class="secondary compact" id="statsXlsxBoth">⬇ Download both (Excel, 2 tabs)</button></div></article>`}
function statsExportRows(){
 const list=window._statsList||[],embList=window._embList||[],label=k=>statsPeriod==='year'?k:monthLabel(k);
 const headers=[statsPeriod==='year'?'Year':'Month',...TREND_HEAD],embHeaders=['Embryologist',...TREND_HEAD];
 return{headers,body:list.map(x=>[label(x.k),...trendCells(x)]),totRow:[`All ${statsPeriod==='year'?'years':'months'}`,...trendCells(trendTotal(list))],
  embHeaders,embBody:embList.map(x=>[x.k,...trendCells(x)]),embTotRow:['All embryologists',...trendCells(trendTotal(embList))]}}
// scope: 'month' = just the monthly/yearly table, 'emb' = just the embryologist table, 'both' = one
// workbook with each as its own tab (what management asked for alongside the two standalone downloads).
async function exportStatsExcel(scope){const{headers,body,totRow,embHeaders,embBody,embTotRow}=statsExportRows(),stamp=new Date().toISOString().slice(0,10);
 const name=scope==='emb'?`embryologist-trends-${stamp}`:scope==='both'?`monthly-trends-${statsPeriod}-full-${stamp}`:`monthly-trends-${statsPeriod}-${stamp}`;
 try{await loadXlsxLib();const wb=XLSX.utils.book_new();
  if(scope!=='emb')XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([headers,...body,totRow]),'Monthly trends');
  if(scope!=='month')XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([embHeaders,...embBody,embTotRow]),'By embryologist');
  XLSX.writeFile(wb,`${name}.xlsx`)}catch(err){const fb=scope==='emb'?{headers:embHeaders,rows:[...embBody,embTotRow]}:{headers,rows:[...body,totRow]};downloadRegistry('excel',fb,name)}}
function exportStatsPdf(scope){const{headers,body,totRow,embHeaders,embBody,embTotRow}=statsExportRows(),w=window.open('','_blank');if(!w){toast('Allow pop-ups for this site to download the PDF.');return}
 const who=(typeof currentUser!=='undefined'&&currentUser.clientLabel)||'';
 const tbl=(h,b)=>`<table><thead><tr>${h.map(x=>`<th>${esc(x)}</th>`).join('')}</tr></thead><tbody>${b.map(r=>`<tr>${r.map((v,i)=>`<td${i&&TREND_CLASS[i-1]?` class="${TREND_CLASS[i-1]}"`:''}>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
 const monthBlock=scope!=='emb'?`<h1>Monthly Trends — ${statsPeriod==='year'?'year-wise':'month-wise'}</h1>${tbl(headers,[...body,totRow])}`:'';
 const embBlock=scope!=='month'?`<h1${scope==='emb'?'':' class="h2like"'}>By embryologist</h1>${tbl(embHeaders,[...embBody,embTotRow])}`:'';
 // The label column (Month/Embryologist) needs real room for its text; every count column needs
 // only as much as its own number, so it's pinned to content width (width:1% + nowrap, the standard
 // auto-table-layout trick) instead of sharing the 100% width equally with the label column - that
 // equal split was what left big gaps around single-digit counts while squeezing "Nov 2026" onto two lines.
 w.document.write(`<!doctype html><title>Monthly Trends</title><style>body{font:14px/1.4 Arial,Helvetica,sans-serif;padding:24px;color:#17302f}h1{font-size:19px;margin:0 0 4px}h1.h2like{font-size:15px;margin:22px 0 8px}p{margin:0 0 16px;color:#5c6b69}table{border-collapse:collapse;width:100%;margin-bottom:8px}th,td{border:1px solid #c9d6d4;padding:6px 8px;font-size:12px;text-align:left;white-space:nowrap}th{background:#eef5f4}th:not(:first-child),td:not(:first-child){width:1%;text-align:center}td.num-pass,td.num-euploid{color:#2f7a52;font-weight:700}td.num-fail,td.num-inconclusive{color:#b3261e;font-weight:700}td.num-aneuploid{color:#c0572a;font-weight:700}td.num-lowmosaic{color:#b8860b;font-weight:700}td.num-highmosaic{color:#a8741c;font-weight:700}td.num-complexmosaic{color:#8a4a1f;font-weight:700}td.num-noresult{color:#7c8781}</style><p>${esc(who)}${who?' · ':''}Generated ${new Date().toLocaleDateString('en-GB')}</p>${monthBlock}${embBlock}`);
 w.document.close();setTimeout(()=>{w.focus();w.print()},300)}
function breakdownHtml(){
 const rows=embryoRows();
 const grp=(keyFn)=>{const m=new Map();rows.forEach(r=>{const k=keyFn(r)||'—',x=m.get(k)||{k,patients:new Set(),n:0,t:0,i:0,p:0,l:0};x.patients.add(r.f.caseKey);x.n++;if(TRANSFERRED.includes(r.status))x.t++;if(IMPLANTED.includes(r.status))x.i++;if(CLINICAL.includes(r.status))x.p++;if(r.status==='Live birth')x.l++;m.set(k,x)});return[...m.values()]};
 const table=(title,list,first)=>`<article class="db-card"><h3>${title}</h3><div class="fu-table-wrap fu-clinics"><table class="fu-table"><thead><tr><th>${first}</th><th>Patients</th><th>Embryos</th><th>Transferred</th><th>Implant.</th><th>Clin. preg.</th><th>Live birth</th></tr></thead><tbody>${list.map(x=>`<tr><td class="strong">${esc(first==='Month'?monthLabel(x.k):x.k)}</td><td>${x.patients.size}</td><td>${x.n}</td><td>${x.t}</td><td>${pct(x.i,x.t)}</td><td>${pct(x.p,x.t)}</td><td>${pct(x.l,x.t)}</td></tr>`).join('')||'<tr><td colspan="7" class="chart-empty">No data for these filters.</td></tr>'}</tbody></table></div></article>`;
 const months=grp(r=>r.f.month).sort((a,b)=>String(b.k).localeCompare(String(a.k)));
 // By clinic: searchable, sortable by any column, top 10 until "Show all"
 const rate=(n,d)=>d?n/d:-1,val={k:x=>x.k.toLowerCase(),patients:x=>x.patients.size,n:x=>x.n,t:x=>x.t,i:x=>rate(x.i,x.t),p:x=>rate(x.p,x.t),l:x=>rate(x.l,x.t)};
 const q=bkQ.trim().toLowerCase(),all=grp(r=>r.f.clinic).filter(x=>!q||x.k.toLowerCase().includes(q)).sort((a,b)=>{const f=val[bkKey]||val.n,va=f(a),vb=f(b);return(va<vb?-1:va>vb?1:0)*bkDir||a.k.localeCompare(b.k)});
 const shownC=q||bkAll?all:all.slice(0,10);
 const th=(k,l)=>`<th class="srt${bkKey===k?' on':''}" data-bsort="${k}" tabindex="0" role="button" aria-sort="${bkKey===k?(bkDir>0?'ascending':'descending'):'none'}">${l}<i>${bkKey===k?(bkDir>0?'\u25B2':'\u25BC'):''}</i></th>`;
 const clinicCard=`<article class="db-card"><div class="bk-head"><h3>By center</h3><div class="search-wrap bk-search"><span>\u2315</span><input id="bkQ" type="search" placeholder="Search center\u2026" value="${esc(bkQ)}" aria-label="Search centers"></div></div><div class="fu-table-wrap fu-clinics"><table class="fu-table"><thead><tr>${th('k','Center')}${th('patients','Patients')}${th('n','Embryos')}${th('t','Transferred')}${th('i','Implant.')}${th('p','Clin. preg.')}${th('l','Live birth')}</tr></thead><tbody>${shownC.map(x=>`<tr><td class="strong">${esc(x.k)}</td><td>${x.patients.size}</td><td>${x.n}</td><td>${x.t}</td><td>${pct(x.i,x.t)}</td><td>${pct(x.p,x.t)}</td><td>${pct(x.l,x.t)}</td></tr>`).join('')||`<tr><td colspan="7" class="chart-empty">${q?'No center matches.':'No data for these filters.'}</td></tr>`}</tbody></table></div>${!q&&all.length>10?`<div style="text-align:center;margin-top:10px"><button type="button" class="secondary compact" id="bkAllBtn">${bkAll?'Show top 10':`Show all ${all.length} clinics`}</button></div>`:''}</article>`;
 return `<div class="db-two db-two-eq">${clinicCard}${table('By month',months,'Month')}</div>`}
function wireDash(root,redraw){
 if(typeof renderVerticalBarChart==='function'){const el=root.querySelector('#embVbarChart');if(el)renderVerticalBarChart('#embVbarChart',window._embChartEntries||[],{color:'#0a7180',gradientTo:'#20aaa6',of:'embryos',scroll:(window._embChartEntries||[]).length>10});}
 const bq=root.querySelector('#bkQ');if(bq)bq.oninput=()=>{bkQ=bq.value;const pos=bq.selectionStart;redraw();const n=root.querySelector('#bkQ');n.focus();n.setSelectionRange(pos,pos)};
 root.querySelectorAll('[data-bsort]').forEach(h=>{const go=()=>{const k=h.dataset.bsort;if(bkKey===k)bkDir=-bkDir;else{bkKey=k;bkDir=k==='k'?1:-1}redraw()};h.onclick=go;h.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();go()}}});
 const bab=root.querySelector('#bkAllBtn');if(bab)bab.onclick=()=>{bkAll=!bkAll;redraw()};
 {let tp=document.getElementById('mcTip');if(!tp){tp=document.createElement('div');tp.id='mcTip';tp.className='mc-tip';tp.hidden=true;document.body.append(tp)}
  const show=(g,x,y)=>{const [head,...rows]=g.dataset.tip.split('~');tp.innerHTML=`<b>${esc(head)}</b>${rows.map(r=>{const [l,v]=r.split('|');return `<span><em>${esc(l)}</em>${esc(v)}</span>`}).join('')}`;tp.hidden=false;const w=tp.offsetWidth,h=tp.offsetHeight;tp.style.left=Math.min(innerWidth-w-8,x+14)+'px';tp.style.top=Math.max(8,y-h-10)+'px'};
  root.querySelectorAll('.mc-g,.oc-row,.dn-card,.bu-row').forEach(g=>{g.onmousemove=e=>show(g,e.clientX,e.clientY);g.onmouseleave=()=>{tp.hidden=true};g.onfocus=()=>{const r=g.getBoundingClientRect();show(g,r.left+r.width/2,r.top)};g.onblur=()=>{tp.hidden=true}})}
 const cqi=root.querySelector('#clQ');if(cqi)cqi.oninput=()=>{clQ=cqi.value;const pos=cqi.selectionStart;redraw();const n=root.querySelector('#clQ');n.focus();n.setSelectionRange(pos,pos)};
 root.querySelectorAll('[data-ft]').forEach(b=>b.onclick=()=>openTestList(b.dataset.ft,b.dataset.ft==='tera'?'TERA':'NIPS',window._ftRows||[]));
 root.querySelectorAll('[data-stage]').forEach(el=>{const go=()=>{const s=(window._stageRows||[])[+el.dataset.stage];if(s)openStageList(s[0],s[1])};el.onclick=go;el.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();go()}}});
 const cab=root.querySelector('#clAllBtn');if(cab)cab.onclick=()=>{clAll=!clAll;redraw()};
 root.querySelectorAll('[data-clinic]').forEach(el=>el.onclick=()=>{flt.clinic=el.dataset.clinic;redraw()});
 const gr=root.querySelector('#goRunStatus');if(gr)gr.onclick=()=>showView('home');
 root.querySelectorAll('[data-flt]').forEach(s=>s.onchange=()=>{flt[s.dataset.flt]=s.value;redraw()});
 const as=root.querySelector('#fuAddSample');if(as)as.onclick=e=>{e.stopPropagation();openAddSample()};
 const tg=root.querySelector('#fuFToggle');if(tg)tg.onclick=e=>{e.stopPropagation();filtersOpen=!filtersOpen;redraw()};
 const fc=root.querySelector('#fuFClose');if(fc)fc.onclick=()=>{filtersOpen=false;redraw()};
 const c2=root.querySelector('#fuClear2');if(c2)c2.onclick=()=>{Object.keys(flt).forEach(k=>flt[k]='');redraw()};
 if(filtersOpen){const away=e=>{if(e.target.closest('.db-pop')||e.target.closest('#fuFToggle'))return;filtersOpen=false;document.removeEventListener('mousedown',away);if(root.isConnected)redraw()};document.addEventListener('mousedown',away)}
 const cl=root.querySelector('#fuClear');if(cl)cl.onclick=()=>{Object.keys(flt).forEach(k=>flt[k]='');redraw()};
 root.querySelectorAll('.db-chip [data-x]').forEach(b=>b.onclick=()=>{flt[b.dataset.x]='';redraw()})}

// ---------------- Read-only state blocks (admin / team lead see what the embryologist entered) ----------------
const stepper=status=>`<div class="stp">${STATUSES.map(s=>{const on=s===status;return `<span class="stp-i${on?' on':''}"${on?` style="background:${OS_COLOR[s]};border-color:${OS_COLOR[s]}"`:''}>${esc(s)}</span>`}).join('')}${status?'':'<span class="stp-i on stp-none">Not entered yet</span>'}</div>`;
const testLine=(label,t)=>{if(!t||!t.where)return`<span class="es-t"><b>${label}</b> not recorded</span>`;if(t.where==='Not done')return`<span class="es-t"><b>${label}</b> not done</span>`;
 return `<span class="es-t"><b>${label}</b> ${t.where==='Anderson'?'done at Anderson':`done at ${esc(t.lab||'other labs')}`}${t.date?' · '+fmtDate(t.date):''}${t.biopsyTime?' · biopsy '+esc(t.biopsyTime):''}${t.result?' · result: '+esc(t.result):''}${t.note?' · '+esc(t.note):''}</span>`};
const whoWhen=o=>o&&o.at?`Updated${o.by?' by <b>'+esc(o.by)+'</b>':''} on ${fmtDate(String(o.at).slice(0,10))}`:'Not entered yet';
function embryoState(e,o){o=o||{};
 return `<div class="es"><div class="es-head"><strong>${esc(e.label)}</strong>${resChip(e.result)}<span class="es-who">${whoWhen(o)}</span></div>${stepper(o.status||'')}<div class="es-meta">${o.date?`<span class="es-t"><b>Outcome date</b> ${fmtDate(o.date)}</span>`:''}${o.note?`<span class="es-t"><b>Note</b> ${esc(o.note)}</span>`:''}${FURTHER_TESTING_ENABLED?testLine('TERA',o.tests?.tera)+testLine('NIPS',o.tests?.nips):''}</div>${(o.history||[]).length?`<details class="es-hist"><summary>History (${o.history.length})</summary>${histHtml(o.history)}</details>`:''}</div>`}
function openResultDialog(f){
 const d=dlgEl(),om=outcomeMap(f);
 d.innerHTML=`<div class="vu-dhead"><div><h3>${esc(f.patient||'Patient')}</h3><small>${esc(f.clinic||'')}${f.test?' · '+esc(f.test):''}${f.embryologist?' · embryologist '+esc(f.embryologist):''}</small></div><div>${chip(taskStatus(f))} <button type="button" class="secondary compact" data-close>Close</button></div></div>
 <div class="vu-dbody"><div class="fu-sum">${sumCards((f.embryos||[]).map(e=>({status:om[norm(e.label)]?.status||''})))}</div>
 <section class="fu-block"><div class="fu-block-head"><h4>Outcome follow-up</h4><small>Filled in by the embryologist</small></div>${(f.embryos||[]).map(e=>embryoState(e,om[norm(e.label)])).join('')||'<div class="chart-empty">No embryos.</div>'}</section>
 ${f.contactName||f.contactDetail||f.note?`<section class="fu-block"><div class="fu-block-head"><h4>Clinic contact</h4></div><p style="margin:0">${esc(f.contactName)} ${esc(f.contactDetail)}</p>${f.note?`<p class="fu-note">${esc(f.note)}</p>`:''}</section>`:''}</div>`;
 if(!d.open)d.showModal()}

// ---------------- Admin / team lead: results entered by the embryologists ----------------
let monClient='',monEmb='',monGroupsAll=false,monQ='',monStatus='',monGroup='',monOnly='all',monLimit=100;
function monitorHtml(){
 const all=[];
 FU.items.forEach(f=>{if(f.consent==='No'||f.state==='not_applicable')return;const om=outcomeMap(f);(f.embryos||[]).forEach(e=>{const o=om[norm(e.label)]||{};all.push({f,e,o,s:o.status||'',g:f.embryologist||f.clinic||'—'})})});
 const filled=all.filter(r=>r.s).length,total=all.length;
 const groups=new Map();all.forEach(r=>{const x=groups.get(r.g)||{g:r.g,n:0,f:0,last:null,by:''};x.n++;if(r.s)x.f++;if(r.o.at&&(!x.last||r.o.at>x.last)){x.last=r.o.at;x.by=r.o.by||''}groups.set(r.g,x)});
 const glist=[...groups.values()].sort((a,b)=>(b.n-b.f)-(a.n-a.f));
 const q=monQ.trim().toLowerCase();
 let rows=all.filter(r=>(!monStatus||(monStatus==='__none'?!r.s:r.s===monStatus))&&(!monGroup||r.g===monGroup)&&(!monClient||r.f.clinic===monClient)&&(!monEmb||(r.f.embryologist||'')===monEmb)&&(monOnly==='all'||(monOnly==='filled'?!!r.s:!r.s))&&(!q||`${r.f.patient} ${r.f.clinic} ${r.e.label} ${r.o.by||''}`.toLowerCase().includes(q)));
 const shown=rows.slice(0,monLimit),cnt=s=>all.filter(r=>r.s===s).length;
 const tiles=STATUSES.map(s=>{const n=s==='__none'?total-filled:cnt(s),col=s==='__none'?'#dfe6e4':OS_COLOR[s];return `<button type="button" class="mt${monStatus===s?' on':''}" data-s="${esc(s)}" style="--c:${col}"><strong>${n}</strong><span>${s==='__none'?'Not entered yet':esc(s)}</span>${osIcon(s)}</button>`}).join('');
 const pctF=total?Math.round(filled/total*100):0;
 return ` <h3 class="db-h">Current state of the embryos</h3><div class="mon-tiles">${tiles}</div>
 <h3 class="db-h">Outcomes by center and by month</h3>${breakdownHtml()}
 <h3 class="db-h">Embryo by embryo</h3>
 <div class="tk-bar"><div class="seg-toggle" id="monOnly">${[['all','All'],['filled','Updated'],['waiting','Waiting']].map(([k,l])=>`<button type="button" class="${monOnly===k?'on':''}" data-v="${k}">${l}</button>`).join('')}</div><label class="mon-f"><span>Client</span><select id="monClient"><option value="">All clients</option>${[...new Set(all.map(r=>r.f.clinic).filter(Boolean))].sort().map(c=>`<option${monClient===c?' selected':''}>${esc(c)}</option>`).join('')}</select></label><label class="mon-f"><span>Embryologist</span><select id="monEmb"><option value="">All embryologists</option>${[...new Set(all.map(r=>r.f.embryologist).filter(Boolean))].sort().map(c=>`<option${monEmb===c?' selected':''}>${esc(c)}</option>`).join('')}</select></label><div class="search-wrap fu-search"><span>⌕</span><input id="monSearch" type="search" placeholder="Search patient, center or embryo…" value="${esc(monQ)}"></div>${(monStatus||monGroup||monClient||monEmb)?'<button type="button" class="db-fclear" id="monClear">Clear filters</button>':''}</div>
 <div class="fu-table-wrap fu-tasks"><table class="fu-table"><thead><tr><th>Patient</th><th>Client</th><th>Embryo</th><th>PGT-A result</th><th>Current state</th><th>Date</th><th>Updated by</th></tr></thead><tbody>${shown.map(({f,e,o,s})=>{const tc=k=>{const v=o.tests?.[k];return !v||!v.where?'<span class="fu-os fu-os-none">—</span>':v.where==='Not done'?'<span class="fu-os fu-os-none">Not done</span>':`<span class="fu-os">${v.where==='Anderson'?'Anderson':esc(v.lab||'Other lab')}${v.result?' · '+esc(v.result):''}</span>`};
  return `<tr data-key="${esc(f.caseKey)}"><td class="strong">${esc(f.patient)}</td><td><span class="cl-tag" title="${esc(f.clinic)}">${esc(f.clinic)||'—'}</span></td><td class="strong">${esc(e.label)}</td><td>${resChip(e.result)}</td><td>${statusChip(s)}</td><td>${fmtDate(o.date)}</td><td>${o.by?esc(o.by)+'<small>'+fmtDate(String(o.at||'').slice(0,10))+'</small>':'—'}</td></tr>`}).join('')||'<tr><td colspan="7" class="chart-empty">No embryos match.</td></tr>'}</tbody></table></div>
 ${rows.length>shown.length?`<div style="text-align:center;margin:12px"><button type="button" class="secondary" id="monMore">Show more (${rows.length-shown.length} left)</button></div>`:''}`}
function wireMonitor(root,redraw){
 root.querySelector('.mon-tiles').onclick=e=>{const b=e.target.closest('[data-s]');if(!b)return;monStatus=monStatus===b.dataset.s?'':b.dataset.s;monLimit=100;redraw()};
 const gp=root.querySelector('.mon-groups');if(gp)gp.onclick=e=>{const b=e.target.closest('[data-g]');if(!b)return;monGroup=monGroup===b.dataset.g?'':b.dataset.g;monLimit=100;redraw()};
 root.querySelector('#monOnly').onclick=e=>{const b=e.target.closest('[data-v]');if(!b)return;monOnly=b.dataset.v;monLimit=100;redraw()};
 const s=root.querySelector('#monSearch');s.oninput=()=>{monQ=s.value;monLimit=100;const pos=s.selectionStart;redraw();const n=root.querySelector('#monSearch');n.focus();n.setSelectionRange(pos,pos)};
 const mc=root.querySelector('#monClient');if(mc)mc.onchange=()=>{monClient=mc.value;monLimit=100;redraw()};
 const me=root.querySelector('#monEmb');if(me)me.onchange=()=>{monEmb=me.value;monLimit=100;redraw()};
 const c=root.querySelector('#monClear');if(c)c.onclick=()=>{monStatus='';monGroup='';monClient='';monEmb='';redraw()};
 const gt=root.querySelector('#monGroupsToggle');if(gt)gt.onclick=()=>{monGroupsAll=!monGroupsAll;redraw()};
 const m=root.querySelector('#monMore');if(m)m.onclick=()=>{monLimit+=200;redraw()};
 const fs=root.querySelector('#fuFromSheet');if(fs)fs.onclick=()=>openSheetImport(redraw);
 root.querySelector('.fu-tasks').onclick=e=>{const tr=e.target.closest('tr[data-key]');if(!tr)return;const f=FU.items.find(x=>x.caseKey===tr.dataset.key);if(f)openResultDialog(f)}}

// ---------------- Views ----------------
window.renderFollowupView=async function(g,view){
 const title={followup:'Clinical follow-up',fuTasks:'Follow-up tasks',fuDash:'Outcomes',dashboard:'Home'}[view];
 const ht=document.getElementById('genericHeaderTitle');if(ht)ht.textContent=title;
 const mh=document.getElementById('mainHeader');if(mh)mh.classList.toggle('hidden',view==='dashboard'||view==='fuDash'||view==='fuTasks'||view==='followup');
 // Data already in memory from an earlier visit this session - render it immediately instead of
 // re-showing "Loading follow-up data..." and blocking on a fresh fetch every single time Home
 // (or any follow-up view) is opened; refresh quietly in the background instead, further down.
 const hadData=FU.loaded;
 g.innerHTML=`<div class="generic-card wide-card fu-view">${hadData?'':'<div class="chart-empty">Loading follow-up data…</div>'}</div>`;
 if(!hadData)await loadFollowups(true);
 const card=g.querySelector('.fu-view');
 if(!card)return;   // user navigated to a different view while loadFollowups(true) was in flight
 const draw=()=>{
  const tab=view==='followup'?'monitor':view==='fuTasks'?'tasks':'dash';
  dashHome=view==='dashboard';
  const seg='';
  card.innerHTML=seg+`<div class="fu-pane">${tab==='monitor'?monitorHtml():tab==='tasks'?tasksHtml():dashHtml()}</div>`;
  const sub=card.querySelector('#fuSub');if(sub)sub.onclick=e=>{const b=e.target.closest('[data-t]');if(!b)return;subTab=b.dataset.t;draw()};
  if(tab==='monitor')wireMonitor(card,draw);else if(tab==='tasks')wireTasks(card,draw);else wireDash(card,draw)};
 draw();
 if(hadData)loadFollowups(true).then(()=>{if(g.querySelector('.fu-view')===card)draw()}).catch(()=>{})};

// ---------------- Embryo tracking (client login): where each embryo is until its report is sent ----------------
const TRK_STAGES=[[0,'Awaiting sample','Not received yet'],[1,'Sample received','WGA is next'],[2,'WGA done','Sequencing is next'],[3,'Report being prepared','Sequencing is done'],[4,'Report sent','Outcome can be recorded']];
const TRK_NOW={0:'Awaiting sample',1:'Sample received',2:'WGA done',3:'Sequenced \u00b7 report being prepared',4:'Report sent'};
// Plain-language "what happens next", shown under the status pill so the client never has to guess.
// The same 4-step pipeline bar the staff Run status page uses (PIPE_STEPS/.ptrack, app.js) -
// reused here per embryo so a client sees exactly where their own sample sits, at a glance.
// Client stage 0 (not yet received) has no equivalent step on that bar, so it gets its own line.
function trkTrack(i){
 if(i.stage===0)return '<div class="ptrack ptrack-pending"><span class="trk-awaiting-note">Awaiting sample</span></div>';
 const idx=i.stage-1,released=i.stage>=4,statusKey=['pending','wga','seq'][idx]||'released';
 return `<div class="ptrack ptrack-${released?'released':statusKey}">${PIPE_STEPS.map(([label,icon],k)=>{const done=released||k<idx,state=done?'done':k===idx?'active':'pending';return `${k?`<div class="ptrack-line ${(released||k<=idx)?'done':''}"></div>`:''}<div class="ptrack-step ${state}"><span class="ptrack-dot"><img src="/static/assets/icons/${icon}.png" alt=""></span><span class="ptrack-steplabel">${esc(label)}</span></div>`}).join('')}</div>`;
}
// Same contractual turnaround the lab itself tracks on the Overdue samples page: 21 days for
// Embryo Sure/HLA, 14 days for everything else, counted from the day the sample was received.
function trkDueDate(i){const rec=parseSheetDate(i.received);if(!rec)return null;const d=new Date(rec);d.setDate(d.getDate()+(/embryo\s*sure|hla/i.test(i.test||'')?21:14));return d}
function trkDateText(d){return `${String(d.getDate()).padStart(2,'0')}-${String(d.getMonth()+1).padStart(2,'0')}-${d.getFullYear()}`}
function trkEta(i){
 if(i.stage>=4)return{text:i.reported?`Sent ${i.reported}`:'Sent',tone:'done'};
 const d=trkDueDate(i);if(!d)return{text:'\u2014',tone:'muted'};
 const today=new Date();today.setHours(0,0,0,0);const days=Math.round((d-today)/864e5);
 return{text:trkDateText(d),tone:days<0?'late':days<=2?'soon':'ontrack'};
}
function trkEtaBadge(i){const e=trkEta(i);return `<span class="trk-eta ${e.tone}">${esc(e.text)}</span>`}
const TRK_COLS=[['Patient',i=>`<strong>${esc(i.patient)}</strong>`],['Embryo',i=>`<b>${esc(i.embryo)}</b>`],
 ['Progress',i=>trkTrack(i)],['Report ETA',i=>trkEtaBadge(i)],['Result',i=>(i.result&&i.result!=='No result')?i.result:''],
 ['Sample ID',i=>i.sampleId],['Test',i=>i.test],['Sequencer',i=>i.sequencer],['Date of biopsy',i=>i.biopsy],['Sample received',i=>i.received],['TRF received',i=>i.trfReceived],
 ['WGA done',i=>i.wga],['Sequencing',i=>i.sequenced],['Report released',i=>i.reported],['Kit',i=>i.kit],['Stored in',i=>i.box||i.sampleBox],['Stored on',i=>i.stored],['Transferred on',i=>i.transferredOn],['Transferred to',i=>i.transferredTo]];
const trkHistory=(list,title)=>{const d=document.getElementById('patientDialog'),box=document.getElementById('patientDetail');if(!d||!box)return;
 const one=(i,multi)=>{
  const row={'date sample received':i.received,'wga done on':i.wga,'seq date':i.sequenced,'attune upload':'','ngs report':i.reported};
  const info=[['Patient',i.patient],['Embryo',i.embryo],['Sample ID',i.sampleId],['Test',i.test],['Expected report date',i.stage<4?trkEta(i).text:''],['Sequencer',i.sequencer],['Kit',i.kit],['Date of biopsy',i.biopsy],['TRF received',i.trfReceived],['Stored in',i.box||i.sampleBox],['Stored on',i.stored],['Transferred on',i.transferredOn],['Transferred to',i.transferredTo]].filter(([,v])=>v);
  const events=[['Biopsy taken',i.biopsy],['TRF received',i.trfReceived],['Sample received',i.received],['WGA done',i.wga],['Sequencing',i.sequenced],['Report released',i.reported],['Stored',i.stored],['Transferred'+(i.transferredTo?' to '+i.transferredTo:''),i.transferredOn]].filter(([,v])=>v).map((e,n)=>{const m=String(e[1]).match(/(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})/);return{e,n,t:m?Date.UTC(+m[3]<100?2000+ +m[3]:+m[3],+m[2]-1,+m[1]):Infinity}}).sort((a,b)=>a.t-b.t||a.n-b.n).map(x=>x.e);
  const resRow=(i.result&&i.result!=='No result')?`<div class="sample-item"><strong>Result</strong><span>${resChip(i.result)}</span></div>`:'';
  return `<section class="trk-emb">${multi?`<div class="trk-emb-head"><h3>${esc(i.embryo)}</h3><span class="trk-pill s${i.stage}">${esc(TRK_NOW[i.stage])}</span>${(i.result&&i.result!=='No result')?resChip(i.result):''}</div>`:''}${progressStepper(i.stage,row)}
  <div class="detail-grid" style="margin-top:22px"><div class="detail-card"><h3>Embryo history</h3>${events.length?events.map(([l,v])=>`<div class="sample-item"><strong>${esc(l)}</strong><span>${esc(v)}</span></div>`).join(''):'<div class="sample-item"><span>No dates recorded yet.</span></div>'}</div>
  <div class="detail-card"><h3>Details</h3>${resRow}${info.map(([l,v])=>`<div class="sample-item"><strong>${esc(l)}</strong><span>${esc(v)}</span></div>`).join('')}</div></div></section>`};
 const multi=list.length>1,f=list[0];
 box.innerHTML=`<div class="patient-detail trk-hist"><div class="patient-top"><div><h2>${esc(title||`${f.patient} \u00b7 ${f.embryo}`)}</h2><div class="patient-meta">${multi?`${list.length} embryos`:`<span class="trk-pill s${f.stage}">${esc(TRK_NOW[f.stage])}</span>${(f.result&&f.result!=='No result')?' '+resChip(f.result):''}`}</div></div><button class="icon-btn" id="trkHistClose" aria-label="Close">\u00d7</button></div>${list.map(i=>one(i,multi)).join('')}</div>`;
 box.querySelector('#trkHistClose').onclick=()=>d.close();if(!d.open)d.showModal();
 (async()=>{const sections=[...box.querySelectorAll('.trk-emb')];for(let idx=0;idx<list.length;idx++){const i=list[idx];if(!i.caseId)continue;try{const r=await fetch(`/api/cases/${encodeURIComponent(i.caseId)}/images`);if(!r.ok)continue;const all=await r.json();const imgs=all.filter(x=>!x.embryo||x.embryo===i.embryo);if(!imgs.length)continue;const sec=sections[idx];if(!sec)continue;const div=document.createElement('div');div.className='trk-charts';div.innerHTML=`<h4 class="vault-charts-title">Charts</h4><div class="trk-img-grid">${imgs.map(x=>`<figure><a href="${esc(x.url)}" target="_blank" rel="noopener"><img src="${esc(x.url)}" alt="Chart" loading="lazy"></a><figcaption>${esc(x.embryo||'General')}</figcaption></figure>`).join('')}</div>`;sec.appendChild(div)}catch(e){}}})()};
// ---------------- Client home page ----------------
// Landing page for a client login: a bigger welcome, the same live counts the tracker uses,
// big buttons to the other client pages (so the thin sidebar isn't the only way in), and a
// plain-language walk-through of the PGT-A pipeline - the transparency this app exists to give.
const HOME_STEPS=[
 ['stages__received','Sample received','Your embryo biopsy arrives at our lab and is logged against your patient.'],
 ['stages__wga','WGA','Whole-genome amplification prepares the sample\'s DNA for sequencing.'],
 ['stages__sequencing','Sequencing','Next-generation sequencing reads the embryo\'s chromosomes.'],
 ['stages__report-preparation','Report preparation','Our team reviews the results and writes up your report.'],
 ['stages__report-send','Report sent','Your report is sent to your center - the same moment it shows here.']];
const HOME_TESTS=[
 {icon:'tests-transfers__pgt-a',name:'PGT-A',q:'Are there chromosome gains or losses?',desc:'NGS assesses chromosome copy number in the embryo biopsy.'},
 {icon:'tests-transfers__pgt-sr',name:'PGT-SR',q:'Has the embryo inherited an unbalanced rearrangement?',desc:'Checks for extra or missing chromosome material linked to the known rearrangement.'},
 {icon:'tests-transfers__pgt-m',name:'PGT-M',q:'Has a known familial condition been inherited?',desc:'A family-specific assay checks the disease-causing variant and linked markers as appropriate.'}];
const HOME_TESTS_PAIR=[
 {icon:'tests-transfers__embryosure',name:'EmbryoSure',q:'What deeper insights can your sample provide?',desc:'CNV + SNP analysis adds ploidy, contamination and parental-origin insights within the agreed assay scope.'},
 {icon:'departments__hla',name:'PGT-M + HLA',q:'Is HLA compatibility also needed?',desc:'Assesses the familial condition and HLA compatibility with an affected sibling, with specialist planning.'},
 {icon:'tests-transfers__hla-c-typing',name:'PGT-HLA-C',q:'Is HLA compatibility the only answer needed?',desc:'HLA C typing alone, to find embryos compatible with an affected sibling for possible donor use.'}];
window.renderClientHome=async function(g){
 const ht=document.getElementById('genericHeaderTitle');if(ht)ht.textContent='';
 const mh=document.getElementById('mainHeader');if(mh)mh.classList.add('hidden');
 g.innerHTML='<div class="generic-card wide-card fu-view home-view"></div>';
 const card=g.querySelector('.home-view');
 const clinic=(typeof currentUser!=='undefined'&&currentUser.clientLabel)||'';
 const isEmb=typeof currentUser!=='undefined'&&currentUser.role==='embryologist';
 const welcomeName=clinic||(isEmb&&currentUser.embryologistName)||'';
 const steps=HOME_STEPS.map(([icon,label,desc])=>`<div class="home-step"><img src="/static/assets/icons/${icon}.png" alt=""><strong>${esc(label)}</strong><small>${esc(desc)}</small></div>`).join('');
 const _testCard=t=>`<div class="home-test-card"><div class="home-test-card-head"><img class="home-test-card-img" src="/static/assets/icons/${t.icon}.png" alt=""></div><div class="home-test-card-body"><p class="home-test-card-name">${esc(t.name)}</p><p class="home-test-card-q">${esc(t.q)}</p><p class="home-test-card-desc">${esc(t.desc)}</p></div></div>`;
 const allTestCards=[...HOME_TESTS,...HOME_TESTS_PAIR].map(_testCard).join('');
 card.innerHTML=`<div class="home-hero"><div class="home-hero-text"><h1>${welcomeName?`Welcome, <span>${esc(welcomeName)}</span>!`:'Welcome to EmbryoMatrix'}</h1></div></div>
 <div class="home-tests-section"><h2 class="home-tests-heading">Tests by Anderson</h2><div class="home-test-grid">${allTestCards}</div></div>
 <div class="home-steps-card"><h3>How a PGT-A sample moves through our lab</h3><div class="home-steps">${steps}</div></div>`;
};
window.renderEmbryoTracker=async function(g){
 const ht=document.getElementById('genericHeaderTitle');if(ht)ht.textContent='Embryo tracking';
 const mh=document.getElementById('mainHeader');if(mh)mh.classList.add('hidden');
 g.innerHTML='<div class="generic-card wide-card fu-view trk"><div class="chart-empty">Loading your embryos\u2026</div></div>';
 const card=g.querySelector('.trk');let items=[],stage='',q='',view='embryo',filterTest='',filterSeq='',filterBranch='';
 try{const r=await fetch('/api/my-embryos');if(!r.ok)throw 0;items=(await r.json()).items||[]}catch(e){card.innerHTML='<div class="chart-empty">Could not load your embryos. Please try again.</div>';return}
 const draw=()=>{
  const needle=q.trim().toLowerCase();
  // with no stage chosen the list shows every embryo, the ones still waiting for their report first
  const stageMatch=i=>stage===''||(stage==='processed'?i.stage>=2:stage==='released'?i.stage===4:i.stage===+stage);
  const list=items.filter(i=>stageMatch(i)&&(!filterTest||i.test===filterTest)&&(!filterSeq||i.sequencer===filterSeq)&&(!filterBranch||i.branch===filterBranch)&&(!needle||`${i.patient} ${i.embryo} ${i.sampleId} ${i.test} ${i.branch}`.toLowerCase().includes(needle))).sort((a,b)=>(a.stage===4)-(b.stage===4)||(a.branch||'').localeCompare(b.branch||''));
  const uniq=a=>[...new Set(a.filter(Boolean))].join(', ');
  // A "patient" is one Anderson registration (its case / sample ID), NOT the typed name: the same
  // name can be two separate patients (two submissions, or two different people who share a name),
  // so grouping by name would wrongly merge them. Fall back to the name only if an ID is missing.
  const gkey=i=>(i.caseId||i.sampleId||'').trim().toUpperCase()||('NAME:'+i.patient.trim().toUpperCase());
  // Branch only means anything (and so only needs a column/filter) for a client-admin login that
  // sees every branch of its brand - a single-branch login's items are all the same one branch.
  const branches=[...new Set(items.map(i=>i.branch).filter(Boolean))].sort(),showBranch=branches.length>1;
  let table;
  if(view==='patient'){
   const by=new Map();list.forEach(i=>{const k=gkey(i);if(!by.has(k))by.set(k,[]);by.get(k).push(i)});
   const pats=[...by.values()].sort((x,y)=>(Math.min(...x.map(i=>i.stage))===4)-(Math.min(...y.map(i=>i.stage))===4)||(x[0].branch||'').localeCompare(y[0].branch||'')||x[0].patient.localeCompare(y[0].patient));
   const pills=g=>TRK_STAGES.map(([k])=>[k,g.filter(i=>i.stage===k).length]).filter(([,n])=>n).map(([k,n])=>`<span class="trk-pill s${k}">${n} \u00b7 ${esc(TRK_NOW[k])}</span>`).join(' ');
   // The soonest report still outstanding for this patient - once every embryo has been reported, say so plainly instead of a date.
   const nextEta=g=>{const open=g.filter(i=>i.stage<4).map(trkDueDate).filter(Boolean);if(!open.length)return{text:'All reports sent',tone:'done'};const d=new Date(Math.min(...open)),today=new Date();today.setHours(0,0,0,0);const days=Math.round((d-today)/864e5);return{text:trkDateText(d),tone:days<0?'late':days<=2?'soon':'ontrack'}};
   const rows=pats.map(g=>{const eta=nextEta(g);return `<tr class="trk-prow" data-p="${esc(g[0].patient)}" data-aid="${esc(gkey(g[0]))}" title="Open this patient's embryo history"><td><strong>${esc(g[0].patient)}</strong></td>${showBranch?`<td>${esc(uniq(g.map(i=>i.branch)))||'\u2014'}</td>`:''}<td><b>${g.length}</b></td><td>${pills(g)}</td><td><span class="trk-eta ${eta.tone}">${esc(eta.text)}</span></td><td>${esc(uniq(g.map(i=>i.sampleId)))||'\u2014'}</td><td>${esc(uniq(g.map(i=>i.test)))||'\u2014'}</td><td>${esc(uniq(g.map(i=>i.sequencer)))||'\u2014'}</td><td>${esc(uniq(g.map(i=>i.biopsy)))||'\u2014'}</td><td>${esc(uniq(g.map(i=>i.received)))||'\u2014'}</td><td>${esc(uniq(g.map(i=>i.reported)))||'\u2014'}</td></tr>`}).join('');
   const mob=window.matchMedia('(max-width:700px)').matches;
   if(mob)table=pats.length?`<div class="trk-mlist">${pats.map(g=>{const eta=nextEta(g);return `<div class="trk-mcard trk-prow" data-p="${esc(g[0].patient)}" data-aid="${esc(gkey(g[0]))}"><div class="trk-mtop"><strong>${esc(g[0].patient)}</strong><b>${g.length} embryo${g.length===1?'':'s'}</b></div><div class="trk-mpills">${pills(g)}<span class="trk-eta ${eta.tone}">${esc(eta.text)}</span></div><div class="trk-mgrid">${showBranch?`<span>Branch</span><b>${esc(uniq(g.map(i=>i.branch)))||'\u2014'}</b>`:''}<span>Sample ID</span><b>${esc(uniq(g.map(i=>i.sampleId)))||'\u2014'}</b><span>Test</span><b>${esc(uniq(g.map(i=>i.test)))||'\u2014'}</b><span>Biopsy</span><b>${esc(uniq(g.map(i=>i.biopsy)))||'\u2014'}</b><span>Report released</span><b>${esc(uniq(g.map(i=>i.reported)))||'\u2014'}</b></div></div>`}).join('')}</div>`:'';
   else table=pats.length?`<div class="fu-table-wrap trk-wrap"><table class="fu-table trk-table"><thead><tr><th>Patient</th>${showBranch?'<th>Branch</th>':''}<th>Embryos</th><th>Status</th><th>Next report</th><th>Sample ID</th><th>Test</th><th>Sequencer</th><th>Date of biopsy</th><th>Sample received</th><th>Report released</th></tr></thead><tbody>${rows}</tbody></table></div>`:'';
  }else{
   const cols=showBranch?[...TRK_COLS,['Branch',i=>i.branch]]:TRK_COLS;
   const head=cols.map(([h])=>`<th>${h}</th>`).join(''),rows=list.map((i,n)=>`<tr class="trk-erow" data-n="${n}" title="Open this embryo's history">${cols.map(([,f],k)=>{const v=f(i);return `<td>${k<4?v:(esc(v)||'\u2014')}</td>`}).join('')}</tr>`).join('');
   table=!list.length?'':window.matchMedia('(max-width:700px)').matches?`<div class="trk-mlist">${list.map((i,n)=>`<div class="trk-mcard trk-erow" data-n="${n}"><div class="trk-mtop"><strong>${esc(i.patient)}</strong><b>${esc(i.embryo)}</b><span class="trk-eta ${trkEta(i).tone}">${esc(trkEta(i).text)}</span></div>${trkTrack(i)}<div class="trk-mgrid">${showBranch?`<span>Branch</span><b>${esc(i.branch)||'\u2014'}</b>`:''}<span>Sample ID</span><b>${esc(i.sampleId)||'\u2014'}</b><span>Test</span><b>${esc(i.test)||'\u2014'}</b><span>Sample received</span><b>${esc(i.received)||'\u2014'}</b><span>WGA done</span><b>${esc(i.wga)||'\u2014'}</b><span>Sequencing</span><b>${esc(i.sequenced)||'\u2014'}</b><span>Report released</span><b>${esc(i.reported)||'\u2014'}</b></div></div>`).join('')}</div>`:`<div class="fu-table-wrap trk-wrap"><table class="fu-table trk-table"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }
  // A "report released" count is patients, never embryos (one patient can have several embryos,
  // but her report is one report) - a patient only counts once every one of her embryos has reached
  // stage 4; the "Show only these" click below still filters to the stage-4 embryo rows themselves.
  const patGroups=new Map();items.forEach(i=>{const k=gkey(i);if(!patGroups.has(k))patGroups.set(k,[]);patGroups.get(k).push(i)});
  const patientCount=patGroups.size,processed=items.filter(i=>i.stage>=2).length,released=[...patGroups.values()].filter(g=>g.every(i=>i.stage===4)).length;
  const statCard=(key,label,v,tone,icon,clickable)=>`<article class="run-stat tone-${tone}${v?'':' is-zero'}${clickable?' trk-stat-click':''}${clickable&&stage===key?' is-active':''}"${clickable?` data-filter="${key}" role="button" tabindex="0" title="${stage===key?'Click to clear this filter':'Show only these'}"`:''}><div><small>${label}</small><strong>${v.toLocaleString()}</strong></div><span class="run-stat-icon">${icon}</span></article>`;
  const quickStats=items.length?`<div class="run-stats trk-stats">${statCard('','Patients',patientCount,'blue',RUN_ICON_PERSON,false)}${statCard('','Embryos',items.length,'teal',RUN_ICON_TOTAL,false)}${statCard('processed','Processed',processed,'amber','<img class="ico" src="/static/assets/icons/trk-stat__processed.png" alt="">',true)}${statCard('released','Reports released',released,'green','<img class="ico" src="/static/assets/icons/trk-stat__reports-released.png" alt="">',true)}</div>`:'';
  const tests=[...new Set(items.map(i=>i.test).filter(Boolean))].sort();
  const seqs=[...new Set(items.map(i=>i.sequencer).filter(Boolean))].sort();
  const selOpts=(vals,cur)=>vals.map(v=>`<option value="${esc(v)}"${cur===v?' selected':''}>${esc(v)}</option>`).join('');
  card.innerHTML=`${quickStats}<div class="trk-tools">`+`<div class="prep-segments"><button type="button" class="prep-seg${view==='embryo'?' active':''}" data-v="embryo">Embryo view</button><button type="button" class="prep-seg${view==='patient'?' active':''}" data-v="patient">Patient view</button></div><div class="search-wrap"><span>\u2315</span><input id="trkQ" type="search" placeholder="Search patient, embryo or sample ID\u2026" value="${esc(q)}" autocomplete="off"></div>${showBranch?`<select id="trkBranchF" class="trk-filter-sel"><option value="">All branches</option>${selOpts(branches,filterBranch)}</select>`:''}<select id="trkTestF" class="trk-filter-sel"><option value="">All tests</option>${selOpts(tests,filterTest)}</select><select id="trkSeqF" class="trk-filter-sel"><option value="">All sequencers</option>${selOpts(seqs,filterSeq)}</select>${(filterTest||filterSeq||filterBranch)?'<button type="button" class="trk-clear-filters">Clear filters</button>':''}</div>
  ${stage?`<div class="trk-filter-chip">Showing ${stage==='processed'?'processed':'reports released'} only <button type="button" id="trkClearFilter">\u00d7 Clear</button></div>`:''}
  ${table||`<div class="tk-empty"><h3>${items.length?'Nothing here':'No embryos yet'}</h3><p>${items.length?'Try another search.':'Embryos appear here once your samples are in our sheet.'}</p></div>`}`;
  card.querySelectorAll('.prep-seg[data-v]').forEach(b=>b.onclick=()=>{view=b.dataset.v;draw()});
  card.querySelectorAll('.trk-stat-click').forEach(el=>{const go=()=>{stage=stage===el.dataset.filter?'':el.dataset.filter;draw()};el.onclick=go;el.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();go()}}});
  const clr=card.querySelector('#trkClearFilter');if(clr)clr.onclick=()=>{stage='';draw()};
  card.querySelectorAll('.trk-erow').forEach(r=>r.onclick=()=>trkHistory([list[+r.dataset.n]]));
  card.querySelectorAll('.trk-prow').forEach(r=>r.onclick=()=>trkHistory(items.filter(i=>gkey(i)===r.dataset.aid).sort((x,y)=>x.embryo.localeCompare(y.embryo,undefined,{numeric:true})),r.dataset.p));
  const inp=card.querySelector('#trkQ');if(inp){inp.oninput=()=>{q=inp.value;const pos=inp.selectionStart;draw();const n=card.querySelector('#trkQ');n.focus();n.setSelectionRange(pos,pos)}}
  const tf=card.querySelector('#trkTestF');if(tf)tf.onchange=()=>{filterTest=tf.value;draw()};
  const sf=card.querySelector('#trkSeqF');if(sf)sf.onchange=()=>{filterSeq=sf.value;draw()};
  const brf=card.querySelector('#trkBranchF');if(brf)brf.onchange=()=>{filterBranch=brf.value;draw()};
  const cf=card.querySelector('.trk-clear-filters');if(cf)cf.onclick=()=>{filterTest='';filterSeq='';filterBranch='';draw()}};
 draw()};

// ---------------- Monthly Trends (client login): its own page, separate from Embryo tracking ----------------
window.renderMonthlyTrends=async function(g){
 const ht=document.getElementById('genericHeaderTitle');if(ht)ht.textContent='Monthly Trends';
 const mh=document.getElementById('mainHeader');if(mh)mh.classList.add('hidden');
 g.innerHTML='<div class="generic-card wide-card fu-view trk"><div class="chart-empty">Loading your embryos…</div></div>';
 const card=g.querySelector('.trk');
 try{const r=await fetch('/api/my-embryos');if(!r.ok)throw 0;trkItems=(await r.json()).items||[]}catch(e){card.innerHTML='<div class="chart-empty">Could not load your embryos. Please try again.</div>';return}
 const draw=()=>{
  card.innerHTML=trkItems.length?statsHtml():'<div class="tk-empty"><h3>No embryos yet</h3><p>Trends appear here once your samples are in our sheet.</p></div>';
  const spt=card.querySelector('#statsPerTog');if(spt)spt.onclick=e=>{const b=e.target.closest('[data-v]');if(!b)return;statsPeriod=b.dataset.v;draw()};
  const tem=card.querySelector('#trendEmbMonth');if(tem)tem.onchange=()=>{trendsEmbMonth=tem.value;draw()};
  [['statsXlsxMonth','month'],['statsXlsxEmb','emb'],['statsXlsxBoth','both']].forEach(([id,scope])=>{const b=card.querySelector('#'+id);if(b)b.onclick=()=>{b.disabled=true;exportStatsExcel(scope).finally(()=>{b.disabled=false})}});
  [['statsPdfMonth','month'],['statsPdfEmb','emb']].forEach(([id,scope])=>{const b=card.querySelector('#'+id);if(b)b.onclick=()=>exportStatsPdf(scope)})};
 draw()};

// ---------------- Patient page section ----------------
window.renderPatientFollowup=async function(c,resolvedAll){
 if(typeof isStaff==='function'&&!isStaff())return;
 const anchor=document.querySelector('#patientDetail .embryo-table-card');if(!anchor)return;
 let sec=document.getElementById('fuSection');if(sec)sec.remove();
 sec=document.createElement('section');sec.id='fuSection';sec.className='fu-section';sec.innerHTML='<div class="chart-empty">Loading outcome follow-up…</div>';anchor.after(sec);
 await loadFollowups(true);
 const labels=(resolvedAll||[]).map(r=>{const id=resultIdentity(r);return{label:id.patient?`${id.patient}-${id.embryo}`:id.embryo,result:RESULT_NAME[conclusionClass(r)]||'No result'}}).filter(x=>x.label);
 const list=labels.length?labels:Array.from({length:c.samples||0},(_,i)=>({label:`Embryo ${i+1}`,result:'No result'}));
 const month=(c.embryos||[]).map(recordMonth).find(m=>/^\d{4}-\d{2}$/.test(m))||'';
 // Only embryos the client has agreed to share are ever returned to staff, so no shared follow-up = no section.
 const draw=()=>{const f=FU.items.find(x=>x.caseKey===c.id);if(!f||!(f.embryos||[]).length){sec.remove();return}const om=outcomeMap(f),emb=f.embryos;
  sec.innerHTML=`<div class="fu-sec-head"><div class="embryo-table-title"><h3>Outcome follow-up</h3>${f?chip(taskStatus(f)):'<span class="fu-chip fu-scheduled">Not started</span>'}</div>${f?'':'<button type="button" class="secondary compact" id="fuStart">Send to the embryologist</button>'}</div>
  <p class="fu-note" style="margin:0 0 10px">${f?'The embryologist fills in what happened to each embryo. This is its current state.':'Nothing recorded yet. Send this patient to the embryologist\'s list so they can fill in the outcomes.'}</p>
  <div class="fu-sum">${sumCards(emb.map(e=>({status:om[norm(e.label)]?.status||''})))}</div>
  ${emb.map(e=>embryoState(e,om[norm(e.label)])).join('')}`;
  const st=sec.querySelector('#fuStart');if(st)st.onclick=async()=>{st.disabled=true;try{await postSave({caseKey:c.id,followup:{patient:c.patient,clinic:c.client||'',region:c.region||'',embryologist:c.embryologist||'',test:c.test||'',month,embryos:list,consent:'Yes',dueDate:today()},outcomes:[]});toast('Added to the embryologist\'s list');draw()}catch(err){toast(err.message||'Could not add');st.disabled=false}}};
 draw()};
})();
