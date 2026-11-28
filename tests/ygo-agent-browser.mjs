import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {enterLab} from './browser-entry.mjs';

const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH || (process.platform === 'win32' ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : undefined),
});
const presetIds = ['ygo-agent-swordsoul', 'ygo-agent-labrynth'];
const options = (page, id) => page.locator(`#${id} option`).evaluateAll(items => items.map(option => option.value));

try {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({viewport:{width,height:844},isMobile:width === 390,acceptDownloads:true});
    const errors = [];
    let modelRequests = 0;
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (request.url().endsWith('/ygo-agent-v01.tflite')) modelRequests++; });
    await page.addInitScript(() => {
      const random = Crypto.prototype.getRandomValues;
      Crypto.prototype.getRandomValues = function(values) {
        if (values instanceof Uint32Array && values.length === 4) {
          values.set([49,122,455,788]);
          return values;
        }
        return random.call(this, values);
      };
    });
    await enterLab(page);
    await page.locator('#start-practice:enabled').waitFor({timeout:45000});
    const normalDeck = await page.locator('#practice-deck').inputValue();
    const localDecks = await options(page, 'local-deck');
    const toggle = page.locator('#trained-opponent');
    await toggle.check();
    assert.deepEqual(await options(page, 'practice-deck'), presetIds);
    assert.deepEqual(await options(page, 'bot-deck'), presetIds);
    assert.deepEqual(await options(page, 'local-deck'), localDecks);
    await toggle.uncheck();
    assert.equal(await page.locator('#practice-deck').inputValue(), normalDeck);
    await toggle.check();
    await page.locator('#turn-order').selectOption('second');
    assert.equal(modelRequests, 0);
    await page.locator('#start-practice').click();
    await page.getByText('YGO AGENT',{exact:true}).waitFor({timeout:130000});
    await page.waitForFunction(() => Number(document.querySelector('#agent-review')?.dataset.modelDecisions) > 0, null, {timeout:25000});
    if (width === 390 && await page.locator('#mobile-panel-toggle').getAttribute('aria-expanded') === 'false') {
      await page.locator('#mobile-panel-toggle').click();
    }
    await page.locator('#evaluation-tab').click();
    const pendingDownload = page.waitForEvent('download');
    await page.getByRole('button',{name:'Export review',exact:true}).click();
    const stream = await (await pendingDownload).createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const review = JSON.parse(Buffer.concat(chunks));
    assert.equal(review.agent.checkpoint, '0546_26550M');
    assert.ok(review.agent.modelDecisions > 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.deepEqual(errors, []);
    console.log(`${width}px: YGO Agent chose a legal move and Practice Review exported its coverage.`);
    await page.close();
  }
} finally {
  await browser.close();
}
