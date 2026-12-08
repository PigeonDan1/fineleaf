import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { link, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { launchChromium, serveSite, site, sitePrefix } from './browser.mjs';

const ffmpeg = process.env.FFMPEG || '/usr/bin/ffmpeg';
const run = promisify(execFile);
const viewport = {width: 1920, height: 1140};
const zoom = 1.25;
const fps = 30;
const duration = 11.5;
const media = join(site, 'media');
const cliArgs = process.argv.slice(2);
const previewOnly = cliArgs.includes('--preview-only');
const themeFlagIndex = cliArgs.indexOf('--theme');
const themeMode = themeFlagIndex >= 0 ? cliArgs[themeFlagIndex + 1] : 'both';
if (!['light', 'dark', 'both'].includes(themeMode)) {
  throw Error(`Unsupported --theme value: ${themeMode}. Expected light, dark, or both.`);
}
const themes = themeMode === 'both' ? ['light', 'dark'] : [themeMode];
const attentionLink = '#toc-nav a[href="#subsubsec-3.2.1"]';
const attention = '#paper-body [data-block-id="p-subsubsec-3.2.1-1"]';
const card = id => `.comment-card[data-comment-id="${id}"]`;
const acceptButton = '[data-accept-source="r-eq-1"]';
const acceptedEquation = '#eq-1 .paper-eq-body.ann-accepted';

function installCursor(zoom) {
  const style = document.createElement('style');
  style.textContent = `
    * { cursor: none !important; }
    .recording-cursor, .recording-ripple {
      box-sizing: border-box;
      position: fixed;
      z-index: 99999;
      pointer-events: none;
      width: 18px;
      height: 18px;
      border-radius: 50%;
      left: 0;
      top: 0;
    }
    .recording-cursor {
      border: 2.5px solid white;
      background: rgba(37, 99, 235, 0.85);
      box-shadow: 0 2px 10px rgba(15, 23, 42, 0.28);
      translate: -50% -50%;
      transition: scale 80ms ease-out;
    }
    .recording-cursor.pressed { scale: 0.82; }
    .recording-ripple { border: 2px solid rgba(37, 99, 235, 0.85); translate: -50% -50%; }
  `;
  const dot = document.createElement('div');
  dot.className = 'recording-cursor';
  dot.setAttribute('aria-hidden', 'true');
  dot.hidden = true;
  document.head.append(style);
  document.body.append(dot);
  function position(element, event) {
    element.style.transform = `translate3d(${event.clientX / zoom}px, ${event.clientY / zoom}px, 0)`;
  }
  document.addEventListener('pointermove', event => {
    position(dot, event);
    dot.hidden = false;
  }, true);
  document.addEventListener('pointerdown', event => {
    dot.classList.add('pressed');
    const ripple = document.createElement('div');
    ripple.className = 'recording-ripple';
    ripple.setAttribute('aria-hidden', 'true');
    position(ripple, event);
    document.body.append(ripple);
    const animation = ripple.animate([{scale: 0.8, opacity: 1}, {scale: 2.6, opacity: 0}],
      {duration: 240, easing: 'ease-out'});
    animation.onfinish = () => ripple.remove();
  }, true);
  document.addEventListener('pointerup', () => dot.classList.remove('pressed'), true);
}

function pointer(page) {
  let x = 0, y = 0;
  async function moveTo(endX, endY, ms = 700) {
    const fromX = x, fromY = y;
    const start = performance.now();
    for (let progress = 0; progress < 1;) {
      progress = ms ? Math.min(1, (performance.now() - start) / ms) : 1;
      const eased = progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2;
      await page.mouse.move(fromX + (endX - fromX) * eased, fromY + (endY - fromY) * eased);
      if (progress < 1) await pause(12);
    }
    x = endX;
    y = endY;
  }
  async function aim(target, ms, xFraction = 0.5) {
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    assert.ok(box, 'Cursor target must be visible');
    await moveTo(box.x + box.width * xFraction, box.y + box.height / 2, ms);
  }
  async function click(target, ms, xFraction) {
    await aim(target, ms, xFraction);
    await page.mouse.down();
    await pause(95);
    await page.mouse.up();
  }
  return {moveTo, aim, click};
}

async function phraseBounds(block, phrase) {
  return block.evaluate((element, phrase) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const start = node.data.indexOf(phrase);
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + phrase.length);
      const rects = range.getClientRects();
      const first = rects[0], last = rects[rects.length - 1];
      return {start: [first.left + 0.5, first.y + first.height / 2],
        end: [last.right - 0.5, last.y + last.height / 2]};
    }
    throw Error('Selection text was not found: ' + phrase);
  }, phrase);
}

async function waitForPdfHighlight(page, id) {
  await page.waitForFunction(id => {
    const pane = document.getElementById('pdf-pane').getBoundingClientRect();
    const selector = `.pdf-page:has(canvas) .pdf-highlight[data-block-id="${id}"]`;
    return [...document.querySelectorAll(selector)].some(highlight => {
      const {top, bottom} = highlight.getBoundingClientRect();
      return top >= pane.top && bottom <= pane.bottom;
    });
  }, id);
}

async function jumpToAttention(page) {
  await page.locator(attentionLink).click();
  await waitForPdfHighlight(page, 'eq-1');
  await pause(650);
}

async function scrollTo(locator, paneSelector, inset, duration = 0) {
  await locator.evaluate((target, {paneSelector, inset, duration}) => {
    const pane = document.querySelector(paneSelector);
    const from = pane.scrollTop;
    const delta = (target.getBoundingClientRect().top - pane.getBoundingClientRect().top - inset)
      / Number(getComputedStyle(document.documentElement).zoom);
    const to = Math.max(0, Math.min(from + delta, pane.scrollHeight - pane.clientHeight));
    if (!duration) {
      pane.scrollTo({top:to, behavior:'instant'});
      return;
    }
    return new Promise(resolve => {
      const start = performance.now();
      function frame(now) {
        const progress = Math.min(1, (now - start) / duration);
        const eased = (1 - Math.cos(Math.PI * progress)) / 2;
        pane.scrollTo({top:from + (to - from) * eased, behavior:'instant'});
        if (progress === 1) resolve();
        else requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });
  }, {paneSelector, inset, duration});
}

async function verifyFonts(page, session) {
  await page.evaluate(() => document.fonts.ready);
  await session.send('DOM.enable');
  await session.send('CSS.enable');
  const {root} = await session.send('DOM.getDocument');
  for (const [selector, family] of [
    ['.toc-item', 'TeX Gyre Heros'],
    ['.paper-p', 'Source Serif 4'],
    ['.cc-title', 'TeX Gyre Heros'],
  ]) {
    const {nodeId} = await session.send('DOM.querySelector', {nodeId:root.nodeId, selector});
    const {fonts} = await session.send('CSS.getPlatformFontsForNode', {nodeId});
    const families = fonts.filter(font => font.glyphCount > 0).map(font => font.familyName);
    assert.ok(families.some(name => name === family || name.startsWith(family + ' (')),
      `${selector} must use ${family}. Chromium reported ${families.join(', ')}.`);
    assert.ok(families.every(name => !name.includes('DejaVu')), `${selector} uses DejaVu.`);
  }
}

const clips = [
  {
    name: 'Read & Sync',
    start: [225, 180],
    async act(page, cursor, poster) {
      await cursor.click(page.locator(attentionLink), 850);
      await waitForPdfHighlight(page, 'eq-1');
      await pause(1550);
      await poster();
      const paper = await page.locator('#paper-stage').boundingBox();
      await cursor.moveTo(paper.x + paper.width * 0.75, paper.y + paper.height * 0.6, 820);
      await scrollTo(page.locator('#table-1'), '#paper-stage', 160, 2900);
      await waitForPdfHighlight(page, 'table-1');
      await pause(1650);
    },
  },
  {
    name: 'Annotate',
    start: [760, 340],
    prepare: jumpToAttention,
    async act(page, cursor, poster) {
      const phrase = 'The input consists';
      const bounds = await phraseBounds(page.locator(attention), phrase);
      await cursor.moveTo(...bounds.start, 700);
      await page.mouse.down();
      await cursor.moveTo(...bounds.end, 790);
      await page.mouse.up();
      assert.equal(await page.evaluate(() => getSelection().toString()), phrase);
      await pause(1250);
      await cursor.click(page.locator('#selection-btn'), 650);
      await page.locator('#ed-title').pressSequentially('Clarify input shapes', {delay:30});
      await page.locator('#ed-instruction').pressSequentially('Name each dimension.', {delay:30});
      await page.locator('#ed-suggestion').pressSequentially('Keys use $d_k$ and values use $d_v$.', {delay:30});
      const preview = page.locator('#ed-preview-box .katex');
      await preview.nth(1).waitFor();
      await pause(1450);
      await cursor.click(page.locator('#editor-submit'), 650);
      const posted = page.locator('.comment-card').filter({hasText:'Clarify input shapes'});
      await posted.waitFor();
      const id = await posted.getAttribute('data-comment-id');
      await page.locator(`#paper-body mark[data-comment-id="${id}"]`).waitFor();
      await scrollTo(posted, '#margin-canvas', 50);
      await pause(1250);
      await poster();
    },
  },
  {
    name: 'Discuss',
    start: [1600, 240],
    async prepare(page) {
      await jumpToAttention(page);
      await scrollTo(page.locator(card('d-attn-1')), '#margin-canvas', 110);
    },
    async act(page, cursor, poster) {
      const thread = page.locator(card('d-attn-1'));
      await cursor.click(thread.locator('.cc-title'), 750);
      await thread.locator('.cc-quote .katex').waitFor();
      assert.equal(await thread.locator('.reply-item').count(), 3);
      await pause(650);
      await scrollTo(thread, '#margin-canvas', 25, 700);
      await pause(1250);
      await poster();
      const replies = thread.locator('.cc-replies');
      await scrollTo(replies, '#margin-canvas', 30, 850);
      await pause(1400);
      await cursor.click(replies.getByRole('button', {name:'Reply', exact:true}), 650);
      await thread.locator('textarea[name="text"]').pressSequentially('The shorter wording works.', {delay:32});
      await cursor.click(thread.getByRole('button', {name:'Send', exact:true}), 700);
      const posted = thread.getByText('The shorter wording works.', {exact:true});
      await posted.waitFor();
      await scrollTo(replies, '#margin-canvas', 25, 650);
      await pause(1500);
    },
  },
  {
    name: 'Preview',
    start: [1530, 320],
    async prepare(page) {
      await jumpToAttention(page);
      const thread = page.locator(card('d-eq-1'));
      await thread.locator('.cc-title').click();
      await thread.locator('.cc-suggestion .katex-display').waitFor();
      await pause(650);
      await scrollTo(thread, '#margin-canvas', 25);
    },
    async act(page, cursor, poster, theme = 'light') {
      await pause(1450);
      await cursor.click(page.locator(acceptButton), 850);
      const replacement = page.locator(acceptedEquation);
      await replacement.locator('.katex-display').waitFor();
      assert.equal(await page.locator('#eq-1 .paper-eq-num').innerText(), '(1)');
      const expectedColor = theme === 'dark' ? 'rgb(167, 243, 208)' : 'rgb(6, 78, 59)';
      assert.equal(await replacement.evaluate(el => getComputedStyle(el).color), expectedColor);
      assert.ok(await replacement.evaluate(el => {
        const box = el.getBoundingClientRect(), pane = document.getElementById('paper-stage').getBoundingClientRect();
        return box.top >= pane.top && box.bottom <= pane.bottom;
      }), 'The accepted equation must appear inside the paper viewport.');
      await pause(1600);
      await poster();
      await cursor.click(page.locator('#btn-history'), 900);
      await page.locator('#accepted-list [data-jump="d-abs-1"] .diff-new').waitFor();
      await page.locator('#accepted-list [data-jump="d-eq-1"] .diff-new .katex-display').waitFor();
      await pause(1600);
    },
  },
];

async function captureFrames(session, directory, act) {
  const frames = [];
  const pending = [];
  let dimensions, frameError;
  let firstFrame;
  const ready = new Promise(resolve => { firstFrame = resolve; });
  const onFrame = ({data, metadata, sessionId}) => {
    const file = `frame-${frames.length}.png`;
    frames.push({file, timestamp:metadata.timestamp});
    const png = Buffer.from(data, 'base64');
    dimensions ??= [png.readUInt32BE(16), png.readUInt32BE(20)];
    pending.push(Promise.all([
      writeFile(join(directory, file), png),
      session.send('Page.screencastFrameAck', {sessionId}),
    ]).catch(error => { frameError ??= error; }));
    firstFrame();
  };
  session.on('Page.screencastFrame', onFrame);
  await session.send('Page.startScreencast', {format:'png'});
  let elapsed, started;
  try {
    let timeout;
    try {
      await Promise.race([ready, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(Error('Chromium did not send a screencast frame.')), 7000);
      })]);
    } finally {
      clearTimeout(timeout);
    }
    const start = performance.now();
    started = Date.now() / 1000;
    await act();
    await pause(Math.max(0, duration * 1000 - (performance.now() - start)));
    elapsed = (performance.now() - start) / 1000;
  } finally {
    await session.send('Page.stopScreencast');
    session.off('Page.screencastFrame', onFrame);
    await Promise.all(pending);
    if (frameError) throw frameError;
  }

  assert.ok(elapsed <= 12.2, `Recording took ${elapsed.toFixed(2)} seconds.`);
  const totalFrames = Math.ceil(elapsed * fps);
  const timeline = new Map([[0, frames[0].file]]);
  for (const {file, timestamp} of frames) {
    const frameNumber = Math.max(0, Math.round((timestamp - started) * fps));
    if (frameNumber < totalFrames) timeline.set(frameNumber, file);
  }
  assert.deepEqual(dimensions, [viewport.width, viewport.height], 'Unexpected screencast resolution');
  // Hold the most recent frame during each idle interval, including the ending pause.
  const numberedFrames = [];
  let file;
  for (let index = 0; index < totalFrames; index++) {
    file = timeline.get(index) ?? file;
    numberedFrames.push(link(join(directory, file), join(directory, `output-${index}.png`)));
  }
  await Promise.all(numberedFrames);
  console.log(`  Captured ${frames.length} PNG frames over ${elapsed.toFixed(2)}s`);
  return totalFrames;
}

async function openWorkspace(browser, url, contextOptions, captureZoom = 1, {
  sizes = {toc:175, pdf:360, text:620, notes:365},
  fitPdfWidth = true,
  theme = 'light',
} = {}) {
  const context = await browser.newContext({locale:'en-US', colorScheme: theme, ...contextOptions});
  try {
    await context.addInitScript(({sizes, theme}) => {
      localStorage.setItem('fineleaf_theme_v1', theme);
      localStorage.setItem('fineleaf_layout_v1', JSON.stringify({sizes:{
        'desktop-toc-pdf-text-notes': sizes,
      }}));
    }, {sizes, theme});
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text());
    });
    page.on('response', response => {
      if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
    });
    await page.goto(url);
    await page.addStyleTag({content:`
      html { zoom: ${captureZoom}; }
      .app-shell { height: 100%; }
      /* The custom scroll thumbs use viewport coordinates and shift under capture zoom. */
      #demo-ribbon, .scroll-thumb { display: none !important; }
    `});
    if (fitPdfWidth) {
      // Use the full PDF page width for the fixed recording layout.
      await page.locator('#pdf-fit-width').evaluate(button => button.click());
    }
    await page.locator('#pdf-pages canvas').first().waitFor();
    await page.locator('#pdf-pages .pdf-highlight').first().waitFor();
    const session = await context.newCDPSession(page);
    await verifyFonts(page, session);
    return {context, page, session, errors};
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function record(browser, url, clip, step, scratch, theme = 'light') {
  const suffix = theme === 'dark' ? '-dark' : '';
  const directory = join(scratch, `frames-${step}${suffix}`);
  await mkdir(directory);
  const {context, page, session, errors} = await openWorkspace(browser, url, {viewport}, zoom, {theme});
  const mp4 = join(scratch, `step-${step}${suffix}.mp4`);
  let totalFrames;
  try {
    await clip.prepare?.(page);
    await page.evaluate(installCursor, zoom);
    const cursor = pointer(page);
    await cursor.moveTo(...clip.start, 0);
    const poster = () => page.screenshot({path:join(scratch, `step-${step}${suffix}.png`)});
    totalFrames = await captureFrames(session, directory, async () => {
      await pause(550);
      await clip.act(page, cursor, poster, theme);
    });
    assert.deepEqual(errors, [], 'Unexpected browser errors during capture');
  } finally {
    await context.close();
  }
  await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-framerate', String(fps), '-start_number', '0',
    '-i', join(directory, 'output-%d.png'), '-frames:v', String(totalFrames), '-an', '-c:v', 'libx264', '-preset', 'slow', '-crf', '17',
    '-maxrate', '2100k', '-bufsize', '1800k', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', '-threads', '2', mp4,
  ]);
  await rm(directory, {recursive:true});
  console.log(`Recorded step ${step} [${theme}] (${clip.name})`);
}

async function capturePreview(browser, url, scratch, theme = 'light') {
  const suffix = theme === 'dark' ? '-dark' : '';
  const {context, page, errors} = await openWorkspace(browser, url, {
    viewport, deviceScaleFactor:2,
  }, 1, {
    sizes: {toc:205, pdf:554, text:720, notes:420},
    fitPdfWidth: false,
    theme,
  });
  try {
    const toolbar = page.locator('#pdf-toolbar');
    await toolbar.waitFor({state:'visible'});
    assert.equal(await page.locator('#pdf-zoom').inputValue(), '135%');
    assert.equal(await page.locator('#pdf-lock-horizontal').getAttribute('aria-pressed'), 'true');
    await page.locator('#toc-nav a[href="#subsec-6.1"]').click();
    await waitForPdfHighlight(page, 'p-subsec-6.1-2');
    const thread = page.locator(card('d-res-1'));
    const quoteMath = thread.locator('.cc-quote .katex').first();
    await thread.locator('.cc-title').click();
    await quoteMath.waitFor();
    await pause(650);
    await scrollTo(thread, '#margin-canvas', 20);
    const table = page.locator('#table-2');
    await scrollTo(table, '#paper-stage', 16);
    await waitForPdfHighlight(page, 'p-subsec-6.1-2');
    await toolbar.hover();
    await pause(300);
    const sentence = await page.locator('#paper-body [data-comment-id="d-res-1"]').all();
    assert.ok(sentence.length, 'The preview must show the highlighted Section 6.1 sentence.');
    for (const [paneSelector, locators] of [
      ['#paper-stage', [table, ...sentence]],
      ['#margin-canvas', [thread, thread.locator('.cc-head .cc-author-ai'), quoteMath,
        thread.locator('[data-accept-source="r-res-2"]')]],
    ]) {
      const pane = await page.locator(paneSelector).boundingBox();
      assert.ok(pane, `The preview must show ${paneSelector}.`);
      for (const locator of locators) {
        const box = await locator.boundingBox();
        assert.ok(box && box.x >= Math.max(0, pane.x) && box.y >= Math.max(0, pane.y) &&
          box.x + box.width <= Math.min(viewport.width, pane.x + pane.width) &&
          box.y + box.height <= Math.min(viewport.height, pane.y + pane.height),
          `The preview must show ${locator} fully inside ${paneSelector}: ${JSON.stringify({box, pane})}.`);
      }
    }
    const retina = join(scratch, `preview${suffix}-retina.png`);
    await page.screenshot({path:retina});
    await run(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-i', retina,
      '-vf', `scale=${viewport.width}:${viewport.height}:flags=lanczos`, '-frames:v', '1', '-threads', '1',
      join(scratch, `preview${suffix}.png`),
    ]);
    assert.deepEqual(errors, [], 'Unexpected browser errors during preview capture');
  } finally {
    await context.close();
  }
}

if (!existsSync(join(site, 'demo', 'paper.pdf'))) throw Error('Run npm run build:demo before recording.');
const clipsToRecord = previewOnly ? [] : clips;
if (!previewOnly) await mkdir(media, {recursive: true});
const scratch = await mkdtemp(join(previewOnly ? site : media, '.recording-'));
try {
  const browser = await launchChromium();
  try {
    const server = await serveSite();
    try {
      const url = `http://127.0.0.1:${server.address().port}${sitePrefix}demo/?lang=en`;
      for (const theme of themes) {
        for (const [index, clip] of clipsToRecord.entries()) await record(browser, url, clip, index + 1, scratch, theme);
        await capturePreview(browser, url, scratch, theme);
      }
    } finally {
      await new Promise(done => server.close(done));
    }
  } finally {
    await browser.close();
  }
  for (const theme of themes) {
    const suffix = theme === 'dark' ? '-dark' : '';
    for (const [index] of clipsToRecord.entries()) {
      for (const extension of ['mp4', 'png']) {
        const file = `step-${index + 1}${suffix}.${extension}`;
        await rename(join(scratch, file), join(media, file));
      }
    }
    await rename(join(scratch, `preview${suffix}.png`), resolve(site, `../docs/assets/preview${suffix}.png`));
  }
} finally {
  await rm(scratch, {recursive: true, force: true});
}
