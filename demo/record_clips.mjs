import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { launchChromium, serveSite, site, sitePrefix } from './browser.mjs';

const ffmpeg = process.env.FFMPEG || '/usr/bin/ffmpeg';
const run = promisify(execFile);
const viewport = {width: 1280, height: 760};
const duration = 6.5;
const media = join(site, 'media');
const attentionLink = '#toc-nav a[href="#subsubsec-3.2.1"]';
const resultsLink = '#toc-nav a[href="#subsec-6.1"]';
const attention = '#paper-body [data-block-id="p-subsubsec-3.2.1-1"]';
const resultThread = '.comment-card[data-comment-id="d-res-1"]';
const acceptButton = '[data-accept-source="r-res-2"]';

function installCursor() {
  const style = document.createElement('style');
  style.textContent = `
    #demo-ribbon { display: none !important; }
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
    element.style.transform = `translate3d(${event.clientX}px, ${event.clientY}px, 0)`;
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
  async function moveTo(endX, endY, ms = 420) {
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

async function scrollFrom(page, delta, frames = 18) {
  // Dispatch real wheel input so the PDF pane follows the app's normal scroll sync.
  for (let frame = 0; frame < frames; frame++) {
    const portion = t => (1 - Math.cos(Math.PI * t)) / 2;
    const distance = delta * (portion((frame + 1) / frames) - portion(frame / frames));
    await page.mouse.wheel(0, distance);
    await pause(23);
  }
}

async function jump(page, link, blockId) {
  await page.locator(link).click();
  await page.locator(`#pdf-pages .pdf-highlight[data-block-id="${blockId}"]`).first().waitFor();
  await pause(400);
}

async function centerInPane(locator) {
  await locator.evaluate(el => el.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'}));
}

const clips = [
  {
    name: 'Read & Sync',
    start: [148, 104],
    async act(page, cursor, poster) {
      await cursor.click(page.locator(attentionLink), 550);
      await page.locator('.pdf-page:has(canvas) .pdf-highlight[data-block-id="eq-1"]').first().waitFor();
      await pause(750);
      await cursor.moveTo(863, 478, 530);
      await poster();
      await pause(650);
      await scrollFrom(page, 355);
      await page.locator('#figure-2').scrollIntoViewIfNeeded();
      await page.locator('#figure-2 img').first().evaluate(img => img.decode());
      await pause(700);
    },
  },
  {
    name: 'Annotate',
    start: [489, 139],
    prepare: page => jump(page, attentionLink, 'eq-1'),
    async act(page, cursor, poster) {
      const phrase = 'The input consists';
      const bounds = await phraseBounds(page.locator(attention), phrase);
      await cursor.moveTo(...bounds.start);
      await page.mouse.down();
      await pause(140);
      await cursor.moveTo(...bounds.end, 570);
      await page.mouse.up();
      assert.equal(await page.evaluate(() => getSelection().toString()), phrase);
      await pause(220);
      await cursor.click(page.locator('#selection-btn'), 280);
      await page.locator('#ed-title').fill('Clarify the input shapes');
      const comment = page.locator('#ed-instruction');
      await comment.pressSequentially('Name the dimensions of queries, keys, and values.', {delay: 11});
      await page.locator('#ed-suggestion').fill('Queries and keys have dimension $d_k$, and values have dimension $d_v$.');
      await pause(480);
      await cursor.click(page.locator('#editor-submit'), 480);
      const card = page.locator('.comment-card').filter({hasText: 'Clarify the input shapes'});
      await card.waitFor();
      const id = await card.getAttribute('data-comment-id');
      await page.locator(`#paper-body mark[data-comment-id="${id}"]`).waitFor();
      await centerInPane(card);
      await pause(450);
      await poster();
    },
  },
  {
    name: 'Discuss',
    start: [1152, 119],
    async prepare(page) {
      await jump(page, resultsLink, 'subsec-6.1');
      await centerInPane(page.locator(resultThread));
    },
    async act(page, cursor, poster) {
      const thread = page.locator(resultThread);
      await cursor.click(thread.locator('.cc-title'), 530, 0.4);
      await thread.locator('.cc-replies').getByText('Alice', {exact: true}).waitFor();
      await thread.locator('.cc-replies').getByText('Codex', {exact: true}).waitFor();
      await pause(430);
      await centerInPane(thread.locator('.cc-replies'));
      await pause(320);
      await poster();
      await cursor.click(thread.locator('.cc-actions [data-act-reply]'), 350);
      const text = thread.locator('textarea[name="text"]');
      await cursor.aim(text, 240);
      const reply = 'Confirmed against Table 2. Ready to apply.';
      await text.pressSequentially(reply, {delay: 16});
      await cursor.click(thread.getByRole('button', {name: 'Send', exact: true}), 360);
      await thread.getByText(reply, {exact: true}).waitFor();
      await centerInPane(thread.getByText(reply, {exact: true}));
    },
  },
  {
    name: 'Preview',
    start: [1174, 115],
    async prepare(page) {
      await jump(page, resultsLink, 'subsec-6.1');
      const thread = page.locator(resultThread);
      await thread.locator('.cc-title').click();
      await pause(570);
      await centerInPane(thread.locator(acceptButton));
    },
    async act(page, cursor, poster) {
      await cursor.click(page.locator(resultThread).locator(acceptButton), 580);
      const replacement = page.locator('#paper-body .ann-accepted[data-comment-id="d-res-1"] .katex')
        .filter({hasText: '41.8'});
      await replacement.waitFor();
      assert.ok(await replacement.evaluate(el => {
        const box = el.getBoundingClientRect(), pane = document.getElementById('paper-stage').getBoundingClientRect();
        return box.top >= pane.top && box.bottom <= pane.bottom;
      }), 'The accepted score must appear in the paper viewport.');
      await pause(700);
      await poster();
      await pause(650);
      await cursor.click(page.locator('#btn-history'), 650);
      const diff = page.locator('#accepted-list [data-jump="d-res-1"] .diff-new').filter({hasText: '41.8'});
      await diff.waitFor();
      await centerInPane(diff);
    },
  },
];

async function record(browser, url, clip, step, scratch) {
  const context = await browser.newContext({
    viewport, deviceScaleFactor: 1, locale: 'en-US',
    recordVideo: {dir: scratch, size: viewport},
  });
  let video, start;
  const png = join(scratch, `step-${step}.png`);
  const mp4 = join(scratch, `step-${step}.mp4`);
  try {
    await context.addInitScript(() => {
      // Use the app's normal saved pane widths to give discussion room at 1280 px.
      localStorage.setItem('fineleaf_layout_v1', JSON.stringify({sizes: {
        'desktop-toc-pdf-text-notes': {toc: 155, pdf: 280, text: 494, notes: 330},
      }}));
    });
    const recordingStarted = performance.now();
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    video = page.video();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text());
    });
    page.on('response', response => {
      if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
    });
    await page.goto(url);
    await page.addStyleTag({content:'#demo-ribbon {display:none !important}'});
    await page.locator('#pdf-pages canvas').first().waitFor();
    await page.locator('#pdf-pages .pdf-highlight').first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    await clip.prepare?.(page);
    await page.evaluate(installCursor);
    const cursor = pointer(page);
    await cursor.moveTo(...clip.start, 0);
    await pause(200);
    start = (performance.now() - recordingStarted) / 1000;
    const actionStarted = performance.now();
    await pause(430);
    await clip.act(page, cursor, () => page.screenshot({path: png}));
    await pause(Math.max(950, duration * 1000 - (performance.now() - actionStarted) + 250));
    assert.deepEqual(errors, [], 'Unexpected browser errors during capture');
  } finally {
    await context.close();
  }
  await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-ss', start.toFixed(3), '-i', await video.path(),
    '-t', duration.toString(), '-vf', 'scale=1280:-2', '-r', '30', '-an',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-crf', '22',
    '-threads', '2', mp4,
  ]);
  console.log(`Recorded step ${step} (${clip.name})`);
}

if (!existsSync(join(site, 'demo', 'paper.pdf'))) throw Error('Run npm run build:demo before recording.');
await mkdir(media, {recursive: true});
const scratch = await mkdtemp(join(media, '.recording-'));
try {
  const browser = await launchChromium();
  try {
    const server = await serveSite();
    try {
      const url = `http://127.0.0.1:${server.address().port}${sitePrefix}demo/?lang=en`;
      for (const [index, clip] of clips.entries()) await record(browser, url, clip, index + 1, scratch);
    } finally {
      await new Promise(done => server.close(done));
    }
  } finally {
    await browser.close();
  }
  for (const [index] of clips.entries()) {
    for (const extension of ['mp4', 'png']) {
      const file = `step-${index + 1}.${extension}`;
      await rename(join(scratch, file), join(media, file));
    }
  }
} finally {
  await rm(scratch, {recursive: true, force: true});
}
