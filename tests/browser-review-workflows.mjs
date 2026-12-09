import assert from 'node:assert/strict';

const paragraphs = [
  'The sample contains six groups.',
  'Each group received the same questionnaire.',
  'We scored the responses independently.',
  'Two reviewers checked each score.',
  'The appendix reports the raw scores.',
  'The analysis ends with a sensitivity check.',
];
const block = index => '#paper-body [data-block-id="methods-' + index + '"]';
const card = (page, title) => page.locator('.comment-card').filter({has: page.getByText(title, {exact: true})});
const settled = thread => thread.and(thread.page().locator('.comment-card:not([aria-busy])')).waitFor();

export async function checkReviewWorkflows({live, address, checkedPage, postNote, syncKey}) {
  async function scenario(name, run) {
    const server = await live('none');
    try {
      const origin = address(server);
      const response = await fetch(origin + '/api/sync/paper', {method: 'POST',
        headers: {'X-Sync-Key': syncKey, 'Content-Type': 'application/json'},
        body: JSON.stringify({paper_data: {title: 'Methods review', authors: 'Review team', affiliation: '',
          blocks: paragraphs.map((html, i) => ({id: 'methods-' + i, type: 'paragraph', html}))}})});
      assert.equal(response.status, 200, await response.text());
      const url = origin + '/?lang=en&panes=text,comments';
      await checkedPage(async page => {
        await page.goto(url);
        await page.locator(block(0)).waitFor();
        await run(page, url);
      }, {viewport: {width: 1440, height: 900}});
      console.log('PASS ' + name);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }

  await scenario('review six consecutive paragraphs, edit proposals, reply, filter and reload', async page => {
    for (const [i, phrase] of paragraphs.entries()) {
      const title = 'Methods note ' + i;
      const thread = await postNote(page, block(i), phrase, title, 'First proposal ' + i);
      await thread.locator('[data-act-edit]').click();
      await page.locator('#ed-suggestion').fill('Final wording ' + i);
      await page.locator('#editor-submit').click();
      await thread.getByText('Final wording ' + i, {exact: true}).waitFor();
      if (i % 2 === 0) {
        await thread.locator('[data-accept-source="root"]').click();
      } else {
        await thread.locator('[data-act-reply]').first().click();
        await thread.locator('[name=text]').fill('Please verify group ' + i);
        await thread.locator('form button[type=submit]').click();
      }
      await settled(thread);
    }
    await page.locator('#status-filter [data-status=accepted]').click();
    assert.equal(await page.locator('.comment-card').count(), 3);
    await page.locator('#status-filter [data-status=all]').click();
    await page.reload();
    for (const [i, original] of paragraphs.entries()) {
      const thread = card(page, 'Methods note ' + i);
      await thread.waitFor();
      const accepted = i % 2 === 0;
      assert.equal(await thread.evaluate(el => el.classList.contains('is-accepted')), accepted);
      assert.equal((await page.locator(block(i)).textContent()).trim(), accepted ? 'Final wording ' + i : original);
      if (!accepted) assert.equal(await thread.locator('.reply-item').count(), 1);
    }
  });

  await scenario('replace a four-paragraph span, reload the accepted preview, undo and edit again', async page => {
    await page.evaluate(([start, end]) => {
      const range = document.createRange();
      range.setStart(document.querySelector(start).firstChild, 'Each group '.length);
      range.setEnd(document.querySelector(end).firstChild, 'The appendix reports'.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    }, [block(1), block(4)]);
    await page.locator('#selection-btn').click();
    await page.locator('#ed-title').fill('Condense the methods');
    await page.locator('#ed-suggestion').fill('Revised protocol.');
    await page.locator('#editor-submit').click();
    const thread = card(page, 'Condense the methods');
    await settled(thread);
    const id = await thread.getAttribute('data-comment-id');
    const preview = page.locator('#paper-body .ann-accepted[data-comment-id="' + id + '"]').first();
    for (const wording of ['Revised protocol.', 'Second revision.']) {
      await thread.locator('[data-accept-source="root"]').click();
      await settled(thread);
      await page.reload();
      await preview.waitFor();
      assert.ok((await preview.textContent()).includes(wording));
      await thread.locator('.cc-title').click();
      await thread.locator('[data-accept-source="root"]').click();
      await settled(thread);
      await preview.waitFor({state: 'detached'});
      for (const [i, original] of paragraphs.entries()) {
        assert.equal(await page.locator(block(i)).textContent(), original);
      }
      if (wording === 'Revised protocol.') {
        await thread.locator('[data-act-edit]').click();
        await page.locator('#ed-suggestion').fill('Second revision.');
        await page.locator('#editor-submit').click();
        await thread.getByText('Second revision.', {exact: true}).waitFor();
      }
    }
  });

  await scenario('burst Accept and Undo on three independent threads, confirm in reverse order', async page => {
    const threads = [];
    for (let i = 0; i < 3; i++) {
      threads.push(await postNote(page, block(i), paragraphs[i], 'Burst ' + i, 'Revised ' + i));
    }
    await page.evaluate(() => {
      const transport = window.fetch;
      window.heldResponses = [];
      window.mutations = 0;
      window.fetch = async (...args) => {
        if (!String(args[0]).includes('api/comments/') || !args[1]?.method) return transport(...args);
        window.mutations++;
        const response = await transport(...args);
        await new Promise(resolve => window.heldResponses.push(resolve));
        return response;
      };
    });
    for (const [round, accepted] of [true, false].entries()) {
      for (const thread of threads) {
        await thread.locator('.cc-title').click();
        await thread.locator('[data-accept-source="root"]').evaluate(button => {
          for (let i = 0; i < 20; i++) button.click();
        });
      }
      await page.waitForFunction(() => window.heldResponses.length === 3);
      assert.equal(await page.locator('.comment-card[aria-busy]').count(), 3);
      assert.equal(await page.evaluate(() => window.mutations), (round + 1) * 3);
      for (const thread of threads) {
        assert.equal(await thread.evaluate(el => el.classList.contains('is-accepted')), accepted);
      }
      await page.evaluate(() => window.heldResponses.splice(0).reverse().forEach(confirm => confirm()));
      for (const thread of threads) await settled(thread);
    }
    await page.reload();
    await threads[0].waitFor();
    assert.equal(await page.locator('.comment-card.is-accepted').count(), 0);
    for (let i = 0; i < 3; i++) assert.equal(await page.locator(block(i)).textContent(), paragraphs[i]);
  });

  await scenario('two reviewers work on adjacent paragraphs while an inline reply draft is open', async (page, url) => {
    const first = await postNote(page, block(0), paragraphs[0], 'Sampling', 'Updated sample.');
    await first.locator('[data-act-reply]').first().click();
    await first.locator('[name=text]').fill('Keep the original denominator.');
    await checkedPage(async peer => {
      await peer.goto(url);
      await card(peer, 'Sampling').waitFor();
      const second = await postNote(peer, block(1), paragraphs[1], 'Questionnaire', 'Updated questionnaire.');
      await second.locator('[data-accept-source="root"]').click();
      await settled(second);
      await card(page, 'Questionnaire').and(page.locator('.is-accepted')).waitFor({timeout: 15000});
      assert.equal(await first.locator('[name=text]').inputValue(), 'Keep the original denominator.');
      await first.locator('form button[type=submit]').click();
      await settled(first);
      await card(peer, 'Sampling').getByText('Keep the original denominator.', {exact: true}).waitFor({state:'attached',timeout:15000});
      await peer.reload();
      await card(peer, 'Questionnaire').waitFor();
      assert.equal(await peer.locator(block(1)).textContent(), 'Updated questionnaire.');
      assert.equal(await card(peer, 'Sampling').locator('.reply-item').count(), 1);
    }, {viewport: {width: 1280, height: 800}});
  });
}
