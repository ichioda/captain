import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hcaptchaService } from './service.js';
import { escapeHtml, widgetPageHtml } from './page.js';
import { tileBox } from './dom.js';
import { GRID, GRID_LETTERS, GRID_PATTERN, gridFor, maxClicksFor } from './solve.js';

const KEY = '10000000-ffff-ffff-ffff-000000000001';
const parse = (over: Record<string, unknown>) =>
  hcaptchaService.input.safeParse({ siteKey: KEY, domain: 'accounts.hcaptcha.com', ...over });

test('a valid input parses and keeps the domain', () => {
  const r = parse({});
  assert.ok(r.success);
  assert.equal(r.data.domain, 'accounts.hcaptcha.com');
});

test('a bad siteKey is rejected without echoing it', () => {
  const r = parse({ siteKey: '"><script>alert(1)</script>', domain: undefined });
  assert.equal(r.success, false);
  assert.ok(!JSON.stringify(r.error?.issues).includes('script'));
});

test('an injected domain is rejected', () => {
  assert.equal(parse({ domain: 'hcaptcha.com\nCN = evil' }).success, false);
});

test('the url alias derives the domain', () => {
  const r = hcaptchaService.input.safeParse({ siteKey: KEY, url: 'https://Accounts.hcaptcha.com/page?x=1' });
  assert.ok(r.success);
  assert.equal(r.data.domain, 'accounts.hcaptcha.com');
  assert.equal('url' in r.data, false);
});

test('url and domain must agree, and one is required', () => {
  assert.equal(parse({ url: 'https://other.hcaptcha.com/' }).success, false);
  assert.equal(parse({ url: 'https://accounts.hcaptcha.com/' }).success, true);
  assert.equal(hcaptchaService.input.safeParse({ siteKey: KEY }).success, false);
});

test('widgetPageHtml escapes the site key and asks for English prompts', () => {
  assert.equal(escapeHtml(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;');
  assert.ok(!widgetPageHtml('"><b>').includes('"><b>'));
  assert.ok(widgetPageHtml(KEY).includes('hl=en'));
});

test('tileBox walks the canvas in reading order', () => {
  const canvas = { x: 100, y: 50, width: 300, height: 300 };
  assert.deepEqual(tileBox(canvas, 0), { x: 100, y: 50, width: 100, height: 100 });
  assert.deepEqual(tileBox(canvas, 4), { x: 200, y: 150, width: 100, height: 100 });
  assert.deepEqual(tileBox(canvas, 8), { x: 300, y: 250, width: 100, height: 100 });
});

test('the prompt decides how many clicks to make', () => {
  assert.equal(maxClicksFor('Click on the letter that is part of this group: ZAP'), 3);
  assert.equal(maxClicksFor('Click on the letter that is part of this group: HM'), 2);
  assert.equal(maxClicksFor('Click on the TWO icons that do not follow the pattern'), 2);
  assert.equal(maxClicksFor('Find the FOUR identical shapes'), 4);
  assert.equal(maxClicksFor('Find the icon with a different pattern of movement'), 1);
  assert.equal(maxClicksFor('Click on all the things in a coffee shop'), 9);
});

test('each challenge family gets the board it is drawn on', () => {
  assert.equal(gridFor('Click on the letter that is part of this group: ZAP'), GRID_LETTERS);
  assert.equal(gridFor('Click on the TWO icons that do not follow the pattern'), GRID_PATTERN);
  assert.equal(gridFor('Find the icon with a different pattern of movement'), GRID_PATTERN);
  assert.equal(gridFor('Click on all the things in a coffee shop'), GRID);
});
