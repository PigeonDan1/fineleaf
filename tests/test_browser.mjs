import assert from 'node:assert/strict';
import { checkReviewWorkflows } from './browser-review-workflows.mjs';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { startServer } from '../src/adapters/node.mjs';
import { launchChromium, serveSite, site, sitePrefix } from '../demo/browser.mjs';
import { AI_PROVIDERS, AVATAR_TONE_COUNT } from '../public/avatars.mjs';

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
  const {
    viewport,
    hasTouch = false,
    deviceScaleFactor = 1,
    reducedMotion = 'reduce',
    colorScheme = 'light',
    invalidPasscode = false,
    renameConflict = false,
    overlapConflict = false,
    expiredNoneRename = false,
    expectedUnauthorizedPaths = [],
    permissions = [],
    locale = 'en-US',
    workflowMediaPrefix,
  } = options;
  const context = await browser.newContext({viewport, hasTouch, deviceScaleFactor, colorScheme, reducedMotion, locale, permissions});
  const page = await context.newPage();
  page.setDefaultTimeout(9000);
  const errors = [];
  let expectedUnauthorized = 0;
  let expectedRenameConflicts = 0;
  let expectedOverlaps = 0;
  let expectedExpiredRenames = 0;
  const matchedUnauthorizedPaths = [];
  function expectedErrorStatus(url, status) {
    const pathname = new URL(url).pathname;
    if (invalidPasscode && status === 401 && pathname === '/api/auth/login') return 'passcode';
    if (overlapConflict && status === 409 && pathname === '/api/comments') return 'overlap';
    if (renameConflict && status === 409 && pathname === '/api/auth/me') return 'rename';
    if (expiredNoneRename && status === 401 && pathname === '/api/auth/me') return 'expiredNoneRename';
    if (status === 401 && expectedUnauthorizedPaths.includes(pathname)) return 'expected401:' + pathname;
    return null;
  }
  page.on('pageerror', error => errors.push('pageerror ' + error.message));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const url = message.location().url;
    if (url && /status of (401|409)/.test(message.text())) {
      const status = Number(message.text().match(/status of (401|409)/)[1]);
      if (expectedErrorStatus(url, status)) return;
    }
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
    const kind = expectedErrorStatus(response.url(), response.status());
    if (kind === 'passcode') expectedUnauthorized++;
    else if (kind === 'overlap') expectedOverlaps++;
    else if (kind === 'rename') expectedRenameConflicts++;
    else if (kind === 'expiredNoneRename') expectedExpiredRenames++;
    else if (kind?.startsWith('expected401:')) matchedUnauthorizedPaths.push(kind.slice('expected401:'.length));
    else if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
  });
  try {
    await run(page);
    assert.deepEqual(errors, []);
    assert.equal(expectedUnauthorized, invalidPasscode ? 1 : 0);
    assert.equal(expectedRenameConflicts, renameConflict ? 1 : 0);
    assert.equal(expectedOverlaps, overlapConflict ? 1 : 0);
    assert.equal(expectedExpiredRenames, expiredNoneRename ? 1 : 0);
    assert.deepEqual(matchedUnauthorizedPaths.slice().sort(), expectedUnauthorizedPaths.slice().sort());
  } catch (error) {
    const diagnostics = await page.evaluate(() => ({
      title:document.title,
      toast:document.querySelector('#toast:not([hidden])')?.textContent,
      nameError:document.querySelector('#name-error:not([hidden])')?.textContent,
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

async function openUserMenu(page) {
  const menu = page.locator('#user-menu');
  if (!(await menu.isVisible())) {
    await page.locator('#user-menu-btn').click();
    await visible(page, '#user-menu');
  }
  return menu;
}

async function closeUserMenu(page) {
  const menu = page.locator('#user-menu');
  if (await menu.isVisible()) {
    await page.keyboard.press('Escape');
    await menu.waitFor({state:'hidden'});
  }
}

async function readRoleFromMenu(page, expectedRole) {
  await openUserMenu(page);
  await textIs(page, '#user-role-badge', expectedRole);
  await closeUserMenu(page);
}

async function checkTopbarCentering(page, label) {
  assert.equal(await page.locator('#user-menu').isVisible(), false, `${label}: #user-menu must be closed`);
  for (const selector of ['#btn-share-links', '#btn-edit-name', '#btn-logout', '#btn-manage-users', '#user-role-badge']) {
    assert.equal(await page.locator(selector).isVisible(), false, `${label}: ${selector} must not be inline in closed topbar`);
  }
  const metrics = await page.evaluate(() => {
    const topbar = document.querySelector('.topbar').getBoundingClientRect();
    const filter = document.querySelector('#status-filter').getBoundingClientRect();
    const topbarCenter = topbar.left + topbar.width / 2;
    const filterCenter = filter.left + filter.width / 2;
    return {topbarCenter, filterCenter, delta: Math.abs(filterCenter - topbarCenter)};
  });
  assert.ok(metrics.delta <= 2, `${label}: #status-filter off-center by ${metrics.delta.toFixed(2)}px (${JSON.stringify(metrics)})`);
}

async function checkMenuViewportBounds(page, label) {
  await openUserMenu(page);
  const bounds = await page.evaluate(() => {
    const rect = document.getElementById('user-menu').getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      vw: document.documentElement.clientWidth,
      vh: document.documentElement.clientHeight,
    };
  });
  assert.ok(bounds.left >= 7.5 && bounds.right <= bounds.vw - 7.5 && bounds.top >= 0 && bounds.bottom <= bounds.vh - 7.5,
    `${label}: #user-menu exceeds viewport bounds: ${JSON.stringify(bounds)}`);
  await noOverflow(page, workspace);
  await closeUserMenu(page);
}

async function checkFlushPopover(page, label, { allowAbove = false, outsideSelector = '.margin-header .margin-title' } = {}) {
  await countIs(page, '.topbar #btn-flush, .topbar #flush-status', 0);
  await visible(page, '#margin-pane .margin-header #btn-flush');
  const headerMetrics = await page.evaluate(() => {
    const header = document.querySelector('#margin-pane .margin-header').getBoundingClientRect();
    const topRow = document.querySelector('#margin-pane .margin-header-top').getBoundingClientRect();
    const navRow = document.querySelector('#margin-pane .margin-navigation').getBoundingClientRect();
    const summary = document.querySelector('#margin-pane .margin-summary').getBoundingClientRect();
    const flushBtn = document.querySelector('#btn-flush').getBoundingClientRect();
    return { header, topRow, navRow, summary, flushBtn };
  });
  assert.ok(headerMetrics.topRow.bottom <= headerMetrics.navRow.top + 1,
    `${label}: .margin-header-top should sit above .margin-navigation (${JSON.stringify(headerMetrics)})`);
  assert.ok(headerMetrics.summary.right <= headerMetrics.flushBtn.left + 1,
    `${label}: .margin-summary must sit left of #btn-flush (${JSON.stringify(headerMetrics)})`);
  assert.ok(headerMetrics.flushBtn.right <= headerMetrics.header.right + 1,
    `${label}: #btn-flush exceeds .margin-header right edge (${JSON.stringify(headerMetrics)})`);
  await noOverflow(page, workspace);

  const flushBtn = page.locator('#btn-flush');
  assert.equal(await flushBtn.getAttribute('aria-expanded'), 'false');
  await countIs(page, '#flush-dialog[open]', 0);

  await flushBtn.click();
  await visible(page, '#flush-dialog[open]');
  assert.equal(await flushBtn.getAttribute('aria-expanded'), 'true');
  const pop = await page.evaluate(() => {
    const btn = document.getElementById('btn-flush').getBoundingClientRect();
    const dialog = document.getElementById('flush-dialog');
    const rect = dialog.getBoundingClientRect();
    return {
      btn,
      rect,
      position: getComputedStyle(dialog).position,
      vw: document.documentElement.clientWidth,
      vh: document.documentElement.clientHeight,
    };
  });
  assert.equal(pop.position, 'fixed', `${label}: #flush-dialog must use position:fixed`);
  assert.ok(pop.rect.left >= 7.5 && pop.rect.right <= pop.vw - 7.5 && pop.rect.top >= 7.5 && pop.rect.bottom <= pop.vh - 7.5,
    `${label}: #flush-dialog exceeds viewport bounds: ${JSON.stringify(pop)}`);
  const belowOk = pop.rect.top >= pop.btn.bottom - 1 && pop.rect.top <= pop.btn.bottom + 14;
  const aboveOk = pop.rect.bottom <= pop.btn.top + 1 && pop.rect.bottom >= pop.btn.top - 14;
  assert.ok(belowOk || (allowAbove && aboveOk),
    `${label}: #flush-dialog not anchored near #btn-flush: ${JSON.stringify(pop)}`);

  await flushBtn.click();
  await countIs(page, '#flush-dialog[open]', 0);
  assert.equal(await flushBtn.getAttribute('aria-expanded'), 'false');

  await flushBtn.click();
  await visible(page, '#flush-dialog[open]');
  await page.keyboard.press('Escape');
  await countIs(page, '#flush-dialog[open]', 0);
  assert.equal(await flushBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-flush',
    `${label}: Escape must restore focus to #btn-flush`);

  await flushBtn.click();
  await visible(page, '#flush-dialog[open]');
  await page.locator(outsideSelector).click();
  await countIs(page, '#flush-dialog[open]', 0);
  assert.equal(await flushBtn.getAttribute('aria-expanded'), 'false');
}

async function readAvatarStyle(locator) {
  return locator.evaluate(el => {
    const style = getComputedStyle(el);
    return {
      tone: el.dataset.avatarTone,
      text: el.textContent.trim(),
      backgroundColor: style.backgroundColor,
      color: style.color,
    };
  });
}

async function checkAvatarParity(locatorA, locatorB, label) {
  const [a, b] = await Promise.all([readAvatarStyle(locatorA), readAvatarStyle(locatorB)]);
  assert.ok(a.tone !== undefined && a.tone !== '', `${label}: missing avatar tone on first element`);
  assert.deepEqual(a, b, `${label}: avatar style mismatch`);
}

async function checkSuggestionHeaderRow(page, commentId, acceptSource, { checkNoTruncate = false, label = '' } = {}) {
  const card = page.locator(`.comment-card[data-comment-id="${commentId}"]`);
  await card.locator('.cc-title').click();
  const acceptBtn = card.locator(`[data-accept-source="${acceptSource}"]`);
  await acceptBtn.waitFor({state:'visible'});
  await acceptBtn.scrollIntoViewIfNeeded();

  async function measure() {
    return page.evaluate(({commentId, acceptSource}) => {
      const cardEl = document.querySelector(`.comment-card[data-comment-id="${CSS.escape(commentId)}"]`);
      const btn = cardEl?.querySelector(`[data-accept-source="${CSS.escape(acceptSource)}"]`);
      const head = btn?.closest('.cc-sug-head');
      const span = head?.querySelector(':scope > span');
      const copy = head?.querySelector('[data-copy-text]');
      if (!head || !span || !copy || !btn) return null;
      return {
        headBox: head.getBoundingClientRect(),
        spanBox: span.getBoundingClientRect(),
        copyBox: copy.getBoundingClientRect(),
        acceptBox: btn.getBoundingClientRect(),
        spanScrollW: span.scrollWidth,
        spanClientW: span.clientWidth,
        acceptText: btn.innerText.trim(),
      };
    }, {commentId, acceptSource});
  }

  function assertSingleRow(m, phase) {
    assert.ok(m, `${label} (${phase}): missing .cc-sug-head elements`);
    const spanMidY = m.spanBox.y + m.spanBox.height / 2;
    const copyMidY = m.copyBox.y + m.copyBox.height / 2;
    const acceptMidY = m.acceptBox.y + m.acceptBox.height / 2;
    assert.ok(Math.abs(copyMidY - spanMidY) <= 2,
      `${label} (${phase}): Copy button wrapped to another row (${copyMidY} vs ${spanMidY})`);
    assert.ok(Math.abs(acceptMidY - spanMidY) <= 2,
      `${label} (${phase}): Accept/Undo button wrapped to another row (${acceptMidY} vs ${spanMidY})`);
    if (checkNoTruncate) {
      assert.ok(m.spanScrollW <= m.spanClientW + 1,
        `${label} (${phase}): label truncated (${m.spanScrollW} > ${m.spanClientW})`);
    }
  }

  const before = await measure();
  assertSingleRow(before, 'before');

  await acceptBtn.click();
  await page.waitForFunction(({commentId, acceptSource, prev}) => {
    if (document.querySelector('.comment-card[aria-busy="true"]')) return false;
    const btn = document.querySelector(`.comment-card[data-comment-id="${CSS.escape(commentId)}"] [data-accept-source="${CSS.escape(acceptSource)}"]`);
    return btn && btn.innerText.trim() !== prev;
  }, {commentId, acceptSource, prev: before.acceptText});

  const after = await measure();
  assertSingleRow(after, 'after');
  assert.ok(Math.abs(after.headBox.height - before.headBox.height) <= 1,
    `${label}: header height jumped (${before.headBox.height} -> ${after.headBox.height})`);
  assert.ok(Math.abs((after.copyBox.y - after.headBox.y) - (before.copyBox.y - before.headBox.y)) <= 1,
    `${label}: Copy button shifted vertically`);
  assert.ok(Math.abs((after.acceptBox.y - after.headBox.y) - (before.acceptBox.y - before.headBox.y)) <= 1,
    `${label}: Accept/Undo button shifted vertically`);
  assert.ok(Math.abs(after.copyBox.x - before.copyBox.x) <= 1,
    `${label}: Copy button shifted horizontally (${before.copyBox.x} -> ${after.copyBox.x})`);
  assert.ok(Math.abs(after.acceptBox.width - before.acceptBox.width) <= 0.5,
    `${label}: Accept/Undo width mismatch (${before.acceptBox.width} vs ${after.acceptBox.width})`);

  await card.locator(`[data-accept-source="${acceptSource}"]`).click();
  await page.waitForFunction(({commentId, acceptSource, expected}) => {
    if (document.querySelector('.comment-card[aria-busy="true"]')) return false;
    const btn = document.querySelector(`.comment-card[data-comment-id="${CSS.escape(commentId)}"] [data-accept-source="${CSS.escape(acceptSource)}"]`);
    return btn && btn.innerText.trim() === expected;
  }, {commentId, acceptSource, expected: before.acceptText});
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
      version:seed.version, comments:seed.comments, history:seed.history || [], flushes:[], seedHash,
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
  const workflowMedia = /^step-[1-4](-dark)?\.(mp4|png)$/;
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
    const navGithubLink = page.locator('#nav-github-link');
    await visible(page, '#nav-github-link');
    assert.equal(await navGithubLink.getAttribute('href'), githubUrl);
    assert.equal(await page.locator('#nav-github-stars').isVisible(), false);

    const githubLink = page.locator('a.hero-github');
    assert.equal(await githubLink.getAttribute('href'), githubUrl);
    await page.context().route(githubUrl, route => route.fulfill({status:200, body:'Fineleaf repository'}));
    const popup = page.waitForEvent('popup');
    await githubLink.click();
    const github = await popup;
    await github.waitForURL(githubUrl);
    await github.close();

    await page.evaluate(() => sessionStorage.setItem('fineleaf_gh_stars_v1', JSON.stringify({count:1240, at:Date.now()})));
    await page.reload();
    await visible(page, '#nav-github-stars');
    await textIs(page, '#nav-github-stars .gh-star-num', '1.2k');
    await noOverflow(page);

    if (verifyDir) {
      await page.locator('[data-step="1"]').click();
      await page.evaluate(() => window.scrollTo({top:0, behavior:'instant'}));
      await page.screenshot({path:join(verifyDir, 'landing-1440.png'), fullPage:true});
    }
    await page.locator(demoLink).click();
    await page.waitForURL(start + 'demo/');
    await visible(page, '#paper-stage');
  }, {viewport:{width:1440, height:900}, permissions:['clipboard-read','clipboard-write'], workflowMediaPrefix});
  // Landing page stays Light Mode by default even under dark OS preference, and smoothly switches to Dark Mode + dark media on toggle.
  await checkedPage(async page => {
    const playsH264 = await openLanding(page);
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
    assert.equal(await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(246, 245, 241)');
    assert.equal(await page.locator('#nav-theme-btn').getAttribute('aria-pressed'), 'false');
    await page.locator('#nav-theme-btn').click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    assert.equal(await page.locator('#nav-theme-btn').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.evaluate(() => localStorage.getItem('fineleaf_theme_v1')), 'dark');
    await page.waitForFunction(() => getComputedStyle(document.body).backgroundColor === 'rgb(20, 23, 28)');
    await page.waitForFunction(() => document.getElementById('wf-video-dark').classList.contains('is-active'));
    const darkSrc = await page.locator('#wf-source-dark').getAttribute('src');
    assert.equal(darkSrc, './media/step-1-dark.mp4');
    if (mediaExists('step-1-dark.mp4') && playsH264) {
      await page.waitForFunction(() => {
        const player = document.getElementById('wf-video-dark');
        return player.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !player.paused;
      });
    }
    await page.locator('[data-step="3"]').click();
    assert.equal(await page.locator('#wf-source-dark').getAttribute('src'), './media/step-3-dark.mp4');
    await noOverflow(page);
    // Navigating to Live Demo preserves the chosen Dark Mode.
    await page.locator(demoLink).click();
    await page.waitForURL(start + 'demo/');
    await visible(page, '#paper-stage');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  }, {viewport:{width:1440, height:900}, colorScheme:'dark', workflowMediaPrefix});
  await checkedPage(async page => {
    await openLanding(page);
    await visible(page, demoLink);
    await visible(page, '[data-step="3"]');
    assert.equal(await page.locator('#nav-github-stars').isVisible(), false);
    await page.evaluate(() => sessionStorage.setItem('fineleaf_gh_stars_v1', JSON.stringify({count:1240, at:Date.now()})));
    await page.reload();
    await visible(page, '#nav-github-stars');
    await textIs(page, '#nav-github-stars .gh-star-num', '1.2k');
    await noOverflow(page);
    if (verifyDir) await page.screenshot({path:join(verifyDir, 'landing-390.png'), fullPage:true});
  }, {viewport:{width:390, height:844}, workflowMediaPrefix});
  console.log(`PASS static landing 1440×900 and 390×844: warm paper, hero navigation, prompt copy, centered showcase, ${served} videos served, ${played} HD videos played, no horizontal overflow`);
}

async function checkTableStyles(page) {
  const table = String.raw`\begin{tabular}{lcr}
    \toprule Name & \multicolumn{2}{l}{Values} \\
    \cmidrule{2-3} & Mean & Count \\
    \midrule \rowcolor{blue!10} A & 2 & 4\phantom{ units} \\
    \midrule B & 5 & 6 \\
    \hdashline C & 7 & 8 \\
    \end{tabular}`;
  const {stdout} = await runFile('python3', ['-c', [
    'from pathlib import Path',
    'from latex_parser import Parser',
    'import sys',
    'print(Parser({}, Path("main.tex"), "", Path("."), [], None, None).table(sys.argv[1]))',
  ].join('\n'), table], {cwd:new URL('../src/cli/', import.meta.url)});
  const styles = await page.evaluate(markup => {
    const fixture = document.createElement('div');
    fixture.innerHTML = markup;
    document.body.append(fixture);
    const style = selector => getComputedStyle(fixture.querySelector(selector));
    const phantom = fixture.querySelector('.tex-phantom');
    const result = {
      align: ['[scope="colgroup"]', 'tbody .center', 'tbody .metric'].map(s => style(s).textAlign),
      rules: [style('thead').borderBottomStyle, style('.group-divider').borderTopStyle,
        style('.dashed-divider').borderTopStyle],
      partial: style('.partial-rule').backgroundImage,
      fill: style('.shaded').backgroundColor,
      phantom: [getComputedStyle(phantom).visibility, phantom.getBoundingClientRect().width > 0],
    };
    fixture.remove();
    return result;
  }, stdout);
  assert.deepEqual(styles.align, ['left', 'center', 'right']);
  assert.deepEqual(styles.rules, ['solid', 'solid', 'dashed']);
  assert.match(styles.partial, /linear-gradient/);
  assert.notEqual(styles.fill, 'rgba(0, 0, 0, 0)');
  assert.deepEqual(styles.phantom, ['hidden', true]);
}

async function checkPaperStructure(page) {
  for (let number = 1; number <= 4; number++) {
    const table = `#table-${number} table.academic-table`;
    await countIs(page, table, 1);
    await countIs(page, table + ' > thead', 1);
    assert.ok(await page.locator(table + ' > tbody').count(), `Table ${number} must have a body.`);
  }
  await countIs(page, '#table-1 table.academic-table > thead > tr', 1);
  await countIs(page, '#table-2 table.academic-table > thead > tr', 2);
  const t1ThirdHeader = await page.locator('#table-1 table.academic-table > thead > tr > th').nth(2).innerHTML();
  assert.match(t1ThirdHeader, /Sequential<br\s*\/?>\s*Operations/);
  assert.ok(await page.locator('#table-2 .partial-rule').count(), 'Table 2 must have a partial rule.');

  await page.evaluate(() => document.fonts.ready);
  const serifInfo = await page.evaluate(() => {
    const p = document.querySelector('#paper-body .paper-p');
    const loadedSerif = [...document.fonts]
      .filter(f => f.family.replace(/^['"]|['"]$/g, '') === 'Source Serif 4' && f.status === 'loaded')
      .map(f => `${f.style}:${f.weight}`);
    return {
      computed: p ? getComputedStyle(p).fontFamily : '',
      loadedSerif,
    };
  });
  assert.ok(serifInfo.computed.includes('Source Serif 4'), `Expected Source Serif 4 in paper fontFamily: ${serifInfo.computed}`);
  assert.ok(serifInfo.loadedSerif.length > 0, `Expected Source Serif 4 font face loaded: ${JSON.stringify(serifInfo)}`);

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

async function checkMobilePdfStability(url) {
  await checkedPage(async page => {
    await page.goto(url + '?panes=pdf,text');
    await visible(page, '#pdf-pane');
    await visible(page, '.pdf-page[data-page="1"] canvas');
    assert.equal(await page.locator('#pdf-pane').isVisible(), true);
    assert.equal(await page.locator('#paper-stage').isVisible(), false);
    assert.equal(await page.locator('#margin-pane').isVisible(), false);
    assert.equal(await page.locator('#btn-mobile-comments').isVisible(), false);

    const cssMetrics = await page.evaluate(() => {
      const pageEl = document.querySelector('.pdf-page');
      const posEl = document.querySelector('.pdf-toolbar-position');
      return {
        contain: getComputedStyle(pageEl).contain,
        zIndex: getComputedStyle(posEl).zIndex,
      };
    });
    assert.ok(
      cssMetrics.contain === 'content' ||
      (cssMetrics.contain.includes('layout') && cssMetrics.contain.includes('paint') && cssMetrics.contain.includes('style')),
      `Expected .pdf-page paint/layout/style containment, got ${cssMetrics.contain}`);
    assert.equal(cssMetrics.zIndex, '2');

    // Switching back and forth between HTML and PDF works cleanly on narrow viewports opened with ?panes=pdf,text.
    await page.locator('#btn-toggle-text').click();
    await visible(page, '#paper-stage');
    assert.equal(await page.locator('#pdf-pane').isVisible(), false);
    await page.locator('#btn-toggle-pdf').click();
    await visible(page, '#pdf-pane');
    await visible(page, '.pdf-page[data-page="1"] canvas');
    assert.equal(await page.locator('#paper-stage').isVisible(), false);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    const initialLeft = await page.evaluate(() => document.querySelector('#pdf-pane').scrollLeft);
    assert.ok(initialLeft > 10, `Expected zoomed mobile PDF scrollLeft > 10, got ${initialLeft}`);

    // Locked horizontal scroll snaps real drift (>= 1px) back to centered offset.
    await page.evaluate(() => { document.querySelector('#pdf-pane').scrollLeft = 0; });
    await page.waitForFunction(expected => Math.abs(document.querySelector('#pdf-pane').scrollLeft - expected) <= 1, initialLeft);

    // Height-only viewport changes (mobile URL bar / keyboard) keep canvas mounted and scrollLeft stable.
    await page.evaluate(() => {
      window.__canvasRemoved = false;
      const p1 = document.querySelector('.pdf-page[data-page="1"]');
      window.__p1Observer = new MutationObserver(records => {
        for (const record of records) {
          for (const node of record.removedNodes) {
            if (node.nodeName === 'CANVAS') window.__canvasRemoved = true;
          }
        }
      });
      window.__p1Observer.observe(p1, {childList: true});
    });

    for (const height of [760, 810, 844]) {
      await page.setViewportSize({width: 390, height});
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const state = await page.evaluate(() => ({
        hasCanvas: Boolean(document.querySelector('.pdf-page[data-page="1"] canvas')),
        removed: window.__canvasRemoved,
        left: document.querySelector('#pdf-pane').scrollLeft,
      }));
      assert.equal(state.hasCanvas, true, `Page 1 canvas vanished at height ${height}`);
      assert.equal(state.removed, false, `Page 1 canvas was detached at height ${height}`);
      assert.ok(Math.abs(state.left - initialLeft) <= 1, `Horizontal drift at height ${height}: ${state.left} vs ${initialLeft}`);
    }
    await page.evaluate(() => { window.__p1Observer?.disconnect(); });

    // Scrolling immediately after height-only resizes rasterizes newly visible pages without stalling.
    await page.evaluate(() => {
      const pane = document.querySelector('#pdf-pane');
      const p4 = document.querySelector('.pdf-page[data-page="4"]');
      pane.scrollTo({top: p4.offsetTop, left: pane.scrollLeft, behavior: 'instant'});
    });
    await visible(page, '.pdf-page[data-page="4"] canvas');

    // Render/evict hysteresis keeps pages in intermediate buffer and evicts far offscreen pages.
    await page.evaluate(() => {
      const pane = document.querySelector('#pdf-pane');
      pane.scrollTo({top: 0, left: pane.scrollLeft, behavior: 'instant'});
    });
    await visible(page, '.pdf-page[data-page="1"] canvas');

    const midVisiblePage = await page.evaluate(() => {
      const pane = document.querySelector('#pdf-pane');
      const p1 = document.querySelector('.pdf-page[data-page="1"]');
      pane.scrollTo({top: p1.offsetTop + p1.clientHeight + pane.clientHeight * 1.3, left: pane.scrollLeft, behavior: 'instant'});
      const focus = pane.scrollTop + pane.clientHeight * .5;
      const target = [...pane.querySelectorAll('.pdf-page')].find(p => p.offsetTop + p.clientHeight > focus);
      return Number(target?.dataset.page);
    });
    await visible(page, `.pdf-page[data-page="${midVisiblePage}"] canvas`);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator('.pdf-page[data-page="1"] canvas').count(), 1,
      'Page 1 canvas should stay rasterized inside the 2.2x hysteresis keep buffer');

    const farVisiblePage = await page.evaluate(() => {
      const pane = document.querySelector('#pdf-pane');
      const p1 = document.querySelector('.pdf-page[data-page="1"]');
      pane.scrollTo({top: p1.offsetTop + p1.clientHeight + pane.clientHeight * 2.8, left: pane.scrollLeft, behavior: 'instant'});
      const focus = pane.scrollTop + pane.clientHeight * .5;
      const target = [...pane.querySelectorAll('.pdf-page')].find(p => p.offsetTop + p.clientHeight > focus);
      return Number(target?.dataset.page);
    });
    await visible(page, `.pdf-page[data-page="${farVisiblePage}"] canvas`);
    await countIs(page, '.pdf-page[data-page="1"] canvas', 0);

    // 300% -> 400% zoom at DPR 3 caps canvas pixel count to <= 5,242,880 and reuses the capped canvas without re-rendering.
    await page.evaluate(() => {
      const pane = document.querySelector('#pdf-pane');
      pane.scrollTo({top: 0, left: pane.scrollLeft, behavior: 'instant'});
    });
    await visible(page, '.pdf-page[data-page="1"] canvas');
    await page.locator('#pdf-zoom').fill('300');
    await page.locator('#pdf-zoom').press('Enter');
    await page.waitForFunction(() => {
      const canvas = document.querySelector('.pdf-page[data-page="1"] canvas');
      return canvas && canvas.clientWidth > 1050 && canvas.width > 1800;
    });
    await page.evaluate(() => {
      window.__capReplacements = 0;
      const p1 = document.querySelector('.pdf-page[data-page="1"]');
      window.__capObserver = new MutationObserver(records => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node.nodeName === 'CANVAS') window.__capReplacements++;
          }
        }
      });
      window.__capObserver.observe(p1, {childList: true});
    });
    for (let step = 0; step < 10; step++) {
      await page.locator('#pdf-zoom-in').click();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
    assert.equal(await page.locator('#pdf-zoom').inputValue(), '400%');
    await page.waitForTimeout(200);
    const capReplacements = await page.evaluate(() => {
      window.__capObserver?.disconnect();
      return window.__capReplacements;
    });
    assert.equal(capReplacements, 0, `Zooming 300%->400% above cap should reuse canvas, got ${capReplacements} replacements`);
    const canvasCaps = await page.evaluate(() => [...document.querySelectorAll('#pdf-pages canvas')].map(canvas => ({
      width: canvas.width,
      height: canvas.height,
      pixels: canvas.width * canvas.height,
    })));
    assert.ok(canvasCaps.length >= 1);
    for (const {width, height, pixels} of canvasCaps) {
      assert.ok(width > 0 && height > 0);
      assert.ok(width <= 4096 && height <= 4096, `Canvas exceeds 4096px dim: ${width}x${height}`);
      assert.ok(pixels <= 5_242_880, `Canvas exceeds 5MP cap: ${pixels}`);
    }

    // Opening the TOC drawer on narrow screen preserves shared ?panes=pdf,text,comments when widening.
    await page.goto(`${url}?panes=pdf,text,comments`);
    await visible(page, '#pdf-pane');
    assert.equal(await page.locator('#paper-stage').isVisible(), false);
    assert.equal(await page.locator('#margin-pane').isVisible(), false);
    await page.locator('#btn-toggle-toc').click();
    await visible(page, '#toc-sidebar');
    assert.equal(new URL(page.url()).searchParams.get('panes'), 'toc,pdf,text,comments');
    await page.setViewportSize({width: 1200, height: 844});
    await visible(page, '#paper-stage');
    await visible(page, '#margin-pane');
    assert.equal(await page.locator('#pdf-pane').isVisible(), true);
    assert.equal(await page.locator('#toc-sidebar').isVisible(), true);

    // Mismatched map vs PDF.js page aspect ratio (e.g. 612x800 map entry for 612x792 PDF page) must settle without re-render loop.
    await page.setViewportSize({width: 390, height: 844});
    await page.route('**/pdf_map.json', async route => {
      const response = await route.fetch();
      const body = await response.json();
      body.pages = body.pages.map((dims, idx) => (idx === 0 ? [612, 800] : dims));
      await route.fulfill({response, contentType: 'application/json', body: JSON.stringify(body)});
    });
    await page.goto(`${url}?panes=pdf`);
    await visible(page, '.pdf-page[data-page="1"] canvas');
    await page.locator('#pdf-zoom').fill('300');
    await page.locator('#pdf-zoom').press('Enter');
    await page.waitForFunction(() => {
      const canvas = document.querySelector('.pdf-page[data-page="1"] canvas');
      return canvas && canvas.clientWidth > 1050 && canvas.width > 1800;
    });
    await page.waitForTimeout(120);
    await page.evaluate(() => {
      window.__mismatchReplacements = 0;
      const p1 = document.querySelector('.pdf-page[data-page="1"]');
      window.__mismatchObserver = new MutationObserver(records => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node.nodeName === 'CANVAS') window.__mismatchReplacements++;
          }
        }
      });
      window.__mismatchObserver.observe(p1, {childList: true});
    });
    await page.waitForTimeout(600);
    const mismatchReplacements = await page.evaluate(() => {
      window.__mismatchObserver?.disconnect();
      return window.__mismatchReplacements;
    });
    await page.unroute('**/pdf_map.json');
    assert.equal(mismatchReplacements, 0,
      `Mismatched map vs PDF.js aspect ratio triggered ${mismatchReplacements} extra canvas replacements`);
    console.log(`PASS mobile PDF stability 390×844 DPR 3: single-pane ?panes=pdf,text, TOC preserves shared panes, height resizes, hysteresis, 300%->400% cap reuse (${canvasCaps[0].width}×${canvasCaps[0].height}), mismatched aspect ratio settles`);
  }, {viewport: {width: 390, height: 844}, hasTouch: true, deviceScaleFactor: 3, reducedMotion: 'no-preference'});
}

async function checkDesktopSmoothScrollSync(url) {
  await checkedPage(async page => {
    await page.goto(url);
    await visible(page, '#pdf-pane');
    await visible(page, '#paper-stage');
    await visible(page, '#pdf-pages canvas');
    await page.evaluate(() => document.fonts.ready);

    async function sampleSync(selector, {fromPdf = false, fraction = .5} = {}) {
      return page.evaluate(async ({selector, fromPdf, fraction}) => {
        const pdf = document.querySelector('#pdf-pane');
        const text = document.querySelector('#paper-stage');
        const source = fromPdf ? pdf : text;
        const follower = fromPdf ? text : pdf;
        const targetEl = document.querySelector(selector);
        const offset = source.clientHeight * (fromPdf ? .37 : .31);
        const rect = targetEl.getBoundingClientRect();
        const top = source.scrollTop + rect.top + fraction * rect.height - source.getBoundingClientRect().top - offset;
        source.dispatchEvent(new WheelEvent('wheel', {deltaY: Math.sign(top - source.scrollTop) || 1}));
        source.scrollTo({top, behavior: 'instant'});

        const samples = [];
        let quietFrames = 0;
        for (let frame = 0; frame < 90; frame++) {
          await new Promise(requestAnimationFrame);
          const entry = {pdfTop: pdf.scrollTop, textTop: text.scrollTop, anchor: pdf.dataset.anchor};
          samples.push(entry);
          const prev = samples[samples.length - 2];
          if (prev && Math.abs(entry.pdfTop - prev.pdfTop) <= 0.1 && Math.abs(entry.textTop - prev.textTop) <= 0.1) {
            quietFrames++;
            if (frame >= 20 && quietFrames >= 6) break;
          } else {
            quietFrames = 0;
          }
        }
        return {
          samples,
          sourceDelta: top - (fromPdf ? samples[0].pdfTop : samples[0].textTop),
          followerInitial: fromPdf ? samples[0].textTop : samples[0].pdfTop,
        };
      }, {selector, fromPdf, fraction});
    }

    // Position at Section 3 and wait for initial smooth jump to settle.
    await sampleSync('#sec-3');
    await page.waitForFunction(() => document.querySelector('#pdf-pane').dataset.anchor === 'sec-3');

    // Eased Text -> PDF transitions across equations/figures converge monotonically with zero oscillation.
    for (const selector of ['#eq-1', '#figure-2', '#table-1']) {
      const {samples} = await sampleSync(selector);
      const textTops = samples.map(s => s.textTop);
      const pdfTops = samples.map(s => s.pdfTop);
      assert.ok(Math.max(...textTops) - Math.min(...textTops) <= 1,
        `Leader #paper-stage drifted while syncing ${selector}: ${Math.min(...textTops)}..${Math.max(...textTops)}`);
      assert.ok(pdfTops.at(-1) > pdfTops[0] + 50,
        `Follower #pdf-pane did not advance for ${selector}: ${pdfTops[0]} -> ${pdfTops.at(-1)}`);
      for (let i = 1; i < pdfTops.length; i++) {
        assert.ok(pdfTops[i] - pdfTops[i - 1] >= -0.5,
          `Follower #pdf-pane reversed direction at frame ${i} for ${selector}: ${pdfTops[i - 1]} -> ${pdfTops[i]}`);
      }
      assert.ok(Math.abs(pdfTops.at(-1) - pdfTops.at(-5)) <= 0.5,
        `Follower #pdf-pane did not settle for ${selector}: tail=${pdfTops.slice(-5)}`);
    }

    // Eased PDF -> Text transition converges monotonically without #pdf-pane pull-back.
    const {samples: pdfLed} = await sampleSync('.pdf-page[data-page="4"]', {fromPdf: true, fraction: .5});
    const pdfTops = pdfLed.map(s => s.pdfTop);
    const textTops = pdfLed.map(s => s.textTop);
    assert.ok(Math.max(...pdfTops) - Math.min(...pdfTops) <= 1,
      `Leader #pdf-pane drifted while syncing page 4: ${Math.min(...pdfTops)}..${Math.max(...pdfTops)}`);
    assert.ok(textTops.at(-1) < textTops[0] - 50,
      `Follower #paper-stage did not scroll upward to page 4: ${textTops[0]} -> ${textTops.at(-1)}`);
    for (let i = 1; i < textTops.length; i++) {
      assert.ok(textTops[i] - textTops[i - 1] <= 0.5,
        `Follower #paper-stage reversed direction at frame ${i}: ${textTops[i - 1]} -> ${textTops[i]}`);
    }
    assert.ok(Math.abs(textTops.at(-1) - textTops.at(-5)) <= 0.5,
      `Follower #paper-stage did not settle: tail=${textTops.slice(-5)}`);
    console.log('PASS desktop smooth scroll sync 1440×900 (reducedMotion: no-preference): monotonic bidirectional convergence with zero oscillation');
  }, {viewport: {width: 1440, height: 900}, reducedMotion: 'no-preference'});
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
  async function showEquation() {
    await page.locator('#eq-1').evaluate(el => {
      const text = document.querySelector('#paper-stage');
      const rect = el.getBoundingClientRect();
      text.dispatchEvent(new WheelEvent('wheel', {deltaY:1}));
      const top = text.scrollTop + rect.top + rect.height / 2 - text.getBoundingClientRect().top - text.clientHeight * .31;
      text.scrollTo({top, behavior:'instant'});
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

async function checkToggle(button, pressed, label) {
  assert.equal(await button.getAttribute('aria-pressed'), String(pressed));
  assert.equal(await button.getAttribute('aria-label'), label);
  assert.equal(await button.getAttribute('title'), label);
}

async function checkTheme(page, theme) {
  await page.waitForFunction(expected => document.documentElement.dataset.theme === expected, theme);
  assert.equal(await page.locator('html').evaluate(el => getComputedStyle(el).colorScheme), theme);
}

async function checkDarkAuth(origin) {
  await checkedPage(async page => {
    await page.goto(origin + '/?lang=en');
    await visible(page, '#auth-gate');
    const button = page.locator('#auth-theme-btn');
    await checkTheme(page, 'light');
    await checkToggle(button, false, 'Switch to Dark Mode');
    await button.click();
    await checkTheme(page, 'dark');
    await checkToggle(button, true, 'Switch to Light Mode');
    await page.reload();
    await visible(page, '#auth-gate');
    await checkTheme(page, 'dark');
    await checkToggle(button, true, 'Switch to Light Mode');
    await page.locator('#auth-lang-btn').click();
    await checkToggle(button, true, '切换到日间模式');
    await button.press('Enter');
    await checkTheme(page, 'light');
    await checkToggle(button, false, '切换到夜间模式');
    assert.equal(await page.evaluate(() => localStorage.getItem('fineleaf_theme_v1')), 'light');
  }, {viewport:{width:390, height:844}});
  console.log('PASS dark mode auth gate: click, keyboard, English and Chinese labels, and reload persistence');
}

function contrast(foreground, background) {
  const luminance = color => {
    const channels = color.match(/\d+/g).slice(0, 3).map(channel => {
      const value = Number(channel) / 255;
      return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
    });
    return .2126 * channels[0] + .7152 * channels[1] + .0722 * channels[2];
  };
  const light = luminance(foreground), dark = luminance(background);
  return (Math.max(light, dark) + .05) / (Math.min(light, dark) + .05);
}

async function checkDarkPalette(page) {
  const colors = await page.evaluate(({providers, toneCount}) => {
    const paper = getComputedStyle(document.querySelector('#paper-sheet'));
    const openai = document.querySelector('.cc-author-ai [data-provider="openai"]');
    const chip = openai.closest('.cc-author-ai');
    const fixture = document.createElement('div');
    fixture.hidden = true;
    document.body.append(fixture);
    const avatars = Array.from({length:toneCount}, (_, tone) => {
      const avatar = document.createElement('span');
      avatar.className = 'avatar';
      avatar.dataset.avatarTone = tone;
      fixture.append(avatar);
      const style = getComputedStyle(avatar);
      return [style.color, style.backgroundColor];
    });
    const vendors = providers.map(provider => {
      const avatar = document.createElement('span');
      avatar.className = 'avatar avatar-ai';
      avatar.dataset.provider = provider;
      fixture.append(avatar);
      return getComputedStyle(avatar).color;
    });
    fixture.remove();
    return {
      paperInk:paper.color, paperSurface:paper.backgroundColor,
      stage:getComputedStyle(document.querySelector('#pdf-pane')).backgroundColor,
      openaiInk:getComputedStyle(openai.querySelector('svg')).color,
      chip:getComputedStyle(chip).backgroundColor, avatars, vendors,
    };
  }, {providers:[...AI_PROVIDERS, 'generic'], toneCount:AVATAR_TONE_COUNT});
  assert.equal(colors.paperSurface, 'rgb(27, 31, 38)');
  assert.equal(colors.paperInk, 'rgb(220, 226, 234)');
  assert.equal(colors.stage, 'rgb(15, 17, 21)');
  assert.equal(colors.openaiInk, 'rgb(241, 245, 249)');
  assert.equal(colors.chip, 'rgb(35, 40, 51)');
  assert.ok(contrast(colors.paperInk, colors.paperSurface) >= 4.5);
  colors.avatars.forEach(([ink, background], tone) => {
    assert.ok(contrast(ink, background) >= 4.5, `Dark avatar tone ${tone} needs readable initials`);
  });
  colors.vendors.forEach((ink, index) => {
    assert.ok(contrast(ink, colors.chip) >= 4.5, `Dark ${AI_PROVIDERS[index] || 'generic'} icon needs readable ink`);
  });
}

async function checkPdfToolbarBounds(page) {
  const pane = await page.locator('#pdf-pane').boundingBox();
  const toolbar = await page.locator('#pdf-toolbar').boundingBox();
  assert.ok(toolbar && pane && toolbar.x >= pane.x && toolbar.x + toolbar.width <= pane.x + pane.width,
    `PDF toolbar exceeds the pane: ${JSON.stringify({toolbar, pane})}`);
}

async function checkDarkWorkspace(url) {
  await checkedPage(async page => {
    // Hold the module entry until the head script has set both preferences.
    let loadApp;
    const ready = new Promise(resolve => { loadApp = resolve; });
    await page.route('**/app.js', async route => {
      await ready;
      await route.continue();
    }, {times:1});
    try {
      await page.goto(url, {waitUntil:'commit'});
      await checkTheme(page, 'dark');
      assert.deepEqual(await page.evaluate(() => {
        const root = document.documentElement;
        return [root.style.colorScheme, root.dataset.pdfPaper, localStorage.getItem('fineleaf_theme_v1')];
      }), ['dark', 'adaptive', null]);
    } finally {
      loadApp();
    }
    await visible(page, '#app');
    const theme = page.locator('#btn-theme');
    const tone = page.locator('#pdf-paper-tone');
    const toolbar = page.locator('#pdf-toolbar');
    const canvas = page.locator('.pdf-page canvas').first();
    const overlay = page.locator('.pdf-overlay').first();
    const filter = locator => locator.evaluate(el => getComputedStyle(el).filter);
    await checkToggle(theme, true, 'Switch to Light Mode');
    await page.emulateMedia({colorScheme:'light'});
    await checkTheme(page, 'light');
    await checkToggle(theme, false, 'Switch to Dark Mode');
    assert.equal(await tone.isVisible(), false);
    await theme.click();
    await checkTheme(page, 'dark');
    assert.equal(await theme.locator('.icon-sun').isVisible(), true);
    assert.equal(await theme.locator('.icon-moon').isVisible(), false);
    await visible(page, '#pdf-pages canvas');
    await visible(page, '#pdf-pages .pdf-highlight');
    await checkToggle(tone, false, 'Switch PDF to original light paper');
    assert.match(await filter(canvas), /^invert\(0\.895\) hue-rotate\(180deg\)/);
    assert.equal(await filter(overlay), 'none');
    assert.equal(await filter(page.locator('#pdf-pages .pdf-highlight').first()), 'none');
    await checkDarkPalette(page);
    for (const [width, height] of [[1440,900], [1280,800]]) {
      await page.setViewportSize({width, height});
      await checkTopbarCentering(page, `dark mode ${width}x${height}`);
      await noOverflow(page, workspace);
    }
    const splitter = page.locator('#pdf-pane + .pane-splitter');
    const handle = await splitter.boundingBox();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + 120);
    await page.mouse.down();
    await page.mouse.move(10, handle.y + 120, {steps:8});
    await page.mouse.up();
    assert.equal(await page.locator('#pdf-pane').evaluate(el => el.clientWidth), 180);
    await checkPdfToolbarBounds(page);
    await splitter.press('Home');
    await page.locator('#btn-lang').click();
    await checkToggle(theme, true, '切换到日间模式');
    await checkToggle(tone, false, '切换为原始白底 PDF');
    await theme.press('Space');
    await checkTheme(page, 'light');
    await checkToggle(theme, false, '切换到夜间模式');
    assert.equal(await tone.isVisible(), false);
    assert.equal(await filter(canvas), 'none');
    await page.emulateMedia({colorScheme:'dark'});
    await page.reload();
    await visible(page, '#app');
    await checkTheme(page, 'light');
    await theme.press('Enter');
    await checkTheme(page, 'dark');
    await tone.click();
    await checkToggle(tone, true, '切换为夜间护眼 PDF');
    assert.equal(await page.locator('html').getAttribute('data-pdf-paper'), 'original');
    assert.equal(await filter(canvas), 'brightness(0.93)');
    await page.emulateMedia({colorScheme:'light'});
    await page.reload();
    await visible(page, '#pdf-pages canvas');
    await checkTheme(page, 'dark');
    await checkToggle(tone, true, '切换为夜间护眼 PDF');
    assert.equal(await filter(canvas), 'brightness(0.93)');
    const opacity = () => toolbar.evaluate(el => getComputedStyle(el).opacity);
    await page.mouse.move(0, 0);
    assert.equal(await opacity(), '0.4');
    await toolbar.hover();
    assert.equal(await opacity(), '1');
    await page.mouse.move(0, 0);
    await tone.focus();
    assert.equal(await opacity(), '1');
    await page.locator('#demo-reset-btn').click();
    await textIs(page, '#toast', '已恢复演示的初始状态');
    await checkTheme(page, 'dark');
    assert.deepEqual(await page.evaluate(() => [
      localStorage.getItem('fineleaf_theme_v1'), localStorage.getItem('fineleaf_pdf_paper_v1'),
    ]), ['dark', 'original']);
    await checkToggle(tone, true, '切换为夜间护眼 PDF');
    await tone.press('Space');
    await checkToggle(tone, false, '切换为原始白底 PDF');
    await visible(page, '#pdf-pages canvas');
    assert.match(await filter(canvas), /^invert\(/);
  }, {viewport:{width:1440, height:900}, colorScheme:'dark'});
  console.log('PASS dark workspace: pre-module system theme, live changes, click and keyboard, localized controls, persistence, Reset Demo, PDF filters and contrast');
  console.log('PASS dark desktop: centered status filter and zero workspace overflow at 1440×900 and 1280×800, PDF toolbar fits at 180px');

  await checkedPage(async page => {
    await page.goto(url);
    await visible(page, '#paper-stage');
    await checkTheme(page, 'dark');
    await noOverflow(page, workspace);
    await page.locator('#btn-toggle-pdf').click();
    await visible(page, '#pdf-paper-tone');
    await checkPdfToolbarBounds(page);
    assert.equal(await page.locator('#pdf-toolbar').evaluate(el => getComputedStyle(el).opacity), '1');
    await page.locator('#pdf-fit-width').click();
    await noOverflow(page, [...workspace, '#pdf-pane']);
  }, {viewport:{width:390, height:844}, hasTouch:true, colorScheme:'dark'});
  console.log('PASS dark mobile 390×844: zero overflow and fully visible touch PDF toolbar');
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

async function postNote(page, selector, phrase, title, suggestion, {waitForSave = true} = {}) {
  await selectText(page, selector, phrase);
  await page.locator('#selection-btn').click();
  await page.locator('#ed-title').fill(title);
  await page.locator('#ed-instruction').fill('Check this wording.');
  if (suggestion) await page.locator('#ed-suggestion').fill(suggestion);
  await page.locator('#editor-submit').click();
  const card = page.locator('.comment-card').filter({has:page.getByText(title, {exact:true})});
  if (waitForSave) await card.and(page.locator('.comment-card:not([aria-busy="true"])')).waitFor();
  else await card.waitFor();
  return card;
}

async function checkDelayedThreadWrites() {
  const server = await live('none');
  try {
    const origin = address(server);
    await upload(origin);
    await checkedPage(async page => {
      await page.addInitScript(() => {
        const transport = window.fetch;
        window.writesObserved = 0;
        window.fetch = async (...args) => {
          if (String(args[0]).includes('api/comments') && args[1]?.method) {
            window.writesObserved++;
            if (window.holdWrite) {
              const success = await new Promise(resolve => { window.releaseWrite = resolve; });
              if (!success) throw Error('offline');
            }
          }
          const result = await transport(...args);
          if (window.holdPostResponse && args[1]?.method === 'POST' && args[0] === './api/comments') {
            await new Promise(resolve => { window.confirmPost = resolve; });
          }
          return result;
        };
      });
      await page.goto(origin + '/?lang=en&panes=text,comments');
      await visible(page, plainBlock);
      await page.evaluate(() => { window.holdWrite = true; });
      const card = await postNote(page, plainBlock, plainPhrase, 'Draft title', 'Use $x^2$.', {waitForSave: false});
      assert.equal(await card.getAttribute('aria-busy'), 'true');
      assert.equal(await card.locator('[data-accept-source]').isDisabled(), true);
      await page.evaluate(() => document.querySelector('#editor-form').requestSubmit());
      assert.equal(await page.evaluate(() => window.writesObserved), 1);
      await page.evaluate(() => window.releaseWrite(false));
      await visible(page, '#editor-overlay');
      assert.equal(await page.locator('#ed-suggestion').inputValue(), 'Use $x^2$.');
      assert.equal(await page.locator('#ed-title').inputValue(), 'Draft title');
      await countIs(page, '.comment-card, .ann-mark', 0);
      await page.evaluate(() => { window.holdWrite = false; window.holdPostResponse = true; });
      await page.locator('#editor-submit').click();
      await page.waitForFunction(() => !!window.confirmPost);
      const otherBlock = paper.blocks.find(b => b.type === 'paragraph' && !['p-sec-1-2','p-sec-1-3'].includes(b.id) &&
        /^[\w ,.-]{35}/.test(b.html));
      const other = await page.request.post(origin + '/api/comments', {headers: {'X-Sync-Key': syncKey},
        data: {blockId: otherBlock.id, quote: otherBlock.html.slice(0, 35), title: 'Other thread', comment: 'Review this.'}});
      assert.equal(other.status(), 201);
      await page.getByText('Other thread', {exact:true}).waitFor({timeout:12000});
      assert.equal(await card.count(), 1);
      assert.equal(await card.getAttribute('aria-busy'), 'true');
      await page.evaluate(() => { window.holdPostResponse = false; window.confirmPost(); });
      await countIs(page, '.comment-card[aria-busy]', 0);
      const original = await card.elementHandle();
      await page.evaluate(() => { window.holdWrite = true; });
      await card.locator('[data-act-edit]').click();
      await card.locator('[data-accept-source]').evaluate(button => button.click());
      await page.locator('#editor-submit').click();
      await textIs(page, '#toast', 'Saving…');
      await page.locator('#editor-cancel').click();
      await visible(page, '.ann-accepted');
      assert.equal(await original.evaluate(node => node.isConnected && node.matches('.is-accepted[aria-busy]')), true);
      await card.locator('[data-accept-source]').evaluate(button => button.click());
      assert.equal(await page.evaluate(() => window.writesObserved), 3);
      await page.evaluate(() => window.releaseWrite(false));
      await visible(page, '.ann-mark');
      await countIs(page, '.ann-accepted, .is-accepted, .comment-card[aria-busy]', 0);
      assert.equal(await original.evaluate(node => node.isConnected), true);
      await card.locator('[data-act-reply]').click();
      await card.locator('textarea[name=text]').fill('Keep my reply');
      await card.locator('form button[type=submit]').click();
      await visible(page, '.comment-card[aria-busy] .reply-item');
      await page.evaluate(() => window.releaseWrite(false));
      await visible(page, 'form[data-reply-form]');
      assert.equal(await card.locator('textarea[name=text]').inputValue(), 'Keep my reply');
      await countIs(page, '.reply-item', 0);
      const form = await card.locator('form').elementHandle();
      await page.locator('#status-filter [data-status=open]').click();
      assert.equal(await form.evaluate(node => node.isConnected), true);
      // A collaborator can claim the selection between opening and submitting the editor.
      const blockId = 'p-sec-1-2', quote = 'Recurrent models';
      await postNote(page, `#paper-body [data-block-id="${blockId}"]`, quote, 'My draft', 'Alternative', {waitForSave: false});
      const remote = await page.request.post(origin + '/api/comments', {headers: {'X-Sync-Key': syncKey},
        data: {blockId, quote, title: 'Concurrent note', comment: 'Discuss this selection.'}});
      assert.equal(remote.status(), 201);
      const {comment} = await remote.json();
      await card.locator('[data-act-edit]').click();
      await page.evaluate(() => window.releaseWrite(true));
      await countIs(page, '.comment-card[aria-busy]', 0);
      assert.equal(await page.locator('#ed-title').inputValue(), 'Draft title');
      await page.locator('#editor-cancel').click();
      await visible(page, `.comment-card.is-active[data-comment-id="${comment.id}"]`);
      assert.equal(await page.locator('#ed-title').inputValue(), 'My draft');
      await page.locator('#ed-title').fill('Keep edited recovery');
      await card.locator('[data-act-edit]').evaluate(button => button.click());
      await page.locator('#editor-cancel').click();
      assert.equal(await page.locator('#ed-title').inputValue(), 'Keep edited recovery');
      await countIs(page, '.comment-card[aria-busy]', 0);
    }, {viewport:{width:1440, height:900}, overlapConflict:true});
    console.log('PASS delayed writes: provisional post, rollback, retained drafts, duplicate clicks, card and filter identity');
  } finally {
    await new Promise(done => server.close(done));
  }
}

async function checkMultiBlockPreviews() {
  const fixture = {
    title: 'Block selection fixture', authors: 'Example Author', affiliation: '',
    blocks: [
      {id: 'p-table', type: 'paragraph', html: 'Keep this introduction. Replace these results.'},
      {id: 'table-1', type: 'table', anchor: 'table-1', number: 'I', caption: 'Original results',
        html: '<table class="academic-table"><tbody><tr><th scope="row">Original value</th><td>9</td></tr></tbody></table>'},
      {id: 'p-equation', type: 'paragraph', html: 'Revise this explanation.'},
      {id: 'eq-1', type: 'equation', anchor: 'eq-1', number: '1', latex: 'x^2'},
      {id: 'p-single', type: 'paragraph', html: 'Before. Revise this word. After.'},
    ],
  };
  const tableTex = [
    'Updated results.', '\\begin{table}', '\\caption{New results}', '\\begin{tabular}{lr}',
    '\\toprule', 'Method & Score \\\\', '\\midrule', 'Example & $x^2$ \\\\', '\\bottomrule',
    '\\end{tabular}', '\\end{table}',
  ].join('\n');
  const algorithmTex = [
    '\\paragraph{Revised method}', '\\begin{algorithm}', '\\caption{Find the answer}', '\\begin{algorithmic}',
    '\\Require $x$ \\For{$i$ in $x$} \\State \\Return $i$ \\Comment{first result} \\EndFor',
    '\\end{algorithmic}', '\\end{algorithm}', '\\begin{align} a &= b \\\\ c &= d \\end{align}',
  ].join('\n');
  const cases = [
    {first: 'p-table', last: 'table-1', tex: tableTex, rendered: 'table.academic-table', name: 'Revise results'},
    {first: 'p-equation', last: 'eq-1', tex: algorithmTex, rendered: '.latex-preview-algo', name: 'Revise method'},
  ];
  const block = id => '#paper-body [data-block-id="' + id + '"]';
  for (const theme of ['light', 'dark']) {
    const server = await live('none');
    const origin = address(server);
    try {
      const response = await fetch(origin + '/api/sync/paper', {method: 'POST',
        headers: {'X-Sync-Key': syncKey, 'Content-Type': 'application/json'},
        body: JSON.stringify({paper_data: fixture}),
      });
      assert.equal(response.status, 200, await response.text());
      await checkedPage(async page => {
        await page.goto(origin + '/?lang=en&panes=text,comments');
        await visible(page, block('p-table'));
        await checkTheme(page, theme);
        await page.evaluate(() => document.fonts.ready.then(() => {}));
        const threads = [];
        for (const {first, last, tex, rendered, name} of cases) {
          if (last === 'table-1') {
            const span = await page.evaluate(([first, last]) => {
              const text = document.querySelector(first).firstChild;
              const cell = document.querySelector(last + ' td').firstChild;
              const range = document.createRange();
              range.setStart(text, text.data.indexOf('Replace'));
              range.setEnd(text, range.startOffset + 1);
              const head = range.getBoundingClientRect();
              range.selectNodeContents(cell);
              const tail = range.getBoundingClientRect();
              return {x1: head.left + .25, y1: head.top + head.height / 2,
                x2: tail.right + 1, y2: tail.top + tail.height / 2};
            }, [block(first), block(last)]);
            await page.mouse.move(span.x1, span.y1);
            await page.mouse.down();
            await page.mouse.move(span.x2, span.y2, {steps: 18});
            await page.mouse.up();
          } else {
            await page.evaluate(([first, last]) => {
              const range = document.createRange();
              range.setStart(document.querySelector(first).firstChild, 0);
              range.setEndAfter(document.querySelector(last));
              getSelection().removeAllRanges();
              getSelection().addRange(range);
            }, [block(first), block(last)]);
          }
          await page.locator('#selection-btn').click();
          await page.locator('#ed-title').fill(name);
          await page.locator('#ed-suggestion').fill(tex);
          await visible(page, '#ed-preview-box ' + rendered);
          await noOverflow(page, [...workspace, '#ed-preview-box']);
          const posted = page.waitForResponse(response =>
            response.url() === origin + '/api/comments' && response.request().method() === 'POST');
          await page.locator('#editor-submit').click();
          const {comment} = await (await posted).json();
          assert.equal(comment.blockId, first);
          assert.equal(comment.endBlockId, last);
          assert.match(comment.anchorExact, /\n/);
          const marks = '[data-comment-id="' + comment.id + '"]';
          const card = page.locator('.comment-card' + marks);
          const leading = page.locator(block(first) + ' mark.ann-mark' + marks);
          const trailing = page.locator(block(last) + '.ann-block-marked' + marks);
          await leading.waitFor();
          await trailing.waitFor();
          assert.ok(await leading.evaluate(el => el.classList.contains('is-active')));
          assert.ok(await trailing.evaluate(el => el.classList.contains('is-active')));
          await visible(page, '.comment-card' + marks + ' .cc-sug-text ' + rendered);
          threads.push({card, leading, trailing, last, commentId: comment.id, rendered, marks});
        }

        const [table, algorithm] = threads;
        const highlightColors = thread => thread.trailing.evaluate(el => {
          const style = getComputedStyle(el);
          return [style.backgroundColor, style.outlineColor];
        });
        const amber = await highlightColors(table);
        const cobalt = await highlightColors(algorithm);
        assert.notEqual(amber[0], cobalt[0]);
        assert.notEqual(amber[1], cobalt[1]);
        await table.trailing.locator('.paper-table-cap').click();
        assert.deepEqual(await highlightColors(table), cobalt);
        assert.deepEqual(await highlightColors(algorithm), amber);

        for (const {card, leading, trailing, last, commentId, rendered, marks} of threads) {
          const preview = '#paper-body .ann-accepted.ann-accepted-block' + marks;
          await card.locator('.cc-title').click();
          await card.getByRole('button', {name: 'Accept', exact: true}).click();
          await visible(page, preview + ' ' + rendered);
          await visible(page, preview + ' .katex');
          assert.equal(await page.locator(preview + ' .katex-error').count(), 0);
          assert.equal(await page.locator(preview).evaluate(el => Boolean(el.closest('p'))), false);
          assert.equal(await page.locator(block(last)).isVisible(), false);
          assert.equal(await page.locator(block(last)).getAttribute('data-replaced-by'), commentId);
          if (last === 'table-1') await textIs(page, block('p-table'), 'Keep this introduction.');
          else {
            await visible(page, preview + ' .latex-preview-para-lead');
            await visible(page, preview + ' .katex-display');
          }
          for (const content of [page.locator(preview), card.locator('.cc-sug-text')]) {
            assert.doesNotMatch(await content.textContent(), /\\begin\{(?:table|algorithm)\}/);
          }
          await page.locator('#btn-history').click();
          await visible(page, '#accepted-list .diff-new ' + rendered);
          await page.locator('#history-close').click();
          await noOverflow(page, [...workspace, preview, '.comment-card' + marks + ' .cc-sug-text']);
          await card.getByRole('button', {name: 'Undo', exact: true}).click();
          await page.locator(preview).waitFor({state: 'detached'});
          await leading.waitFor();
          await trailing.waitFor();
          assert.equal(await page.locator(block(last)).getAttribute('data-replaced-by'), null);
        }

        await table.card.locator('.cc-title').click();
        await table.card.getByRole('button', {name: 'Accept', exact: true}).click();
        await page.locator(block('table-1')).waitFor({state: 'hidden'});
        await table.card.locator('[data-act-dismiss]').click();
        await page.locator(block('table-1')).waitFor({state: 'visible'});
        assert.equal(await table.trailing.count(), 0);

        await algorithm.card.locator('.cc-title').click();
        await algorithm.card.getByRole('button', {name: 'Accept', exact: true}).click();
        await page.locator(block('eq-1')).waitFor({state: 'hidden'});
        page.once('dialog', dialog => dialog.accept());
        await algorithm.card.locator('[data-act-delete]').click();
        await algorithm.card.waitFor({state: 'detached'});
        await page.locator(block('eq-1')).waitFor({state: 'visible'});
        assert.equal(await algorithm.trailing.count(), 0);

        const single = await postNote(page, block('p-single'), 'Revise this word.', 'Single-block preview', algorithmTex);
        await single.getByRole('button', {name: 'Accept', exact: true}).click();
        const group = page.locator('[data-block-group="p-single"]');
        await group.locator('.ann-accepted-block + p').getByText('After.').waitFor();
        assert.equal(await group.locator('p').first().textContent(), 'Before. ');
        const suffixCard = await postNote(page, '[data-block-group="p-single"]', 'After.', 'Suffix note', 'Next.');
        await countIs(page, '.comment-card[aria-busy]', 0);
        const suffixId = await suffixCard.getAttribute('data-comment-id');
        const suffixMark = group.locator('.ann-accepted-block + p mark');
        assert.equal(await suffixMark.getAttribute('data-comment-id'), suffixId);
        await single.locator('.cc-title').click();
        await suffixMark.click();
        assert.match(await suffixCard.getAttribute('class'), /is-active/);
        await single.locator('.cc-title').click();
        await single.getByRole('button', {name: 'Undo', exact: true}).click();
        await textIs(page, block('p-single'), fixture.blocks.at(-1).html);
        await noOverflow(page, workspace);
      }, {viewport: {width: 1440, height: 900}, colorScheme: theme});
      console.log('PASS ' + theme + ' multi-block previews: drag selection, matching highlights, rendered LaTeX, undo, dismissal and deletion, zero overflow or browser errors');
    } finally {
      await new Promise(done => server.close(done));
    }
  }
}

async function checkFlushUi(origin) {
  async function signIn(page, role, passcode) {
    await visible(page, '#auth-gate');
    await page.locator('#auth-username').fill(role);
    await page.locator('#auth-passcode').fill(passcode);
    await page.locator('#auth-submit').click();
    await visible(page, '#app');
    await readRoleFromMenu(page, role);
  }

  async function sync(path, body) {
    const response = await fetch(origin + path, {method: body ? 'POST' : 'GET', headers: {
      'X-Sync-Key': syncKey, 'Content-Type': 'application/json',
    }, body: body && JSON.stringify(body)});
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  }

  async function joinCollaborator(username, passcode) {
    const loginRes = await fetch(origin + '/api/auth/login', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({username, passcode}),
    });
    assert.ok(loginRes.ok);
    const {token} = await loginRes.json();
    const stateRes = await fetch(origin + '/api/state', {
      headers: {Authorization: `Bearer ${token}`},
    });
    assert.ok(stateRes.ok);
  }

  await checkedPage(async page => {
    await page.goto(origin + '/?lang=en');
    await signIn(page, 'Owner', ownerPasscode);
    await joinCollaborator('Alice', authorPasscode);
    await joinCollaborator('Bob', reviewerPasscode);
    await page.reload();
    await visible(page, '#btn-flush');
    const flushAlice = page.locator('#collaborators .collaborator[data-collaborator-name="Alice"]');
    const flushBob = page.locator('#collaborators .collaborator[data-collaborator-name="Bob"]');
    await flushAlice.waitFor();
    await flushBob.waitFor();
    assert.equal(await flushAlice.getAttribute('title'), null);
    assert.equal(await flushBob.getAttribute('title'), null);
    await flushAlice.hover();
    await visible(page, '#avatar-tooltip');
    await textIs(page, '#avatar-tooltip', 'Alice');
    await flushBob.hover();
    await textIs(page, '#avatar-tooltip', 'Bob');
    await page.locator('.paper-title').hover();
    await page.locator('#avatar-tooltip').waitFor({state:'hidden'});
    for (const [width, height] of [[1440, 900], [1280, 800]]) {
      await page.setViewportSize({width, height});
      await checkTopbarCentering(page, `live owner ${width}x${height}`);
      await checkMenuViewportBounds(page, `live owner ${width}x${height}`);
      await checkFlushPopover(page, `live owner ${width}x${height}`);
    }
    // Hiding the Notes pane while the popover is open dismisses #flush-dialog cleanly
    await page.locator('#btn-flush').click();
    await visible(page, '#flush-dialog[open]');
    await page.locator('#btn-toggle-notes').click();
    await countIs(page, '#flush-dialog[open]', 0);
    await page.locator('#btn-toggle-notes').click();
    await visible(page, '#margin-pane .margin-header #btn-flush');
    const {comments} = await sync('/api/state');
    const accepted = comments.filter(comment => comment.status === 'accepted').length;
    const open = comments.filter(comment => comment.status === 'open').length;
    await textIs(page, '#flush-badge', String(accepted + open));
    await page.locator('#btn-flush').click();
    await visible(page, '#flush-dialog .workspace-dialog-head #flush-close.icon-btn');
    assert.equal(await page.locator('#flush-actions').getByRole('button', {name:'Close', exact:true}).count(), 0);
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
        await openUserMenu(page);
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
  console.log('PASS Flush owner: centered topbar with collaborators, actionable badge, note, cancellation and stale responses after sign-out');

  let running;
  for (const [role, passcode] of [['Author', authorPasscode], ['Reviewer', reviewerPasscode]]) {
    await checkedPage(async page => {
      await page.goto(origin + '/?lang=en');
      await signIn(page, role, passcode);
      await countIs(page, '.topbar #btn-flush, .topbar #flush-status', 0);
      assert.equal(await page.locator('#btn-flush').isVisible(), false);
      assert.equal(await page.locator('#flush-cancel').isVisible(), false);
      if (role === 'Author') {
        await visible(page, '#margin-pane .margin-header #flush-status');
        await textIs(page, '#margin-pane .margin-header #flush-status', 'Queued');
        ({flush: running} = await sync('/api/sync/flushes/claim', {}));
      }
      await visible(page, '#margin-pane .margin-header #flush-status');
      await textIs(page, '#margin-pane .margin-header #flush-status', 'Syncing…');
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
  assert.equal(attention.acceptedBy, 'You');
  assert.equal(abstract.acceptedSource, 'r-abs-opt1');
  assert.deepEqual(abstract.replies.map(reply => [reply.id, reply.author.name]), [
    ['r-abs-pushback', 'Alice'], ['r-abs-opt1', 'GPT-6.2 Astra'], ['r-abs-opt2', 'GPT-6.2 Astra'],
  ]);
  for (const [index, reply] of abstract.replies.slice(1).entries()) {
    assert.equal(reply.author.type, 'ai');
    assert.ok(reply.text.startsWith(`Option ${index + 1} `));
    assert.ok(reply.suggestion);
  }

  await checkReviewWorkflows({live, address, checkedPage, postNote, syncKey});
  await checkDelayedThreadWrites();
  await checkMultiBlockPreviews();

  const none = await live('none', {FINELEAF_DEFAULT_LANG:'zh-CN'});
  try {
    const origin = address(none);
    await upload(origin);
    await checkedPage(async page => {
      await page.goto(origin + '/?lang=en');
      await visible(page, '#app');
      assert.equal(await page.locator('#auth-gate').isVisible(), false);
      await checkTopbarCentering(page, 'live none 1440x900');

      await openUserMenu(page);
      await textIs(page, '#user-role-badge', 'Owner');
      await textIs(page, '#user-mode-badge', 'Local');
      assert.equal(await page.locator('#btn-edit-name').isVisible(), true);
      assert.equal(await page.locator('#btn-manage-users').isVisible(), false);
      assert.equal(await page.locator('#btn-share-links').isVisible(), false);
      assert.equal(await page.locator('#btn-logout').isVisible(), false);
      assert.equal(await page.locator('#user-menu-signout-sep').isVisible(), false);

      await page.locator('#btn-edit-name').click();
      await visible(page, '#name-dialog');
      assert.equal(await page.locator('#user-menu').isVisible(), false);
      await page.locator('#name-input').fill('Ada Reviewer');
      await page.locator('#name-form button[type="submit"]').click();
      await page.locator('#name-dialog').waitFor({state:'hidden'});
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'user-menu-btn');
      await textIs(page, '#user-name-label', 'Ada Reviewer');
      await openUserMenu(page);
      await textIs(page, '#user-menu-name', 'Ada Reviewer');
      await checkAvatarParity(page.locator('#user-avatar'), page.locator('#user-menu-avatar'), 'Ada avatar trigger/menu');
      await closeUserMenu(page);

      const card = await postNote(page, plainBlock, plainPhrase, 'Live selection', 'Attention layers use $x^2$.');
      await checkAvatarParity(page.locator('#user-avatar'), card.locator('.cc-head .cc-avatar'), 'Ada topbar/thread card');
      await card.locator('[data-act-reply]').first().click();
      await card.locator('textarea[name="text"]').fill('A live reply.');
      await card.locator('form button[type="submit"]').click();
      await card.getByText('A live reply.', {exact:true}).waitFor();
      await page.waitForFunction(() => !document.querySelector('.comment-card[aria-busy="true"]'));
      await card.getByRole('button', {name:'Accept', exact:true}).click();
      await visible(page, accepted + ' .katex');
      await page.waitForFunction(() => !document.querySelector('.comment-card[aria-busy="true"]'));
      await card.getByRole('button', {name:'Undo', exact:true}).click();
      await countIs(page, accepted, 0);

      await page.locator('#btn-lang').click();
      await textIs(page, '#btn-toggle-text', '正文');
      await openUserMenu(page);
      await textIs(page, '#user-role-badge', '所有者');
      await textIs(page, '#user-mode-badge', '本地');
      await textIs(page, '#btn-edit-name', '修改名称');
      await closeUserMenu(page);
      assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
      await page.locator('#btn-lang').click();
      await textIs(page, '#btn-toggle-text', 'HTML');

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
    }, {viewport:{width:1440, height:900}});
    console.log('PASS live none: automatic guest, display name, selection, reply, LaTeX preview and undo, bilingual UI, shareable panes');

    // Expired none-mode guest session transparently refreshes and still completes the in-flight rename
    await checkedPage(async page => {
      await page.goto(origin + '/?lang=en');
      await visible(page, '#app');
      await openUserMenu(page);
      await page.locator('#btn-edit-name').click();
      await visible(page, '#name-dialog');
      let expiredMe = false;
      await page.route('**/api/auth/me', async route => {
        if (expiredMe || route.request().method() !== 'PATCH') return route.fallback();
        expiredMe = true;
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, code: 'ERR_UNAUTHORIZED', error: 'Expired' }),
        });
      });
      await page.locator('#name-input').fill('Ada Refreshed');
      await page.locator('#name-save').click();
      await page.locator('#name-dialog').waitFor({state:'hidden'});
      await page.unroute('**/api/auth/me');
      await textIs(page, '#user-name-label', 'Ada Refreshed');
      await page.reload();
      await textIs(page, '#user-name-label', 'Ada Refreshed');
    }, {viewport:{width:1440, height:900}, expiredNoneRename:true});
    console.log('PASS live none: expired guest session refreshes and preserves completed rename');

    // Concurrent state poll guest refresh before rename receives 401 + delayed pre-rename poll cannot restore old name
    await checkedPage(async page => {
      await page.goto(origin + '/?lang=en');
      await visible(page, '#app');

      const renameStarted = Promise.withResolvers();
      const releaseRename401 = Promise.withResolvers();
      let interceptedMe = false;
      await page.route('**/api/auth/me', async route => {
        if (interceptedMe || route.request().method() !== 'PATCH') return route.fallback();
        interceptedMe = true;
        renameStarted.resolve();
        await releaseRename401.promise;
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, code: 'ERR_UNAUTHORIZED', error: 'Expired' }),
        });
      });
      let interceptedState401 = false;
      await page.route('**/api/state', async route => {
        if (interceptedState401 || route.request().method() !== 'GET') return route.fallback();
        interceptedState401 = true;
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, code: 'ERR_UNAUTHORIZED', error: 'Expired' }),
        });
      });

      const initialToken = await page.evaluate(() => JSON.parse(localStorage.getItem('fineleaf_auth') || 'null')?.token);
      const guestRefreshDone = page.waitForResponse(response => response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/auth/guest' && response.status() === 200);
      await openUserMenu(page);
      await page.locator('#btn-edit-name').click();
      await visible(page, '#name-dialog');
      await page.locator('#name-input').fill('Ada After Poll Refresh');
      try {
        await page.locator('#name-save').click();
        await renameStarted.promise;
        await guestRefreshDone;
        await page.waitForFunction(prev => {
          const token = JSON.parse(localStorage.getItem('fineleaf_auth') || 'null')?.token;
          return Boolean(token && token !== prev);
        }, initialToken);
      } finally {
        releaseRename401.resolve();
      }
      await page.locator('#name-dialog').waitFor({state:'hidden'});
      await page.unroute('**/api/auth/me');
      await page.unroute('**/api/state');
      await textIs(page, '#user-name-label', 'Ada After Poll Refresh');

      await page.reload();
      await textIs(page, '#user-name-label', 'Ada After Poll Refresh');

      // Delayed pre-rename GET /api/state poll cannot overwrite Ada Kept back to Ada After Poll Refresh
      const pollReady = Promise.withResolvers();
      const releasePoll = Promise.withResolvers();
      let interceptedPoll = false;
      let interceptedPollRequest = null;
      await page.route('**/api/state', async route => {
        if (interceptedPoll || route.request().method() !== 'GET') return route.fallback();
        interceptedPoll = true;
        interceptedPollRequest = route.request();
        const response = await route.fetch();
        pollReady.resolve(response.status());
        await releasePoll.promise;
        await route.fulfill({ response });
      });
      try {
        assert.equal(await pollReady.promise, 200);
        await openUserMenu(page);
        await page.locator('#btn-edit-name').click();
        await visible(page, '#name-dialog');
        await page.locator('#name-input').fill('Ada Kept');
        await page.locator('#name-save').click();
        await page.locator('#name-dialog').waitFor({state:'hidden'});
        await textIs(page, '#user-name-label', 'Ada Kept');
      } finally {
        const delayedPollDelivered = interceptedPollRequest
          ? page.waitForResponse(response => response.request() === interceptedPollRequest)
          : null;
        releasePoll.resolve();
        if (delayedPollDelivered) await (await delayedPollDelivered).finished();
      }
      await page.unroute('**/api/state');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await textIs(page, '#user-name-label', 'Ada Kept');
      const storedUser = await page.evaluate(() => JSON.parse(localStorage.getItem('fineleaf_auth') || 'null')?.currentUser);
      assert.equal(storedUser, 'Ada Kept');
      await page.reload();
      await textIs(page, '#user-name-label', 'Ada Kept');
    }, {viewport:{width:1440, height:900}, expectedUnauthorizedPaths:['/api/auth/me', '/api/state']});
    console.log('PASS live none: concurrent poll refresh before rename 401 and delayed poll epoch guard');
  } finally {
    await new Promise(done => none.close(done));
  }

  const shared = await live('passcode');
  try {
    const origin = address(shared);
    await checkDarkAuth(origin);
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
      await openUserMenu(page);
      await textIs(page, '#user-role-badge', 'Owner');
      await textIs(page, '#user-mode-badge', 'Passcode');
      assert.equal(await page.locator('#btn-edit-name').isVisible(), true);
      assert.equal(await page.locator('#btn-manage-users').isVisible(), false);
      assert.equal(await page.locator('#btn-share-links').isVisible(), true);
      assert.equal(await page.locator('#btn-logout').isVisible(), true);
      assert.equal(await page.locator('#user-menu-signout-sep').isVisible(), true);
      await page.locator('#btn-edit-name').click();
      await visible(page, '#name-dialog');
      await page.locator('#name-input').fill('Owner Renamed');
      await page.locator('#name-save').click();
      await page.locator('#name-dialog').waitFor({state:'hidden'});
      await textIs(page, '#user-name-label', 'Owner Renamed');
      await openUserMenu(page);
      await textIs(page, '#user-menu-name', 'Owner Renamed');
      await page.locator('#btn-share-links').click();
      const dialog = page.getByRole('dialog', {name:'Share Links'});
      await textIs(page, '#share-links-hint', 'Share a role link to prefill the passcode. Rotate passcodes in your deployment configuration to revoke access.');
      await dialog.getByRole('button', {name:'Copy Author link'}).click();
      await textIs(page, '#toast', 'Share link copied');
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), origin + '/#code=' + authorPasscode);
      await dialog.getByRole('button', {name:'Copy Reviewer link'}).click();
      reviewerLink = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(reviewerLink, origin + '/#code=' + encodeURIComponent(reviewerPasscode));
      await dialog.getByRole('button', {name:'Close', exact:true}).click();
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'user-menu-btn');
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
      await readRoleFromMenu(page, 'Owner');
      assert.equal(new URL(page.url()).hash, '');
      await openUserMenu(page);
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
      await readRoleFromMenu(page, 'Owner');

      const shareRoute = '**/api/admin/share-links';
      const ready = Promise.withResolvers();
      const release = Promise.withResolvers();
      await page.route(shareRoute, async route => {
        const response = await route.fetch();
        ready.resolve(response.status());
        await release.promise;
        await route.fulfill({response});
      }, {times:1});
      await openUserMenu(page);
      await page.locator('#btn-share-links').click();
      const delivered = page.waitForResponse(shareRoute);
      try {
        assert.equal(await ready.promise, 200);
        await visible(page, '#share-links-dialog');
        await textIs(page, '#share-links-hint', 'Loading…');
        await page.locator('#share-links-close').click();
        await openUserMenu(page);
        await page.locator('#btn-logout').click();
        await visible(page, '#auth-gate');
      } finally {
        release.resolve();
      }
      await (await delivered).finished();
      await page.waitForFunction(() => !document.querySelector('#btn-share-links').disabled);
      await countIs(page, '#share-links-dialog[open], #share-links-list > *', 0);
      assert.equal(await page.locator('#share-links-hint').textContent(), '');
      const html = await page.content();
      for (const code of [authorPasscode, reviewerPasscode]) {
        assert.ok(!html.includes(code) && !html.includes(encodeURIComponent(code)));
      }
    });
    console.log('PASS live passcode owner: an in-flight share-links response is discarded after sign-out');

    // In-flight PATCH /api/auth/me response is discarded cleanly after sign-out
    await checkedPage(async page => {
      await page.goto(origin + '/?lang=en');
      await visible(page, '#auth-passcode');
      await page.locator('#auth-username').fill('Owner Before Logout');
      await page.locator('#auth-passcode').fill(ownerPasscode);
      await page.locator('#auth-submit').click();
      await visible(page, '#app');

      const renameReady = Promise.withResolvers();
      const renameRelease = Promise.withResolvers();
      let renameIntercepted = false;
      await page.route('**/api/auth/me', async route => {
        if (renameIntercepted || route.request().method() !== 'PATCH') return route.fallback();
        renameIntercepted = true;
        const response = await route.fetch();
        renameReady.resolve(response.status());
        await renameRelease.promise;
        await route.fulfill({ response });
      });
      const renameDelivered = page.waitForResponse('**/api/auth/me');
      await openUserMenu(page);
      await page.locator('#btn-edit-name').click();
      await visible(page, '#name-dialog');
      await page.locator('#name-input').fill('Owner Too Late');
      await page.locator('#name-save').click();
      try {
        assert.equal(await renameReady.promise, 200);
        await page.locator('#name-cancel').click();
        await page.locator('#name-dialog').waitFor({state:'hidden'});
        await openUserMenu(page);
        await page.locator('#btn-logout').click();
        await visible(page, '#auth-gate');
      } finally {
        renameRelease.resolve();
      }
      await (await renameDelivered).finished();
      await visible(page, '#auth-gate');
      assert.equal(await page.locator('#app').isVisible(), false);
      await page.reload();
      await visible(page, '#auth-gate');
      assert.equal(await page.evaluate(() => localStorage.getItem('fineleaf_auth')), null);
    }, {viewport:{width:1440, height:900}});
    console.log('PASS live passcode owner: an in-flight rename response is discarded after sign-out');
    await checkedPage(async page => {
      const target = new URL(reviewerLink);
      target.searchParams.set('lang', 'en');
      await page.goto(target.href);
      await visible(page, '#auth-share-notice');
      assert.equal(page.url(), origin + '/?lang=en');
      assert.equal(await page.locator('#auth-passcode').inputValue(), reviewerPasscode);
      await page.locator('#auth-username').fill('Coauthor');
      await page.locator('#auth-submit').click();
      await openUserMenu(page);
      await textIs(page, '#user-role-badge', 'Reviewer');
      await textIs(page, '#user-mode-badge', 'Passcode');
      assert.equal(await page.locator('#btn-share-links').isVisible(), false);
      assert.equal(await page.locator('#btn-manage-users').isVisible(), false);
      assert.equal(await page.locator('#btn-edit-name').isVisible(), true);
      assert.equal(await page.locator('#btn-logout').isVisible(), true);
      assert.equal(await page.locator('#user-menu-signout-sep').isVisible(), true);
      await closeUserMenu(page);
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
      await openUserMenu(page);
      await page.locator('#btn-edit-name').click();
      await visible(page, '#name-dialog');
      await page.locator('#name-input').fill('Reviewer Renamed');
      await page.locator('#name-save').click();
      await page.locator('#name-dialog').waitFor({state:'hidden'});
      await textIs(page, '#user-name-label', 'Reviewer Renamed');
      await page.reload();
      await readRoleFromMenu(page, 'Reviewer');
      await own.getByText('Reviewer selection', {exact:true}).click();
      await own.locator('[data-act-edit]').waitFor();
      assert.equal(await own.locator('[data-act-delete]').count(), 1);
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
      await readRoleFromMenu(page, 'Owner');
      await openUserMenu(page);
      await page.locator('#btn-logout').click();
      await visible(page, '#auth-gate');
      await page.locator('#auth-identifier').fill('owner@example.test');
      await page.locator('#auth-password').fill(password);
      await page.locator('#auth-submit').click();
      await visible(page, '#app');

      // Full WAI-ARIA dropdown menu lifecycle (toggle, outside click, Arrow/Home/End, Enter/Space, Escape, Tab, blur)
      const menuBtn = page.locator('#user-menu-btn');
      const menu = page.locator('#user-menu');
      await menuBtn.click();
      await visible(page, '#user-menu');
      assert.equal(await menuBtn.getAttribute('aria-expanded'), 'true');
      await menuBtn.click();
      await menu.waitFor({state:'hidden'});
      assert.equal(await menuBtn.getAttribute('aria-expanded'), 'false');

      await menuBtn.click();
      await visible(page, '#user-menu');
      await page.locator('.paper-title').click();
      await menu.waitFor({state:'hidden'});

      await menuBtn.focus();
      await page.keyboard.press('ArrowDown');
      await visible(page, '#user-menu');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-edit-name');
      await page.keyboard.press('ArrowDown');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-manage-users');
      await page.keyboard.press('ArrowDown');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-share-links');
      await page.keyboard.press('ArrowDown');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-logout');
      await page.keyboard.press('ArrowDown');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-edit-name');
      await page.keyboard.press('ArrowUp');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-logout');
      await page.keyboard.press('Home');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-edit-name');
      await page.keyboard.press('End');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-logout');
      await page.keyboard.press('Escape');
      await menu.waitFor({state:'hidden'});
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'user-menu-btn');

      await page.keyboard.press('ArrowUp');
      await visible(page, '#user-menu');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-logout');
      await page.keyboard.press('Escape');
      await menu.waitFor({state:'hidden'});

      await page.keyboard.press('Enter');
      await visible(page, '#user-menu');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-edit-name');
      await page.keyboard.press('Escape');
      await menu.waitFor({state:'hidden'});

      await page.keyboard.press('Space');
      await visible(page, '#user-menu');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-edit-name');
      await page.keyboard.press('Tab');
      await menu.waitFor({state:'hidden'});
      await page.waitForTimeout(30);
      assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('#user-menu-wrap'))), false);

      await menuBtn.focus();
      await page.keyboard.press('ArrowDown');
      await visible(page, '#user-menu');
      await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      await menu.waitFor({state:'hidden'});

      await openUserMenu(page);
      await textIs(page, '#user-role-badge', 'Owner');
      await textIs(page, '#user-mode-badge', 'Accounts');
      assert.equal(await page.locator('#btn-edit-name').isVisible(), true);
      assert.equal(await page.locator('#btn-manage-users').isVisible(), true);
      assert.equal(await page.locator('#btn-share-links').isVisible(), true);
      assert.equal(await page.locator('#btn-logout').isVisible(), true);
      assert.equal(await page.locator('#user-menu-signout-sep').isVisible(), true);
      await closeUserMenu(page);

      await page.waitForLoadState('networkidle');
      await postNote(page, plainBlock, plainPhrase, 'Account selection');
      await page.reload();
      await page.getByText('Account selection', {exact:true}).waitFor();
      await noOverflow(page, workspace);
      await openUserMenu(page);
      await page.locator('#btn-share-links').click();
      await textIs(page, '#share-links-hint', 'Invite links open account registration with the role invite code prefilled. Manage accounts in Manage Users.');
      await page.getByRole('button', {name:'Copy Author link'}).click();
      await textIs(page, '#toast', 'Share link copied');
      const inviteLink = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(inviteLink, origin + '/#code=' + authorInvite);
      await page.getByRole('button', {name:'Close', exact:true}).click();
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'user-menu-btn');
      await openUserMenu(page);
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
      await openUserMenu(page);
      await textIs(page, '#user-role-badge', 'Author');
      await textIs(page, '#user-mode-badge', 'Accounts');
      assert.equal(await page.locator('#btn-manage-users').isVisible(), false);
      assert.equal(await page.locator('#btn-share-links').isVisible(), false);
      assert.equal(await page.locator('#btn-edit-name').isVisible(), true);
      assert.equal(await page.locator('#btn-logout').isVisible(), true);
      assert.equal(await page.locator('#user-menu-signout-sep').isVisible(), true);
      await closeUserMenu(page);
      await countIs(page, '[data-act-edit], [data-act-delete]', 0);
    }, {permissions:['clipboard-read','clipboard-write']});

    // Manage Users E2E: create, role change, password reset, revoke sessions, delete, logout race, self reset, ownership transfer
    const targetPass = randomUUID();
    await checkedPage(async page => {
      const managedPass1 = randomUUID();
      const managedPass2 = randomUUID();
      const ownerNewPass = randomUUID();

      await page.goto(origin + '/?lang=en');
      await visible(page, '#auth-identifier');
      await page.locator('#auth-identifier').fill('owner@example.test');
      await page.locator('#auth-password').fill(password);
      await page.locator('#auth-submit').click();
      await visible(page, '#app');

      await openUserMenu(page);
      await page.locator('#btn-manage-users').click();
      await visible(page, '#users-dialog');
      await textIs(page, '#users-summary', 'Self-signup requires an Author or Reviewer invite code.');
      const ownerRow = page.locator('#users-list .user-row').filter({hasText:'First Owner'});
      await ownerRow.waitFor();
      await ownerRow.locator('.user-you-tag').waitFor();
      await checkAvatarParity(page.locator('#user-avatar'), ownerRow.locator('.user-row-avatar'), 'Owner avatar topbar/modal');

      await page.locator('#users-new-username').fill('Managed Author');
      await page.locator('#users-new-email').fill('managed@example.test');
      await page.locator('#users-new-password').fill(managedPass1);
      await page.locator('#users-new-role').selectOption('author');
      await page.locator('#users-add-submit').click();
      await textIs(page, '#toast', 'Account added');
      const managedRow = page.locator('#users-list .user-row').filter({hasText:'Managed Author'});
      await managedRow.waitFor();

      await page.locator('#users-new-username').fill('Target Owner');
      await page.locator('#users-new-email').fill('target@example.test');
      await page.locator('#users-new-password').fill(targetPass);
      await page.locator('#users-new-role').selectOption('reviewer');
      await page.locator('#users-add-submit').click();
      const targetRow = page.locator('#users-list .user-row').filter({hasText:'Target Owner'});
      await targetRow.waitFor();

      await targetRow.locator('select.user-role-select').selectOption('author');
      await textIs(page, '#toast', 'Role updated');
      await visible(page, '#users-dialog .workspace-dialog-head #users-close.icon-btn');
      await countIs(page, '#users-dialog .workspace-dialog-actions', 0);
      await page.locator('#users-summary').click();
      await visible(page, '#users-dialog[open]');
      await page.mouse.click(8, 8);
      await page.locator('#users-dialog').waitFor({state:'hidden'});
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'user-menu-btn');

      await openUserMenu(page);
      await page.locator('#btn-manage-users').click();
      await visible(page, '#users-dialog');
      await page.locator('#users-close').click();
      await page.locator('#users-dialog').waitFor({state:'hidden'});
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'user-menu-btn');

      await openUserMenu(page);
      await page.locator('#btn-manage-users').click();
      await visible(page, '#users-dialog');
      assert.equal(await targetRow.locator('select.user-role-select').inputValue(), 'author');

      await managedRow.getByRole('button', {name:'Reset password'}).click();
      await managedRow.locator('.user-password-form input[type="password"]').fill(managedPass2);
      await managedRow.locator('.user-password-form button[type="submit"]').click();
      await textIs(page, '#toast', 'Password updated');

      const oldLogin = await fetch(origin + '/api/auth/login', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({identifier:'managed@example.test', password:managedPass1}),
      });
      assert.equal(oldLogin.status, 401);
      const newLogin = await fetch(origin + '/api/auth/login', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({identifier:'managed@example.test', password:managedPass2}),
      });
      assert.equal(newLogin.status, 200);
      const {token: managedToken} = await newLogin.json();

      await managedRow.getByRole('button', {name:'Revoke sessions'}).click();
      await textIs(page, '#toast', 'Sessions revoked');
      const staleState = await fetch(origin + '/api/state', {headers:{Authorization:`Bearer ${managedToken}`}});
      assert.equal(staleState.status, 401);

      await managedRow.getByRole('button', {name:'Delete'}).click();
      await managedRow.getByRole('button', {name:'Cancel'}).click();
      assert.equal(await managedRow.count(), 1);
      await managedRow.getByRole('button', {name:'Delete'}).click();
      await managedRow.getByRole('button', {name:'Confirm delete'}).click();
      await textIs(page, '#toast', 'Account deleted');
      await managedRow.waitFor({state:'detached'});
      assert.equal(await managedRow.count(), 0);
      await page.locator('#users-close').click();

      // Closing #users-dialog while POST /api/admin/users is pending resets #users-add-submit on reopen
      await openUserMenu(page);
      await page.locator('#btn-manage-users').click();
      await visible(page, '#users-dialog');
      const addUsersRoute = '**/api/admin/users';
      const addPostReady = Promise.withResolvers();
      const addPostRelease = Promise.withResolvers();
      let addPostIntercepted = false;
      await page.route(addUsersRoute, async route => {
        if (route.request().method() !== 'POST' || addPostIntercepted) return route.fallback();
        addPostIntercepted = true;
        const response = await route.fetch();
        addPostReady.resolve(response.status());
        await addPostRelease.promise;
        await route.fulfill({response});
      });
      await page.locator('#users-new-username').fill('Pending Reviewer');
      await page.locator('#users-new-email').fill('pendingadd@example.test');
      await page.locator('#users-new-password').fill(randomUUID());
      await page.locator('#users-new-role').selectOption('reviewer');
      const addDelivered = page.waitForResponse(response => response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/admin/users');
      await page.locator('#users-add-submit').click();
      try {
        assert.equal(await addPostReady.promise, 200);
        await page.locator('#users-close').click();
        await openUserMenu(page);
        await page.locator('#btn-manage-users').click();
        await visible(page, '#users-dialog');
        assert.equal(await page.locator('#users-add-submit').isDisabled(), false);
      } finally {
        addPostRelease.resolve();
      }
      await (await addDelivered).finished();
      await page.unroute(addUsersRoute);
      await page.locator('#users-close').click();

      // Delayed stale GET /api/admin/users preserves an account created by POST while GET was pending
      const staleGetReady = Promise.withResolvers();
      const staleGetRelease = Promise.withResolvers();
      let staleGetIntercepted = false;
      await page.route(addUsersRoute, async route => {
        if (route.request().method() !== 'GET' || staleGetIntercepted) return route.fallback();
        staleGetIntercepted = true;
        const response = await route.fetch();
        staleGetReady.resolve(response.status());
        await staleGetRelease.promise;
        await route.fulfill({response});
      });
      await openUserMenu(page);
      await page.locator('#btn-manage-users').click();
      await visible(page, '#users-dialog');
      const delayedGetDelivered = page.waitForResponse(response => response.request().method() === 'GET' &&
        new URL(response.url()).pathname === '/api/admin/users');
      try {
        assert.equal(await staleGetReady.promise, 200);
        await page.locator('#users-new-username').fill('Delayed Get Reviewer');
        await page.locator('#users-new-email').fill('delayedget@example.test');
        await page.locator('#users-new-password').fill(randomUUID());
        await page.locator('#users-new-role').selectOption('reviewer');
        await page.locator('#users-add-submit').click();
        const delayedRow = page.locator('#users-list .user-row').filter({hasText:'Delayed Get Reviewer'});
        await delayedRow.waitFor();
      } finally {
        staleGetRelease.resolve();
      }
      await (await delayedGetDelivered).finished();
      await page.unroute(addUsersRoute);
      await ownerRow.waitFor();
      const delayedRowAfterGet = page.locator('#users-list .user-row').filter({hasText:'Delayed Get Reviewer'});
      await delayedRowAfterGet.waitFor();
      assert.equal(await delayedRowAfterGet.count(), 1);
      await page.locator('#users-close').click();

      // In-flight GET /api/admin/users aborted cleanly on sign-out without leaking account DOM
      const usersRoute = '**/api/admin/users';
      const usersReady = Promise.withResolvers();
      const usersRelease = Promise.withResolvers();
      await page.route(usersRoute, async route => {
        const response = await route.fetch();
        usersReady.resolve(response.status());
        await usersRelease.promise;
        await route.fulfill({response});
      }, {times:1});
      await openUserMenu(page);
      await page.locator('#btn-manage-users').click();
      const usersDelivered = page.waitForResponse(usersRoute);
      try {
        assert.equal(await usersReady.promise, 200);
        await page.locator('#users-close').click();
        await openUserMenu(page);
        await page.locator('#btn-logout').click();
        await visible(page, '#auth-gate');
      } finally {
        usersRelease.resolve();
      }
      await (await usersDelivered).finished();
      await countIs(page, '#users-dialog[open], #users-list > *', 0);
      const leakedHtml = await page.content();
      assert.ok(!leakedHtml.includes('target@example.test') && !leakedHtml.includes('owner@example.test'));

      // Owner self password reset signs out cleanly with toast even if #users-dialog closes mid-flight
      await page.locator('#auth-identifier').fill('owner@example.test');
      await page.locator('#auth-password').fill(password);
      await page.locator('#auth-submit').click();
      await visible(page, '#app');
      await openUserMenu(page);
      await page.locator('#btn-manage-users').click();
      await ownerRow.waitFor();
      await ownerRow.getByRole('button', {name:'Reset password'}).click();
      await ownerRow.locator('.user-password-form input[type="password"]').fill(ownerNewPass);
      const selfResetRoute = '**/api/admin/users/*';
      const selfResetReady = Promise.withResolvers();
      const selfResetRelease = Promise.withResolvers();
      await page.route(selfResetRoute, async route => {
        if (route.request().method() !== 'PATCH') return route.fallback();
        const response = await route.fetch();
        selfResetReady.resolve(response.status());
        await selfResetRelease.promise;
        await route.fulfill({response});
      }, {times:1});
      const selfResetDelivered = page.waitForResponse(response => response.request().method() === 'PATCH' &&
        new URL(response.url()).pathname.startsWith('/api/admin/users/'));
      await ownerRow.locator('.user-password-form button[type="submit"]').click();
      try {
        assert.equal(await selfResetReady.promise, 200);
        await page.locator('#users-close').click();
        await countIs(page, '#users-dialog[open]', 0);
      } finally {
        selfResetRelease.resolve();
      }
      await (await selfResetDelivered).finished();
      await visible(page, '#auth-gate');
      await textIs(page, '#toast', 'Password updated. Sign in with your new password.');
      await countIs(page, '#users-dialog[open], #users-list > *', 0);

      await page.locator('#auth-identifier').fill('owner@example.test');
      await page.locator('#auth-password').fill(ownerNewPass);
      await page.locator('#auth-submit').click();
      await visible(page, '#app');

      // Inline two-step Make owner transfer: Cancel leaves session intact, Confirm signs out former owner cleanly even if dialog closes mid-flight
      await openUserMenu(page);
      await page.locator('#btn-manage-users').click();
      await targetRow.waitFor();
      await targetRow.getByRole('button', {name:'Make owner'}).click();
      await targetRow.getByRole('button', {name:'Cancel'}).click();
      assert.equal(await page.locator('#users-dialog').isVisible(), true);
      await targetRow.getByRole('button', {name:'Make owner'}).click();
      const transferReady = Promise.withResolvers();
      const transferRelease = Promise.withResolvers();
      await page.route(selfResetRoute, async route => {
        if (route.request().method() !== 'PATCH') return route.fallback();
        const response = await route.fetch();
        transferReady.resolve(response.status());
        await transferRelease.promise;
        await route.fulfill({response});
      }, {times:1});
      const transferDelivered = page.waitForResponse(response => response.request().method() === 'PATCH' &&
        new URL(response.url()).pathname.startsWith('/api/admin/users/'));
      await targetRow.getByRole('button', {name:'Confirm transfer'}).click();
      try {
        assert.equal(await transferReady.promise, 200);
        await page.locator('#users-close').click();
        await countIs(page, '#users-dialog[open]', 0);
      } finally {
        transferRelease.resolve();
      }
      await (await transferDelivered).finished();
      await visible(page, '#auth-gate');
      await textIs(page, '#toast', 'Ownership transferred. Sign in again to continue.');
      await countIs(page, '#users-dialog[open], #users-list > *', 0);

      await page.locator('#auth-identifier').fill('target@example.test');
      await page.locator('#auth-password').fill(targetPass);
      await page.locator('#auth-submit').click();
      await visible(page, '#app');
      await openUserMenu(page);
      await textIs(page, '#user-role-badge', 'Owner');
      await page.locator('#btn-manage-users').click();
      await visible(page, '#users-dialog');
      assert.equal(await ownerRow.locator('select.user-role-select').inputValue(), 'author');
    });
    console.log('PASS live accounts: first-user ownership, dropdown ARIA lifecycle, Manage Users CRUD, races, self reset and ownership transfer');

    // Accounts mode Edit name (conflict error + rename persistence) and Owner self-only editing vs Delete moderation
    await checkedPage(async page => {
      await page.goto(origin + '/?lang=en');
      await visible(page, '#auth-identifier');
      await page.locator('#auth-identifier').fill('target@example.test');
      await page.locator('#auth-password').fill(targetPass);
      await page.locator('#auth-submit').click();
      await visible(page, '#app');

      const otherCard = page.locator('.comment-card').filter({hasText:'Account selection'});
      await otherCard.locator('.cc-title').click();
      assert.equal(await otherCard.locator('[data-act-edit]').count(), 0);
      assert.equal(await otherCard.locator('[data-act-delete]').count(), 1);

      const ownerOwn = await postNote(page, '#paper-body [data-block-id="p-sec-1-2"]', 'Recurrent models', 'Target Owner Note');
      assert.equal(await ownerOwn.locator('[data-act-edit]').count(), 1);
      assert.equal(await ownerOwn.locator('[data-act-delete]').count(), 1);

      await openUserMenu(page);
      await page.locator('#btn-edit-name').click();
      await visible(page, '#name-dialog');
      await page.locator('#name-input').fill('First Owner');
      await page.locator('#name-save').click();
      await visible(page, '#name-error');
      await textIs(page, '#name-error', 'That email or username is already in use.');
      assert.equal(await page.locator('#name-dialog').isVisible(), true);
      await page.locator('#name-input').fill('Target Renamed');
      await page.locator('#name-save').click();
      await page.locator('#name-dialog').waitFor({state:'hidden'});
      await textIs(page, '#user-name-label', 'Target Renamed');

      await page.reload();
      await textIs(page, '#user-name-label', 'Target Renamed');
      await ownerOwn.locator('.cc-title').click();
      assert.equal(await ownerOwn.locator('[data-act-edit]').count(), 1);
      assert.equal(await ownerOwn.locator('[data-act-delete]').count(), 1);
      await otherCard.locator('.cc-title').click();
      assert.equal(await otherCard.locator('[data-act-edit]').count(), 0);
      assert.equal(await otherCard.locator('[data-act-delete]').count(), 1);
    }, {viewport:{width:1440, height:900}, renameConflict:true});
    console.log('PASS live accounts: Edit name conflict handling/persistence and Owner self-only edit vs delete moderation');
  } finally {
    await new Promise(done => accounts.close(done));
  }

  const server = await serveSite();
  try {
    const start = address(server) + sitePrefix;
    if (existsSync(join(site, 'index.html'))) await checkLanding(start);
    await checkDarkWorkspace(start + 'demo/');
    await checkedPage(async page => {
      await page.goto(start + 'demo/');
      await checkPdfToolbar(page);
    }, {viewport:{width:1440, height:900}});
    await checkedPage(async page => {
      await page.goto(start + 'demo/');
      await checkPdfScrollSync(page);
    }, {viewport:{width:1440, height:900}});
    await checkDesktopSmoothScrollSync(start + 'demo/');
    await checkMobilePdfStability(start + 'demo/');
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
      await checkTopbarCentering(page, 'demo 1440x900');
      await checkMenuViewportBounds(page, 'demo 1440x900');

      // Demo runs in passcode mode as Owner ("You") with share links for demo-author / demo-reviewer
      await openUserMenu(page);
      await textIs(page, '#user-role-badge', 'Owner');
      await textIs(page, '#user-mode-badge', 'Passcode');
      assert.equal(await page.locator('#btn-share-links').isVisible(), true);
      assert.equal(await page.locator('#btn-logout').isVisible(), true);
      assert.equal(await page.locator('#user-menu-signout-sep').isVisible(), true);
      assert.equal(await page.locator('#btn-edit-name').isVisible(), true);
      assert.equal(await page.locator('#btn-manage-users').isVisible(), false);
      await page.locator('#btn-share-links').click();
      const demoShareDialog = page.getByRole('dialog', {name:'Share Links'});
      await visible(page, '#share-links-dialog .workspace-dialog-head #share-links-close.icon-btn');
      await countIs(page, '#share-links-dialog .workspace-dialog-actions', 0);
      await page.locator('#share-links-hint').click();
      await visible(page, '#share-links-dialog[open]');
      await demoShareDialog.getByRole('button', {name:'Copy Author link'}).click();
      await textIs(page, '#toast', 'Share link copied');
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), start + 'demo/#code=demo-author');
      await demoShareDialog.getByRole('button', {name:'Copy Reviewer link'}).click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), start + 'demo/#code=demo-reviewer');
      await demoShareDialog.getByRole('button', {name:'Close', exact:true}).click();
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'user-menu-btn');

      // Share Links and Edit Name dialogs dismiss on backdrop click (not drag-out) and support top-right close button
      await openUserMenu(page);
      await page.locator('#btn-share-links').click();
      await visible(page, '#share-links-dialog[open]');
      await page.mouse.click(8, 8);
      await page.locator('#share-links-dialog').waitFor({state:'hidden'});
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'user-menu-btn');

      await openUserMenu(page);
      await page.locator('#btn-edit-name').click();
      await visible(page, '#name-dialog .workspace-dialog-head #name-close.icon-btn');
      await page.locator('#name-close').click();
      await page.locator('#name-dialog').waitFor({state:'hidden'});
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'user-menu-btn');

      await openUserMenu(page);
      await page.locator('#btn-edit-name').click();
      await visible(page, '#name-dialog[open]');
      const nameBox = await page.locator('#name-input').boundingBox();
      await page.mouse.move(nameBox.x + nameBox.width / 2, nameBox.y + nameBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(8, 8);
      await page.mouse.up();
      await visible(page, '#name-dialog[open]');
      await page.mouse.click(8, 8);
      await page.locator('#name-dialog').waitFor({state:'hidden'});
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'user-menu-btn');

      // Demo collaborator chips show instant floating hover/focus tooltips & unified avatar colors
      const aliceChip = page.locator('#collaborators .collaborator[data-collaborator-name="Alice"]');
      const bobChip = page.locator('#collaborators .collaborator[data-collaborator-name="Bob"]');
      assert.equal(await aliceChip.getAttribute('title'), null);
      assert.equal(await bobChip.getAttribute('title'), null);
      assert.equal(await aliceChip.getAttribute('data-tooltip'), 'Alice (Author)');
      assert.equal(await aliceChip.getAttribute('aria-label'), 'Alice (Author)');
      assert.equal(await bobChip.getAttribute('data-tooltip'), 'Bob (Reviewer)');
      assert.equal(await bobChip.getAttribute('aria-label'), 'Bob (Reviewer)');

      await aliceChip.hover();
      await visible(page, '#avatar-tooltip');
      await textIs(page, '#avatar-tooltip', 'Alice (Author)');
      const tipBounds = await page.evaluate(() => {
        const r = document.getElementById('avatar-tooltip').getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: window.innerWidth, vh: window.innerHeight };
      });
      assert.ok(tipBounds.left >= 7.5 && tipBounds.right <= tipBounds.vw - 7.5 && tipBounds.top >= 0 && tipBounds.bottom <= tipBounds.vh - 7.5,
        `Tooltip outside viewport: ${JSON.stringify(tipBounds)}`);
      await page.locator('.paper-title').hover();
      await page.locator('#avatar-tooltip').waitFor({state:'hidden'});

      await bobChip.focus();
      await visible(page, '#avatar-tooltip');
      await textIs(page, '#avatar-tooltip', 'Bob (Reviewer)');
      await page.keyboard.press('Escape');
      await page.locator('#avatar-tooltip').waitFor({state:'hidden'});

      await checkAvatarParity(
        bobChip,
        page.locator('.comment-card[data-comment-id="d-eq-1"] .cc-head .cc-avatar'),
        'Demo Bob collaborator/thread',
      );
      await checkAvatarParity(
        aliceChip,
        page.locator('.comment-card[data-comment-id="d-abs-1"] .reply-item .cc-avatar').first(),
        'Demo Alice collaborator/reply',
      );
      for (const [commentId, provider, expectedAuthor, expectedColor] of [
        ['d-abs-1', 'openai', 'GPT-6.2 Astra', 'rgb(17, 24, 39)'],
        ['d-eq-1', 'claude', 'Claude Opus 5.5', 'rgb(194, 65, 12)'],
        ['d-attn-1', 'gemini', 'Gemini 4 Neon', 'rgb(29, 78, 216)'],
        ['d-fn-1', 'gemini', 'Gemini 4 Neon', 'rgb(29, 78, 216)'],
        ['d-res-1', 'openai', 'GPT-6.2 Astra', 'rgb(17, 24, 39)'],
      ]) {
        const threadCard = page.locator(`.comment-card[data-comment-id="${commentId}"]`);
        await threadCard.locator('.cc-title').click();
        const author = threadCard.locator(`.cc-author-ai[data-provider="${provider}"]`);
        const badge = author.locator(`.avatar-ai[data-provider="${provider}"]`).first();
        const icon = badge.locator('svg').first();
        await icon.waitFor();
        const box = await icon.boundingBox();
        assert.ok(box && box.width > 0 && box.height > 0, `Missing SVG box for ${commentId} (${provider})`);
        const badgeStyle = await badge.evaluate(el => {
          const cs = getComputedStyle(el);
          return {
            bg: cs.backgroundColor,
            color: cs.color,
            borderWidth: cs.borderTopWidth,
            borderColor: cs.borderTopColor,
          };
        });
        assert.equal(badgeStyle.bg, 'rgba(0, 0, 0, 0)', `${commentId} (${provider}) expected transparent background, got ${badgeStyle.bg}`);
        assert.equal(badgeStyle.color, expectedColor, `${commentId} (${provider}) expected color ${expectedColor}, got ${badgeStyle.color}`);
        assert.ok(badgeStyle.borderWidth === '0px' || badgeStyle.borderColor === 'rgba(0, 0, 0, 0)',
          `${commentId} (${provider}) expected borderless/transparent border, got ${JSON.stringify(badgeStyle)}`);
        const names = await author.allInnerTexts();
        assert.ok(names.some(text => text.trim() === expectedAuthor),
          `Expected "${expectedAuthor}" in ${commentId}, got ${JSON.stringify(names)}`);
      }

      // Buttons inherit sans-serif font family from body rather than browser UA default
      const fontCheck = await page.evaluate(() => {
        const bodyFont = getComputedStyle(document.body).fontFamily;
        return {
          bodyFont,
          controls: ['#btn-first-pending', '#btn-next-pending', '.mini-btn', '.cc-act-btn'].map(sel => {
            const el = document.querySelector(sel);
            return { sel, font: el ? getComputedStyle(el).fontFamily : null };
          }),
        };
      });
      for (const { sel, font } of fontCheck.controls) {
        assert.equal(font, fontCheck.bodyFont, `${sel} fontFamily ${font} !== body ${fontCheck.bodyFont}`);
      }

      // Owner ("You") sees Delete (moderation) but NOT Edit on other human users' messages
      const bobEqCard = page.locator('.comment-card[data-comment-id="d-eq-1"]');
      await bobEqCard.locator('.cc-title').click();
      assert.equal(await bobEqCard.locator('[data-act-edit]').count(), 0);
      assert.equal(await bobEqCard.locator('[data-act-delete]').count(), 1);
      const resCard = page.locator('.comment-card[data-comment-id="d-res-1"]');
      await resCard.locator('.cc-title').click();
      assert.equal(await resCard.locator('[data-reply-edit]').count(), 0);
      assert.equal(await resCard.locator('[data-reply-del]').count(), 1);

      // Accepted tag is first/left of category tag, Accepted by You, Proposed & equal-width Accept/Undo (EN & ZH)
      async function assertAcceptedTagFirst(expectedLabel) {
        const result = await page.locator('.comment-card[data-comment-id="d-attn-1"] .cc-tags').evaluate(tags => {
          const children = [...tags.children];
          const acc = tags.querySelector('.pill-accepted');
          const cat = tags.querySelector('.pill-cat');
          const accBox = acc?.getBoundingClientRect();
          const catBox = cat?.getBoundingClientRect();
          return {
            firstIsAccepted: children[0] === acc,
            label: acc?.textContent.trim(),
            leftOfCat: Boolean(accBox && catBox && accBox.right <= catBox.left + 0.5),
          };
        });
        assert.equal(result.firstIsAccepted, true);
        assert.equal(result.label, expectedLabel);
        assert.equal(result.leftOfCat, true);
      }
      await assertAcceptedTagFirst('Accepted');
      assert.match(await page.locator('.comment-card[data-comment-id="d-attn-1"] .cc-meta').innerText(), /Accepted by You/);

      const eqCardCheck = page.locator('.comment-card[data-comment-id="d-eq-1"]');
      await eqCardCheck.locator('.cc-title').click();
      await textIs(page, '.comment-card[data-comment-id="d-eq-1"] .cc-sug-head > span', 'Proposed');
      const eqAcceptBtn = eqCardCheck.locator('[data-accept-source="r-eq-1"]');
      assert.equal((await eqAcceptBtn.innerText()).trim(), 'Accept');
      const enAcceptBox = await eqAcceptBtn.boundingBox();
      await eqAcceptBtn.click();
      await eqCardCheck.getByRole('button', {name:'Undo', exact:true}).waitFor();
      const enUndoBox = await eqAcceptBtn.boundingBox();
      assert.ok(Math.abs(enAcceptBox.width - enUndoBox.width) <= 0.5,
        `EN Accept/Undo width mismatch: ${enAcceptBox.width} vs ${enUndoBox.width}`);

      await page.locator('#btn-lang').click();
      assert.equal(await aliceChip.getAttribute('data-tooltip'), 'Alice（作者）');
      assert.equal(await bobChip.getAttribute('data-tooltip'), 'Bob（审阅者）');
      await aliceChip.hover();
      await visible(page, '#avatar-tooltip');
      await textIs(page, '#avatar-tooltip', 'Alice（作者）');
      await page.locator('.paper-title').hover();
      await page.locator('#avatar-tooltip').waitFor({state:'hidden'});
      await assertAcceptedTagFirst('已接受');
      assert.match(await page.locator('.comment-card[data-comment-id="d-attn-1"] .cc-meta').innerText(), /由 You 接受/);
      await textIs(page, '.comment-card[data-comment-id="d-eq-1"] .cc-sug-head > span', '修订版');
      assert.equal((await eqAcceptBtn.innerText()).trim(), '撤销');
      const zhUndoBox = await eqAcceptBtn.boundingBox();
      await eqAcceptBtn.click();
      await eqCardCheck.getByRole('button', {name:'接受', exact:true}).waitFor();
      const zhAcceptBox = await eqAcceptBtn.boundingBox();
      assert.ok(Math.abs(zhAcceptBox.width - zhUndoBox.width) <= 0.5,
        `ZH Accept/Undo width mismatch: ${zhAcceptBox.width} vs ${zhUndoBox.width}`);
      await page.locator('#btn-lang').click();
      await textIs(page, '#btn-toggle-notes', 'Notes');

      // Single-row .cc-sug-head and zero button jump on nested replies (d-attn-1) and equation (d-eq-1) in EN & ZH
      await checkSuggestionHeaderRow(page, 'd-attn-1', 'r-attn-3', {checkNoTruncate:true, label:'demo 1440x900 EN r-attn-3'});
      await checkSuggestionHeaderRow(page, 'd-attn-1', 'r-attn-1', {checkNoTruncate:true, label:'demo 1440x900 EN r-attn-1'});
      await page.locator('.comment-card[data-comment-id="d-attn-1"] [data-accept-source="r-attn-3"]').click();
      await page.locator('.comment-card[data-comment-id="d-attn-1"] [data-accept-source="r-attn-3"].is-on').waitFor();
      await page.waitForFunction(() => !document.querySelector('.comment-card[aria-busy="true"]'));
      await checkSuggestionHeaderRow(page, 'd-eq-1', 'r-eq-1', {checkNoTruncate:true, label:'demo 1440x900 EN r-eq-1'});
      await page.locator('#btn-lang').click();
      await checkSuggestionHeaderRow(page, 'd-attn-1', 'r-attn-3', {checkNoTruncate:true, label:'demo 1440x900 ZH r-attn-3'});
      await checkSuggestionHeaderRow(page, 'd-attn-1', 'r-attn-1', {checkNoTruncate:true, label:'demo 1440x900 ZH r-attn-1'});
      await page.locator('.comment-card[data-comment-id="d-attn-1"] [data-accept-source="r-attn-3"]').click();
      await page.locator('.comment-card[data-comment-id="d-attn-1"] [data-accept-source="r-attn-3"].is-on').waitFor();
      await page.waitForFunction(() => !document.querySelector('.comment-card[aria-busy="true"]'));
      await checkSuggestionHeaderRow(page, 'd-eq-1', 'r-eq-1', {checkNoTruncate:true, label:'demo 1440x900 ZH r-eq-1'});
      await page.locator('#btn-lang').click();
      await textIs(page, '#btn-toggle-notes', 'Notes');
      const anchored = await page.evaluate(key => {
        const state = JSON.parse(localStorage.getItem(key));
        return state.comments.filter(comment => comment.anchorStatus === 'orphaned' ||
          !document.querySelector(`#paper-sheet [data-comment-id="${CSS.escape(comment.id)}"]`)).map(comment => comment.id);
      }, demoStorageKey);
      assert.deepEqual(anchored, []);
      await checkMath(page);
      await checkPaperStructure(page);
      await checkTableStyles(page);
      await checkSeededQuotes(page);
      await checkFlushPopover(page, 'demo 1440x900');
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
      assert.equal((await proposal.innerText()).trim(), 'Accept');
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

      const postedNote = await postNote(page, plainBlock, plainPhrase, 'Static selection');
      assert.equal(await postedNote.locator('[data-act-edit]').count(), 1);
      assert.equal(await postedNote.locator('[data-act-delete]').count(), 1);
      await checkAvatarParity(page.locator('#user-avatar'), postedNote.locator('.cc-head .cc-avatar'), 'Demo You topbar/posted card');
      await openUserMenu(page);
      await checkAvatarParity(page.locator('#user-avatar'), page.locator('#user-menu-avatar'), 'Demo You topbar/menu');
      await closeUserMenu(page);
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

      // Single-row .cc-sug-head and zero button jump on nested replies (d-attn-1) and equation (d-eq-1) in EN & ZH
      await checkSuggestionHeaderRow(page, 'd-attn-1', 'r-attn-3', {checkNoTruncate:true, label:'demo 1440x900 EN r-attn-3'});
      await checkSuggestionHeaderRow(page, 'd-attn-1', 'r-attn-1', {checkNoTruncate:true, label:'demo 1440x900 EN r-attn-1'});
      await page.locator('.comment-card[data-comment-id="d-attn-1"] [data-accept-source="r-attn-3"]').click();
      await page.locator('.comment-card[data-comment-id="d-attn-1"] [data-accept-source="r-attn-3"].is-on').waitFor();
      await page.waitForFunction(() => !document.querySelector('.comment-card[aria-busy="true"]'));
      await checkSuggestionHeaderRow(page, 'd-eq-1', 'r-eq-1', {checkNoTruncate:true, label:'demo 1440x900 EN r-eq-1'});
      await page.locator('#btn-lang').click();
      await checkSuggestionHeaderRow(page, 'd-attn-1', 'r-attn-3', {checkNoTruncate:true, label:'demo 1440x900 ZH r-attn-3'});
      await checkSuggestionHeaderRow(page, 'd-attn-1', 'r-attn-1', {checkNoTruncate:true, label:'demo 1440x900 ZH r-attn-1'});
      await page.locator('.comment-card[data-comment-id="d-attn-1"] [data-accept-source="r-attn-3"]').click();
      await page.locator('.comment-card[data-comment-id="d-attn-1"] [data-accept-source="r-attn-3"].is-on').waitFor();
      await page.waitForFunction(() => !document.querySelector('.comment-card[aria-busy="true"]'));
      await checkSuggestionHeaderRow(page, 'd-eq-1', 'r-eq-1', {checkNoTruncate:true, label:'demo 1440x900 ZH r-eq-1'});
      await page.locator('#btn-lang').click();
      await textIs(page, '#btn-toggle-notes', 'Notes');

      await visible(page, '#demo-github-link');
      assert.equal(await page.locator('#demo-github-link').getAttribute('href'), 'https://github.com/whk-sjtu/fineleaf');
      assert.equal(await page.locator('#demo-github-stars').isVisible(), false);
      await page.evaluate(() => sessionStorage.setItem('fineleaf_gh_stars_v1', JSON.stringify({count:42, at:Date.now()})));
      await page.reload();
      await visible(page, '#demo-github-stars');
      await textIs(page, '#demo-github-stars .gh-star-num', '42');
      await page.locator('#btn-lang').click();
      await textIs(page, '#btn-toggle-notes', '批注');
      await textIs(page, '#demo-github-stars .gh-star-num', '42');
      assert.equal(await page.locator('#demo-github-link svg').count(), 2);
      await page.locator('#btn-lang').click();
      await textIs(page, '#btn-toggle-notes', 'Notes');
      await page.evaluate(() => sessionStorage.removeItem('fineleaf_gh_stars_v1'));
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

    // Demo passcode mode RBAC, sign-out/re-login, demo reset, and #code= share link
    await checkedPage(async page => {
      await page.goto(start + 'demo/');
      await visible(page, '#app');
      await openUserMenu(page);
      await page.locator('#btn-logout').click();
      await visible(page, '#auth-gate');
      await page.locator('#auth-username').fill('Guest Reviewer');
      await page.locator('#auth-passcode').fill('demo-reviewer');
      await page.locator('#auth-submit').click();
      await visible(page, '#app');
      await openUserMenu(page);
      await textIs(page, '#user-role-badge', 'Reviewer');
      await textIs(page, '#user-mode-badge', 'Passcode');
      assert.equal(await page.locator('#btn-share-links').isVisible(), false);
      assert.equal(await page.locator('#btn-edit-name').isVisible(), true);
      assert.equal(await page.locator('#btn-flush').isVisible(), false);
      await page.locator('#btn-edit-name').click();
      await visible(page, '#name-dialog');
      await page.locator('#name-input').fill('Guest Renamed');
      await page.locator('#name-save').click();
      await page.locator('#name-dialog').waitFor({state:'hidden'});
      await textIs(page, '#user-name-label', 'Guest Renamed');
      const eqThread = page.locator('.comment-card[data-comment-id="d-eq-1"]');
      await eqThread.locator('.cc-title').click();
      await countIs(page, '.comment-card[data-comment-id="d-eq-1"] [data-accept-source], .comment-card[data-comment-id="d-eq-1"] [data-act-dismiss]', 0);

      await page.locator('#demo-reset-btn').click();
      await textIs(page, '#toast', 'Demo restored');
      await visible(page, '#btn-flush');
      await openUserMenu(page);
      await textIs(page, '#user-name-label', 'You');
      await textIs(page, '#user-role-badge', 'Owner');
      await textIs(page, '#user-mode-badge', 'Passcode');
      await closeUserMenu(page);
      const resetState = await readDemoState(page);
      assert.equal('username' in resetState, false);
      assert.equal('role' in resetState, false);
      assert.equal(resetState.comments.find(c => c.id === 'd-attn-1').acceptedBy, 'You');
    }, {viewport:{width:1440, height:900}});

    // Multi-tab demo session isolation + unique actorId allocation per passcode login
    await checkedPage(async page => {
      await page.goto(start + 'demo/');
      await visible(page, '#app');
      await textIs(page, '#user-name-label', 'You');
      await visible(page, '#btn-flush');

      const tabErrors = [];
      const attachGuards = extraPage => {
        extraPage.on('pageerror', err => tabErrors.push('pageerror ' + err.message));
        extraPage.on('console', msg => {
          if (msg.type() === 'error') tabErrors.push('console ' + msg.text());
        });
        extraPage.on('requestfailed', req => tabErrors.push('failed ' + req.url() + ' ' + req.failure()?.errorText));
        extraPage.on('response', res => {
          if (res.status() >= 400) tabErrors.push(res.status() + ' ' + res.url());
        });
      };

      const tab2 = await page.context().newPage();
      const tab3 = await page.context().newPage();
      tab2.setDefaultTimeout(9000);
      tab3.setDefaultTimeout(9000);
      attachGuards(tab2);
      attachGuards(tab3);
      try {
        await tab2.goto(start + 'demo/#code=demo-reviewer');
        await visible(tab2, '#auth-gate');
        await visible(tab2, '#auth-share-notice');
        assert.equal(tab2.url(), start + 'demo/');
        assert.equal(await tab2.locator('#auth-passcode').inputValue(), 'demo-reviewer');
        await tab2.locator('#auth-username').fill('Reviewer One');
        await tab2.locator('#auth-submit').click();
        await visible(tab2, '#app');
        await openUserMenu(tab2);
        await textIs(tab2, '#user-role-badge', 'Reviewer');
        await textIs(tab2, '#user-mode-badge', 'Passcode');
        assert.equal(await tab2.locator('#btn-share-links').isVisible(), false);
        assert.equal(await tab2.locator('#btn-flush').isVisible(), false);
        await closeUserMenu(tab2);

        const r1Card = await postNote(tab2, plainBlock, plainPhrase, 'Reviewer one note');
        await visible(tab2, '.comment-card[data-comment-id]');
        assert.equal(await r1Card.locator('[data-act-edit]').count(), 1);
        assert.equal(await r1Card.locator('[data-act-delete]').count(), 1);

        await countIs(tab2, '.comment-card[aria-busy]', 0);
        const sharedDemoState = await readDemoState(tab2);
        assert.equal('username' in sharedDemoState, false);
        assert.equal('role' in sharedDemoState, false);

        // Fresh tab without #code= still enters cleanly as You (Owner)
        await tab3.goto(start + 'demo/');
        await visible(tab3, '#app');
        await textIs(tab3, '#user-name-label', 'You');
        await visible(tab3, '#btn-flush');
        await tab3.locator('.comment-card').filter({has:tab3.getByText('Reviewer one note', {exact:true})}).waitFor();

        // Tab 1 stays You (Owner) across polling cycles even after Tab 2 logged in as Reviewer
        await page.bringToFront();
        await page.locator('.comment-card').filter({has:page.getByText('Reviewer one note', {exact:true})}).waitFor({timeout: 12000});
        await textIs(page, '#user-name-label', 'You');
        await visible(page, '#btn-flush');
        await openUserMenu(page);
        await textIs(page, '#user-role-badge', 'Owner');
        assert.equal(await page.locator('#btn-share-links').isVisible(), true);
        await closeUserMenu(page);

        // Second passcode login gets a distinct actorId and cannot edit/delete Reviewer One's comment
        await tab2.bringToFront();
        await openUserMenu(tab2);
        await tab2.locator('#btn-logout').click();
        await visible(tab2, '#auth-gate');
        await tab2.locator('#auth-username').fill('Reviewer Two');
        await tab2.locator('#auth-passcode').fill('demo-reviewer');
        await tab2.locator('#auth-submit').click();
        await visible(tab2, '#app');

        const r1OnTab2 = tab2.locator('.comment-card').filter({has:tab2.getByText('Reviewer one note', {exact:true})});
        await r1OnTab2.locator('.cc-title').click();
        assert.equal(await r1OnTab2.locator('[data-act-edit], [data-act-delete]').count(), 0);

        const r2Card = await postNote(tab2, '#paper-body [data-block-id="p-sec-1-2"]', 'Recurrent models', 'Reviewer two note');
        assert.equal(await r2Card.locator('[data-act-edit]').count(), 1);
        assert.equal(await r2Card.locator('[data-act-delete]').count(), 1);

        // The new card is visible before its shared demo state has committed.
        await countIs(tab2, '.comment-card[aria-busy]', 0);
        const demoCheck = await tab2.evaluate(async key => {
          const state = JSON.parse(localStorage.getItem(key));
          const c1 = state.comments.find(c => c.title === 'Reviewer one note');
          const c2 = state.comments.find(c => c.title === 'Reviewer two note');
          const { demoFetch } = await import('./demo-adapter.mjs');
          const unauth = await demoFetch('./api/state');
          const login3 = await (await demoFetch('./api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'Reviewer Three', passcode: 'demo-reviewer' }),
          })).json();
          const crossPatch = await demoFetch(`./api/comments/${encodeURIComponent(c1.id)}`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${login3.token}`,
            },
            body: JSON.stringify({ title: 'Cross-reviewer overwrite attempt' }),
          });
          const ownerLogin = await (await demoFetch('./api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'Owner Check', passcode: 'demo-owner' }),
          })).json();
          const ownerCrossPatch = await demoFetch('./api/comments/d-eq-1', {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${ownerLogin.token}`,
            },
            body: JSON.stringify({ title: 'Owner cross-edit attempt' }),
          });
          return {
            id1: c1?.author?.id || null,
            id2: c2?.author?.id || null,
            id3: login3.currentActorId,
            unauthStatus: unauth.status,
            unauthCode: (await unauth.json()).code,
            crossStatus: crossPatch.status,
            crossCode: (await crossPatch.json()).code,
            ownerCrossStatus: ownerCrossPatch.status,
            ownerCrossCode: (await ownerCrossPatch.json()).code,
          };
        }, demoStorageKey);
        assert.ok(demoCheck.id1 && demoCheck.id2 && demoCheck.id3 &&
          new Set([demoCheck.id1, demoCheck.id2, demoCheck.id3, 'demo']).size === 4,
          `Expected distinct actorIds for separate demo logins: ${JSON.stringify(demoCheck)}`);
        assert.equal(demoCheck.unauthStatus, 401);
        assert.equal(demoCheck.unauthCode, 'ERR_UNAUTHORIZED');
        assert.equal(demoCheck.crossStatus, 403);
        assert.equal(demoCheck.crossCode, 'ERR_FORBIDDEN');
        assert.equal(demoCheck.ownerCrossStatus, 403);
        assert.equal(demoCheck.ownerCrossCode, 'ERR_FORBIDDEN');
      } finally {
        await tab3.close().catch(() => {});
        await tab2.close().catch(() => {});
      }
      assert.deepEqual(tabErrors, []);
    }, {viewport:{width:1440, height:900}});
    console.log('PASS demo passcode mode: per-tab session isolation, distinct actorIds, share links, Reviewer RBAC, reset to You/Owner, and #code= prefill');

    if (verifyDir) await capturePaperChecks(start + 'demo/', verifyDir);

    for (const [width, height] of [[1280,800], [1024,768], [900,700], [390,844]]) {
      await checkedPage(async page => {
        if (width === 390) {
          await page.addInitScript(() => {
            sessionStorage.setItem('fineleaf_gh_stars_v1', JSON.stringify({count:1240, at:Date.now()}));
          });
        }
        await page.goto(start + 'demo/');
        await visible(page, '#paper-stage');
        if (width === 1280) {
          await checkTopbarCentering(page, 'demo 1280x800');
          await checkMenuViewportBounds(page, 'demo 1280x800');
        }
        if (width === 390) {
          await visible(page, '#demo-github-stars');
          await textIs(page, '#demo-github-stars .gh-star-num', '1.2k');
          await noOverflow(page, workspace);
          await checkMenuViewportBounds(page, 'demo 390x844');
        }
        if (width > 900) {
          for (const selector of panes) await visible(page, selector);
          await visible(page, '#pdf-pages canvas');
          await visible(page, '#pdf-pages .pdf-highlight');
          if (width === 1280 || width === 1024) {
            await checkFlushPopover(page, `demo ${width}x${height}`);
            const checkNoTruncate = width === 1280;
            await checkSuggestionHeaderRow(page, 'd-attn-1', 'r-attn-3', {checkNoTruncate, label:`demo ${width}x${height} EN r-attn-3`});
            await checkSuggestionHeaderRow(page, 'd-attn-1', 'r-attn-1', {checkNoTruncate, label:`demo ${width}x${height} EN r-attn-1`});
            await page.locator('.comment-card[data-comment-id="d-attn-1"] [data-accept-source="r-attn-3"]').click();
            await page.locator('.comment-card[data-comment-id="d-attn-1"] [data-accept-source="r-attn-3"].is-on').waitFor();
            await page.waitForFunction(() => !document.querySelector('.comment-card[aria-busy="true"]'));
            await checkSuggestionHeaderRow(page, 'd-eq-1', 'r-eq-1', {checkNoTruncate, label:`demo ${width}x${height} EN r-eq-1`});
            await page.locator('#btn-lang').click();
            await checkSuggestionHeaderRow(page, 'd-attn-1', 'r-attn-3', {checkNoTruncate, label:`demo ${width}x${height} ZH r-attn-3`});
            await checkSuggestionHeaderRow(page, 'd-attn-1', 'r-attn-1', {checkNoTruncate, label:`demo ${width}x${height} ZH r-attn-1`});
            await page.locator('.comment-card[data-comment-id="d-attn-1"] [data-accept-source="r-attn-3"]').click();
            await page.locator('.comment-card[data-comment-id="d-attn-1"] [data-accept-source="r-attn-3"].is-on').waitFor();
            await page.waitForFunction(() => !document.querySelector('.comment-card[aria-busy="true"]'));
            await checkSuggestionHeaderRow(page, 'd-eq-1', 'r-eq-1', {checkNoTruncate, label:`demo ${width}x${height} ZH r-eq-1`});
            await page.locator('#btn-lang').click();
            await textIs(page, '#btn-toggle-notes', 'Notes');
          }
        } else {
          await visible(page, '#btn-mobile-comments');
          await page.locator('#btn-mobile-comments').click();
          await visible(page, '.mobile-sheet-open #margin-pane');
          if (width === 390) {
            await checkFlushPopover(page, 'demo mobile 390x844', {allowAbove:true});
            await visible(page, '.mobile-sheet-open #margin-pane');
            await page.locator('#btn-flush').click();
            await visible(page, '#flush-dialog[open]');
            await page.locator('#btn-close-sheet').click();
            await countIs(page, '#flush-dialog[open]', 0);
            await visible(page, '#btn-mobile-comments');
            await noOverflow(page, workspace);
          } else {
            await noOverflow(page, workspace);
            await page.locator('#btn-close-sheet').click();
            await visible(page, '#btn-mobile-comments');
          }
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
