import assert from 'node:assert/strict';
import { test } from 'node:test';
import { v3PageHtml } from './page.js';
import { recaptchaV3Service } from './service.js';

const KEY = '6Lcyqq8oAAAAAJE7eVJ3aZp_hnJcI6LgGdYD8lge';
const ok = (over: Record<string, unknown> = {}): boolean =>
  recaptchaV3Service.input.safeParse({ siteKey: KEY, domain: 'example.com', ...over }).success;

test('the input takes a site key, a domain and an optional action', () => {
  assert.equal(ok(), true);
  assert.equal(ok({ action: 'login/submit_1' }), true);
  assert.equal(ok({ domain: 'localhost' }), false);
  assert.equal(ok({ nope: 1 }), false);
});

test('nothing that could leave a string in the page is accepted', () => {
  for (const bad of ['"', '<', '\\', '\n', ' ', '']) assert.equal(ok({ action: bad }), false, JSON.stringify(bad));
  assert.equal(ok({ siteKey: KEY + '"' }), false);
});

test('the page loads the key and passes the action only when there is one', () => {
  assert.ok(v3PageHtml(KEY, 'login').includes('grecaptcha.execute("' + KEY + '", {"action":"login"})'));
  assert.ok(v3PageHtml(KEY).includes('grecaptcha.execute("' + KEY + '", {})'));
  assert.ok(v3PageHtml(KEY).includes('api.js?render=' + KEY));
});
