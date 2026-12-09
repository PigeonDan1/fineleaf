import { bindTranslation } from "./i18n.mjs";
import { overlayScrollbar } from "./scrollbars.mjs";

export function pdfViewer({fetchPdfMap, fetchPdfBytes, isReady, getPaperHash, defaultZoom = 100, defaultLocked = false}) {
  const pane=document.getElementById('pdf-pane'), stack=document.getElementById('pdf-pages');
  const status=document.getElementById('pdf-status'), stage=document.getElementById('paper-stage');
  const body=document.getElementById('paper-body');
  const toolbar = document.getElementById('pdf-toolbar');
  const pageInput = document.getElementById('pdf-page-number');
  const pageTotal = document.getElementById('pdf-page-total');
  const zoomInput = document.getElementById('pdf-zoom');
  const zoomOut = document.getElementById('pdf-zoom-out');
  const zoomIn = document.getElementById('pdf-zoom-in');
  const lockButton = document.getElementById('pdf-lock-horizontal');
  const minZoom = 50, maxZoom = 400, focusRatio = .37;
  const RENDER_MARGIN = 0.85, KEEP_MARGIN = 2.2, MAX_CANVAS_PIXELS = 5_242_880, MAX_CANVAS_DIM = 4096;
  let zoom = defaultZoom, locked = defaultLocked, selectedPage;
  let center = .5, left = 0, viewportWidth = 0, contentWidth = 0;
  let lastPaneWidth = 0, lastStackWidth = 0;
  const horizontalScrollbar = overlayScrollbar(pane, stack, 'pdfHorizontalScroll', null, {
    horizontal:true, isDisabled:() => locked,
  });
  let map, doc, pages=[], bound=false, visible=false, frame=0, rendering=0;
  let generation=0, loading=false, resizeTimer, resizing=false, lastChecked=0, lastAnchor='';
  let destinations = new Map();
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  function setStatus(key = '') {
    status.hidden = !key;
    bindTranslation(status, '', key);
  }
  const schedule=()=>{if (visible && !frame) frame=requestAnimationFrame(update);};

  function cappedDimensions(width, pixelRatio, aspect) {
    let targetWidth = Math.round(width * pixelRatio);
    if (!targetWidth) return null;
    let targetHeight = Math.ceil(targetWidth * aspect);
    if (targetWidth * targetHeight > MAX_CANVAS_PIXELS || Math.max(targetWidth, targetHeight) > MAX_CANVAS_DIM) {
      const cap = Math.min(
        1,
        MAX_CANVAS_DIM / Math.max(targetWidth, targetHeight),
        Math.sqrt(MAX_CANVAS_PIXELS / (targetWidth * targetHeight))
      );
      targetWidth = Math.max(1, Math.floor(targetWidth * cap));
      targetHeight = Math.max(1, Math.floor(targetHeight * cap));
      if (targetWidth * targetHeight > MAX_CANVAS_PIXELS) {
        targetHeight = Math.max(1, Math.floor(MAX_CANVAS_PIXELS / targetWidth));
      }
    }
    return {width: targetWidth, height: targetHeight};
  }

  async function render(page) {
    const width=page.el.clientWidth, pixelRatio=devicePixelRatio || 1;
    const target=cappedDimensions(width, pixelRatio, page.aspect);
    if (!target || page.pending || !doc) return;
    const currentCanvas = page.el.querySelector('canvas');
    if (page.size === target.width || (currentCanvas && Math.abs(page.size - target.width) <= 2)) return;
    const current=doc;
    rendering++;page.pending=true;
    try {
      const pdfPage=await current.getPage(page.number);
      if (!page.keep || doc!==current) return;
      const base=pdfPage.getViewport({scale:1});
      page.aspect=base.height/base.width;
      const final=cappedDimensions(width, pixelRatio, page.aspect) || target;
      if (currentCanvas && (page.size === final.width || Math.abs(page.size - final.width) <= 2)) return;
      const viewport=pdfPage.getViewport({scale:Math.min(final.width/base.width, final.height/base.height)});
      const canvas=document.createElement('canvas');
      canvas.width=final.width;canvas.height=final.height;
      page.task=pdfPage.render({canvasContext:canvas.getContext('2d',{alpha:false}),viewport});
      await page.task.promise;
      if(page.keep && doc===current) {
        const existing=page.el.querySelector('canvas');
        if (existing) existing.replaceWith(canvas);
        else page.el.prepend(canvas);
        page.size=final.width;
      }
    } catch(e) {
      if(e.name!=='RenderingCancelledException' && doc===current) {
        page.size=target.width;setStatus('pdfPageFailed');
      }
    } finally {page.task=null;page.pending=false;rendering--;schedule();}
  }

  const footnotes = document.getElementById('paper-footnotes');
  const references = document.getElementById('paper-references');
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
  const isFloat = entry => entry.type === 'figure' || entry.type === 'table';
  let leader = null, lastSource = stage, settleTimer, column = 0;
  const written = new Map();

  function positionHorizontally() {
    if (!pane.clientWidth) return;
    viewportWidth = pane.clientWidth;
    contentWidth = pane.scrollWidth;
    pane.scrollLeft = clamp(center * contentWidth - viewportWidth / 2, 0, Math.max(0, contentWidth - viewportWidth));
    left = pane.scrollLeft;
  }

  function trackHorizontal() {
    // Resizing can clamp scrollLeft before the observer restores the saved center.
    if (pane.clientWidth !== viewportWidth || pane.scrollWidth !== contentWidth) return false;
    const drift = Math.abs(pane.scrollLeft - left);
    if (locked) {
      if (drift > 0.75) pane.scrollLeft = left;
    } else if (drift > 0.5) {
      left = pane.scrollLeft;
      center = (left + viewportWidth / 2) / contentWidth;
    }
    return true;
  }

  function focusOffset() { return pane.clientHeight * focusRatio; }

  function pageAtFocus() {
    const focus = pane.scrollTop + focusOffset();
    return pages.find(({el}) => el.offsetTop + el.clientHeight > focus) || pages.at(-1);
  }

  function pageValue() { return String(selectedPage ?? pageAtFocus()?.number ?? ''); }
  function zoomValue() { return `${zoom}%`; }

  function updateZoom() {
    pane.style.setProperty('--pdf-width', zoomValue());
    positionHorizontally();
    zoomInput.value = zoomValue();
    zoomOut.disabled = zoom <= minZoom;
    zoomIn.disabled = zoom >= maxZoom;
    horizontalScrollbar();
  }

  function scrollVertically(el, top) {
    const clamped = clamp(top, 0, Math.max(0, el.scrollHeight - el.clientHeight));
    el.scrollTo({top: clamped, left:el.scrollLeft, behavior:'instant'});
    written.set(el, {top: el.scrollTop, until: performance.now() + 260});
  }

  function setZoom(value) {
    const next = clamp(Math.round(value), minZoom, maxZoom);
    if (next === zoom) return;
    trackHorizontal();
    const page = pageAtFocus()?.el;
    const fraction = page ? (pane.scrollTop + focusOffset() - page.offsetTop) / page.clientHeight : 0;
    zoom = next;
    updateZoom();
    if (page) scrollVertically(pane, page.offsetTop + fraction * page.clientHeight - focusOffset());
    schedule();
  }

  function setLocked(value) {
    locked = value;
    pane.classList.toggle('pdf-horizontal-locked', locked);
    lockButton.setAttribute('aria-pressed', String(locked));
    horizontalScrollbar();
  }

  function resetView() {
    zoom = defaultZoom;
    center = .5;
    selectedPage = undefined;
    setLocked(defaultLocked);
    updateZoom();
    scrollVertically(pane, 0);
    schedule();
  }

  function bindInput(input, read, commit) {
    let edited = false;
    input.addEventListener('focus', () => input.select());
    input.addEventListener('input', () => { edited = true; });
    input.addEventListener('blur', () => {
      if (edited) commit(input.value.trim());
      edited = false;
      input.value = read();
    });
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      event.preventDefault();
      if (event.key === 'Escape') edited = false;
      input.blur();
    });
  }

  bindInput(zoomInput, zoomValue, input => {
    const value = input.replace(',', '.');
    if (!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)\s*%?$/.test(value)) return;
    const number = parseFloat(value);
    const ratio = !value.endsWith('%') && Math.abs(number) < 10;
    setZoom(ratio ? number * 100 : number);
  });
  bindInput(pageInput, pageValue, value => {
    if (!pages.length || !/^[+-]?\d+$/.test(value)) return;
    const number = clamp(Number(value), 1, pages.length);
    const {el} = pages[number - 1];
    selectedPage = number;
    if (twoColumns(number)) column = 0;
    lead(pane);
    scrollVertically(pane, el.offsetTop + Math.min(0, el.clientHeight / 2 - focusOffset()));
    schedule();
  });
  zoomOut.addEventListener('click', () => setZoom(zoom - 10));
  zoomIn.addEventListener('click', () => setZoom(zoom + 10));
  document.getElementById('pdf-fit-width').addEventListener('click', () => setZoom(100));
  lockButton.addEventListener('click', () => {
    trackHorizontal();
    setLocked(!locked);
  });

  function lead(source) {
    if (!bound) return;
    lastSource = leader = source;
    written.delete(source);
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => { leader = null; }, 200);
  }

  function follow(el, top) {
    const target = clamp(top, 0, Math.max(0, el.scrollHeight - el.clientHeight));
    const delta = target - el.scrollTop;
    if (Math.abs(delta) <= 1.5) return;
    const step = reduced.matches || Math.abs(delta) <= 2.5 || Math.abs(delta) > el.clientHeight * 2
      ? delta : Math.sign(delta) * Math.max(1, Math.abs(delta) * .28);
    if (el === pane) selectedPage = undefined;
    if (leader && leader !== el) {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => { leader = null; }, 200);
    }
    scrollVertically(el, el.scrollTop + step);
    schedule();
  }

  function track(el) {
    let lastTop = el.scrollTop;
    el.addEventListener('wheel', event => {
      if (!event.ctrlKey && !event.shiftKey && event.deltaY) lead(el);
    }, {passive: true});
    if (el === pane) {
      let touchStart = null;
      el.addEventListener('touchstart', event => {
        touchStart = event.touches.length === 1
          ? {x: event.touches[0].clientX, y: event.touches[0].clientY}
          : null;
      }, {passive: true});
      el.addEventListener('touchmove', event => {
        if (event.touches.length !== 1 || !touchStart) {
          touchStart = null;
          return;
        }
        const dx = event.touches[0].clientX - touchStart.x;
        const dy = event.touches[0].clientY - touchStart.y;
        if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 4) lead(pane);
      }, {passive: true});
      const clearTouch = () => { touchStart = null; };
      el.addEventListener('touchend', clearTouch, {passive: true});
      el.addEventListener('touchcancel', clearTouch, {passive: true});
    } else {
      el.addEventListener('touchmove', () => lead(el), {passive: true});
    }
    el.addEventListener('keydown', event => {
      if (el === pane && event.target !== pane) return;
      if (['ArrowDown','ArrowUp','PageDown','PageUp','Home','End',' '].includes(event.key)) lead(el);
    });
    el.addEventListener('scroll', () => {
      const stableWidth = el !== pane || trackHorizontal();
      const top = el.scrollTop;
      const rec = written.get(el);
      const now = performance.now();
      const programmatic = Boolean(rec && now <= rec.until && Math.abs(top - rec.top) <= 2);
      if (rec && now > rec.until) written.delete(el);
      if (stableWidth && top !== lastTop && !programmatic && (!leader || leader === el)) {
        if (el === pane) selectedPage = undefined;
        lead(el);
      }
      lastTop = top;
      schedule();
    }, {passive: true});
  }

  function resetBinding() {
    clearTimeout(settleTimer);
    leader = null;
    lastSource = stage;
    lastAnchor = '';
    column = 0;
    written.clear();
  }

  function twoColumns(page) {
    return (map.columns || inferredColumns)[page - 1] === 2;
  }

  let inferredColumns = [];
  function inferColumns(next) {
    const sides = next.pages.map(() => [[], []]);
    for (const entry of Object.values(next.blocks)) {
      if (entry.type !== 'paragraph' && entry.type !== 'itemize') continue;
      for (const region of entry.regions) {
        const [left, top, right, bottom] = region.rect;
        if (right - left >= .48) continue;
        if (right <= .53) sides[region.page - 1][0].push([top, bottom]);
        if (left >= .47) sides[region.page - 1][1].push([top, bottom]);
      }
    }
    return sides.map(([left, right]) => left.some(([top, bottom]) =>
      right.some(([otherTop, otherBottom]) => top < otherBottom && otherTop < bottom)) ? 2 : 1);
  }

  function regionColumn(region) {
    return (region.rect[0] + region.rect[2]) / 2 >= .5 ? 1 : 0;
  }

  // Convert each piece of a multi-column or multi-page block into pane coordinates.
  function pieces(entry, geometry) {
    return entry.regions.map(region => {
      const page = geometry?.[region.page - 1] || pages[region.page - 1].el;
      const [, y0, , y1] = region.rect;
      const height = page.clientHeight;
      return {region, top: page.offsetTop + y0 * height, height: (y1 - y0) * height};
    });
  }

  function pdfPosition(entry, fraction) {
    const parts = pieces(entry);
    let offset = clamp(fraction, 0, 1) * parts.reduce((sum, p) => sum + p.height, 0);
    for (const part of parts) {
      if (offset <= part.height || part === parts.at(-1)) {
        if (twoColumns(part.region.page)) column = regionColumn(part.region);
        return part.top + Math.min(offset, part.height);
      }
      offset -= part.height;
    }
  }

  function pdfAnchor(blocks, focus) {
    let best, bestFloat;
    const top = pane.scrollTop, viewport = pane.clientHeight, bottom = top + viewport;
    const geometry = pages.map(({el}) => ({offsetTop: el.offsetTop, clientHeight: el.clientHeight}));
    const pageDistance = geometry.map(el => Math.max(0, el.offsetTop - focus, focus - el.offsetTop - el.clientHeight));
    for (const {id, el, entry} of blocks) {
      if (entry.type === 'footnote') continue;
      const floating = isFloat(entry);
      const parts = pieces(entry, geometry);
      const total = parts.reduce((sum, p) => sum + p.height, 0);
      let previous = 0;
      for (const part of parts) {
        const end = part.top + part.height;
        const onPage = selectedPage ? part.region.page === selectedPage : end > top && part.top < bottom;
        if (onPage) {
          const gap = Math.max(0, part.top - focus, focus - end);
          // Resolve the page and reading column before choosing a line. Otherwise
          // each paragraph break can send Text back across the facing column.
          const pageGap = pageDistance[part.region.page - 1];
          const [left, , right] = part.region.rect;
          const otherColumn = twoColumns(part.region.page) && (right <= .53 || left >= .47) &&
            regionColumn(part.region) !== column;
          const score = gap + (otherColumn ? viewport : 0);
          const current = floating ? bestFloat : best;
          if (!current || pageGap < current.pageGap || (pageGap === current.pageGap && score < current.score)) {
            const candidate = {id, el, pageGap, score, fraction: (previous + clamp(focus - part.top, 0, part.height)) / total};
            if (floating) bestFloat = candidate;
            else best = candidate;
          }
        }
        previous += part.height;
      }
    }
    return best && (!bestFloat || best.pageGap <= bestFloat.pageGap) ? best : bestFloat;
  }

  function syncPanes(bounds, paper) {
    const highlights = new Map();
    if (!bound || (map.paperHash && map.paperHash !== getPaperHash())) return highlights;
    const blocks = [];
    for (const group of [body, footnotes, references]) {
      for (const el of group.children) {
        if (el.classList.contains('ann-replaced-hidden')) continue;
        const id = el.dataset.blockGroup || el.dataset.blockId || el.id;
        const entry = map.blocks[id] || destinations.get(id);
        if (entry) blocks.push({id, el: el === references ? references.querySelector('h2') || references : el, entry});
      }
    }
    const textFocus = paper.top + paper.height * .31;
    const pdfOffset = bounds.height * focusRatio;
    const fromPdf = lastSource === pane;
    let anchor, floatAnchor;
    if (fromPdf) {
      anchor = pdfAnchor(blocks, pane.scrollTop + pdfOffset);
      if (anchor) {
        const rect = anchor.el.getBoundingClientRect();
        follow(stage, stage.scrollTop + rect.top + anchor.fraction * rect.height - textFocus);
      }
    }
    for (const block of blocks) {
      const {id, el, entry} = block;
      const rect = el.getBoundingClientRect();
      const visible = rect.bottom > paper.top && rect.top < paper.bottom;
      if (!visible && id !== anchor?.id) continue;
      const floating = isFloat(entry);
      for (const region of entry.regions) {
        if (!highlights.has(region.page)) highlights.set(region.page, []);
        highlights.get(region.page).push({id, region, floating});
      }
      if (!fromPdf && entry.type !== 'footnote') {
        const gap = Math.max(0, rect.top - textFocus, textFocus - rect.bottom);
        const current = floating ? floatAnchor : anchor;
        if (!current || gap < current.gap) {
          const candidate = {...block, gap, fraction: (textFocus - rect.top) / Math.max(1, rect.height)};
          if (floating) floatAnchor = candidate;
          else anchor = candidate;
        }
      }
    }
    anchor ||= floatAnchor;
    if (anchor) {
      lastAnchor = anchor.id;
      if (!fromPdf) follow(pane, pdfPosition(anchor.entry, anchor.fraction) - pdfOffset);
    } else if (fromPdf) lastAnchor = '';
    return highlights;
  }

  // The PDF's named destinations locate printed reference and footnote labels,
  // which live outside the main paper block map in the HTML.
  async function namedEntries(pdf, sizes) {
    const result = new Map(), indices = new Map();
    for (const [name, dest] of Object.entries(await pdf.getDestinations())) {
      const id = name.startsWith('cite.') ? 'ref-' + name.slice(5)
        : name.startsWith('Hfootnote.') ? 'fn-' + name.slice(10) : null;
      if (!id || dest?.[1]?.name !== 'XYZ') continue;
      const [ref, , x, y] = dest;
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const key = ref.num + ':' + ref.gen;
      if (!indices.has(key)) indices.set(key, await pdf.getPageIndex(ref));
      const index = indices.get(key), [w, h] = sizes[index];
      const top = (h - y) / h;
      result.set(id, {type: name.startsWith('cite.') ? 'reference' : 'footnote', regions: [{page: index + 1,
        rect: [x / w, top, (x + 12) / w, top + 10 / h]}]});
    }
    return result;
  }

  function update() {
    frame=0;
    if (!visible || !map || !doc) return;
    const bounds=pane.getBoundingClientRect(), paper=stage.getBoundingClientRect();
    const highlights = syncPanes(bounds, paper);
    if (document.activeElement !== pageInput) {
      const nextPage = pageValue();
      if (pageInput.value !== nextPage) pageInput.value = nextPage;
    }
    const nextAnchor = bound ? lastAnchor : '';
    if (pane.dataset.anchor !== nextAnchor) pane.dataset.anchor = nextAnchor;
    // Keep nearby pages rasterized with render/evict hysteresis, nearest to viewport center first.
    const near=[];
    const boundsCenter=(bounds.top+bounds.bottom)/2;
    for(const page of pages) {
      const rect=page.el.getBoundingClientRect();
      page.near=rect.bottom>bounds.top-bounds.height*RENDER_MARGIN && rect.top<bounds.bottom+bounds.height*RENDER_MARGIN;
      page.keep=rect.bottom>bounds.top-bounds.height*KEEP_MARGIN && rect.top<bounds.bottom+bounds.height*KEEP_MARGIN;
      if(page.near) near.push({page, dist:Math.abs((rect.top+rect.bottom)/2-boundsCenter)});
      else if(!page.keep) {
        page.task?.cancel();page.el.querySelector('canvas')?.remove();page.size=0;
      }
      const entries=rect.bottom>bounds.top && rect.top<bounds.bottom ? highlights.get(page.number) || [] : [];
      const key=entries.map(e=>e.id+e.region.rect).join('|');
      if(page.key!==key) {
        page.key=key;page.overlay.replaceChildren();
        for(const {id,region,floating} of entries) {
          const [x0,y0,x1,y1]=region.rect, el=document.createElement('div');
          el.className='pdf-highlight'+(floating?' float':'');el.dataset.blockId=id;
          Object.assign(el.style,{left:x0*100+'%',top:y0*100+'%',width:(x1-x0)*100+'%',height:(y1-y0)*100+'%'});
          page.overlay.append(el);
        }
      }
    }
    near.sort((a,b)=>a.dist-b.dist);
    if(!resizing) for(const {page} of near) if(rendering<2) render(page);
  }

  function clear() {
    generation++;visible=false;bound=false;loading=false;map=null;destinations.clear();resetBinding();lastChecked=0;
    clearTimeout(resizeTimer);resizing=false;lastPaneWidth=0;lastStackWidth=0;
    for(const page of pages) page.task?.cancel();
    const old=doc;doc=null;old?.destroy();pages=[];stack.replaceChildren();setStatus();
    toolbar.hidden = true;
    resetView();
  }
  async function refresh(force=false) {
    if(!visible || !isReady() || loading || (!force && Date.now()-lastChecked<30000)) return;
    loading=true;lastChecked=Date.now();
    const own=generation;
    if(!doc) setStatus('pdfLoading');
    try {
      const next=await fetchPdfMap();
      if(own!==generation) return;
      if(doc && next.hash===map.hash && next.paperHash===map.paperHash) {map=next;setStatus();schedule();return;}
      const lib=await import(new URL('./pdfjs/pdf.min.mjs', import.meta.url));
      lib.GlobalWorkerOptions.workerSrc=new URL('./pdfjs/pdf.worker.min.mjs', import.meta.url).href;
      const bytes=await fetchPdfBytes(next.hash);
      const nextDoc=await lib.getDocument({data:bytes,isEvalSupported:false}).promise;
      if(own!==generation) {await nextDoc.destroy();return;}
      for(const page of pages) page.task?.cancel();
      doc?.destroy();doc=nextDoc;map=next;destinations.clear();stack.replaceChildren();setStatus();
      inferredColumns = next.columns ? [] : inferColumns(next);
      pages=map.pages.map(([w,h],index)=>{
        const el=document.createElement('div'), overlay=document.createElement('div');
        el.className='pdf-page';el.dataset.page=index+1;el.style.aspectRatio=w+'/'+h;
        el.setAttribute('role','img');bindTranslation(el, 'aria-label', 'pdfPage', {number:index+1});
        overlay.className='pdf-overlay';el.append(overlay);stack.append(el);
        return {el,overlay,number:index+1,aspect:h/w,size:0};
      });
      selectedPage = undefined;
      pageTotal.textContent = pages.length;
      pageInput.style.setProperty('--pdf-page-digits', String(pages.length).length);
      pageInput.value = pageValue();
      toolbar.hidden = !pages.length;
      positionHorizontally();
      schedule();
      const labels = await namedEntries(nextDoc, next.pages);
      if (doc === nextDoc) { destinations = labels; schedule(); }
    } catch(e) {if(own===generation) setStatus(e.code || 'pdfLoadFailed');}
    finally {if(own===generation) loading=false;}
  }
  function layout(p) {
    const opening=p.pdf && !visible;
    if (bound !== (p.pdf && p.text)) resetBinding();
    visible=p.pdf;bound=p.pdf && p.text;
    if(opening) refresh(true);
    horizontalScrollbar();
    schedule();
  }
  track(stage);
  track(pane);
  const resize = new ResizeObserver(()=>{
    const pw = pane.clientWidth, sw = stack.clientWidth;
    if (pw !== lastPaneWidth) {
      lastPaneWidth = pw;
      lastStackWidth = sw;
      positionHorizontally();
      resizing=true;clearTimeout(resizeTimer);
      resizeTimer=setTimeout(()=>{resizing=false;schedule();},140);
      schedule();
    } else if (sw !== lastStackWidth) {
      lastStackWidth = sw;
      positionHorizontally();
      schedule();
    } else {
      schedule();
    }
  });
  resize.observe(pane);
  resize.observe(stack);
  new ResizeObserver(schedule).observe(body);
  resetView();
  return {layout,refresh,clear,resetView,schedule,lead, leadText: () => lead(stage), jump(id){
    const region=map?.blocks[id]?.regions[0];
    if(!region || bound) return false;
    const p=pages[region.page-1].el;
    pane.scrollTop=p.offsetTop+p.clientHeight*region.rect[1]-20;return true;
  }};
}
