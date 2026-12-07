import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { startServer } from '../src/adapters/node.mjs';
import { launchChromium, serveSite, site, sitePrefix } from '../demo/browser.mjs';

const demoPath = join(site, 'demo');
const verifyDir = process.env.FINELEAF_VERIFY_DIR;
const runFile = promisify(execFile);
const ffmpeg = process.env.FFMPEG || '/usr/bin/ffmpeg';
const demoStorageKey = 'fineleaf_demo_state_v2';

if (!existsSync(join(demoPath, 'paper.pdf'))) throw Error('Run npm run build:demo before the browser tests.');
const readDemo = name => readFile(join(demoPath, name));
const [paper, map, pdf, seedText] = await Promise.all([
  readDemo('paper_data.json').then(JSON.parse), readDemo('pdf_map.json').then(JSON.parse),
  readDemo('paper.pdf'), readDemo('demo_threads.json'),
]);
const seed = JSON.parse(seedText);
const seedHash = createHash('sha256').update(seedText).digest('hex');
const browser = await launchChromium();
const syncKey = randomUUID(), password = randomUUID();
const ownerPasscode = randomUUID(), authorPasscode = randomUUID(), reviewerPasscode = randomUUID() + '+#&';
const authorInvite = randomUUID(), reviewerInvite = randomUUID();

function address(server) {
  return 'http://127.0.0.1:' + server.address().port;
}

async function live(mode, options = {}) {
  const server = startServer({
    PORT: '0', AUTH_MODE: mode, FINELEAF_DB_PATH: ':memory:',
    FINELEAF_FIGURES_DIR: join(demoPath, 'figures'),
    AUTH_PASSCODE_OWNER: ownerPasscode, AUTH_PASSCODE_AUTHOR: authorPasscode, AUTH_PASSCODE_REVIEWER: reviewerPasscode,
    AUTH_INVITE_AUTHOR: authorInvite, AUTH_INVITE_REVIEWER: reviewerInvite,
    SYNC_API_KEY: syncKey, ...options,
  });
  await once(server, 'listening');
  return server;
}

async function upload(origin) {
  async function post(path, body) {
    const response = await fetch(origin + path, {method:'POST', headers:{
      'X-Sync-Key':syncKey, 'Content-Type':'application/json',
    }, body:JSON.stringify(body)});
    assert.ok(response.ok, await response.clone().text());
  }
  await post('/api/sync/paper', {paper_data:paper});
  const response = await fetch(origin + '/api/paper', {headers:{'X-Sync-Key':syncKey}});
  assert.ok(response.ok);
  const paperHash = response.headers.get('X-Paper-Hash');
  assert.ok(paperHash);
  await post('/api/sync/pdf', {paperHash, map, pdf:pdf.toString('base64')});
}

async function checkedPage(run, options = {}) {
  const {viewport, hasTouch = false, invalidPasscode = false, permissions = [], locale = 'en-US', workflowMediaPrefix} = options;
  const context = await browser.newContext({viewport, hasTouch, reducedMotion:'reduce', locale, permissions});
  const page = await context.newPage();
  page.setDefaultTimeout(9000);
  const errors = [];
  let expectedUnauthorized = 0;
  function rejectedPasscode(url, status) {
    return invalidPasscode && status === 401 && new URL(url).pathname === '/api/auth/login';
  }
  page.on('pageerror', error => errors.push('pageerror ' + error.message));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const url = message.location().url;
    if (url && rejectedPasscode(url, 401) && /status of 401/.test(message.text())) return;
    errors.push('console ' + message.text() + ' ' + url);
  });
  page.on('requestfailed', request => {
    const url = request.url();
    const error = request.failure()?.errorText;
    // Switching steps or leaving the landing page can cancel an in-flight video request.
    if (workflowMediaPrefix && url.startsWith(workflowMediaPrefix) &&
        request.resourceType() === 'media' && error === 'net::ERR_ABORTED') return;
    errors.push(`failed ${url} ${error}`);
  });
  page.on('response', response => {
    if (rejectedPasscode(response.url(), response.status())) expectedUnauthorized++;
    else if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
  });
  try {
    await run(page);
    assert.deepEqual(errors, []);
    assert.equal(expectedUnauthorized, invalidPasscode ? 1 : 0);
  } catch (error) {
    const diagnostics = await page.evaluate(() => ({
      title:document.title,
      toast:document.querySelector('#toast:not([hidden])')?.textContent,
      pdf:document.querySelector('#pdf-status:not([hidden])')?.textContent,
    })).catch(() => ({}));
    throw new Error(JSON.stringify({url:page.url(), diagnostics, errors}), {cause:error});
  } finally {
    await context.close();
  }
}

async function visible(page, selector) {
  await page.locator(selector).first().waitFor({state:'visible'});
}

async function textIs(page, selector, expected) {
  await page.waitForFunction(([selector, expected]) => document.querySelector(selector)?.textContent.trim() === expected,
    [selector, expected]);
}

async function countIs(page, selector, expected) {
  await page.waitForFunction(([selector, expected]) => document.querySelectorAll(selector).length === expected,
    [selector, expected]);
}

async function checkFavicon(page) {
  await countIs(page, 'link[rel="icon"][type="image/svg+xml"][href="./favicon.svg"]', 1);
  const url = new URL('./favicon.svg', page.url()).href;
  const response = await page.request.get(url);
  assert.equal(response.status(), 200, url);
  assert.equal(response.headers()['content-type'], 'image/svg+xml', url);
}

function readDemoState(page) {
  return page.evaluate(key => JSON.parse(localStorage.getItem(key)), demoStorageKey);
}

async function checkStaleDemoState(page, url) {
  const stale = {version:seed.version, comments:[{...seed.comments[0], id:'stale-old'}],
    history:[], username:'Old visitor'};
  await page.addInitScript(({key, stale}) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(stale));
  }, {key:demoStorageKey, stale});

  async function assertSeedRestored() {
    await countIs(page, '.comment-card', seed.comments.length);
    assert.deepEqual(await readDemoState(page), {
      version:seed.version, comments:seed.comments, history:seed.history || [], flushes:[], username:'You', seedHash,
    });
    assert.equal(await page.locator('.comment-card[data-comment-id="stale-old"]').count(), 0);
  }

  await page.goto(url);
  await assertSeedRestored();
  await visible(page, '#pdf-pages canvas');
  await page.evaluate(({key, stale}) => localStorage.setItem(key, JSON.stringify(stale)), {
    key:demoStorageKey, stale:{...stale, seedHash:'0'.repeat(64)},
  });
  await page.reload();
  await assertSeedRestored();
  console.log('PASS demo seed: legacy storage and a mismatched hash restore all five curated threads');
}

async function checkMath(page) {
  const math = await page.evaluate(() => {
    const body = document.querySelector('#paper-body');
    const footnotes = document.querySelector('#paper-footnotes');
    const unrendered = [...document.querySelectorAll('.math-inline, .paper-eq-body')]
      .filter(node => node.dataset.rendered !== '1' || !node.querySelector('.katex'))
      .map(node => node.dataset.latex);
    const rawDelimiters = [body, footnotes].flatMap(root => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const raw = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.parentElement.closest('.katex, [hidden]') && node.data.includes('$')) raw.push(node.data);
      }
      return raw;
    });
    return {
      body: body.querySelectorAll('.math-inline').length,
      footnotes: footnotes.querySelectorAll('.math-inline').length,
      display: body.querySelectorAll('.paper-eq-body').length,
      errors: [...document.querySelectorAll('.katex-error')].map(node => node.title || node.textContent),
      unrendered, rawDelimiters,
    };
  });
  assert.ok(math.body > 40, `Body inline math count: ${math.body}`);
  assert.ok(math.footnotes >= 2, `Footnote inline math count: ${math.footnotes}`);
  assert.ok(math.display > 0);
  assert.deepEqual(math.errors, []);
  assert.deepEqual(math.unrendered, []);
  assert.deepEqual(math.rawDelimiters, []);
  console.log(`PASS KaTeX: ${math.body} body and ${math.footnotes} footnote inline formulas, ${math.display} display formulas, 0 errors or raw delimiters`);
}

async function checkLanding(start) {
  const workflowMedia = /^step-[1-4]\.(mp4|png)$/;
  const mediaExists = file => existsSync(join(site, 'media', file));
  const workflowMediaPrefix = start + 'media/';
  const demoLink = 'a.hero-cta[href="./demo/"]';
  const deployLink = 'a.hero-secondary[href="#deploy-agent"]';
  let served = 0;
  let played = 0;
  async function openLanding(page) {
    const playsH264 = await page.evaluate(() => document.createElement('video')
      .canPlayType('video/mp4; codecs="avc1.640028"') !== '');
    // The assets are generated separately. Some Chromium builds omit H.264.
    await page.route(workflowMediaPrefix + '*', route => {
      const file = new URL(route.request().url()).pathname.split('/').pop();
      return workflowMedia.test(file) && (!mediaExists(file) || (!playsH264 && file.endsWith('.mp4')))
        ? route.fulfill({status:204}) : route.continue();
    });
    await page.goto(start);
    await noOverflow(page);
    return playsH264;
  }
  await checkedPage(async page => {
    const playsH264 = await openLanding(page);
    await checkFavicon(page);
    assert.equal(await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor),
      'rgb(246, 245, 241)');
    await countIs(page, '.hero-action-stack a', 3);
    for (const selector of [demoLink, deployLink, 'a.hero-github', '#copy-agent-prompt']) {
      await visible(page, selector);
    }
    await countIs(page, '.wf-node[data-video][data-poster]', 4);
    for (const step of await page.locator('.wf-node').all()) {
      // Bring the button into reach first so only the workflow click can center the showcase.
      await step.scrollIntoViewIfNeeded();
      if (await step.getAttribute('data-step') === '3') {
        await page.evaluate(() => {
          const showcase = document.querySelector('#showcase-block');
          const nav = document.querySelector('.site-nav');
          window.scrollBy(0, showcase.getBoundingClientRect().top - nav.getBoundingClientRect().bottom - 6);
        });
      }
      await step.click();
      assert.equal(await step.getAttribute('aria-selected'), 'true');
      if (await step.getAttribute('data-step') === '3') {
        await page.waitForFunction(() => {
          const rect = document.querySelector('#showcase-block').getBoundingClientRect();
          const nav = document.querySelector('.site-nav').getBoundingClientRect();
          const centeredTop = nav.bottom + Math.max(14, (innerHeight - nav.bottom - rect.height) / 2);
          return rect.top >= nav.bottom && Math.abs(rect.top - centeredTop) <= 6 && rect.bottom <= innerHeight;
        });
      }
      const video = await step.getAttribute('data-video');
      const poster = await step.getAttribute('data-poster');
      const file = video.split('/').pop();
      if (mediaExists(file)) {
        const url = new URL(video, start).href;
        if (playsH264) {
          await page.waitForFunction(url => {
            const player = document.querySelector('video');
            return player.currentSrc === url && player.readyState >= HTMLMediaElement.HAVE_ENOUGH_DATA &&
              player.loop && !player.paused;
          }, url);
          const {videoWidth, duration} = await page.locator('#wf-video').evaluate(video => ({
            videoWidth:video.videoWidth, duration:video.duration,
          }));
          assert.ok(videoWidth >= 1600 && duration >= 8.5, `${file}: ${videoWidth}px, ${duration}s`);
          played++;
        } else {
          const response = await page.request.get(url, {headers:{Range:'bytes=0-15'}});
          assert.equal(response.status(), 206);
          assert.equal(response.headers()['content-type'], 'video/mp4');
          assert.equal((await response.body()).subarray(4, 8).toString(), 'ftyp');
        }
        served++;
      }
      if (mediaExists(poster.split('/').pop())) {
        const dimensions = await page.evaluate(async url => {
          const image = new Image();
          image.src = url;
          await image.decode();
          return [image.naturalWidth, image.naturalHeight];
        }, new URL(poster, start).href);
        assert.deepEqual(dimensions, [1920, 1140]);
      }
    }
    await page.locator(deployLink).click();
    await page.waitForURL(start + '#deploy-agent');
    await visible(page, '#deploy-card.is-highlighted');
    await page.locator('#copy-agent-prompt').click();
    await visible(page, '#copy-agent-prompt.is-copied');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()),
      await page.locator('#agent-prompt').textContent());

    const githubUrl = 'https://github.com/whk-sjtu/fineleaf';
    const githubLink = page.locator('a.hero-github');
    assert.equal(await githubLink.getAttribute('href'), githubUrl);
    await page.context().route(githubUrl, route => route.fulfill({status:200, body:'Fineleaf repository'}));
    const popup = page.waitForEvent('popup');
    await githubLink.click();
    const github = await popup;
    await github.waitForURL(githubUrl);
    await github.close();

    if (verifyDir) {
      await page.locator('[data-step="1"]').click();
      await page.evaluate(() => window.scrollTo({top:0, behavior:'instant'}));
      await page.screenshot({path:join(verifyDir, 'landing-1440.png'), fullPage:true});
    }
    await page.locator(demoLink).click();
    await page.waitForURL(start + 'demo/');
    await visible(page, '#paper-stage');
  }, {viewport:{width:1440, height:900}, permissions:['clipboard-read','clipboard-write'], workflowMediaPrefix});
  await checkedPage(async page => {
    await openLanding(page);
    await visible(page, demoLink);
    await visible(page, '[data-step="3"]');
    if (verifyDir) await page.screenshot({path:join(verifyDir, 'landing-390.png'), fullPage:true});
  }, {viewport:{width:390, height:844}, workflowMediaPrefix});
  console.log(`PASS static landing 1440×900 and 390×844: warm paper, hero navigation, prompt copy, centered showcase, ${served} videos served, ${played} HD videos played, no horizontal overflow`);
}

async function checkPaperStructure(page) {
  for (let number = 1; number <= 4; number++) {
    const table = `#table-${number} table.academic-table`;
    await countIs(page, table, 1);
    await countIs(page, table + ' > thead', 1);
    assert.ok(await page.locator(table + ' > tbody').count(), `Table ${number} must have a body.`);
  }
  assert.ok(await page.locator('#table-2 .partial-rule').count(), 'Table 2 must have a partial rule.');

  const order = await page.evaluate(() => {
    const refs = document.querySelector('#paper-references');
    const appendix = document.querySelector('#sec-attention-visualizations');
    const nav = [...document.querySelectorAll('#toc-nav a')].map(link => link.textContent.trim());
    return {
      paper: Boolean(refs.compareDocumentPosition(appendix) & Node.DOCUMENT_POSITION_FOLLOWING),
      references: nav.findIndex(label => label === 'References'),
      appendix: nav.findIndex(label => label.includes('Attention Visualizations')),
    };
  });
  assert.ok(order.paper && order.references >= 0 && order.references < order.appendix, JSON.stringify(order));
  console.log('PASS paper structure: four academic tables, Table 2 partial rule, References before Attention Visualizations in paper and TOC');
}

async function checkPdfScrollSync(page) {
  await visible(page, '#pdf-pages canvas');
  await page.evaluate(() => document.fonts.ready);

  async function scrollTo(target, {fromPdf = false, fraction = .5} = {}) {
    const samples = await target.evaluate(async (el, {fromPdf, fraction}) => {
      const pdf = document.querySelector('#pdf-pane');
      const text = document.querySelector('#paper-stage');
      const source = fromPdf ? pdf : text;
      const offset = source.clientHeight * (fromPdf ? .37 : .31);
      const rect = el.getBoundingClientRect();
      const top = source.scrollTop + rect.top + fraction * rect.height - source.getBoundingClientRect().top - offset;
      // Give the scrolled pane control when switching between Text and PDF.
      source.dispatchEvent(new WheelEvent('wheel', {deltaY: Math.sign(top - source.scrollTop) || 1}));
      source.scrollTo({top, behavior:'instant'});

      await new Promise(requestAnimationFrame);
      const samples = [];
      for (let frame = 0; frame < 4; frame++) {
        await new Promise(requestAnimationFrame);
        const focus = pdf.scrollTop + pdf.clientHeight * .37;
        const pdfPage = [...pdf.querySelectorAll('.pdf-page')].find(page =>
          page.offsetTop <= focus && focus < page.offsetTop + page.clientHeight);
        samples.push({page: Number(pdfPage?.dataset.page), anchor: pdf.dataset.anchor,
          pdfTop: pdf.scrollTop, textTop: text.scrollTop});
      }
      return samples;
    }, {fromPdf, fraction});
    const [first, ...rest] = samples;
    for (const sample of rest) assert.deepEqual(sample, first, `Scroll sync should settle for ${target}`);
    return first;
  }

  async function textToPdf(target, pageNumber, anchor) {
    const state = await scrollTo(target);
    assert.equal(state.page, pageNumber, `PDF page for ${target}`);
    assert.equal(state.anchor, anchor, `Scroll anchor for ${target}`);
    return state;
  }

  const text = selector => page.locator(selector);
  const pdf = number => page.locator(`.pdf-page[data-page="${number}"]`);
  const section = 'subsubsec-3.2.1';
  await textToPdf(text(`[id="${section}"]`), 4, section);
  await textToPdf(text('#eq-1'), 4, 'eq-1');
  const textOnFigure = await scrollTo(text('#figure-2'));
  assert.equal(textOnFigure.page, 4);
  assert.equal(map.blocks[textOnFigure.anchor]?.type, 'paragraph');
  const mixedPage = [];
  for (const fraction of [.22, .25, .28]) {
    const state = await scrollTo(pdf(4), {fromPdf:true, fraction});
    assert.equal(state.page, 4);
    assert.equal(map.blocks[state.anchor]?.type, 'paragraph');
    mixedPage.push(state.anchor);
  }
  assert.equal(new Set(mixedPage).size, 1, `Prose anchor should stay steady over Figure 2: ${mixedPage}`);

  const heading = await textToPdf(text('#paper-references h2'), 10, 'references');
  const references = [];
  let previous = heading;
  for (const [number, pageNumber] of [[4, 10], [5, 11], [20, 11], [24, 11], [25, 12], [38, 12]]) {
    const item = text('#paper-references .ref-item').nth(number - 1);
    const state = await textToPdf(item, pageNumber, await item.getAttribute('id'));
    assert.ok(state.pdfTop > previous.pdfTop, `PDF should advance at reference [${number}]`);
    references.push(`[${number}] ${state.page}/${state.anchor}`);
    previous = state;
  }

  await textToPdf(text('#sec-attention-visualizations'), 13, 'sec-attention-visualizations');
  const figure3 = await textToPdf(text('#figure-3'), 13, 'sec-attention-visualizations');
  const figure4 = await textToPdf(text('#figure-4'), 14, 'figure-4');
  const figure5 = await textToPdf(text('#figure-5'), 15, 'figure-5');
  const footnotes = await textToPdf(text('#paper-footnotes'), 15, 'figure-5');
  assert.ok(footnotes.textTop > figure5.textTop, 'Text should scroll from Figure 5 into the footnotes');

  for (const number of [14, 15]) {
    const id = `figure-${number - 10}`;
    const state = await scrollTo(pdf(number), {fromPdf:true});
    assert.equal(state.page, number);
    assert.equal(state.anchor, id);
    assert.ok(await text(`#${id}`).evaluate(el => {
      const pane = document.querySelector('#paper-stage').getBoundingClientRect();
      const focus = pane.top + pane.height * .31;
      const rect = el.getBoundingClientRect();
      return rect.top <= focus && focus <= rect.bottom;
    }), `Text should follow PDF page ${number} to ${id}`);
  }

  // A shorter pane lets the footnotes fill the viewport below Figure 5.
  await page.setViewportSize({width:1440, height:500});
  const lastFigure = await textToPdf(text('#figure-5'), 15, 'figure-5');
  const notesOnly = await scrollTo(text('#paper-footnotes'), {fraction:1});
  assert.ok(await text('#figure-5').evaluate(el => el.getBoundingClientRect().bottom <=
    document.querySelector('#paper-stage').getBoundingClientRect().top), 'Figure 5 should be above the Text pane');
  assert.ok(notesOnly.textTop > lastFigure.textTop);
  assert.equal(notesOnly.page, lastFigure.page);
  assert.equal(notesOnly.anchor, lastFigure.anchor);
  assert.equal(notesOnly.pdfTop, lastFigure.pdfTop, 'PDF position should stay fixed in the footnotes');

  console.log(`PASS Text to PDF. Section 3.2.1 4/${section}, Equation (1) 4/eq-1, Figure 2 4/${textOnFigure.anchor}`);
  console.log(`PASS References. Heading 10/references, ${references.join(', ')}`);
  console.log(`PASS Text to PDF. Appendix heading 13/sec-attention-visualizations, Figure 3 ${figure3.page}/${figure3.anchor}, Figure 4 ${figure4.page}/${figure4.anchor}, Figure 5 ${figure5.page}/${figure5.anchor}, footnotes alone ${notesOnly.page}/${notesOnly.anchor}`);
  console.log(`PASS PDF to Text. 14/figure-4, 15/figure-5, steady prose over Figure 2 on 4/${mixedPage[0]}`);
}

async function checkPdfToolbar(page) {
  const pane = page.locator('#pdf-pane');
  const toolbar = page.locator('#pdf-toolbar');
  const zoom = page.locator('#pdf-zoom');
  const pageNumber = page.locator('#pdf-page-number');
  const lock = page.locator('#pdf-lock-horizontal');
  const scrollbar = page.locator('.scroll-thumb[data-scroller="pdf-pane"][aria-orientation="horizontal"]');
  const geometry = () => pane.evaluate(el => {
    const width = el.clientWidth, content = el.scrollWidth;
    return {width, content, left:el.scrollLeft, top:el.scrollTop, center:(el.scrollLeft + width / 2) / content};
  });
  const setField = async (field, value, key = 'Enter') => {
    await field.fill(value);
    await field.press(key);
  };
  const opacity = () => toolbar.evaluate(el => Number(getComputedStyle(el).opacity));
  await visible(page, '#pdf-pages canvas');
  await visible(page, '#pdf-toolbar');
  assert.equal(await zoom.inputValue(), '135%');
  assert.equal(await lock.getAttribute('aria-pressed'), 'true');
  assert.equal(await pageNumber.inputValue(), '1');
  await textIs(page, '#pdf-page-total', String(map.pages.length));
  assert.equal(await opacity(), .4);
  await toolbar.hover();
  assert.equal(await opacity(), 1);
  await page.mouse.move(0, 0);
  await zoom.focus();
  assert.equal(await opacity(), 1);
  await zoom.press('Escape');
  assert.equal(await opacity(), .4);

  const initial = await geometry();
  assert.ok(Math.abs(initial.content / initial.width - 1.35) < .01);
  assert.ok(Math.abs(initial.center - .5) < .002);
  const visibleEdges = [initial.left / initial.content, (initial.left + initial.width) / initial.content];
  for (const [id, block] of Object.entries(map.blocks)) {
    for (const {rect:[left, , right]} of block.regions) {
      assert.ok(left >= visibleEdges[0] && right <= visibleEdges[1], `${id} fits inside the centered crop`);
    }
  }

  await page.locator('#pdf-zoom-out').click();
  assert.equal(await zoom.inputValue(), '125%');
  await page.locator('#pdf-zoom-in').click();
  assert.equal(await zoom.inputValue(), '135%');
  await setField(zoom, '1.5');
  assert.equal(await zoom.inputValue(), '150%');
  await zoom.fill('175%');
  await zoom.blur();
  assert.equal(await zoom.inputValue(), '175%');
  await setField(zoom, '250', 'Escape');
  assert.equal(await zoom.inputValue(), '175%');
  await setField(zoom, '999');
  assert.equal(await zoom.inputValue(), '400%');
  await setField(pageNumber, '6');
  await page.waitForFunction(() => document.querySelector('#paper-stage').scrollTop > 1000);
  await setField(pageNumber, '1');
  await page.waitForFunction(() => document.querySelector('#paper-stage').scrollTop < 100);
  await setField(zoom, '20%');
  assert.equal(await zoom.inputValue(), '50%');
  await page.locator('#pdf-fit-width').click();
  assert.equal(await zoom.inputValue(), '100%');
  await scrollbar.waitFor({state:'hidden'});
  await noOverflow(page, [...workspace, '#pdf-pane']);

  await setField(zoom, '200');
  await visible(page, '.scroll-thumb[data-scroller="pdf-pane"][aria-orientation="horizontal"]');
  assert.equal(await scrollbar.getAttribute('aria-disabled'), 'true');
  await lock.click();
  assert.equal(await lock.getAttribute('aria-pressed'), 'false');
  const equation = page.locator('#toc-nav a[href="#subsubsec-3.2.1"]');
  async function showEquation() {
    await equation.click();
    await page.locator('#eq-1').evaluate(el => {
      const text = document.querySelector('#paper-stage');
      const rect = el.getBoundingClientRect();
      text.dispatchEvent(new WheelEvent('wheel', {deltaY:1}));
      text.scrollTop += rect.top + rect.height / 2 - text.getBoundingClientRect().top - text.clientHeight * .31;
    });
    await page.waitForFunction(region => {
      const pdf = document.querySelector('#pdf-pane');
      const sheet = pdf.querySelector(`.pdf-page[data-page="${region.page}"]`);
      const focus = pdf.scrollTop + pdf.getBoundingClientRect().height * .37;
      const midpoint = sheet.offsetTop + (region.rect[1] + region.rect[3]) * sheet.clientHeight / 2;
      return pdf.dataset.anchor === 'eq-1' && Math.abs(focus - midpoint) <= 3;
    }, map.blocks['eq-1'].regions[0]);
  }
  await showEquation();
  const beforePan = await geometry();
  await pane.hover({position:{x:60,y:100}});
  await page.mouse.wheel(55, 0);
  await page.waitForFunction(left => document.querySelector('#pdf-pane').scrollLeft > left, beforePan.left);
  const thumb = await scrollbar.boundingBox();
  const paneBounds = await pane.boundingBox();
  assert.ok(Math.abs(thumb.y + thumb.height - paneBounds.y - paneBounds.height) < 1);
  const beforeDrag = await geometry();
  await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
  await page.mouse.down();
  await page.mouse.move(thumb.x + thumb.width / 2 - 18, thumb.y + thumb.height / 2, {steps:4});
  await page.mouse.up();
  const panned = await geometry();
  assert.ok(panned.left < beforeDrag.left);
  assert.equal(panned.top, beforePan.top);
  assert.equal(await pane.getAttribute('data-anchor'), 'eq-1');
  const barBounds = await toolbar.boundingBox();
  assert.ok(Math.abs(barBounds.x + barBounds.width / 2 - paneBounds.x - paneBounds.width / 2) < 1);

  const splitter = await page.locator('#pdf-pane + .pane-splitter').boundingBox();
  await page.mouse.move(splitter.x + splitter.width / 2, splitter.y + 120);
  await page.mouse.down();
  await page.mouse.move(splitter.x + splitter.width / 2 + 75, splitter.y + 120, {steps:8});
  await page.mouse.up();
  await page.waitForFunction(width => document.querySelector('#pdf-pane').clientWidth > width + 60, panned.width);
  const resized = await geometry();
  assert.equal(await zoom.inputValue(), '200%');
  assert.ok(Math.abs(resized.content / resized.width - 2) < .01);
  assert.ok(Math.abs(resized.center - panned.center) < .003);
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.pdf-page[data-page="4"] canvas');
    return canvas && Math.abs(canvas.width - canvas.clientWidth * devicePixelRatio) <= 1;
  });

  await lock.click();
  await pane.hover({position:{x:60,y:100}});
  const locked = await geometry();
  await page.mouse.wheel(-110, 100);
  await page.waitForFunction(top => document.querySelector('#pdf-pane').scrollTop > top, locked.top);
  assert.equal((await geometry()).left, locked.left);
  await pane.evaluate(el => { el.scrollLeft = 0; });
  await page.waitForFunction(left => document.querySelector('#pdf-pane').scrollLeft === left, locked.left);

  await setField(pageNumber, '999');
  assert.equal(await pageNumber.inputValue(), String(map.pages.length));
  await page.waitForFunction(() => document.querySelector('#pdf-pane').dataset.anchor === 'figure-5');
  await setField(pageNumber, '0');
  assert.equal(await pageNumber.inputValue(), '1');
  await page.waitForFunction(() => document.querySelector('#paper-stage').scrollTop < 100);
  await setField(pageNumber, '4');
  assert.equal(await pageNumber.inputValue(), '4');
  await showEquation();
  assert.equal((await geometry()).left, locked.left);

  await lock.click();
  await page.locator('#demo-reset-btn').click();
  await textIs(page, '#toast', 'Demo restored');
  assert.equal(await zoom.inputValue(), '135%');
  assert.equal(await lock.getAttribute('aria-pressed'), 'true');
  assert.ok(Math.abs((await geometry()).center - .5) < .002);
  await noOverflow(page, workspace);
  console.log('PASS PDF toolbar: zoom, page jumps, hover and focus, panning, resize, lock and demo reset');
}

async function checkSeededQuotes(page) {
  for (const id of ['d-eq-1', 'd-attn-1', 'd-fn-1', 'd-res-1']) {
    const quote = page.locator(`.comment-card[data-comment-id="${id}"] .cc-quote`);
    const expected = Array.from(seed.comments.find(comment => comment.id === id).quote.matchAll(/\$(.*?)\$/g),
      match => match[1]);
    assert.ok(expected.length, `${id} must have a math quote.`);
    const actual = await quote.evaluate(el => {
      const math = [...el.querySelectorAll('.katex annotation[encoding="application/x-tex"]')]
        .map(node => node.textContent);
      const text = el.cloneNode(true);
      text.querySelectorAll('.katex').forEach(node => node.remove());
      return {math, text:text.textContent, errors:el.querySelectorAll('.katex-error').length};
    });
    assert.deepEqual(actual.math, expected, `${id} quote math`);
    assert.equal(actual.errors, 0, `${id} quote has a KaTeX error`);
    assert.ok(!actual.text.includes('$'), `${id} quote has unrendered math`);
  }
  console.log('PASS seeded quotes: Equation (1), scaling, footnote and result render every quoted formula');
}

async function capturePaperChecks(url, directory) {
  await checkedPage(async page => {
    await page.goto(url);
    await page.locator('#toc-nav a[href="#subsubsec-3.2.1"]').click();
    await visible(page, '#eq-1 .katex');
    await visible(page, '.pdf-page:has(canvas) .pdf-highlight[data-block-id="eq-1"]');
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({path:join(directory, 'demo-math-check.png')});
    for (let number = 1; number <= 4; number++) {
      const selector = `#table-${number}`;
      await page.locator(selector).evaluate(table => table.scrollIntoView({block:'center', behavior:'instant'}));
      await visible(page, `${selector} table.academic-table`);
      await visible(page, `.pdf-page:has(canvas) .pdf-highlight[data-block-id="table-${number}"]`);
      await page.screenshot({path:join(directory, `table-${number}.png`)});
      if (number === 1) {
        await visible(page, '#table-1 td .katex');
        await page.screenshot({path:join(directory, 'demo-table-math-check.png')});
      }
    }
    await page.locator('#sec-attention-visualizations').evaluate(el =>
      el.scrollIntoView({block:'center', behavior:'instant'}));
    await page.locator('#toc-nav a[href="#sec-attention-visualizations"]').scrollIntoViewIfNeeded();
    assert.ok(await page.locator('#paper-references .ref-item').evaluateAll(items =>
      items.some(item => {
        const pane = document.querySelector('#paper-stage').getBoundingClientRect();
        const {top, bottom} = item.getBoundingClientRect();
        return top >= pane.top && bottom <= pane.bottom;
      })), 'The order screenshot must show reference entries above the appendix.');
    await page.screenshot({path:join(directory, 'order-refs-appendix.png')});
  }, {viewport:{width:1600, height:1040}});
  for (let number = 1; number <= 4; number++) {
    await runFile(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y', '-ss', '5.0', '-i', join(site, 'media', `step-${number}.mp4`),
      '-frames:v', '1', '-threads', '1', join(directory, `clip-${number}-frame.png`),
    ]);
  }
  console.log(`Saved paper, landing and clip verification screenshots in ${directory}`);
}

async function noOverflow(page, selectors = []) {
  const overflow = await page.evaluate(selectors => {
    return ['html', 'body', ...selectors].flatMap(selector => {
      const node = document.querySelector(selector);
      return node && node.scrollWidth > node.clientWidth
        ? [{selector, width:node.clientWidth, scrollWidth:node.scrollWidth}] : [];
    });
  }, selectors);
  assert.deepEqual(overflow, [], JSON.stringify(overflow.length ? await page.evaluate(() =>
    [...document.querySelectorAll('#app *')].filter(node => node.getBoundingClientRect().right > innerWidth + 1)
      .filter(node => !node.closest('.paper-table-scroll,.paper-eq,.katex')).slice(0,15)
      .map(node => [node.id, node.className, node.getBoundingClientRect().right, getComputedStyle(node).position])) : []));
}

async function selectText(page, selector, phrase) {
  const root = page.locator(selector);
  await root.scrollIntoViewIfNeeded();
  await root.evaluate((element, phrase) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const start = node.data.indexOf(phrase);
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + phrase.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      return;
    }
    throw Error('Selection text was not found: ' + phrase);
  }, phrase);
  await visible(page, '#selection-btn');
}

async function postNote(page, selector, phrase, title, suggestion) {
  await selectText(page, selector, phrase);
  await page.locator('#selection-btn').click();
  await page.locator('#ed-title').fill(title);
  await page.locator('#ed-instruction').fill('Check this wording.');
  if (suggestion) await page.locator('#ed-suggestion').fill(suggestion);
  await page.locator('#editor-submit').click();
  const card = page.locator('.comment-card').filter({has:page.getByText(title, {exact:true})});
  await card.waitFor();
  return card;
}

async function checkFlushUi(origin) {
  async function signIn(page, role, passcode) {
    await visible(page, '#auth-gate');
    await page.locator('#auth-username').fill(role);
    await page.locator('#auth-passcode').fill(passcode);
    await page.locator('#auth-submit').click();
    await textIs(page, '#user-role-badge', role);
  }

  async function sync(path, body) {
    const response = await fetch(origin + path, {method: body ? 'POST' : 'GET', headers: {
      'X-Sync-Key': syncKey, 'Content-Type': 'application/json',
    }, body: body && JSON.stringify(body)});
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  }

  await checkedPage(async page => {
    await page.goto(origin + '/?lang=en');
    await signIn(page, 'Owner', ownerPasscode);
    const {comments} = await sync('/api/state');
    const accepted = comments.filter(comment => comment.status === 'accepted').length;
    const open = comments.filter(comment => comment.status === 'open').length;
    await textIs(page, '#flush-badge', String(accepted + open));
    await page.locator('#btn-flush').click();
    await textIs(page, '#flush-counts', `Accepted edits: ${accepted} · Open threads: ${open}`);
    await page.locator('#flush-note').fill('Publish the accepted revisions.');
    await page.locator('#flush-submit').click();
    await textIs(page, '#flush-label', 'Queued');
    assert.equal((await sync('/api/state')).activeFlush.note, 'Publish the accepted revisions.');
    await page.locator('#btn-flush').click();
    await visible(page, '#flush-cancel');
    await page.locator('#flush-cancel').click();
    await textIs(page, '#flush-label', 'Flush');
    assert.equal((await sync('/api/state')).activeFlush, null);

    // Reopen the dialog under a new login while a response from the prior login is held.
    for (const method of ['POST', 'DELETE']) {
      const url = '**/api/flushes' + (method === 'DELETE' ? '/*' : '');
      const pending = Promise.withResolvers();
      const release = Promise.withResolvers();
      await page.route(url, async route => {
        const response = await route.fetch();
        pending.resolve(response.status());
        await release.promise;
        await route.fulfill({response});
      }, {times:1});
      await page.locator('#btn-flush').click();
      const delivered = page.waitForResponse(response => response.request().method() === method &&
        new URL(response.url()).pathname.startsWith('/api/flushes'));
      if (method === 'POST') await page.locator('#flush-note').fill('Requested before signing out');
      await page.locator(method === 'POST' ? '#flush-submit' : '#flush-cancel').click();
      try {
        assert.equal(await pending.promise, method === 'POST' ? 201 : 200);
        await page.locator('#flush-close').click();
        await page.locator('#btn-logout').click();
        await visible(page, '#auth-gate');
        await countIs(page, '#flush-dialog[open]', 0);
        assert.equal(await page.locator('#flush-result').textContent(), '');
        assert.equal(await page.locator('#flush-note').inputValue(), '');
        await signIn(page, 'Owner', ownerPasscode);
        await page.locator('#btn-flush').click();
        if (method === 'DELETE') await page.locator('#flush-note').fill('A new draft');
      } finally {
        release.resolve();
      }
      await (await delivered).finished();
      await visible(page, '#flush-dialog');
      if (method === 'DELETE') assert.equal(await page.locator('#flush-note').inputValue(), 'A new draft');
      await page.locator('#flush-close').click();
    }

    await page.locator('#btn-flush').click();
    await page.locator('#flush-note').fill('Check collaborator status.');
    await page.locator('#flush-submit').click();
    await textIs(page, '#flush-label', 'Queued');
  });
  console.log('PASS Flush owner: actionable badge, note, cancellation and stale responses after sign-out');

  let running;
  for (const [role, passcode] of [['Author', authorPasscode], ['Reviewer', reviewerPasscode]]) {
    await checkedPage(async page => {
      await page.goto(origin + '/?lang=en');
      await signIn(page, role, passcode);
      assert.equal(await page.locator('#btn-flush').isVisible(), false);
      assert.equal(await page.locator('#flush-cancel').isVisible(), false);
      if (role === 'Author') {
        await textIs(page, '#flush-status', 'Queued');
        ({flush: running} = await sync('/api/sync/flushes/claim', {}));
      }
      await textIs(page, '#flush-status', 'Syncing…');
    });
  }
  await sync('/api/sync/flushes/' + running.id + '/complete', {status:'completed', summary:'Browser check complete.'});
  console.log('PASS Flush collaborators: Author and Reviewer see live status and have no Flush controls');
}

const accepted = '#paper-sheet .ann-accepted';
const workspace = ['#app', '#workspace-grid', '#paper-stage', '#margin-canvas'];
const panes = ['#toc-sidebar', '#pdf-pane', '#paper-stage', '#margin-pane'];
const plainBlock = '#paper-body [data-block-id="p-sec-1-3"]';
const plainPhrase = 'Attention mechanisms';
const footnoteCall = '#call-fn-4';
const paperRoute = '**/api/paper';

try {
  if (verifyDir) await mkdir(verifyDir, {recursive:true});
  assert.equal(seed.comments.length, 5);
  const seededAccepted = seed.comments.filter(comment => comment.status === 'accepted');
  assert.deepEqual(seededAccepted.map(comment => comment.id), ['d-abs-1', 'd-attn-1']);
  const [abstract, attention] = seededAccepted;
  assert.equal(attention.acceptedSource, 'r-attn-3');
  assert.equal(attention.acceptedBy, 'Bob');
  assert.equal(abstract.acceptedSource, 'r-abs-opt1');
  assert.deepEqual(abstract.replies.map(reply => [reply.id, reply.author.name]), [
    ['r-abs-pushback', 'Alice'], ['r-abs-opt1', 'Codex'], ['r-abs-opt2', 'Codex'],
  ]);
  for (const [index, reply] of abstract.replies.slice(1).entries()) {
    assert.equal(reply.author.type, 'ai');
    assert.ok(reply.text.startsWith(`Option ${index + 1} `));
    assert.ok(reply.suggestion);
  }

  const none = await live('none', {FINELEAF_DEFAULT_LANG:'zh-CN'});
  try {
    const origin = address(none);
    await upload(origin);
    await checkedPage(async page => {
      await page.goto(origin + '/?lang=en');
      await visible(page, '#app');
      assert.equal(await page.locator('#auth-gate').isVisible(), false);
      await textIs(page, '#user-role-badge', 'Owner');
      await page.locator('#btn-edit-name').click();
      await page.locator('#name-input').fill('Ada Reviewer');
      await page.locator('#name-form button[type="submit"]').click();
      await textIs(page, '#user-name-label', 'Ada Reviewer');

      const card = await postNote(page, plainBlock, plainPhrase, 'Live selection', 'Attention layers use $x^2$.');
      await card.locator('[data-act-reply]').first().click();
      await card.locator('textarea[name="text"]').fill('A live reply.');
      await card.locator('form button[type="submit"]').click();
      await card.getByText('A live reply.', {exact:true}).waitFor();
      await page.waitForFunction(() => !document.querySelector('.comment-card[aria-busy="true"]'));
      await card.getByRole('button', {name:'Accept & Preview'}).click();
      await visible(page, accepted + ' .katex');
      await page.waitForFunction(() => !document.querySelector('.comment-card[aria-busy="true"]'));
      await card.getByRole('button', {name:'Undo', exact:true}).click();
      await countIs(page, accepted, 0);

      await page.locator('#btn-lang').click();
      await textIs(page, '#btn-toggle-text', '正文');
      await textIs(page, '#user-role-badge', '所有者');
      assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
      await page.locator('#btn-lang').click();
      await textIs(page, '#btn-toggle-text', 'Text');

      await page.goto(origin + '/?panes=pdf,text');
      await visible(page, '#pdf-pages canvas');
      assert.deepEqual(await Promise.all(panes.map(selector => page.locator(selector).isVisible())), [false,true,true,false]);
      await page.reload();
      await visible(page, '#pdf-pages canvas');
      assert.equal(new URL(page.url()).searchParams.get('panes'), 'pdf,text');
      await page.locator('#btn-toggle-notes').click();
      assert.match(page.url(), /panes=pdf,text,comments$/);
      await visible(page, '#margin-pane');
      await noOverflow(page, workspace);
    });
    console.log('PASS live none: automatic guest, display name, selection, reply, LaTeX preview and undo, bilingual UI, shareable panes');
  } finally {
    await new Promise(done => none.close(done));
  }

  const shared = await live('passcode');
  try {
    const origin = address(shared);
    const section = 'sec-attention-visualizations';
    let reviewerLink;
    await checkedPage(async page => {
      await page.goto(origin + '/?code=query-value#' + section);
      await visible(page, '#auth-gate');
      assert.equal(new URL(page.url()).hash, '#' + section);
      assert.equal(await page.locator('#auth-passcode').inputValue(), '');
      await page.goto(origin + '/');
      await visible(page, '#auth-gate');
      await page.locator('#auth-username').fill('Coauthor');
      await page.locator('#auth-passcode').fill(randomUUID());
      await page.locator('#auth-submit').click();
      await textIs(page, '#auth-error', 'The shared passcode is incorrect.');
      await page.locator('#auth-lang-btn').click();
      await textIs(page, '#auth-error', '共享口令不正确。');
      await page.locator('#auth-lang-btn').click();
      await page.locator('#auth-passcode').fill(ownerPasscode);
      await page.locator('#auth-submit').click();
      await visible(page, '#app');
      await textIs(page, '#user-role-badge', 'Owner');
      await page.locator('#btn-share-links').click();
      const dialog = page.getByRole('dialog', {name:'Share Links'});
      await dialog.getByRole('button', {name:'Copy Author link'}).click();
      await textIs(page, '#toast', 'Share link copied');
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), origin + '/#code=' + authorPasscode);
      await dialog.getByRole('button', {name:'Copy Reviewer link'}).click();
      reviewerLink = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(reviewerLink, origin + '/#code=' + encodeURIComponent(reviewerPasscode));
      await dialog.getByRole('button', {name:'Close', exact:true}).click();
      await upload(origin);

      const loaded = page.waitForResponse(paperRoute);
      await page.reload();
      assert.ok((await loaded).ok());
      await page.locator('#btn-toggle-pdf').click();
      await visible(page, '#pdf-pages canvas');
      await visible(page, '#pdf-pages .pdf-highlight');
      assert.equal(await page.locator('#pdf-zoom').inputValue(), '100%');
      assert.equal(await page.locator('#pdf-lock-horizontal').getAttribute('aria-pressed'), 'false');
      await noOverflow(page, [...workspace, '#pdf-pane']);
      const download = page.waitForEvent('download');
      await page.locator('#btn-download-pdf').click();
      assert.equal((await download).suggestedFilename(), paper.slug + '.pdf');

      await page.locator(footnoteCall).click();
      await visible(page, '#paper-popover');
      const noteCard = await postNote(page, '#paper-popover .entry-text', 'To illustrate why', 'Live footnote selection', 'Owner proposal.');
      const noteId = await noteCard.getAttribute('data-comment-id');
      assert.ok(noteId);
      await visible(page, '#paper-popover .ann-mark');
      await page.waitForLoadState('networkidle');
      await page.reload();
      await visible(page, '#app');
      await page.getByText('Live footnote selection', {exact:true}).waitFor();
      await page.locator(footnoteCall).click();
      await visible(page, '#paper-popover .ann-mark');
      await noOverflow(page, workspace);
      await page.goto(origin + '/?lang=en#' + section);
      await page.waitForFunction(id => {
        const stage = document.querySelector('#paper-stage');
        const target = document.getElementById(id);
        return document.activeElement === target && stage.scrollTop > 1000 &&
          target.getBoundingClientRect().top < stage.getBoundingClientRect().bottom;
      }, section);
      assert.equal(new URL(page.url()).hash, '#' + section);
      await page.locator('#status-filter button[data-status="accepted"]').click();
      await countIs(page, `.comment-card[data-comment-id="${noteId}"]`, 0);
      await page.evaluate(id => { location.hash = 'thread-' + id; }, noteId);
      await visible(page, '#status-filter button[data-status="all"].active');
      await visible(page, `.comment-card[data-comment-id="${noteId}"].is-active`);
      await page.goto(origin + '/?lang=en#thread-' + noteId);
      await visible(page, `.comment-card[data-comment-id="${noteId}"].is-active`);
      await page.waitForFunction(id => {
        const canvas = document.querySelector('#margin-canvas');
        const card = canvas?.querySelector(`.comment-card[data-comment-id="${CSS.escape(id)}"].is-active`);
        if (!canvas || !card) return false;
        const pane = canvas.getBoundingClientRect();
        const box = card.getBoundingClientRect();
        return box.top >= pane.top && box.bottom <= pane.bottom;
      }, noteId);
      assert.equal(new URL(page.url()).hash, '#thread-' + noteId);
      await page.goto(reviewerLink);
      await visible(page, '#app');
      await textIs(page, '#user-role-badge', 'Owner');
      assert.equal(new URL(page.url()).hash, '');
      await page.locator('#btn-logout').click();
      await visible(page, '#auth-gate');
      assert.equal(await page.locator('#auth-passcode').inputValue(), '');
      assert.equal(await page.locator('#auth-share-notice').isVisible(), false);
    }, {invalidPasscode:true, permissions:['clipboard-read','clipboard-write']});
    console.log('PASS live passcode owner: sign-in, role badge, copy share links, PDF, footnote reload, anchor navigation and clean share-link logout');
    await checkedPage(async page => {
      await page.goto(origin + '/');
      await visible(page, '#auth-passcode');
      await page.locator('#auth-username').fill('Owner');
      await page.locator('#auth-passcode').fill(ownerPasscode);
      await page.locator('#auth-submit').click();
      await textIs(page, '#user-role-badge', 'Owner');

      const shareRoute = '**/api/admin/share-links';
      const ready = Promise.withResolvers();
      const release = Promise.withResolvers();
      await page.route(shareRoute, async route => {
        const response = await route.fetch();
        ready.resolve(response.status());
        await release.promise;
        await route.fulfill({response});
      }, {times:1});
      await page.locator('#btn-share-links').click();
      const delivered = page.waitForResponse(shareRoute);
      try {
        assert.equal(await ready.promise, 200);
        await page.locator('#btn-logout').click();
        await visible(page, '#auth-gate');
      } finally {
        release.resolve();
      }
      await (await delivered).finished();
      await page.waitForFunction(() => !document.querySelector('#btn-share-links').disabled);
      await countIs(page, '#share-links-dialog[open], #share-links-list > *', 0);
      const html = await page.content();
      for (const code of [authorPasscode, reviewerPasscode]) {
        assert.ok(!html.includes(code) && !html.includes(encodeURIComponent(code)));
      }
    });
    console.log('PASS live passcode owner: an in-flight share-links response is discarded after sign-out');
    await checkedPage(async page => {
      const target = new URL(reviewerLink);
      target.searchParams.set('lang', 'en');
      await page.goto(target.href);
      await visible(page, '#auth-share-notice');
      assert.equal(page.url(), origin + '/?lang=en');
      assert.equal(await page.locator('#auth-passcode').inputValue(), reviewerPasscode);
      await page.locator('#auth-username').fill('Coauthor');
      await page.locator('#auth-submit').click();
      await textIs(page, '#user-role-badge', 'Reviewer');
      assert.equal(await page.locator('#btn-share-links').isVisible(), false);
      const other = page.locator('.comment-card').filter({hasText:'Live footnote selection'});
      await other.waitFor();
      assert.equal(await other.locator('[data-act-edit], [data-act-delete]').count(), 0);

      const own = await postNote(page, plainBlock, plainPhrase, 'Reviewer selection', 'Reviewer proposal.');
      await visible(page, '[data-act-edit]');
      assert.equal(await own.locator('[data-act-delete]').count(), 1);
      await countIs(page, '[data-accept-source], [data-act-dismiss]', 0);
      await own.locator('[data-act-reply]').first().click();
      await own.locator('textarea[name="text"]').fill('A reviewer reply.');
      await own.locator('form button[type="submit"]').click();
      await own.locator('[data-reply-edit]').waitFor();
      assert.equal(await own.locator('[data-reply-del]').count(), 1);
      await page.reload();
      await textIs(page, '#user-role-badge', 'Reviewer');
      await own.getByText('Reviewer selection', {exact:true}).click();
      await own.locator('[data-act-edit]').waitFor();
      await countIs(page, '[data-accept-source], [data-act-dismiss]', 0);
    });
    console.log('PASS live passcode reviewer: URL cleanup, passcode autofill, same-name isolation, own-note controls and reviewer restrictions');
    await checkFlushUi(origin);
  } finally {
    await new Promise(done => shared.close(done));
  }

  const accounts = await live('accounts', {FINELEAF_PAPER_DATA:join(demoPath, 'paper_data.json')});
  try {
    const origin = address(accounts);
    await checkedPage(async page => {
      await page.goto(origin + '/');
      await visible(page, '#auth-tabs');
      await page.locator('[data-auth-tab="register"]').click();
      await page.locator('#auth-email').fill('owner@example.test');
      await page.locator('#auth-username').fill('First Owner');
      await page.locator('#auth-password').fill(password);
      await page.locator('#auth-invite-code').fill(authorInvite);
      const registered = page.waitForResponse('**/api/auth/register');
      await page.locator('#auth-submit').click();
      assert.equal((await (await registered).json()).currentRole, 'owner');
      await textIs(page, '#user-role-badge', 'Owner');
      await page.locator('#btn-logout').click();
      await visible(page, '#auth-gate');
      await page.locator('#auth-identifier').fill('owner@example.test');
      await page.locator('#auth-password').fill(password);
      await page.locator('#auth-submit').click();
      await textIs(page, '#user-role-badge', 'Owner');
      await page.waitForLoadState('networkidle');
      await postNote(page, plainBlock, plainPhrase, 'Account selection');
      await page.reload();
      await page.getByText('Account selection', {exact:true}).waitFor();
      await noOverflow(page, workspace);
      await page.locator('#btn-share-links').click();
      await page.getByRole('button', {name:'Copy Author link'}).click();
      await textIs(page, '#toast', 'Share link copied');
      const inviteLink = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(inviteLink, origin + '/#code=' + authorInvite);
      await page.getByRole('button', {name:'Close', exact:true}).click();
      await page.locator('#btn-logout').click();
      await page.goto(inviteLink);
      await visible(page, '#auth-share-notice');
      assert.equal(page.url(), origin + '/');
      assert.equal(await page.locator('[data-auth-tab="register"]').getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('#auth-invite-code').inputValue(), authorInvite);
      await page.locator('#auth-email').fill('author@example.test');
      await page.locator('#auth-username').fill('Second Author');
      await page.locator('#auth-password').fill(password);
      await page.locator('#auth-submit').click();
      await textIs(page, '#user-role-badge', 'Author');
      assert.equal(await page.locator('#btn-share-links').isVisible(), false);
      await countIs(page, '[data-act-edit], [data-act-delete]', 0);
    }, {permissions:['clipboard-read','clipboard-write']});
    console.log('PASS live accounts: first-user ownership, email sign-in, Author invite link and restricted editing');
  } finally {
    await new Promise(done => accounts.close(done));
  }

  const server = await serveSite();
  try {
    const start = address(server) + sitePrefix;
    if (existsSync(join(site, 'index.html'))) await checkLanding(start);
    await checkedPage(async page => {
      await page.goto(start + 'demo/');
      await checkPdfToolbar(page);
    }, {viewport:{width:1440, height:900}});
    await checkedPage(async page => {
      await page.goto(start + 'demo/');
      await checkPdfScrollSync(page);
    }, {viewport:{width:1440, height:900}});
    await checkedPage(async page => {
      await checkStaleDemoState(page, start + 'demo/');
      assert.equal(new URL(page.url()).pathname, '/fineleaf/demo/');
      await checkFavicon(page);
      console.log('PASS landing and demo favicons: relative icon links, HTTP 200 and image/svg+xml');
      for (const selector of panes) await visible(page, selector);
      await visible(page, '#pdf-pages canvas');
      await visible(page, '#pdf-pages .pdf-highlight');
      await countIs(page, '.comment-card', seed.comments.length);
      await countIs(page, '#demo-attribution', 0);
      await countIs(page, accepted, 2);
      await visible(page, accepted + '[data-comment-id="d-abs-1"]');
      const acceptedAttention = accepted + '[data-comment-id="d-attn-1"]';
      await visible(page, acceptedAttention);
      await visible(page, acceptedAttention + ' .katex');
      await countIs(page, acceptedAttention + ' .katex-error', 0);
      await visible(page, '.comment-card[data-comment-id="d-attn-1"].is-accepted');
      await countIs(page, '.comment-card[data-comment-id="d-abs-1"] .reply-item', 3);
      await visible(page, '.comment-card[data-comment-id="d-abs-1"].is-accepted');
      await countIs(page, '#collaborators .collaborator', 2);
      const anchored = await page.evaluate(key => {
        const state = JSON.parse(localStorage.getItem(key));
        return state.comments.filter(comment => comment.anchorStatus === 'orphaned' ||
          !document.querySelector(`#paper-sheet [data-comment-id="${CSS.escape(comment.id)}"]`)).map(comment => comment.id);
      }, demoStorageKey);
      assert.deepEqual(anchored, []);
      await checkMath(page);
      await checkPaperStructure(page);
      await checkSeededQuotes(page);
      await textIs(page, '#flush-badge', '5');
      await page.locator('#btn-flush').click();
      await textIs(page, '#flush-counts', 'Accepted edits: 2 · Open threads: 3');
      await page.locator('#flush-note').fill('Demo instruction');
      await page.locator('#flush-submit').click();
      await textIs(page, '#flush-label', 'Queued');
      await page.reload();
      await textIs(page, '#flush-label', 'Queued');
      await page.locator('#btn-flush').click();
      await textIs(page, '#flush-result', 'Demo instruction');
      await page.locator('#flush-cancel').click();
      await textIs(page, '#flush-label', 'Flush');
      assert.deepEqual((await readDemoState(page)).flushes, []);
      console.log('PASS demo Flush: queue survives reload and cancels from the dialog');

      await page.locator('.comment-card[data-comment-id="d-fn-1"] .cc-title').click();
      await visible(page, '#paper-popover [data-comment-id="d-fn-1"].is-active');
      await page.keyboard.press('Escape');

      const equation = page.locator('.comment-card[data-comment-id="d-eq-1"]');
      const equationBody = page.locator('#eq-1 .paper-eq-body');
      await equation.locator('.cc-title').click();
      const original = await equationBody.innerHTML();
      const proposal = equation.locator('[data-accept-source="r-eq-1"]');
      assert.equal((await proposal.innerText()).trim(), 'Accept & Preview');
      await proposal.click();
      await countIs(page, accepted, 3);
      await visible(page, '#eq-1 .paper-eq-body.ann-accepted .katex-display');
      await textIs(page, '#eq-1 .paper-eq-num', '(1)');
      if (verifyDir) {
        await page.locator('#eq-1').scrollIntoViewIfNeeded();
        await visible(page, '.pdf-page:has(canvas) .pdf-highlight[data-block-id="eq-1"]');
        await page.screenshot({path:join(verifyDir, 'display-eq-accepted.png')});
      }
      await equation.getByRole('button', {name:'Undo', exact:true}).click();
      await countIs(page, accepted, 2);
      await countIs(page, '#eq-1 .paper-eq-body.ann-accepted', 0);
      await textIs(page, '#eq-1 .paper-eq-num', '(1)');
      assert.equal(await equationBody.innerHTML(), original);
      await page.waitForFunction(() => !document.querySelector('.comment-card[aria-busy="true"]'));

      await postNote(page, plainBlock, plainPhrase, 'Static selection');
      await page.reload();
      await page.getByText('Static selection', {exact:true}).waitFor();
      const editedState = await readDemoState(page);
      assert.equal(editedState.seedHash, seedHash);
      assert.ok(editedState.comments.some(comment => comment.title === 'Static selection'));
      await page.locator('#btn-lang').click();
      await textIs(page, '#btn-toggle-notes', '批注');
      await page.reload();
      await textIs(page, '#btn-toggle-notes', '批注');
      await page.locator('#btn-history').click();
      await textIs(page, '#history-drawer h3', '修改记录');
      await page.locator('#btn-copy-accepted').click();
      assert.match(await page.evaluate(() => navigator.clipboard.readText()), /Attention Is All You Need · 已接受的修改/);
      await page.locator('#history-close').click();
      await page.locator('#btn-lang').click();
      await textIs(page, '#btn-toggle-notes', 'Notes');
      await page.locator('#demo-reset-btn').click();
      await textIs(page, '#toast', 'Demo restored');
      await countIs(page, '.comment-card', 5);
      await countIs(page, accepted, 2);
      const state = await readDemoState(page);
      assert.deepEqual(state.comments, seed.comments);
      assert.deepEqual(state.history, seed.history || []);
      assert.equal(state.version, seed.version);
      assert.equal(state.seedHash, seedHash);
      await noOverflow(page, workspace);
    }, {viewport:{width:1440, height:900}, permissions:['clipboard-read','clipboard-write'], locale:'zh-CN'});
    console.log('PASS static /fineleaf/demo/ 1440×900: 4 panes, canvas and highlights, 5 anchored threads, 2 seeded acceptances, display equation accept and undo, footnote, persistence, export, reset');

    if (verifyDir) await capturePaperChecks(start + 'demo/', verifyDir);

    for (const [width, height] of [[1280,800], [1024,768], [390,844]]) {
      await checkedPage(async page => {
        await page.goto(start + 'demo/');
        await visible(page, '#paper-stage');
        if (width > 900) {
          for (const selector of panes) await visible(page, selector);
          await visible(page, '#pdf-pages canvas');
          await visible(page, '#pdf-pages .pdf-highlight');
        } else {
          await visible(page, '#btn-mobile-comments');
          await page.locator('#btn-mobile-comments').click();
          await visible(page, '.mobile-sheet-open #margin-pane');
          await noOverflow(page, workspace);
          await page.locator('#btn-close-sheet').click();
          await visible(page, '#btn-mobile-comments');
          await page.locator('#btn-toggle-pdf').click();
          await visible(page, '#pdf-toolbar');
          const pane = await page.locator('#pdf-pane').boundingBox();
          const toolbar = await page.locator('#pdf-toolbar').boundingBox();
          assert.ok(toolbar.x >= pane.x && toolbar.x + toolbar.width <= pane.x + pane.width);
          assert.equal(await page.locator('#pdf-toolbar').evaluate(el => getComputedStyle(el).opacity), '1');
          assert.equal(await page.locator('#pdf-pane').evaluate(el => getComputedStyle(el).touchAction), 'pan-y pinch-zoom');
        }
        await page.locator('#btn-lang').click();
        await textIs(page, '#btn-toggle-notes', '批注');
        await noOverflow(page, workspace);
      }, {viewport:{width,height}, hasTouch:width <= 900});
      console.log(`PASS static /fineleaf/demo/ ${width}×${height}: responsive panes and zero horizontal overflow`);
    }
    console.log('Static demo: 0 console errors, 0 page errors, 0 failed requests, 0 HTTP 404s, 0 orphaned anchors');
  } finally {
    await new Promise(done => server.close(done));
  }
} finally {
  await browser.close();
}
