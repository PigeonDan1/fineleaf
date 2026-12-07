import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startServer } from '../src/adapters/node.mjs';
import { launchChromium, serveSite, site, sitePrefix } from '../demo/browser.mjs';

const demoPath = join(site, 'demo');

if (!existsSync(join(demoPath, 'paper.pdf'))) throw Error('Run npm run build:demo before the browser tests.');
const readDemo = name => readFile(join(demoPath, name));
const [paper, map, pdf, seed] = await Promise.all([
  readDemo('paper_data.json').then(JSON.parse), readDemo('pdf_map.json').then(JSON.parse),
  readDemo('paper.pdf'), readDemo('demo_threads.json').then(JSON.parse),
]);
const browser = await launchChromium();
const syncKey = randomUUID(), passcode = randomUUID(), inviteCode = randomUUID(), password = randomUUID();

function address(server) {
  return 'http://127.0.0.1:' + server.address().port;
}

async function live(mode, options = {}) {
  const server = startServer({
    PORT: '0', AUTH_MODE: mode, FINELEAF_DB_PATH: ':memory:',
    FINELEAF_FIGURES_DIR: join(demoPath, 'figures'), AUTH_PASSCODE: passcode, AUTH_INVITE_CODE: inviteCode,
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
  const {viewport, invalidPasscode = false, permissions = [], locale = 'en-US'} = options;
  const context = await browser.newContext({viewport, reducedMotion:'reduce', locale, permissions});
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
  page.on('requestfailed', request => errors.push('failed ' + request.url() + ' ' + request.failure()?.errorText));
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
  let verified = 0;
  let played = 0;
  await checkedPage(async page => {
    const playsH264 = await page.evaluate(() => document.createElement('video')
      .canPlayType('video/mp4; codecs="avc1.640028"') !== '');
    // The assets are optional in a fresh checkout. Some Chromium builds omit H.264.
    await page.route(start + 'media/*', route => {
      const file = new URL(route.request().url()).pathname.split('/').pop();
      return workflowMedia.test(file) && (!mediaExists(file) || (!playsH264 && file.endsWith('.mp4')))
        ? route.fulfill({status: 204}) : route.continue();
    });
    await page.goto(start);
    await noOverflow(page);
    await visible(page, 'a[href="./demo/"]');
    for (const step of await page.locator('[data-video][data-poster]').all()) {
      await step.click();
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
          played++;
        } else {
          const response = await page.request.get(url, {headers: {Range: 'bytes=0-15'}});
          assert.equal(response.status(), 206);
          assert.equal(response.headers()['content-type'], 'video/mp4');
          assert.equal((await response.body()).subarray(4, 8).toString(), 'ftyp');
        }
        verified++;
      }
      if (mediaExists(poster.split('/').pop())) {
        await page.waitForFunction(async url => {
          const image = new Image();
          image.src = url;
          await image.decode();
          return image.naturalWidth > 0;
        }, new URL(poster, start).href);
      }
    }
  }, {viewport:{width:1440, height:900}});
  console.log(`PASS static landing: 0 console errors or HTTP 404s, ${verified} workflow videos served, ${played} played`);
}

async function captureMath(url, directory) {
  await mkdir(directory, {recursive: true});
  await checkedPage(async page => {
    await page.goto(url);
    await page.locator('#toc-nav a[href="#subsubsec-3.2.1"]').click();
    await visible(page, '#eq-1 .katex');
    await visible(page, '.pdf-page:has(canvas) .pdf-highlight[data-block-id="eq-1"]');
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({path: join(directory, 'demo-math-check.png')});
    await page.locator('#table-1').evaluate(table => table.scrollIntoView({block: 'start'}));
    await visible(page, '#table-1 td .katex');
    await visible(page, '.pdf-page:has(canvas) .pdf-highlight[data-block-id="table-1"]');
    await page.screenshot({path: join(directory, 'demo-table-math-check.png')});
  }, {viewport:{width:1600, height:960}});
  console.log(`Saved math verification screenshots in ${directory}`);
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

const accepted = '#paper-sheet .ann-accepted';
const workspace = ['#app', '#workspace-grid', '#paper-stage', '#pdf-pane', '#margin-canvas'];
const panes = ['#toc-sidebar', '#pdf-pane', '#paper-stage', '#margin-pane'];
const plainBlock = '#paper-body [data-block-id="p-sec-1-3"]';
const plainPhrase = 'Attention mechanisms';
const footnoteCall = '#call-fn-4';
const paperRoute = '**/api/paper';

try {
  const none = await live('none', {FINELEAF_DEFAULT_LANG:'zh-CN'});
  try {
    const origin = address(none);
    await upload(origin);
    await checkedPage(async page => {
      await page.goto(origin + '/?lang=en');
      await visible(page, '#app');
      assert.equal(await page.locator('#auth-gate').isVisible(), false);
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
    await checkedPage(async page => {
      await page.goto(origin + '/');
      await visible(page, '#auth-gate');
      await page.locator('#auth-username').fill('Coauthor');
      await page.locator('#auth-passcode').fill(randomUUID());
      await page.locator('#auth-submit').click();
      await textIs(page, '#auth-error', 'The shared passcode is incorrect.');
      await page.locator('#auth-lang-btn').click();
      await textIs(page, '#auth-error', '共享口令不正确。');
      await page.locator('#auth-lang-btn').click();
      await page.locator('#auth-passcode').fill(passcode);
      await page.locator('#auth-submit').click();
      await visible(page, '#app');
      await upload(origin);

      const loaded = page.waitForResponse(paperRoute);
      await page.reload();
      assert.ok((await loaded).ok());
      await page.locator('#btn-toggle-pdf').click();
      await visible(page, '#pdf-pages canvas');
      await visible(page, '#pdf-pages .pdf-highlight');
      const download = page.waitForEvent('download');
      await page.locator('#btn-download-pdf').click();
      assert.equal((await download).suggestedFilename(), paper.slug + '.pdf');

      await page.locator(footnoteCall).click();
      await visible(page, '#paper-popover');
      await postNote(page, '#paper-popover .entry-text', 'To illustrate why', 'Live footnote selection');
      await visible(page, '#paper-popover .ann-mark');
      await page.waitForLoadState('networkidle');
      await page.reload();
      await visible(page, '#app');
      await page.getByText('Live footnote selection', {exact:true}).waitFor();
      await page.locator(footnoteCall).click();
      await visible(page, '#paper-popover .ann-mark');
      await noOverflow(page, workspace);
    }, {invalidPasscode:true});
    console.log('PASS live passcode: invalid and valid sign-in, paper and PDF upload, canvas and highlights, PDF download, pinned footnote note and reload');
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
      await page.locator('#auth-email').fill('reviewer@example.test');
      await page.locator('#auth-username').fill('First Reviewer');
      await page.locator('#auth-password').fill(password);
      await page.locator('#auth-invite-code').fill(inviteCode);
      const registered = page.waitForResponse('**/api/auth/register');
      await page.locator('#auth-submit').click();
      assert.equal((await (await registered).json()).role, 'admin');
      await visible(page, '#user-pill[data-role="admin"]');
      await page.locator('#btn-logout').click();
      await visible(page, '#auth-gate');
      await page.locator('#auth-identifier').fill('reviewer@example.test');
      await page.locator('#auth-password').fill(password);
      await page.locator('#auth-submit').click();
      await visible(page, '#user-pill[data-role="admin"]');
      await postNote(page, plainBlock, plainPhrase, 'Account selection');
      await page.reload();
      await page.getByText('Account selection', {exact:true}).waitFor();
      await noOverflow(page, workspace);
    });
    console.log('PASS live accounts: invite registration grants first-user admin, sign-out, email sign-in, persistent mutation');
  } finally {
    await new Promise(done => accounts.close(done));
  }

  const server = await serveSite();
  try {
    const start = address(server) + sitePrefix;
    if (existsSync(join(site, 'index.html'))) await checkLanding(start);
    await checkedPage(async page => {
      await page.goto(start + 'demo/');
      assert.equal(new URL(page.url()).pathname, '/fineleaf/demo/');
      for (const selector of panes) await visible(page, selector);
      await visible(page, '#pdf-pages canvas');
      await visible(page, '#pdf-pages .pdf-highlight');
      await countIs(page, '.comment-card', seed.comments.length);
      await countIs(page, accepted, 2);
      await countIs(page, '#collaborators .collaborator', 2);
      const anchored = await page.evaluate(() => {
        const state = JSON.parse(localStorage.getItem('fineleaf_demo_state_v1'));
        return state.comments.filter(comment => comment.anchorStatus === 'orphaned' ||
          !document.querySelector(`#paper-sheet [data-comment-id="${CSS.escape(comment.id)}"]`)).map(comment => comment.id);
      });
      assert.deepEqual(anchored, []);
      await checkMath(page);
      await page.locator('.comment-card[data-comment-id="d-fn-1"] .cc-title').click();
      await visible(page, '#paper-popover [data-comment-id="d-fn-1"].is-active');
      await page.keyboard.press('Escape');

      const intro = page.locator('.comment-card[data-comment-id="d-intro-1"]');
      await intro.locator('.cc-title').click();
      await intro.getByRole('button', {name:'Undo', exact:true}).click();
      await countIs(page, accepted, 1);
      await page.waitForFunction(() => !document.querySelector('.comment-card[aria-busy="true"]'));
      await intro.getByRole('button', {name:'Accept & Preview'}).click();
      await countIs(page, accepted, 2);
      await page.waitForFunction(() => !document.querySelector('.comment-card[aria-busy="true"]'));

      await postNote(page, plainBlock, plainPhrase, 'Static selection');
      await page.reload();
      await page.getByText('Static selection', {exact:true}).waitFor();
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
      await countIs(page, '.comment-card', 7);
      await countIs(page, accepted, 2);
      const state = await page.evaluate(() => JSON.parse(localStorage.getItem('fineleaf_demo_state_v1')));
      assert.deepEqual(state.comments, seed.comments);
      assert.deepEqual(state.history, seed.history || []);
      assert.equal(state.version, seed.version);
      await noOverflow(page, workspace);
    }, {viewport:{width:1440, height:900}, permissions:['clipboard-read','clipboard-write'], locale:'zh-CN'});
    console.log('PASS static /fineleaf/demo/ 1440×900: 4 panes, canvas and highlights, 7 anchored threads, 2 accepted previews, footnote, persistence, export, reset');

    if (process.env.FINELEAF_VERIFY_DIR) await captureMath(start + 'demo/', process.env.FINELEAF_VERIFY_DIR);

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
        }
        await page.locator('#btn-lang').click();
        await textIs(page, '#btn-toggle-notes', '批注');
        await noOverflow(page, workspace);
      }, {viewport:{width,height}});
      console.log(`PASS static /fineleaf/demo/ ${width}×${height}: responsive panes and zero horizontal overflow`);
    }
    console.log('Static demo: 0 console errors, 0 page errors, 0 failed requests, 0 HTTP 404s, 0 orphaned anchors');
  } finally {
    await new Promise(done => server.close(done));
  }
} finally {
  await browser.close();
}
