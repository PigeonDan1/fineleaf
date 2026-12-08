import { bindTranslation } from "./i18n.mjs";

const id = name => document.getElementById(name);
const names = ['toc','pdf','text','notes'];
const panes = {toc:id('toc-sidebar'),pdf:id('pdf-pane'),text:id('paper-stage'),notes:id('margin-pane')};
const defaults = {toc:185,pdf:415,text:570,notes:310};
const minimum = {toc:124,pdf:180,text:240,notes:240};
const storageKey = 'fineleaf_layout_v1';

export function reviewLayout(onChange, desktop = {toc:true,pdf:false,text:true,notes:true}) {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(storageKey)); } catch {}
  const state = {desktop:{...desktop, ...saved?.desktop},
    mobile:{toc:false,pdf:false,text:true,notes:false, ...saved?.mobile}, sizes:saved?.sizes || {}};
  const grid = id('workspace-grid');
  const mobile = () => matchMedia('(max-width:900px)').matches;
  const localPreferences = () => mobile() ? state.mobile : state.desktop;
  const param = new URLSearchParams(location.search).get('panes');
  const urlName = key => key === 'notes' ? 'comments' : key;
  const tokens = new Set(param?.split(',').map(token => token.trim()));
  let shared = param === null ? null : Object.fromEntries(names.map(k => [k, tokens.has(urlName(k))]));
  if (shared && !shared.pdf && !shared.text) shared.text = true;
  const preferences = () => shared || localPreferences();
  const persist = () => localStorage.setItem(storageKey,JSON.stringify(state));
  const effectivePanes = (p, narrow) => narrow
    ? {...p, text:p.text && !p.pdf, notes:p.notes && !p.pdf}
    : p;
  let handles = [], shown = [], layoutKey = '', drag, lastNarrow = null, lastWidth = 0;
  function widths() {
    const weights = state.sizes[layoutKey] || defaults;
    const room = grid.clientWidth - (shown.length-1)*7;
    const widths = {};
    let remaining = room, flexible = [...shown];
    while (flexible.length) {
      const total = flexible.reduce((s,k)=>s+weights[k],0);
      const small = flexible.filter(k=>remaining*weights[k]/total < minimum[k]);
      if (!small.length) {
        for (const k of flexible) widths[k] = remaining*weights[k]/total;
        break;
      }
      for (const k of small) { widths[k]=minimum[k]; remaining-=minimum[k]; }
      flexible = flexible.filter(k=>!small.includes(k));
    }
    return widths;
  }
  function setTracks(w) {
    grid.style.gridTemplateColumns = shown.map(k=>w[k]+'px').join(' 7px ');
    handles.forEach((h,i)=>{
      const left=shown[i],right=shown[i+1],total=w[left]+w[right];
      h.setAttribute('aria-valuemin',Math.round(100*minimum[left]/total));
      h.setAttribute('aria-valuemax',Math.round(100*(1-minimum[right]/total)));
      h.setAttribute('aria-valuenow',Math.round(100*w[left]/total));
    });
  }
  function changePair(left,right,initial,delta) {
    const change = Math.max(minimum[left]-initial[left],Math.min(initial[right]-minimum[right],delta));
    const w = {...initial,[left]:initial[left]+change,[right]:initial[right]-change};
    state.sizes[layoutKey]=w;
    setTracks(w);
  }
  function makeHandle(left,right) {
    const h=document.createElement('div');
    h.className='pane-splitter';
    h.tabIndex=0;
    h.setAttribute('role','separator');
    h.setAttribute('aria-orientation','vertical');
    bindTranslation(h, 'aria-label', 'splitPanes', {left: {key: left}, right: {key: right}});
    const reset=()=>{delete state.sizes[layoutKey];setTracks(widths());persist();};
    h.addEventListener('dblclick',reset);
    h.addEventListener('keydown',e=>{
      if (e.key==='Home') reset();
      else if (['ArrowLeft','ArrowRight'].includes(e.key)) {
        e.preventDefault(); changePair(left,right,widths(),e.key==='ArrowLeft'?-16:16); persist();
      }
    });
    h.addEventListener('pointerdown',e=>{
      if(e.button!==0) return;
      e.preventDefault();h.setPointerCapture(e.pointerId);
      drag={x:e.clientX,widths:widths()}; document.body.classList.add('pane-resizing');
    });
    h.addEventListener('pointermove',e=>{
      if(drag && h.hasPointerCapture(e.pointerId)) changePair(left,right,drag.widths,e.clientX-drag.x);
    });
    h.addEventListener('lostpointercapture',()=>{
      drag=null;document.body.classList.remove('pane-resizing');persist();
    });
    panes[left].after(h);
    return h;
  }
  function apply() {
    const p=preferences(), narrow=mobile();
    if (!p.pdf && !p.text) p.text=true;
    const effective = effectivePanes(p, narrow);
    lastNarrow = narrow;
    lastWidth = grid.clientWidth;
    for (const k of names) {
      panes[k].hidden=!effective[k];
      panes[k].inert=!effective[k];
      const btn=id('btn-toggle-'+k);
      btn.setAttribute('aria-pressed',String(effective[k]));
      btn.setAttribute('aria-expanded',String(effective[k]));
    }
    id('app').classList.toggle('mobile-sheet-open',narrow&&effective.notes);
    id('app').classList.toggle('toc-drawer-open',narrow&&effective.toc);
    id('toc-backdrop').hidden=!(narrow&&effective.toc);
    id('btn-mobile-comments').hidden=narrow && !effective.text;
    panes.pdf.tabIndex=effective.pdf?0:-1;
    const visible=names.filter(k=>effective[k]);
    const key=(narrow?'mobile-':'desktop-')+visible.join('-');
    if(layoutKey!==key) {
      handles.forEach(h=>h.remove());handles=[];shown=visible;layoutKey=key;
      if(!narrow) handles=shown.slice(1).map((k,i)=>makeHandle(shown[i],k));
    }
    if(narrow) grid.style.removeProperty('grid-template-columns');
    else if(grid.clientWidth) setTracks(widths());
    onChange(effective);
  }
  function set(k,value) {
    const narrow=mobile();
    const current = preferences();
    const effective = effectivePanes(current, narrow);
    if (effective[k] === value) return;
    const p = k === 'toc' ? {...current} : {...effective};
    if (k==='pdf' || k==='text') {
      const other=k==='pdf'?'text':'pdf';
      if (!value && !p[other]) {
        if (!narrow) return;
        p[other]=true;
      }
      if(value && narrow) p[other]=false;
    }
    if (k==='notes' && value && narrow && !p.text) {p.pdf=false;p.text=true;}
    if (k==='text' && value && narrow && localPreferences().notes) p.notes=true;
    p[k]=value;
    Object.assign(localPreferences(), p);
    shared = {...p, notes:k==='pdf' && value && narrow ? false : p.notes};
    persist();
    const url = new URL(location.href);
    url.searchParams.set('panes', names.filter(name => shared[name]).map(urlName).join(','));
    // URLSearchParams escapes commas. Keep this one list readable in copied links.
    url.search = url.search.replace(/([?&]panes=)([^&]*)/, (_, prefix, list) => prefix + list.replaceAll('%2C', ','));
    history.replaceState(history.state, '', url);
    apply();
  }
  for(const k of names) id('btn-toggle-'+k).addEventListener('click',()=>set(k,panes[k].hidden));
  id('btn-close-toc').addEventListener('click',()=>set('toc',false));
  id('toc-backdrop').addEventListener('click',()=>set('toc',false));
  id('btn-close-sheet').addEventListener('click',()=>set('notes',false));
  id('btn-mobile-comments').addEventListener('click',()=>set('notes',true));
  window.addEventListener('resize',()=>{
    const narrow = mobile();
    if (narrow === lastNarrow && narrow && grid.clientWidth === lastWidth) return;
    apply();
  });
  return {apply,set};
}
