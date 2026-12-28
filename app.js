const DB_NAME = "amyjaja-local";
const DB_VERSION = 5;
const STORE = "purchases";
const ALLOCATION_STORE = "allocations";
const EXPENSE_STORE = "expenses";
const SALE_STORE = "sales";
const PAYMENT_STORE = "payments";
const $ = (id) => document.getElementById(id);
let db;
let selectedRestore = null;
let editingSaleId = "";
let editingPaymentId = "";

// AMYJAJA cloud sync v2: per-record optimistic concurrency with explicit conflict detection.
const firebaseConfig = {
  apiKey: "AIzaSyD8KAvqzEOI3NY7Hdf49WswpYrtXFp3H8w",
  authDomain: "amyjaja-erp.firebaseapp.com",
  projectId: "amyjaja-erp",
  storageBucket: "amyjaja-erp.firebasestorage.app",
  messagingSenderId: "52405002524",
  appId: "1:52405002524:web:24209ae6a952db61c05ad9"
};
const CLOUD_STORES = {purchases:STORE, allocations:ALLOCATION_STORE, expenses:EXPENSE_STORE, sales:SALE_STORE, payments:PAYMENT_STORE};
let cloudAuth=null, cloudDb=null, cloudUser=null, cloudBusy=false;
const cloudPendingKey="amyjaja-cloud-pending-v2";
const cloudMetaKey="amyjaja-cloud-meta-v2";
const cloudConflictKey="amyjaja-cloud-conflicts-v2";
const cloudLastSyncKey="amyjaja-last-successful-cloud-sync-v1";
function renderLastCloudSync(){
  const el=$("cloudLastSync");if(!el)return;
  const stamp=localStorage.getItem(cloudLastSyncKey);
  el.textContent=stamp?`Last successful sync: ${new Date(stamp).toLocaleString()}`:"Last successful sync: not yet confirmed";
}
function cloudStatus(message,state){
  const el=$("cloudStatus");if(el)el.textContent=message;
  let mode=state;
  if(!mode){
    if(/^Cloud synchronised\./i.test(message))mode="synced";
    else if(/conflict|paused|could not|failed|error/i.test(message))mode="error";
    else if(/checking|syncing|uploading/i.test(message))mode="syncing";
    else if(/pending|offline|waiting/i.test(message))mode="pending";
    else if(/not signed in/i.test(message))mode="signedout";
    else mode="info";
  }
  const badge=$("cloudSyncBadge");
  if(badge){
    const labels={synced:"✓ Synced",syncing:"↻ Syncing…",pending:"◷ Pending",error:"! Sync issue",signedout:"Not signed in",info:"Cloud status"};
    badge.textContent=labels[mode]||"Cloud status";
    badge.className=`sync-badge sync-${mode}`;
  }
  if(mode==="synced"){
    localStorage.setItem(cloudLastSyncKey,new Date().toISOString());
    renderLastCloudSync();
  }
}
function safeJson(key,fallback){try{return JSON.parse(localStorage.getItem(key)||JSON.stringify(fallback));}catch{return fallback;}}
function pendingOps(){return safeJson(cloudPendingKey,[]);}
function cloudMeta(){return safeJson(cloudMetaKey,{});}
function recordKey(store,id){return `${store}::${String(id)}`;}
function setCloudRevision(store,id,revision){const m=cloudMeta();m[recordKey(store,id)]=Number(revision)||0;localStorage.setItem(cloudMetaKey,JSON.stringify(m));}
function getCloudRevision(store,id){return Number(cloudMeta()[recordKey(store,id)]||0);}
function addConflict(conflict){const list=safeJson(cloudConflictKey,[]);if(!list.some(x=>x.store===conflict.store&&String(x.id)===String(conflict.id)&&x.remoteRevision===conflict.remoteRevision)){list.push({...conflict,detectedAt:new Date().toISOString()});localStorage.setItem(cloudConflictKey,JSON.stringify(list));}}
function queueCloudOp(store,id,record,deleted=false){
  const q=pendingOps(),key=recordKey(store,id),old=q.find(x=>x.key===key);
  const op={key,store,id:String(id),record:record||null,deleted:!!deleted,baseRevision:old?Number(old.baseRevision):getCloudRevision(store,id),queuedAt:(crypto.randomUUID?crypto.randomUUID():`${Date.now()}-${Math.random()}`)};
  localStorage.setItem(cloudPendingKey,JSON.stringify([...q.filter(x=>x.key!==key),op]));
  if(cloudUser&&navigator.onLine){cloudStatus("A change is waiting to synchronise…","pending");void syncCloudNow();}
  else if(cloudUser)cloudStatus("Change saved on this device. Waiting for an internet connection…","pending");
}
function cloudCollection(store){return cloudDb.collection("users").doc(cloudUser.uid).collection(store);}
function cloudDoc(store,id){return cloudCollection(store).doc(String(id));}
async function localStoreRecords(store){return requestPromise(db.transaction(store,"readonly").objectStore(store).getAll());}
async function putLocal(store,record){return writeRequest(store,s=>s.put(record));}
async function deleteLocal(store,id){return writeRequest(store,s=>s.delete(id));}
// Firestore may return object properties in a different order from IndexedDB.
// Compare canonical JSON so key ordering does not create false conflicts.
function canonicalRecord(value){
  if(value===null||typeof value!=="object")return value;
  if(Array.isArray(value))return value.map(canonicalRecord);
  const out={};
  Object.keys(value).sort().forEach(key=>{
    const v=value[key];
    if(v!==undefined)out[key]=canonicalRecord(v);
  });
  return out;
}
function sameRecord(a,b){return JSON.stringify(canonicalRecord(a))===JSON.stringify(canonicalRecord(b));}
async function clearResolvedCloudConflicts(){
  const conflicts=safeJson(cloudConflictKey,[]);
  if(!conflicts.length)return;
  const remaining=[];
  for(const conflict of conflicts){
    try{
      const ref=cloudDoc(conflict.store,conflict.id),snap=await ref.get();
      const remote=snap.exists?snap.data():null;
      const revision=remote?Number(remote.revision||0):0;
      const rows=await localStoreRecords(CLOUD_STORES[conflict.store]);
      const local=rows.find(r=>String(r.id)===String(conflict.id))||null;
      const equal=remote && (remote.deleted ? !local : !!local && sameRecord(local,remote.record));
      if(equal){
        setCloudRevision(conflict.store,conflict.id,revision);
        continue;
      }
      // A conflict can become safely retryable after the user makes a fresh local
      // edit. Clear the old warning only when that queued operation is based on
      // the exact current cloud revision and still matches the local state.
      // pushPendingOperations() will then transactionally commit it or report a
      // new genuine conflict if the cloud changes in the meantime.
      const pending=pendingOps().find(op=>op.store===conflict.store&&String(op.id)===String(conflict.id));
      const pendingMatchesLocal=pending && (pending.deleted ? !local : !!local && sameRecord(local,pending.record));
      const cloudStillAtBase=Number(pending?.baseRevision||0)===revision;
      if(pendingMatchesLocal&&cloudStillAtBase){
        setCloudRevision(conflict.store,conflict.id,revision);
        continue;
      }
      // A retry whose operation already reached Firestore is also resolved.
      const operationAlreadyCommitted=remote && pending && remote.lastOperationId===String(pending.queuedAt)
        && !!remote.deleted===!!pending.deleted
        && (pending.deleted||sameRecord(remote.record,pending.record));
      if(operationAlreadyCommitted){
        setCloudRevision(conflict.store,conflict.id,revision);
        localStorage.setItem(cloudPendingKey,JSON.stringify(pendingOps().filter(op=>!(op.key===pending.key&&op.queuedAt===pending.queuedAt))));
        continue;
      }
      remaining.push(conflict);
    }catch(_){remaining.push(conflict);}
  }
  localStorage.setItem(cloudConflictKey,JSON.stringify(remaining));
}
async function pushPendingOperations(){
  const batch=pendingOps();
  for(const op of batch){
    const ref=cloudDoc(op.store,op.id);let committedRevision=null;
    await cloudDb.runTransaction(async tx=>{
      const snap=await tx.get(ref),remote=snap.exists?snap.data():null,current=remote?Number(remote.revision||0):0;
      if(current!==Number(op.baseRevision||0)){
        // A retry after a successful write is safe only if the exact operation is already present.
        const already=remote&&remote.lastOperationId===String(op.queuedAt)&&!!remote.deleted===!!op.deleted&&(op.deleted||sameRecord(remote.record,op.record));
        if(already){committedRevision=current;return;}
        addConflict({store:op.store,id:op.id,local:op.record,localDeleted:op.deleted,remote:remote?.record||null,remoteDeleted:!!remote?.deleted,baseRevision:Number(op.baseRevision||0),remoteRevision:current});
        throw new Error(`Conflict in ${op.store} record ${op.id}. No cloud or local copy was overwritten.`);
      }
      committedRevision=current+1;
      tx.set(ref,{record:op.record,deleted:!!op.deleted,revision:committedRevision,lastOperationId:String(op.queuedAt),updatedAt:firebase.firestore.FieldValue.serverTimestamp(),deviceId:localStorage.getItem("amyjaja-device-id")||"browser",schemaVersion:2});
    });
    setCloudRevision(op.store,op.id,committedRevision);
    // Remove only the operation just committed. If the same record was edited again
    // while the transaction was running, rebase that newer queued edit on this revision.
    const remaining=pendingOps().flatMap(x=>{
      if(x.key===op.key&&x.queuedAt===op.queuedAt)return [];
      if(x.key===op.key&&Number(x.baseRevision||0)===Number(op.baseRevision||0))return [{...x,baseRevision:committedRevision}];
      return [x];
    });
    localStorage.setItem(cloudPendingKey,JSON.stringify(remaining));
  }
}
async function pullCloudRecords(){
  for(const [collection,store] of Object.entries(CLOUD_STORES)){
    const snap=await cloudCollection(collection).get();
    const locals=await localStoreRecords(store),byId=new Map(locals.map(r=>[String(r.id),r]));
    const pending=new Set(pendingOps().filter(o=>o.store===collection).map(o=>String(o.id)));
    for(const doc of snap.docs){
      const remote=doc.data(),id=String(doc.id),local=byId.get(id),revision=Number(remote.revision||0);
      if(pending.has(id))continue;
      if(local){
        const known=getCloudRevision(collection,id);
        // Never replace a local record merely because the cloud copy has a newer timestamp/revision.
        // Local changes should have a queued operation; if they do not, stop and require recovery.
        if(remote.deleted||!sameRecord(local,remote.record)){
          addConflict({store:collection,id,local,remote:remote.record||null,remoteDeleted:!!remote.deleted,baseRevision:known,remoteRevision:revision});
          throw new Error(`Local/cloud conflict in ${collection} record ${id}. Neither copy was overwritten.`);
        }
      }
      if(remote.deleted){if(local)await deleteLocal(store,id);setCloudRevision(collection,id,revision);}
      else if(remote.record){if(!local||!sameRecord(local,remote.record))await putLocal(store,remote.record);setCloudRevision(collection,id,revision);}
    }
  }
}
async function syncCloudNow(){
  if(!cloudUser||!cloudDb||cloudBusy||!navigator.onLine)return;
  cloudBusy=true;
  cloudStatus("Synchronising records with your AMYJAJA account…","syncing");
  try{
    await clearResolvedCloudConflicts();
    if(safeJson(cloudConflictKey,[]).length)throw new Error("Sync paused: a genuine local/cloud conflict still needs resolution.");
    await pushPendingOperations();
    await pullCloudRecords();
    cloudStatus("Cloud synchronised. Records are saved on this device and in your AMYJAJA account.","synced");
    await refreshAllScreens();
  }catch(err){cloudStatus(`Cloud sync paused: ${err.message||"Connection problem"}. Your local records remain available.`,"error");}
  finally{cloudBusy=false;if(cloudUser&&navigator.onLine&&pendingOps().length)setTimeout(()=>void syncCloudNow(),750);}
}
async function queueAllLocalRecords(){
  // Explicit first-device migration only. Existing cloud documents are never blindly overwritten.
  for(const [collection,store] of Object.entries(CLOUD_STORES)){
    const rows=await localStoreRecords(store);
    for(const row of rows)queueCloudOp(collection,row.id,row,false);
  }
  await syncCloudNow();
}
function initFirebaseCloud(){
  if(!window.firebase){cloudStatus("Firebase SDK did not load. Local records remain available.");return;}
  try{
    if(!firebase.apps.length)firebase.initializeApp(firebaseConfig);
    cloudAuth=firebase.auth();cloudDb=firebase.firestore();
    cloudAuth.onAuthStateChanged(async user=>{
      cloudUser=user;
      const signed=!!user;
      ["cloudEmail","cloudPassword","cloudSignIn","cloudCreate"].forEach(id=>{if($(id))$(id).classList.toggle("hidden",signed);});
      if($("cloudSignOut"))$("cloudSignOut").classList.toggle("hidden",!signed);
      if(signed){cloudStatus(`Signed in as ${user.email}. Checking cloud records…`,"syncing");await syncCloudNow();}
      else cloudStatus("Not signed in. Records remain on this device only.","signedout");
    });
    $("cloudSignIn").addEventListener("click",async()=>{try{await cloudAuth.signInWithEmailAndPassword($("cloudEmail").value.trim(),$("cloudPassword").value);}catch(e){cloudStatus(e.message);}});
    $("cloudCreate").addEventListener("click",async()=>{try{await cloudAuth.createUserWithEmailAndPassword($("cloudEmail").value.trim(),$("cloudPassword").value);}catch(e){cloudStatus(e.message);}});
    $("cloudSignOut").addEventListener("click",()=>cloudAuth.signOut());
    $("cloudSyncNow").addEventListener("click",()=>void queueAllLocalRecords());
    window.addEventListener("online",()=>{if(cloudUser)void syncCloudNow();});
    window.addEventListener("offline",()=>{if(cloudUser)cloudStatus("Offline. New changes will wait on this device until the connection returns.","pending");});
  }catch(e){cloudStatus(`Firebase could not start: ${e.message}`);}
}
async function refreshAllScreens(){await renderPurchases();await renderAllocations();await renderExpenses();await renderProduction();await renderSales();await renderDashboard();}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains(STORE)) {
        const s = d.createObjectStore(STORE, { keyPath: "id" });
        s.createIndex("purchaseId", "purchaseId", { unique: true });
        s.createIndex("date", "date", { unique: false });
      }
      if (!d.objectStoreNames.contains(ALLOCATION_STORE)) {
        const a = d.createObjectStore(ALLOCATION_STORE, { keyPath: "id" });
        a.createIndex("purchaseId", "purchaseId", { unique: false });
        a.createIndex("baleId", "baleId", { unique: false });
        a.createIndex("date", "date", { unique: false });
      }
      if (!d.objectStoreNames.contains(EXPENSE_STORE)) {
        const x = d.createObjectStore(EXPENSE_STORE, { keyPath: "id" });
        x.createIndex("baleId", "baleId", { unique: false });
        x.createIndex("date", "date", { unique: false });
      }
      if (!d.objectStoreNames.contains(SALE_STORE)) {
        const x=d.createObjectStore(SALE_STORE,{keyPath:"id"});
        x.createIndex("baleId","baleId",{unique:false});x.createIndex("date","date",{unique:false});
      }
      if (!d.objectStoreNames.contains(PAYMENT_STORE)) {
        const x=d.createObjectStore(PAYMENT_STORE,{keyPath:"id"});
        x.createIndex("saleId","saleId",{unique:false});x.createIndex("date","date",{unique:false});
      }
    };
    req.onsuccess = () => {
      const opened = req.result;
      opened.onversionchange = () => opened.close();
      resolve(opened);
    };
    req.onerror = () => reject(req.error || new Error("The local database could not be opened."));
    req.onblocked = () => reject(new Error("The AMYJAJA database is busy in another tab. Close other AMYJAJA preview tabs and try again."));
  });
}
function transaction(mode="readonly") {
  return db.transaction(STORE, mode).objectStore(STORE);
}
function allocationTransaction(mode="readonly") {
  return db.transaction(ALLOCATION_STORE, mode).objectStore(ALLOCATION_STORE);
}
function expenseTransaction(mode="readonly") {
  return db.transaction(EXPENSE_STORE, mode).objectStore(EXPENSE_STORE);
}
function requestPromise(req) {
  return new Promise((resolve,reject)=>{
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error || new Error("The database request failed."));
  });
}
function writeRequest(storeName, operation) {
  return new Promise((resolve,reject)=>{
    let result;
    const tx=db.transaction(storeName,"readwrite");
    const store=tx.objectStore(storeName);
    try {
      const req=operation(store);
      req.onsuccess=()=>{result=req.result;};
      req.onerror=()=>reject(req.error || new Error("The save request failed."));
    } catch(err) { reject(err); return; }
    tx.oncomplete=()=>resolve(result);
    tx.onabort=()=>reject(tx.error || new Error("The database transaction was cancelled."));
    tx.onerror=()=>reject(tx.error || new Error("The database transaction failed."));
  });
}
async function allPurchases() {
  return (await requestPromise(transaction().getAll())).sort((a,b)=>b.date.localeCompare(a.date)||b.purchaseId.localeCompare(a.purchaseId));
}
async function savePurchase(record) {
  const result=await writeRequest(STORE, store=>store.put(record)); queueCloudOp("purchases",record.id,record); return result;
}
async function deletePurchase(id) {
  const result=await writeRequest(STORE, store=>store.delete(id)); queueCloudOp("purchases",id,null,true); return result;
}
async function allAllocations() {
  return requestPromise(allocationTransaction().getAll());
}
async function saveAllocation(record) {
  const result=await writeRequest(ALLOCATION_STORE, store=>store.put(record)); queueCloudOp("allocations",record.id,record); return result;
}
async function deleteAllocation(id) {
  const result=await writeRequest(ALLOCATION_STORE, store=>store.delete(id)); queueCloudOp("allocations",id,null,true); return result;
}
async function allExpenses() {
  return (await requestPromise(expenseTransaction().getAll())).sort((a,b)=>b.date.localeCompare(a.date));
}
async function saveExpense(record) {
  const result=await writeRequest(EXPENSE_STORE, store=>store.put(record)); queueCloudOp("expenses",record.id,record); return result;
}
async function deleteExpense(id) { const result=await writeRequest(EXPENSE_STORE, store=>store.delete(id)); queueCloudOp("expenses",id,null,true); return result; }
async function clearAllBusinessRecords(){
 for(const [collection,storeName] of Object.entries(CLOUD_STORES)){const rows=await localStoreRecords(storeName);rows.forEach(r=>queueCloudOp(collection,r.id,null,true));}
 const tx=db.transaction([STORE,ALLOCATION_STORE,EXPENSE_STORE,SALE_STORE,PAYMENT_STORE],"readwrite");
 [STORE,ALLOCATION_STORE,EXPENSE_STORE,SALE_STORE,PAYMENT_STORE].forEach(name=>tx.objectStore(name).clear());
 await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||new Error("Clear operation was cancelled."));tx.onerror=()=>reject(tx.error||new Error("Could not clear records."));});
}
async function allSales(){return (await requestPromise(db.transaction(SALE_STORE).objectStore(SALE_STORE).getAll())).sort((a,b)=>b.date.localeCompare(a.date));}
async function allPayments(){return (await requestPromise(db.transaction(PAYMENT_STORE).objectStore(PAYMENT_STORE).getAll())).sort((a,b)=>b.date.localeCompare(a.date));}
async function saveSale(x){const r=await writeRequest(SALE_STORE,s=>s.put(x));queueCloudOp("sales",x.id,x);return r;}
async function savePayment(x){const r=await writeRequest(PAYMENT_STORE,s=>s.put(x));queueCloudOp("payments",x.id,x);return r;}
async function deletePayment(id){const r=await writeRequest(PAYMENT_STORE,s=>s.delete(id));queueCloudOp("payments",id,null,true);return r;}
async function deleteSaleAndPayments(id){
 const payments=(await allPayments()).filter(p=>p.saleId===id);
 const tx=db.transaction([SALE_STORE,PAYMENT_STORE],"readwrite");
 tx.objectStore(SALE_STORE).delete(id);
 payments.forEach(p=>tx.objectStore(PAYMENT_STORE).delete(p.id));
 await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||new Error("Delete was cancelled."));tx.onerror=()=>reject(tx.error||new Error("Could not delete sale."));});
 queueCloudOp("sales",id,null,true); payments.forEach(p=>queueCloudOp("payments",p.id,null,true));
}
async function recalculateAllocationsForPurchase(purchase) {
  const rows=(await allAllocations()).filter(a=>a.purchaseId===purchase.purchaseId);
  if(!rows.length)return;
  const tx=db.transaction(ALLOCATION_STORE,"readwrite"), store=tx.objectStore(ALLOCATION_STORE);
  rows.forEach(a=>{const updated={...a,yardsAllocated:Number(a.kgAllocated)*Number(purchase.yardsPerKg),costAllocated:Number(a.kgAllocated)*Number(purchase.costPerKg),yardsPerKg:Number(purchase.yardsPerKg),costPerKg:Number(purchase.costPerKg),updatedAt:new Date().toISOString()};store.put(updated);queueCloudOp("allocations",updated.id,updated);});
  await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});
}
function money(n) {
  return new Intl.NumberFormat("en-NG",{style:"currency",currency:"NGN",minimumFractionDigits:2,maximumFractionDigits:2}).format(Number(n)||0);
}
function num(id) { return Number($(id).value || 0); }
function calc() {
  const weight=num("weight"), unit=num("rmbCost"), rate=num("rate"), exp=num("chinaExpense");
  const goods=weight*unit*rate, expense=exp*rate, total=goods+expense;
  $("goodsPreview").textContent=money(goods);
  $("expensePreview").textContent=money(expense);
  $("totalPreview").textContent=money(total);
  $("kgPreview").textContent=money(weight ? total/weight : 0);
}
function showScreen(name) {
  document.querySelectorAll(".screen").forEach(s=>s.classList.toggle("hidden",s.id!==name));
  document.querySelectorAll(".tab").forEach(t=>t.classList.toggle("active",t.dataset.screen===name));
  if(name==="purchases") renderPurchases();
  if(name==="allocations") renderAllocations();
  if(name==="production") renderProduction();
  if(name==="expenses") renderExpenses();
  if(name==="sales") renderSales();
  if(name==="reports") renderReport();
  if(name==="dashboard") renderDashboard();
}
function newPurchaseId(date) {
  const d = new Date(date+"T12:00:00");
  const yy=String(d.getFullYear()).slice(-2), mm=String(d.getMonth()+1).padStart(2,"0");
  return allPurchases().then(items=>{
    const prefix=`P${yy}${mm}-`;
    const nums=items.filter(x=>x.purchaseId.startsWith(prefix)).map(x=>Number(x.purchaseId.split("-")[1])||0);
    return `${prefix}${String(Math.max(0,...nums)+1).padStart(2,"0")}`;
  });
}
function clearForm() {
  $("purchaseForm").reset(); $("editId").value=""; $("chinaExpense").value="0";
  $("date").value=new Date().toISOString().slice(0,10); $("rate").value="210";
  $("formTitle").textContent="New purchase"; $("formError").textContent="";
  $("purchaseForm").classList.add("hidden"); calc();
}
function openForm(record=null) {
  $("purchaseForm").classList.remove("hidden");
  $("formTitle").textContent=record?"Edit purchase":"New purchase";
  if(record){
    $("editId").value=record.id; $("date").value=record.date; $("source").value=record.source||"";
    $("description").value=record.description; $("colour").value=record.colour||"";
    $("weight").value=record.weight; $("rmbCost").value=record.rmbCost;
    $("rate").value=record.rate; $("chinaExpense").value=record.chinaExpense;
    $("yardsPerKg").value=record.yardsPerKg;
  } else {
    $("purchaseForm").reset(); $("editId").value="";
    $("date").value=new Date().toISOString().slice(0,10); $("rate").value="210"; $("chinaExpense").value="0";
  }
  calc(); $("purchaseForm").scrollIntoView({behavior:"smooth",block:"start"});
}
async function renderPurchases() {
  const [items,allocations]=await Promise.all([allPurchases(),allAllocations()]);
  const allocated={};allocations.forEach(a=>allocated[a.purchaseId]=(allocated[a.purchaseId]||0)+Number(a.kgAllocated||0));
  $("purchaseRows").textContent=`${items.length} record${items.length===1?"":"s"}`;
  if(!items.length){$("purchaseList").className="empty";$("purchaseList").textContent="No purchases yet. Select “Add purchase” to begin.";return;}
  $("purchaseList").className="";
  $("purchaseList").innerHTML=items.map(p=>`
    <article class="purchase-card">
      <div class="purchase-top"><span class="purchase-id">${escapeHtml(p.purchaseId)}</span><strong>${money(p.totalCost)}</strong></div>
      <div><strong>${escapeHtml(p.description)}</strong>${p.colour?` · ${escapeHtml(p.colour)}`:""}</div>
      <div class="purchase-meta">${escapeHtml(p.date)} · ${escapeHtml(p.source||"Source not specified")}</div>
      <div class="purchase-values"><span>${p.weight} kg total</span><span>${fmtQty(allocated[p.purchaseId]||0)} kg allocated</span><span>${fmtQty(Math.max(0,Number(p.weight)-(allocated[p.purchaseId]||0)))} kg available</span><span>¥${p.rmbCost}/kg</span><span>Rate ₦${p.rate}</span><span>${p.yardsPerKg} yd/kg</span></div>
      <div class="purchase-actions"><button data-edit="${p.id}">Edit</button><button data-delete="${p.id}">Delete</button></div>
    </article>`).join("");
  $("purchaseList").querySelectorAll("[data-edit]").forEach(b=>b.addEventListener("click",()=>openForm(items.find(p=>p.id===b.dataset.edit))));
  $("purchaseList").querySelectorAll("[data-delete]").forEach(b=>b.addEventListener("click",async()=>{
    const linked=(await allAllocations()).filter(a=>a.purchaseId===items.find(p=>p.id===b.dataset.delete)?.purchaseId);
    const message=linked.length?`This purchase has ${linked.length} linked bale allocation(s). Deleting it will also delete those allocations and reduce the affected bale totals. Continue?`:"Delete this purchase record? This cannot be undone unless you have a backup.";
    if(!confirm(message))return;
    if(linked.length){const tx=db.transaction(ALLOCATION_STORE,"readwrite"),store=tx.objectStore(ALLOCATION_STORE);linked.forEach(a=>store.delete(a.id));await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});}
    await deletePurchase(b.dataset.delete); await renderPurchases(); await renderAllocations(); await renderDashboard();
  }));
}
function fmtQty(n, digits=3){return Number(n||0).toLocaleString("en-NG",{minimumFractionDigits:digits,maximumFractionDigits:digits});}
async function purchaseAllocationTotals(){
  const [purchases,allocations]=await Promise.all([allPurchases(),allAllocations()]);
  const used={}; allocations.forEach(a=>used[a.purchaseId]=(used[a.purchaseId]||0)+Number(a.kgAllocated||0));
  return {purchases,allocations,used};
}
async function nextBaleId(date){
  const d=new Date(date+"T12:00:00"), yy=String(d.getFullYear()).slice(-2), mm=String(d.getMonth()+1).padStart(2,"0");
  const prefix=`B${yy}${mm}-`, allocations=await allAllocations();
  const ids=[...new Set(allocations.map(a=>a.baleId))];
  const seq=ids.filter(id=>id.startsWith(prefix)).map(id=>Number(id.split("-")[1])||0);
  return `${prefix}${String(Math.max(0,...seq)+1).padStart(2,"0")}`;
}
async function refreshAllocationChoices(){
  const {purchases,allocations,used}=await purchaseAllocationTotals();
  const purchaseSelect=$("allocationPurchase"), current=purchaseSelect.value;
  const options=purchases.map(p=>{
    const remaining=Math.max(0,Number(p.weight)-(used[p.purchaseId]||0));
    const exhausted=remaining<=0.000001;
    const label=`${p.purchaseId} — ${p.description} (${fmtQty(remaining)} kg available)`;
    return `<option value="${escapeHtml(p.purchaseId)}" ${exhausted?"disabled":""}>${escapeHtml(label)}${exhausted?" — FULLY ALLOCATED":""}</option>`;
  }).join("");
  purchaseSelect.innerHTML='<option value="">Choose a purchase</option>'+options;
  const currentStillSelectable=purchases.some(p=>p.purchaseId===current && Number(p.weight)-(used[p.purchaseId]||0)>0.000001);
  if(currentStillSelectable) purchaseSelect.value=current;
  else {
    const firstAvailable=purchases.find(p=>Number(p.weight)-(used[p.purchaseId]||0)>0.000001);
    purchaseSelect.value=firstAvailable?firstAvailable.purchaseId:"";
  }
  const baleSelect=$("allocationBale"), selected=baleSelect.value;
  const baleIds=[...new Set(allocations.map(a=>a.baleId))].sort();
  baleSelect.innerHTML='<option value="__new__">Create a new bale</option>'+baleIds.map(id=>`<option value="${escapeHtml(id)}">${escapeHtml(id)} — add material to this bale</option>`).join("");
  if(baleIds.includes(selected))baleSelect.value=selected;
  updateAllocationPreview();
}
async function updateAllocationPreview(){
  const {purchases,used}=await purchaseAllocationTotals();
  const p=purchases.find(x=>x.purchaseId===$("allocationPurchase").value);
  if(!p){$("availableKgPreview").textContent="No purchase available";$("allocatedYardsPreview").textContent="0.000 yd";$("allocatedCostPreview").textContent=money(0);$("newBalePreview").textContent="—";return;}
  const remaining=Math.max(0,Number(p.weight)-(used[p.purchaseId]||0)), kg=Number($("allocationKg").value||0);
  $("availableKgPreview").textContent=`${fmtQty(remaining)} kg`;
  $("allocatedYardsPreview").textContent=`${fmtQty(kg*Number(p.yardsPerKg))} yd`;
  $("allocatedCostPreview").textContent=money(kg*Number(p.costPerKg));
  $("newBalePreview").textContent=$("allocationBale").value==="__new__"?await nextBaleId($("allocationDate").value||new Date().toISOString().slice(0,10)):$("allocationBale").value;
}
function openAllocationForm(){
  $("allocationForm").classList.remove("hidden");$("allocationForm").reset();
  $("allocationDate").value=new Date().toISOString().slice(0,10);$("allocationKg").value="";$("allocationBale").value="__new__";$("allocationError").textContent="";
  refreshAllocationChoices();$("allocationForm").scrollIntoView({behavior:"smooth",block:"start"});
}
async function renderAllocations(){
  const {purchases,allocations,used}=await purchaseAllocationTotals();
  const purchaseById=Object.fromEntries(purchases.map(p=>[p.purchaseId,p]));
  const baleMap={};
  allocations.forEach(a=>{const b=baleMap[a.baleId]||(baleMap[a.baleId]={kg:0,yards:0,cost:0,lines:0,descriptions:[]});const p=purchaseById[a.purchaseId];b.kg+=Number(a.kgAllocated||0);b.yards+=Number(a.kgAllocated||0)*Number(p?.yardsPerKg??a.yardsPerKg??0);b.cost+=Number(a.kgAllocated||0)*Number(p?.costPerKg??a.costPerKg??0);b.lines++;if(p&&!b.descriptions.includes(p.description))b.descriptions.push(p.description);});
  const baleIds=Object.keys(baleMap).sort();
  $("baleSummaryCount").textContent=`${baleIds.length} bale${baleIds.length===1?"":"s"}`;
  $("baleSummaryList").className=baleIds.length?"":"empty";
  $("baleSummaryList").innerHTML=baleIds.length?baleIds.map(id=>{const b=baleMap[id],costPerYard=b.yards?b.cost/b.yards:0;return `<article class="purchase-card"><div class="purchase-top"><span class="purchase-id">${escapeHtml(id)}</span><strong>${money(b.cost)}</strong></div><div>${escapeHtml(b.descriptions.join(" · ")||"Mixed materials")}</div><div class="purchase-values"><span>${fmtQty(b.kg)} kg</span><span>${fmtQty(b.yards)} yd</span><span>${money(costPerYard)}/yd</span><span>${b.lines} allocation${b.lines===1?"":"s"}</span></div></article>`;}).join(""):"No bale allocations yet. Add an allocation to create the first bale.";
  const sorted=[...allocations].sort((a,b)=>b.date.localeCompare(a.date));
  $("allocationRows").textContent=`${allocations.length} record${allocations.length===1?"":"s"}`;
  $("allocationList").className=sorted.length?"":"empty";
  $("allocationList").innerHTML=sorted.length?sorted.map(a=>{const p=purchaseById[a.purchaseId];const remaining=p?Math.max(0,Number(p.weight)-(used[a.purchaseId]||0)):0;return `<article class="purchase-card"><div class="purchase-top"><span class="purchase-id">${escapeHtml(a.baleId)}</span><strong>${money(Number(a.kgAllocated)*(Number(p?.costPerKg??a.costPerKg)||0))}</strong></div><div><strong>${escapeHtml(a.purchaseId)}</strong>${p?` · ${escapeHtml(p.description)}`:" · Purchase not found"}</div><div class="purchase-meta">${escapeHtml(a.date)}</div><div class="purchase-values"><span>${fmtQty(a.kgAllocated)} kg allocated</span><span>${fmtQty(Number(a.kgAllocated)*(Number(p?.yardsPerKg??a.yardsPerKg)||0))} yd</span><span>${fmtQty(remaining)} kg left in purchase</span></div><div class="purchase-actions"><button data-delete-allocation="${a.id}">Delete allocation</button></div></article>`;}).join(""):"No allocations recorded yet.";
  $("allocationList").querySelectorAll("[data-delete-allocation]").forEach(btn=>btn.addEventListener("click",async()=>{if(!confirm("Delete this allocation? This will return its kilograms to the purchase's available balance and recalculate the bale summary."))return;await deleteAllocation(btn.dataset.deleteAllocation);await renderAllocations();}));
  await refreshAllocationChoices();
}
$("allocationForm").addEventListener("submit",async e=>{
  e.preventDefault();$("allocationError").textContent="";
  try{
    const {purchases,used}=await purchaseAllocationTotals(), purchase=purchases.find(p=>p.purchaseId===$("allocationPurchase").value), kg=Number($("allocationKg").value), date=$("allocationDate").value;
    if(!purchase)throw new Error("Choose a purchase with unallocated weight.");
    if(!date||!Number.isFinite(kg)||kg<=0)throw new Error("Enter an allocation date and a positive kilogram amount.");
    const remaining=Number(purchase.weight)-(used[purchase.purchaseId]||0);
    if(remaining<=0.000001)throw new Error(`${purchase.purchaseId} is fully allocated. Choose another purchase.`);
    if(kg>remaining+0.000001)throw new Error(`You are allocating ${fmtQty(kg)} kg, but only ${fmtQty(remaining)} kg remains in ${purchase.purchaseId}. Reduce the quantity.`);
    const baleId=$("allocationBale").value==="__new__"?await nextBaleId(date):$("allocationBale").value;
    const record={id:crypto.randomUUID(),date,purchaseId:purchase.purchaseId,baleId,kgAllocated:kg,yardsAllocated:kg*Number(purchase.yardsPerKg),costAllocated:kg*Number(purchase.costPerKg),costPerKg:Number(purchase.costPerKg),yardsPerKg:Number(purchase.yardsPerKg),createdAt:new Date().toISOString()};
    await saveAllocation(record);$("allocationForm").classList.add("hidden");await renderAllocations();await renderPurchases();
  }catch(err){$("allocationError").textContent=err.message||"Could not save this allocation.";}
});
$("newAllocation").addEventListener("click",openAllocationForm);
$("cancelAllocation").addEventListener("click",()=>$("allocationForm").classList.add("hidden"));
["allocationPurchase","allocationKg","allocationDate","allocationBale"].forEach(id=>$(id).addEventListener("input",updateAllocationPreview));
["allocationBale"].forEach(id=>$(id).addEventListener("change",updateAllocationPreview));

async function buildBaleProductionRows(){
  const [purchases,allocations,expenses,sales,payments]=await Promise.all([allPurchases(),allAllocations(),allExpenses(),allSales(),allPayments()]);
  const purchaseById=Object.fromEntries(purchases.map(p=>[p.purchaseId,p]));
  const map={};
  for(const a of allocations){
    const p=purchaseById[a.purchaseId];
    const b=map[a.baleId]||(map[a.baleId]={baleId:a.baleId,dateStarted:a.date,weight:0,totalCost:0,totalYards:0,lines:0,descriptions:[],dates:[]});
    const kg=Number(a.kgAllocated)||0;
    const costPerKg=Number(p?.costPerKg??a.costPerKg)||0;
    const yardsPerKg=Number(p?.yardsPerKg??a.yardsPerKg)||0;
    b.weight+=kg;
    b.totalCost+=kg*costPerKg;
    b.totalYards+=kg*yardsPerKg;
    b.lines++;
    b.dates.push(a.date);
    if(p){const desc=[p.description,p.colour].filter(Boolean).join(' — ');if(desc&&!b.descriptions.includes(desc))b.descriptions.push(desc);}
  }
  return Object.values(map).map(b=>{
    b.dateStarted=[...b.dates].sort()[0]||'';
    b.yardsPerKg=b.weight?b.totalYards/b.weight:0;
    b.costPerKg=b.weight?b.totalCost/b.weight:0;
    b.costPerYard=b.totalYards?b.totalCost/b.totalYards:0;
    const baleSales=sales.filter(x=>x.baleId===b.baleId);
    b.totalYardsSold=baleSales.reduce((sum,x)=>sum+Number(x.yards||0),0);b.remainingYards=b.totalYards-b.totalYardsSold;
    b.totalSales=baleSales.reduce((sum,x)=>sum+Number(x.total||0),0);
    b.totalExpenses=expenses.filter(x=>x.baleId===b.baleId).reduce((sum,x)=>sum+Number(x.amount||0),0);
    b.costOfGoodsSold=b.totalYardsSold*b.costPerYard;
    b.grossProfit=b.totalSales-b.costOfGoodsSold;
    b.expensesAttributed=b.totalYards?b.totalExpenses*Math.min(1,Math.max(0,b.totalYardsSold/b.totalYards)):0;
    b.netProfit=b.grossProfit-b.expensesAttributed;b.salesEligible=b.totalExpenses>0;
    b.status=b.remainingYards < -0.3 ? 'REVIEW — OVER-SOLD' : (Math.abs(b.remainingYards)<=0.3?'FINISHED':'');
    return b;
  }).sort((a,b)=>a.baleId.localeCompare(b.baleId));
}
async function renderProduction(){
  const rows=await buildBaleProductionRows();
  $('productionBaleCount').textContent=rows.length;
  $('productionWeight').textContent=`${fmtQty(rows.reduce((n,b)=>n+b.weight,0))} kg`;
  $('productionCost').textContent=money(rows.reduce((n,b)=>n+b.totalCost,0));
  $('productionYards').textContent=`${fmtQty(rows.reduce((n,b)=>n+b.totalYards,0))} yd`;
  $('productionRows').textContent=`${rows.length} bale${rows.length===1?'':'s'}`;
  const list=$('productionList');
  list.className=rows.length?'':'empty';
  list.innerHTML=rows.length?rows.map(b=>{
    const status=b.status?`<span class="purchase-id">${escapeHtml(b.status)}</span>`:'<span class="muted">Selling in progress</span>';
    return `<article class="purchase-card">
      <div class="purchase-top"><span class="purchase-id">${escapeHtml(b.baleId)}</span><strong>${money(b.totalCost)}</strong></div>
      <div><strong>${escapeHtml(b.descriptions.join(' · ')||'Mixed materials')}</strong></div>
      <div class="purchase-meta">Date started: ${escapeHtml(b.dateStarted||'—')} · ${b.lines} allocation line${b.lines===1?'':'s'}</div>
      <div class="purchase-values"><span>${fmtQty(b.weight)} kg total weight</span><span>${fmtQty(b.yardsPerKg)} yd/kg</span><span>${fmtQty(b.totalYards)} yd total</span><span>${money(b.costPerKg)}/kg</span><span>${money(b.costPerYard)}/yd</span></div>
      <div class="purchase-values"><span>${fmtQty(b.totalYardsSold)} yd sold</span><span>${fmtQty(b.remainingYards)} yd remaining</span><span>Sales ${money(b.totalSales)}</span><span>Expenses ${money(b.totalExpenses)}</span><span>Gross profit ${money(b.grossProfit)}</span><span>Realised net profit ${money(b.netProfit)}</span><span>Remaining stock value ${money(Math.max(0,b.remainingYards)*b.costPerYard)}</span></div>
      <div>${status}</div><div class="purchase-meta">Sales eligibility: ${b.salesEligible?"Eligible — expense recorded":"Not eligible — add a positive expense first"}</div>
    </article>`;
  }).join(''):'No bales yet. Create a bale through Bale Allocation.';
}

async function refreshExpenseBales(){
  const rows=await buildBaleProductionRows();
  const select=$("expenseBale"), current=select.value;
  select.innerHTML='<option value="">Choose a bale</option>'+rows.map(b=>`<option value="${escapeHtml(b.baleId)}">${escapeHtml(b.baleId)} — ${fmtQty(b.weight)} kg</option>`).join("");
  if(rows.some(b=>b.baleId===current))select.value=current;
}
function openExpenseForm(){
  $("expenseForm").reset();$("expenseDate").value=new Date().toISOString().slice(0,10);$("expenseError").textContent="";
  $("expenseForm").classList.remove("hidden");refreshExpenseBales();$("expenseForm").scrollIntoView({behavior:"smooth",block:"start"});
}
async function renderExpenses(){
  const [rows,bales]=await Promise.all([allExpenses(),buildBaleProductionRows()]);
  const total=rows.reduce((sum,x)=>sum+Number(x.amount||0),0);
  $("expenseCount").textContent=rows.length;$("expenseTotal").textContent=money(total);$("expenseRows").textContent=`${rows.length} record${rows.length===1?"":"s"}`;
  const baleNames=new Set(bales.map(b=>b.baleId));
  $("expenseList").className=rows.length?"":"empty";
  $("expenseList").innerHTML=rows.length?rows.map(x=>`<article class="purchase-card"><div class="purchase-top"><span class="purchase-id">${escapeHtml(x.baleId)}</span><strong>${money(x.amount)}</strong></div><div><strong>${escapeHtml(x.type)}</strong>${x.remarks?` · ${escapeHtml(x.remarks)}`:""}</div><div class="purchase-meta">${escapeHtml(x.date)}${baleNames.has(x.baleId)?"":" · Bale no longer exists"}</div><div class="purchase-actions"><button data-delete-expense="${escapeHtml(x.id)}">Delete</button></div></article>`).join(""):"No expenses recorded yet.";
  $("expenseList").querySelectorAll("[data-delete-expense]").forEach(btn=>btn.addEventListener("click",async()=>{if(!confirm("Delete this expense record? Bale expense totals will be recalculated."))return;await deleteExpense(btn.dataset.deleteExpense);await renderExpenses();await renderProduction();}));
  await refreshExpenseBales();
}
$("expenseForm").addEventListener("submit",async e=>{
  e.preventDefault();$("expenseError").textContent="";
  try{
    const date=$("expenseDate").value,baleId=$("expenseBale").value,type=$("expenseType").value,amount=Number($("expenseAmount").value),remarks=$("expenseRemarks").value.trim();
    if(!date||!baleId||!type||!Number.isFinite(amount)||amount<=0)throw new Error("Enter a date, bale, expense type and a positive amount.");
    const exists=(await buildBaleProductionRows()).some(b=>b.baleId===baleId);
    if(!exists)throw new Error("Choose a valid existing bale.");
    await saveExpense({id:crypto.randomUUID(),date,baleId,type,amount,remarks,createdAt:new Date().toISOString()});
    $("expenseForm").classList.add("hidden");await renderExpenses();await renderProduction();
  }catch(err){$("expenseError").textContent=err.message||"Could not save this expense.";}
});
$("newExpense").addEventListener("click",openExpenseForm);
$("cancelExpense").addEventListener("click",()=>$("expenseForm").classList.add("hidden"));

async function salePaymentTotals(){
 const [sales,payments]=await Promise.all([allSales(),allPayments()]);
 const paid={};payments.forEach(p=>paid[p.saleId]=(paid[p.saleId]||0)+Number(p.amount||0));
 sales.forEach(s=>{paid[s.id]=(paid[s.id]||0)+Number(s.initialPayment||0);});
 return {sales,payments,paid};
}
async function refreshSaleBales(selectedBale=''){
 const rows=await buildBaleProductionRows(), sel=$('saleBale'), current=selectedBale||sel.value;
 const eligible=rows.filter(b=>b.salesEligible && b.remainingYards>0.3);
 const options=[...eligible];
 if(current&&!options.some(b=>b.baleId===current)){const existing=rows.find(b=>b.baleId===current);if(existing)options.push(existing);}
 sel.innerHTML='<option value="">Choose an eligible bale</option>'+options.map(b=>`<option value="${escapeHtml(b.baleId)}">${escapeHtml(b.baleId)} — ${fmtQty(b.remainingYards)} yd currently available${b.baleId===current&&editingSaleId?' (current sale included)':''}</option>`).join('');
 if(options.some(b=>b.baleId===current))sel.value=current;updateSalePreview();
}
async function updateSalePreview(){
 const b=(await buildBaleProductionRows()).find(x=>x.baleId===$('saleBale').value);
 const old=editingSaleId?(await allSales()).find(x=>x.id===editingSaleId):null;
 const yards=Number($('saleYards').value||0),price=Number($('salePrice').value||0),paid=Number($('salePayment').value||0),total=yards*price;
 const available=b?b.remainingYards+(old&&old.baleId===b.baleId?Number(old.yards||0):0):0;
 $('saleTotalPreview').textContent=money(total);$('saleBalancePreview').textContent=money(Math.max(0,total-paid));$('saleRemainingPreview').textContent=b?`${fmtQty(available)} yd available for this edit`:'—';
}
async function openSaleForm(record=null){
 editingSaleId=record?.id||'';$('saleForm').reset();$('saleDate').value=record?.date||new Date().toISOString().slice(0,10);$('salePayment').value=String(record?.initialPayment??0);$('saleCustomer').value=record?.customer||'';$('saleReference').value=record?.reference||'';$('saleYards').value=record?.yards??'';$('salePrice').value=record?.pricePerYard??'';$('saleFormTitle').textContent=record?'Edit sale':'New sale';$('saleSubmit').textContent=record?'Save changes':'Save sale';$('saleError').textContent='';$('saleForm').classList.remove('hidden');await refreshSaleBales(record?.baleId||'');if(record){$('saleBale').value=record.baleId;await updateSalePreview();}$('saleForm').scrollIntoView({behavior:'smooth',block:'start'});
}
async function renderSales(){
 const [{sales,payments,paid},bales]=await Promise.all([salePaymentTotals(),buildBaleProductionRows()]);
 const total=sales.reduce((n,s)=>n+Number(s.total||0),0),received=sales.reduce((n,s)=>n+Number(s.initialPayment||0),0)+payments.reduce((n,p)=>n+Number(p.amount||0),0);
 $('salesRevenue').textContent=money(total);$('salesPayments').textContent=money(received);$('salesOutstanding').textContent=money(total-received);$('salesRows').textContent=`${sales.length} record${sales.length===1?'':'s'}`;
 $('salesList').className=sales.length?'':'empty';
 $('salesList').innerHTML=sales.length?sales.map(s=>{const p=paid[s.id]||0,bal=Math.max(0,Number(s.total)-p);return `<article class="purchase-card"><div class="purchase-top"><span class="purchase-id">${escapeHtml(s.baleId)}</span><strong>${money(s.total)}</strong></div><div>${fmtQty(s.yards)} yd × ${money(s.pricePerYard)}/yd</div><div class="purchase-meta">${escapeHtml(s.date)}${s.customer?' · '+escapeHtml(s.customer):''}${s.reference?' · Ref: '+escapeHtml(s.reference):''}</div><div class="purchase-values"><span>Paid ${money(p)}</span><span>Balance ${money(bal)}</span></div><div class="purchase-actions">${bal>0?`<button data-pay-sale="${escapeHtml(s.id)}">Record payment</button>`:''}<button data-edit-sale="${escapeHtml(s.id)}">Edit</button><button data-delete-sale="${escapeHtml(s.id)}">Delete</button></div></article>`;}).join(''):'No sales recorded yet.';
 $('salesList').querySelectorAll('[data-pay-sale]').forEach(btn=>btn.addEventListener('click',()=>openPaymentForm(btn.dataset.paySale)));
 $('salesList').querySelectorAll('[data-edit-sale]').forEach(btn=>btn.addEventListener('click',async()=>{const sale=(await allSales()).find(x=>x.id===btn.dataset.editSale);if(sale)openSaleForm(sale);}));
 $('salesList').querySelectorAll('[data-delete-sale]').forEach(btn=>btn.addEventListener('click',async()=>{const id=btn.dataset.deleteSale,linked=(await allPayments()).filter(p=>p.saleId===id);if(!confirm(`Delete this sale${linked.length?` and its ${linked.length} linked payment record(s)`:''}? Bale sold yards, revenue, profitability and outstanding balances will be recalculated. This cannot be undone unless you have a backup.`))return;await deleteSaleAndPayments(id);await renderSales();await renderProduction();await renderDashboard();}));
 const history=[...sales.filter(s=>Number(s.initialPayment)>0).map(s=>({id:`initial-${s.id}`,saleId:s.id,date:s.date,amount:s.initialPayment,note:'Initial payment (part of sale)',initial:true})),...payments].sort((a,b)=>b.date.localeCompare(a.date));
 $('paymentList').className=history.length?'':'empty';$('paymentList').innerHTML=history.length?history.map(p=>`<article class="purchase-card"><div class="purchase-top"><span class="purchase-id">${escapeHtml(sales.find(s=>s.id===p.saleId)?.baleId||'Sale')}</span><strong>${money(p.amount)}</strong></div><div>${escapeHtml(p.note||'Payment received')}${p.initial?' · Edit the sale to change this initial payment':''}</div><div class="purchase-meta">${escapeHtml(p.date)}</div><div class="purchase-actions">${p.initial?`<button data-edit-initial-payment="${escapeHtml(p.saleId)}">Edit</button><button data-delete-initial-payment="${escapeHtml(p.saleId)}">Delete</button>`:`<button data-edit-payment="${escapeHtml(p.id)}">Edit</button><button data-delete-payment="${escapeHtml(p.id)}">Delete</button>`}</div></article>`).join(''):'No payments recorded yet.';
 $('paymentList').querySelectorAll('[data-edit-payment]').forEach(btn=>btn.addEventListener('click',async()=>{const payment=(await allPayments()).find(x=>x.id===btn.dataset.editPayment);if(payment)openPaymentForm('',payment);}));
 $('paymentList').querySelectorAll('[data-edit-initial-payment]').forEach(btn=>btn.addEventListener('click',async()=>{const sale=(await allSales()).find(x=>x.id===btn.dataset.editInitialPayment);if(sale)openSaleForm(sale);}));
 $('paymentList').querySelectorAll('[data-delete-initial-payment]').forEach(btn=>btn.addEventListener('click',async()=>{const id=btn.dataset.deleteInitialPayment,sale=(await allSales()).find(x=>x.id===id);if(!sale||!confirm('Delete the initial payment recorded with this sale? The sale will remain, its initial payment will become zero, and its outstanding balance will be recalculated.'))return;await saveSale({...sale,initialPayment:0,updatedAt:new Date().toISOString()});await renderSales();await renderDashboard();}));
 $('paymentList').querySelectorAll('[data-delete-payment]').forEach(btn=>btn.addEventListener('click',async()=>{const payment=(await allPayments()).find(x=>x.id===btn.dataset.deletePayment);if(!payment||!confirm('Delete this payment record? The sale balance and outstanding customer amount will be recalculated.'))return;await deletePayment(payment.id);await renderSales();await renderDashboard();}));
 await refreshSaleBales(editingSaleId?$('saleBale').value:'');
}
async function openPaymentForm(saleId='',record=null){
 editingPaymentId=record?.id||'';const {sales,paid}=await salePaymentTotals();$('paymentForm').reset();$('paymentDate').value=record?.date||new Date().toISOString().slice(0,10);$('paymentAmount').value=record?.amount??'';$('paymentNote').value=record?.note||'';
 const options=sales.filter(s=>record||Number(s.total)>(paid[s.id]||0));$('paymentSale').innerHTML='<option value="">Choose a sale</option>'+options.map(s=>{const due=Number(s.total)-(paid[s.id]||0)+(record?.saleId===s.id?Number(record.amount||0):0);return `<option value="${escapeHtml(s.id)}">${escapeHtml(s.baleId)} · ${escapeHtml(s.date)} · ${money(Math.max(0,due))} due</option>`;}).join('');
 if(record)$('paymentSale').value=record.saleId;else if(saleId)$('paymentSale').value=saleId;$('paymentFormTitle').textContent=record?'Edit payment':'Record payment';$('paymentSubmit').textContent=record?'Save changes':'Save payment';$('paymentError').textContent='';$('paymentForm').classList.remove('hidden');$('paymentForm').scrollIntoView({behavior:'smooth',block:'start'});
}
$('saleForm').addEventListener('submit',async e=>{e.preventDefault();$('saleError').textContent='';try{
 const date=$('saleDate').value,baleId=$('saleBale').value,yards=Number($('saleYards').value),pricePerYard=Number($('salePrice').value),initialPayment=Number($('salePayment').value||0),customer=$('saleCustomer').value.trim(),reference=$('saleReference').value.trim();
 const old=editingSaleId?(await allSales()).find(x=>x.id===editingSaleId):null;
 const bale=(await buildBaleProductionRows()).find(b=>b.baleId===baleId);if(!date||!bale||!bale.salesEligible)throw new Error('Choose an eligible bale and sale date.');if(yards<=0||pricePerYard<=0||initialPayment<0)throw new Error('Enter positive yards and price; payment cannot be negative.');const available=bale.remainingYards+(old&&old.baleId===baleId?Number(old.yards||0):0);if(yards>available+0.000001)throw new Error(`Only ${fmtQty(available)} yards are available for this sale.`);
 const total=yards*pricePerYard;if(initialPayment>total)throw new Error('Initial payment cannot exceed the sale total.');const otherPayments=(await allPayments()).filter(p=>p.saleId===editingSaleId).reduce((sum,p)=>sum+Number(p.amount||0),0);if(old&&initialPayment+otherPayments>total+0.000001)throw new Error(`The initial payment plus later payments (${money(initialPayment+otherPayments)}) cannot exceed the revised sale total (${money(total)}).`);
 const record={...(old||{}),id:old?.id||crypto.randomUUID(),date,baleId,yards,pricePerYard,total,initialPayment,customer,reference,createdAt:old?.createdAt||new Date().toISOString(),updatedAt:new Date().toISOString()};await saveSale(record);editingSaleId='';$('saleForm').classList.add('hidden');await renderSales();await renderProduction();await renderDashboard();
 }catch(err){$('saleError').textContent=err.message||'Could not save sale.';}});
$('paymentForm').addEventListener('submit',async e=>{e.preventDefault();$('paymentError').textContent='';try{const date=$('paymentDate').value,saleId=$('paymentSale').value,amount=Number($('paymentAmount').value),note=$('paymentNote').value.trim();const {sales,paid}=await salePaymentTotals(),sale=sales.find(s=>s.id===saleId);const old=editingPaymentId?(await allPayments()).find(p=>p.id===editingPaymentId):null;const due=sale?Number(sale.total)-(paid[sale.id]||0)+(old&&old.saleId===saleId?Number(old.amount||0):0):0;if(!sale||!date||amount<=0)throw new Error('Choose a sale, payment date and positive amount.');if(amount>due+0.000001)throw new Error(`The outstanding balance available for this payment is ${money(due)}.`);await savePayment({...(old||{}),id:old?.id||crypto.randomUUID(),saleId,date,amount,note,createdAt:old?.createdAt||new Date().toISOString(),updatedAt:new Date().toISOString()});editingPaymentId='';$('paymentForm').classList.add('hidden');await renderSales();await renderDashboard();}catch(err){$('paymentError').textContent=err.message||'Could not save payment.';}});
$('newSale').addEventListener('click',openSaleForm);$('cancelSale').addEventListener('click',()=>{editingSaleId='';$('saleForm').classList.add('hidden');});
$('newPayment').addEventListener('click',()=>openPaymentForm());$('cancelPayment').addEventListener('click',()=>{editingPaymentId='';$('paymentForm').classList.add('hidden');});
['saleBale','saleYards','salePrice','salePayment'].forEach(id=>$(id).addEventListener('input',updateSalePreview));


const REPORT_NAMES={purchases:"Purchase history",bales:"Bale profitability",sales:"Sales history",expenses:"Expense history",outstanding:"Outstanding customer payments",stock:"Remaining stock"};
let reportRows=[],reportHeaders=[];
function inDateRange(date,from,to){return (!from||date>=from)&&(!to||date<=to);}
function csvQuote(v){return '"'+String(v??'').replace(/"/g,'""')+'"';}
function reportTable(headers,rows){
  const table=document.createElement('div');table.className='report-table-wrap';
  const t=document.createElement('table');t.className='report-table';
  const thead=document.createElement('thead'),hr=document.createElement('tr');
  headers.forEach(h=>{const th=document.createElement('th');th.textContent=h;hr.appendChild(th);});thead.appendChild(hr);t.appendChild(thead);
  const tbody=document.createElement('tbody');
  rows.forEach(row=>{const tr=document.createElement('tr');row.forEach(v=>{const td=document.createElement('td');td.textContent=typeof v==='number'?v.toLocaleString('en-NG',{maximumFractionDigits:3}):String(v??'');tr.appendChild(td);});tbody.appendChild(tr);});
  t.appendChild(tbody);table.appendChild(t);return table;
}
async function renderReport(){
 const type=$('reportType').value,from=$('reportFrom').value,to=$('reportTo').value;
 if(from&&to&&from>to){$('reportMessage').textContent='The start date must not be later than the end date.';return;}
 const [purchases,allocations,expenses,sales,payments,bales]=await Promise.all([allPurchases(),allAllocations(),allExpenses(),allSales(),allPayments(),buildBaleProductionRows()]);
 const paid={};payments.forEach(p=>paid[p.saleId]=(paid[p.saleId]||0)+Number(p.amount||0));sales.forEach(s=>paid[s.id]=(paid[s.id]||0)+Number(s.initialPayment||0));
 let headers=[],rows=[];
 if(type==='purchases'){
  headers=['Date','Purchase ID','Source','Item description','Colour / design','Weight (kg)','Cost per kg (RMB)','Exchange rate','China expenses (RMB)','Total purchase cost (NGN)'];
  rows=purchases.filter(x=>inDateRange(x.date,from,to)).map(x=>[x.date,x.purchaseId,x.source||'',x.description||'',x.colour||'',Number(x.weight)||0,Number(x.rmbCost)||0,Number(x.rate)||0,Number(x.chinaExpense)||0,Number(x.totalCost)||0]);
 }else if(type==='bales'){
  headers=['Bale ID','Date started','Description','Weight (kg)','Total yards','Yards sold','Yards remaining','Bale cost (NGN)','Sales revenue (NGN)','Cost of goods sold (NGN)','Gross profit (NGN)','Total expenses (NGN)','Realised net profit (NGN)'];
  rows=bales.filter(x=>inDateRange(x.dateStarted||'',from,to)).map(x=>[x.baleId,x.dateStarted||'',x.descriptions.join(' · '),x.weight,x.totalYards,x.totalYardsSold,x.remainingYards,x.totalCost,x.totalSales,x.costOfGoodsSold,x.grossProfit,x.totalExpenses,x.netProfit]);
 }else if(type==='sales'){
  headers=['Sale date','Bale ID','Customer','Sale reference','Yards sold','Price per yard (NGN)','Sale total (NGN)','Total paid (NGN)','Outstanding (NGN)'];
  rows=sales.filter(x=>inDateRange(x.date,from,to)).map(x=>[x.date,x.baleId,x.customer||'',x.reference||'',Number(x.yards)||0,Number(x.pricePerYard)||0,Number(x.total)||0,paid[x.id]||0,Math.max(0,Number(x.total||0)-(paid[x.id]||0))]);
 }else if(type==='expenses'){
  headers=['Date','Bale ID','Expense type','Amount (NGN)','Remarks'];
  rows=expenses.filter(x=>inDateRange(x.date,from,to)).map(x=>[x.date,x.baleId,x.type,Number(x.amount)||0,x.remarks||'']);
 }else if(type==='outstanding'){
  headers=['Sale date','Bale ID','Customer','Sale reference','Sale total (NGN)','Total paid (NGN)','Outstanding (NGN)'];
  rows=sales.filter(x=>inDateRange(x.date,from,to)).map(x=>[x.date,x.baleId,x.customer||'',x.reference||'',Number(x.total)||0,paid[x.id]||0,Math.max(0,Number(x.total||0)-(paid[x.id]||0))]).filter(r=>r[6]>0);
 }else if(type==='stock'){
  headers=['Bale ID','Date started','Description','Weight (kg)','Total yards','Yards sold','Yards remaining','Cost per yard (NGN)','Remaining stock value (NGN)'];
  rows=bales.filter(x=>inDateRange(x.dateStarted||'',from,to)&&x.remainingYards>0).map(x=>[x.baleId,x.dateStarted||'',x.descriptions.join(' · '),x.weight,x.totalYards,x.totalYardsSold,x.remainingYards,x.costPerYard,Math.max(0,x.remainingYards)*x.costPerYard]);
 }
 reportHeaders=headers;reportRows=rows;
 $('reportHeading').textContent=REPORT_NAMES[type];$('reportCount').textContent=`${rows.length} record${rows.length===1?'':'s'}`;
 $('reportMessage').textContent=`${REPORT_NAMES[type]} · ${from||'All dates'} to ${to||'Present'}. ${rows.length} record(s) found.`;
 const target=$('reportResults');target.replaceChildren();target.className=rows.length?'':'empty';
 if(!rows.length){target.textContent='No records match this report and date range.';return;}
 target.appendChild(reportTable(headers,rows));
}
function exportReport(){
 if(!reportHeaders.length){$('reportMessage').textContent='Run a report before exporting.';return;}
 const csv=[reportHeaders,...reportRows].map(r=>r.map(csvQuote).join(',')).join('\r\n');
 const blob=new Blob(['\ufeff'+csv],{type:'text/csv;charset=utf-8'}),url=URL.createObjectURL(blob),a=document.createElement('a');
 a.href=url;a.download=`AMYJAJA-${$('reportType').value}-${new Date().toISOString().slice(0,10)}.csv`;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1500);
}
function pdfAscii(value){
 const s=String(value??'').replace(/₦/g,'NGN').replace(/₩/g,'W').replace(/[–—]/g,'-').replace(/[·•]/g,'-').replace(/[’‘]/g,"'").replace(/[“”]/g,'"');
 return s.normalize('NFKD').replace(/[^\x20-\x7E]/g,'?');
}
function pdfEscape(value){return pdfAscii(value).replace(/\\/g,'\\\\').replace(/\(/g,'\\(').replace(/\)/g,'\\)');}
function buildReportPdf(){
 const title=`AMYJAJA - ${REPORT_NAMES[$('reportType').value]||'Business report'}`;
 const from=$('reportFrom').value||'All dates',to=$('reportTo').value||'Present';
 // A4 landscape. All layout positions below use a top-down coordinate system.
 const pageW=841.89,pageH=595.28,margin=34,usable=pageW-margin*2;
 const headers=reportHeaders.map(pdfAscii),rows=reportRows.map(row=>row.map(pdfAscii));
 const font=8.2,lineH=10.5,pad=4;
 const weights=headers.map((h,i)=>{
  const name=h.toLowerCase();
  if(name.includes('description')||name.includes('remarks'))return 30;
  if(name.includes('date'))return 14;
  if(name.includes('id')||name.includes('reference'))return 12;
  if(name.includes('customer')||name.includes('source')||name.includes('colour')||name.includes('type'))return 16;
  return 13;
 });
 const total=weights.reduce((a,b)=>a+b,0),widths=weights.map(w=>usable*w/total);
 const maxChars=widths.map(w=>Math.max(5,Math.floor((w-pad*2)/(font*.52))));
 const wrap=(value,maxChars)=>{
  const words=String(value??'').split(/\s+/);const lines=[];let line='';
  for(let word of words){
   while(word.length>maxChars){if(line){lines.push(line);line='';}lines.push(word.slice(0,maxChars));word=word.slice(maxChars);}
   if(!word)continue;
   if(!line)line=word;else if((line+' '+word).length<=maxChars)line+=' '+word;else{lines.push(line);line=word;}
  }
  if(line)lines.push(line);return lines.length?lines:[''];
 };
 const pages=[];let ops=[],y=margin;
 const text=(x,top,str,size=font,bold=false)=>{
  const baseline=pageH-top-size;
  ops.push(`BT /${bold?'F2':'F1'} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${baseline.toFixed(2)} Tm (${pdfEscape(str)}) Tj ET`);
 };
 const line=(top)=>ops.push(`0.78 G 0.5 w ${margin} ${(pageH-top).toFixed(2)} m ${pageW-margin} ${(pageH-top).toFixed(2)} l S 0 G`);
 const drawHeader=()=>{
  const headerCells=headers.map((v,i)=>wrap(v,maxChars[i]));
  const h=Math.max(25,Math.max(...headerCells.map(c=>c.length))*9+10);
  ops.push(`0.91 g ${margin} ${(pageH-y-h).toFixed(2)} ${usable} ${h} re f 0 g`);
  let x=margin;headerCells.forEach((lines,i)=>{lines.forEach((v,j)=>text(x+pad,y+5+j*9,v,7.4,true));x+=widths[i];});
  y+=h;line(y);
 };
 const startPage=()=>{
  ops=[];y=margin;
  text(margin,y,title,17,true);y+=25;
  text(margin,y,`Report period: ${from} to ${to}`,9);y+=14;
  text(margin,y,`Generated: ${new Date().toLocaleDateString()}`,8);y+=17;
  drawHeader();
 };
 const finishPage=()=>{
  text(pageW-margin-42,pageH-margin+4,`Page ${pages.length+1}`,7);
  pages.push(ops.join('\n'));
 };
 startPage();
 if(!rows.length){text(margin,y+7,'No records found for this report.',10);}
 rows.forEach((row,index)=>{
  const cells=row.map((v,i)=>wrap(v,maxChars[i]));
  const rowLines=Math.max(1,...cells.map(c=>c.length));
  const rowH=Math.max(22,rowLines*lineH+8);
  if(y+rowH>pageH-margin-18){finishPage();startPage();}
  if(index%2===1)ops.push(`0.97 g ${margin} ${(pageH-y-rowH).toFixed(2)} ${usable} ${rowH} re f 0 g`);
  let x=margin;
  cells.forEach((cell,i)=>{cell.forEach((v,j)=>text(x+pad,y+4+j*lineH,v,font,false));x+=widths[i];});
  y+=rowH;line(y);
 });
 finishPage();
 const objects=[];const add=o=>(objects.push(o),objects.length);
 const catalogId=add('');const pagesId=add('');
 const font1=add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
 const font2=add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
 const pageIds=[];
 pages.forEach(content=>{const stream=content+'\n';const contentId=add(`<< /Length ${new TextEncoder().encode(stream).length} >>\nstream\n${stream}endstream`);const pageId=add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 ${font1} 0 R /F2 ${font2} 0 R >> >> /Contents ${contentId} 0 R >>`);pageIds.push(pageId);});
 objects[catalogId-1]=`<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
 objects[pagesId-1]=`<< /Type /Pages /Kids [${pageIds.map(id=>`${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
 let pdf='%PDF-1.4\n%AMYJAJA\n',offsets=[0];
 objects.forEach((obj,i)=>{offsets.push(new TextEncoder().encode(pdf).length);pdf+=`${i+1} 0 obj\n${obj}\nendobj\n`;});
 const xref=new TextEncoder().encode(pdf).length;pdf+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`;
 offsets.slice(1).forEach(off=>pdf+=`${String(off).padStart(10,'0')} 00000 n \n`);
 pdf+=`trailer\n<< /Size ${objects.length+1} /Root ${catalogId} 0 R >>\nstartxref\n${xref}\n%%EOF`;
 return new Blob([pdf],{type:'application/pdf'});
}
function printReport(){
 if(!reportHeaders.length){$('reportMessage').textContent='Run a report before creating its PDF.';return;}
 try{
  const blob=buildReportPdf(),url=URL.createObjectURL(blob),a=document.createElement('a');
  a.href=url;a.download=`AMYJAJA-${$('reportType').value}-${new Date().toISOString().slice(0,10)}.pdf`;
  a.style.display='none';document.body.appendChild(a);a.click();a.remove();
  $('reportMessage').textContent='Your PDF report has been created. Check Safari Downloads or the Files app.';
  setTimeout(()=>URL.revokeObjectURL(url),60000);
 }catch(error){$('reportMessage').textContent=`Could not create the PDF: ${error.message||'Please try again.'}`;}
}
$('runReport').addEventListener('click',renderReport);$('reportType').addEventListener('change',renderReport);$('exportReport').addEventListener('click',exportReport);$('printReport').addEventListener('click',printReport);

function escapeHtml(v){return String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
async function renderDashboard(){
  const [items,bales,sales,payments]=await Promise.all([allPurchases(),buildBaleProductionRows(),allSales(),allPayments()]);
  const totalPurchaseCost=items.reduce((sum,p)=>sum+Number(p.totalCost||0),0);
  const totalRevenue=sales.reduce((sum,s)=>sum+Number(s.total||0),0);
  const paymentsReceived=sales.reduce((sum,s)=>sum+Number(s.initialPayment||0),0)+payments.reduce((sum,p)=>sum+Number(p.amount||0),0);
  const outstanding=Math.max(0,totalRevenue-paymentsReceived);
  const totalExpenses=bales.reduce((sum,b)=>sum+b.totalExpenses,0);
  const grossProfit=bales.reduce((sum,b)=>sum+b.grossProfit,0);
  const realisedNet=bales.reduce((sum,b)=>sum+b.netProfit,0);
  const remainingStock=bales.reduce((sum,b)=>sum+Math.max(0,b.remainingYards)*b.costPerYard,0);
  const finished=bales.filter(b=>b.status==='FINISHED').length;
  const selling=bales.filter(b=>b.remainingYards>0.3).length;
  const eligible=bales.filter(b=>b.salesEligible&&b.remainingYards>0.3).length;
  $("purchaseCount").textContent=items.length;
  $("purchaseTotal").textContent=money(totalPurchaseCost);
  $("dashboardBales").textContent=bales.length;
  $("dashboardFinished").textContent=finished;
  $("dashboardSelling").textContent=selling;
  $("dashboardRevenue").textContent=money(totalRevenue);
  $("dashboardExpenses").textContent=money(totalExpenses);
  $("dashboardGross").textContent=money(grossProfit);
  $("dashboardNet").textContent=money(realisedNet);
  $("dashboardStock").textContent=money(remainingStock);
  $("dashboardOutstanding").textContent=money(outstanding);
  $("dashboardEligible").textContent=eligible;
}
function formRecord(){
  const weight=num("weight"), rmbCost=num("rmbCost"), rate=num("rate"), chinaExpense=num("chinaExpense"), yardsPerKg=num("yardsPerKg");
  if(weight<=0||rmbCost<0||rate<=0||chinaExpense<0||yardsPerKg<=0)throw new Error("Enter a positive weight, exchange rate and yards-per-kg. Costs and expenses cannot be negative.");
  const goodsCost=weight*rmbCost*rate, chinaExpenseNaira=chinaExpense*rate;
  return {date:$("date").value,source:$("source").value.trim(),description:$("description").value.trim(),colour:$("colour").value.trim(),weight,rmbCost,rate,chinaExpense,yardsPerKg,goodsCost,chinaExpenseNaira,totalCost:goodsCost+chinaExpenseNaira,costPerKg:(goodsCost+chinaExpenseNaira)/weight};
}
$("purchaseForm").addEventListener("submit",async e=>{
  e.preventDefault(); $("formError").textContent="";
  try{
    const data=formRecord(), editId=$("editId").value;
    if(!data.date||!data.description)throw new Error("Enter the purchase date and item description.");
    let record;
    if(editId){
      const old=(await allPurchases()).find(x=>x.id===editId);
      const linked=(await allAllocations()).filter(a=>a.purchaseId===old?.purchaseId);
      if(linked.length&&!confirm(`This purchase is already linked to ${linked.length} bale allocation(s). Saving changes will recalculate their allocated yards and costs. Continue?`))return;
      record={...old,...data,updatedAt:new Date().toISOString()};
    }else{
      const purchaseId=await newPurchaseId(data.date);
      record={...data,id:crypto.randomUUID(),purchaseId,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
    }
    await savePurchase(record); if(editId)await recalculateAllocationsForPurchase(record); clearForm(); await renderPurchases(); await renderAllocations(); await renderDashboard();
  }catch(err){$("formError").textContent=err.message||"Could not save this purchase.";}
});
["weight","rmbCost","rate","chinaExpense"].forEach(id=>$(id).addEventListener("input",calc));
$("newPurchase").addEventListener("click",()=>openForm());
$("cancelForm").addEventListener("click",clearForm);
$("goPurchases").addEventListener("click",()=>showScreen("purchases"));
document.querySelectorAll(".tab").forEach(b=>b.addEventListener("click",()=>showScreen(b.dataset.screen)));

$("clearAllRecords").addEventListener("click",async()=>{
 if(!confirm("Permanently delete ALL purchases, bale allocations, expenses, sales and customer payments stored in this browser? This cannot be undone. Create and save a backup first if you may need these records."))return;
 try{await clearAllBusinessRecords();editingSaleId="";editingPaymentId="";["saleForm","paymentForm"].forEach(id=>$(id).classList.add("hidden"));await renderPurchases();await renderAllocations();await renderExpenses();await renderProduction();await renderSales();await renderDashboard();alert("All business records have been cleared from this browser. The app itself and its backup/restore feature are unchanged.");}
 catch(err){alert(err.message||"Could not clear records.");}
});

$("exportBackup").addEventListener("click",async()=>{
  const button=$("exportBackup"), status=$("lastBackup");
  button.disabled=true; status.textContent="Preparing backup…";
  try {
    const data={app:"AMYJAJA",backupVersion:4,createdAt:new Date().toISOString(),purchases:await allPurchases(),allocations:await allAllocations(),expenses:await allExpenses(),sales:await allSales(),payments:await allPayments()};
    const blob=new Blob([JSON.stringify(data,null,2)],{type:"application/json"});
    const url=URL.createObjectURL(blob), a=document.createElement("a");
    a.href=url; a.download=`AMYJAJA-backup-${new Date().toISOString().slice(0,10)}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1500);
    localStorage.setItem("amyjaja-last-backup-generated",data.createdAt);
    status.textContent=`Backup file generated: ${data.purchases.length} purchase(s), ${(data.allocations||[]).length} allocation(s). Check your Files/Downloads folder to confirm it was saved.`;
  } catch(err) {
    status.textContent=`Backup could not be generated: ${err.message||"Please try again."}`;
  } finally { button.disabled=false; }
});
$("restoreFile").addEventListener("change",async e=>{
  selectedRestore=null;$("restoreBackup").disabled=true;$("restoreStatus").textContent="";
  const file=e.target.files?.[0];if(!file)return;
  try{
    const data=JSON.parse(await file.text());
    if(data.app!=="AMYJAJA"||![1,2,3,4].includes(data.backupVersion)||!Array.isArray(data.purchases)||(data.backupVersion>=2&&!Array.isArray(data.allocations))||(data.backupVersion>=3&&!Array.isArray(data.expenses))||(data.backupVersion>=4&&(!Array.isArray(data.sales)||!Array.isArray(data.payments))))throw new Error("This does not look like a supported AMYJAJA backup.");
    selectedRestore=data;$("restoreBackup").disabled=false;$("restoreStatus").textContent=`Backup checked: ${data.purchases.length} purchase records and ${(data.allocations||[]).length} allocation records, ${(data.expenses||[]).length} expense records, ${(data.sales||[]).length} sales and ${(data.payments||[]).length} payments.`;
  }catch(err){$("restoreStatus").textContent=err.message;}
});
$("restoreBackup").addEventListener("click",async()=>{
  if(!selectedRestore)return;
  if(!confirm("This will replace all purchase, bale-allocation and expense records currently in this browser. Continue?"))return;
  for(const [collection,storeName] of Object.entries(CLOUD_STORES)){const existing=await localStoreRecords(storeName);existing.forEach(r=>queueCloudOp(collection,r.id,null,true));}
  const tx=db.transaction([STORE,ALLOCATION_STORE,EXPENSE_STORE,SALE_STORE,PAYMENT_STORE],"readwrite"), store=tx.objectStore(STORE), allocationStore=tx.objectStore(ALLOCATION_STORE), expenseStore=tx.objectStore(EXPENSE_STORE),saleStore=tx.objectStore(SALE_STORE),paymentStore=tx.objectStore(PAYMENT_STORE);store.clear();allocationStore.clear();expenseStore.clear();saleStore.clear();paymentStore.clear();
  selectedRestore.purchases.forEach(p=>store.put(p));(selectedRestore.allocations||[]).forEach(a=>allocationStore.put(a));(selectedRestore.expenses||[]).forEach(x=>expenseStore.put(x));(selectedRestore.sales||[]).forEach(x=>saleStore.put(x));(selectedRestore.payments||[]).forEach(x=>paymentStore.put(x));
  tx.oncomplete=async()=>{for(const [collection,storeName] of Object.entries(CLOUD_STORES)){const rows=await localStoreRecords(storeName);rows.forEach(r=>queueCloudOp(collection,r.id,r,false));}selectedRestore=null;$("restoreFile").value="";$("restoreBackup").disabled=true;$("restoreStatus").textContent="Restore completed.";await renderPurchases();await renderAllocations();await renderExpenses();await renderProduction();await renderSales();await renderDashboard();};
  tx.onerror=()=>{$("restoreStatus").textContent="Restore failed. Existing data may need checking."};
  tx.onabort=()=>{$("restoreStatus").textContent="Restore was cancelled. Existing data has not been confirmed."};
});
async function init(){
  try{db=await openDB();}catch(e){alert("This browser could not open local storage for AMYJAJA.");return;}
  $("connection").textContent=navigator.onLine?"Online":"Offline";
  window.addEventListener("online",()=>$("connection").textContent="Online");
  window.addEventListener("offline",()=>$("connection").textContent="Offline");
  renderLastCloudSync();
  const last=localStorage.getItem("amyjaja-last-backup-generated");
  if(last)$("lastBackup").textContent=`Last backup file generated: ${new Date(last).toLocaleString()}. Confirm it is present in Files/Downloads.`;
  await renderDashboard();
  initFirebaseCloud();
  if("serviceWorker" in navigator && location.protocol.startsWith("http"))navigator.serviceWorker.register("./service-worker.js").catch(()=>{});
}
init();
