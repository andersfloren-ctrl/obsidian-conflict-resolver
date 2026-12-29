// UI test against a simulated Obsidian. Usage: node local/ui-test.cjs main.js [all|perf|split|drag]
{const a=process.argv.slice(2),only=a[1]||"all",want=k=>only==="all"||only===k;const print=t=>{console.log(t);if(/FEL/.test(t))process.exitCode=1};
 const src=require("fs").readFileSync(a[0],"utf8"); const log=[]; const ok=(c,m)=>log.push((c?'OK  ':'FEL ')+m);
 function El(){this.kids=[];this.cls=[];this.style={};this.h={};this.txt='';this.win={innerWidth:1400,innerHeight:900}}
 El.prototype={setCssStyles(o){Object.assign(this.style,o)},addClass(c){this.cls.push(c)},removeClass(){},toggleClass(){},setText(t){this.txt=t},setAttribute(){},empty(){this.kids=[]},detach(){},appendChild(k){this.kids.push(k)},querySelectorAll(){return[]},focus(){},
  createEl(t,o){const e=new El;o=o||{};e.txt=o.text||'';if(o.cls)e.cls.push(o.cls);this.kids.push(e);return e},createDiv(o){return this.createEl('div',o)},createSpan(o){return this.createEl('span',o)},
  addEventListener(n,f){this.h[n]=f},setPointerCapture(){},getBoundingClientRect(){return{left:200,right:1200,top:100,bottom:130}},
  find(t){if(this.txt.startsWith(t))return this;for(const k of this.kids){const r=k.find(t);if(r)return r}return null}};
 let menu=[];
 class Modal{constructor(app){this.app=app;['containerEl','modalEl','titleEl','contentEl'].forEach(k=>this[k]=new El)}open(){Modal.last=this;this.onOpen()}close(){this.closed=true;this.onClose&&this.onClose()}}
 const obs={Plugin:class{constructor(app){this.app=app}},PluginSettingTab:class{},Modal,Notice:class{constructor(m){log.push('NOTICE '+m)}},Menu:class{addItem(f){const i={setTitle(t){i.t=t;return i},onClick(g){i.g=g;return i}};f(i);menu.push(i);return this}showAtMouseEvent(){}},normalizePath:p=>p.replace(/^\/+/,''),setIcon(){},Platform:{isMobile:false},debounce:(f)=>{let on=false;const d=()=>{if(on)return;on=true;setTimeout(()=>{on=false;f()},5)};d.cancel=()=>{};return d}};
 const mod={exports:{}}; new Function('module','exports','require',src)(mod,mod.exports,n=>obs);
 const F=(n)=>({name:n,path:n,parent:{path:''}}); const calls=[]; const texts={};
 const leaf=n=>({n,openFile:async f=>{calls.push(n+':'+f.name)}});
 const go=async names=>{const files=names.map(F);files.forEach((f,i)=>texts[f.path]='rad\n'+i+'\n');calls.length=0;menu=[];
  const app={vault:{getFiles:()=>files,read:async f=>texts[f.path]},fileManager:{trashFile:async()=>calls.push('TRASH')},workspace:{getLeavesOfType:()=>[],getLeaf:k=>leaf('leaf-'+k),createLeafBySplit:(l,d)=>leaf('split-'+d+'-av-'+l.n)}};
  const p=new mod.exports.default(app);await p.scanAndShow();for(let i=0;i<50;i++)await null;return Modal.last};
 let done=false;
 (async()=>{
  if(want('perf')){let reads=0,scans=0,ready=null;const H={create:[],rename:[]};const files=[];for(let i=0;i<500;i++)files.push(F('n'+i+'.md'));files.push(F('A.md'),F('A.sync-conflict-20260101-000000-AAAAAAA.md'));
   const app={vault:{on:(n,f)=>{H[n].push(f);return{}},getFiles:()=>{scans++;return files},read:async()=>{reads++;return'x'}},workspace:{getLeavesOfType:()=>[],onLayoutReady:f=>{ready=f}}};
   const p=new mod.exports.default(app);Object.assign(p,{loadData:async()=>null,addSettingTab(){},addCommand(){},registerEvent(){},register(){}});await p.onload();
   files.forEach(f=>H.create.forEach(h=>h(f)));ready();await new Promise(r=>setTimeout(r,60));
   ok(scans===1,'one scan at startup with '+files.length+' files (scans: '+scans+', reads: '+reads+')');
   const before=scans;files.slice(0,100).forEach(f=>H.create.forEach(h=>h(f)));await new Promise(r=>setTimeout(r,60));ok(scans===before+1,'100 new files in a burst give one scan (got '+(scans-before)+')');}
  let m=await go(['A.md','A.sync-conflict-20260101-000000-AAAAAAA.md']); if(want('split')){let b=m.contentEl.find('Open in split view');
  ok(!!b,'split-knappen finns'); b.onclick({}); for(let i=0;i<50;i++)await null;
  ok(calls.join()==='leaf-tab:A.md,split-vertical-av-leaf-tab:A.sync-conflict-20260101-000000-AAAAAAA.md','original vänster, kopia höger'); ok(m.closed,'fönstret stängs'); ok(!calls.includes('TRASH'),'inget raderas');
  m=await go(['B.md','B.sync-conflict-20260101-000000-AAAAAAA.md','B.sync-conflict-20260102-000000-BBBBBBB.md']); m.contentEl.find('Open in split view').onclick({}); ok(menu.length===2,'två kopior ger meny'); menu[1].g(); for(let i=0;i<50;i++)await null; ok(calls[1].includes('BBBBBBB'),'rätt kopia väljs');
}
  if(want('drag')){
  const pos=()=>m.modalEl.style.left+' '+m.modalEl.style.top;const t=m.titleEl,ev=(x,y)=>({button:0,clientX:x,clientY:y,pointerId:1,preventDefault(){}});
  t.h.pointermove(ev(5,5)); ok(!m.modalEl.style.left,'flyttas inte utan klick');
  t.h.pointerdown(ev(300,110));t.h.pointermove(ev(350,140)); ok(pos()==='50px 30px','dras 50,30');t.h.pointerup();
  t.h.pointerdown(ev(300,110));t.h.pointermove(ev(310,110)); ok(pos()==='60px 30px','andra draget fortsätter från läget');
  t.h.pointermove(ev(310.4,110.3)); ok(pos()==='60px 30px','avrundas till hela pixlar');
  t.h.pointermove(ev(-9999,-9999)); ok(pos()==='-1030px -30px','rubriken hålls kvar på skärmen');
 }})().then(()=>print(log.join('\n')+'\nKLART'),e=>print(log.join('\n')+'\nFEL '+e+' '+e.stack));
}
