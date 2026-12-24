import cloudflare from './assets/cloudflare.svg';
import geetest from './assets/geetest.png';
import recaptcha from './assets/recaptcha.svg';
import hcaptcha from './assets/hcaptcha.svg';
import type { Status } from './api';

const DOCS = 'https://captain.udp.re';

export interface Challenge {
  name: string;
  logo?: string;
  about: string;
  docs?: string;
}

const CHALLENGES: Record<string, Challenge> = {
  'recaptcha-v2': {
    name: 'reCAPTCHA v2',
    logo: recaptcha,
    about: 'Clicks the checkbox and answers the image grids.',
    docs: DOCS + '/captchas/recaptcha-v2/'
  },
  'geetest-v4-slider': {
    name: 'GeeTest v4 slide',
    logo: geetest,
    about: 'Finds the gap and drags the puzzle piece into it.',
    docs: DOCS + '/captchas/geetest-v4-slider/'
  },
  'geetest-v4-slider-analysis': {
    name: 'Slide analysis',
    logo: geetest,
    about: 'Measures the slide distance in an image you send. Opens no browser.',
    docs: DOCS + '/captchas/slide-analysis/'
  },
  hcaptcha: {
    name: 'hCaptcha',
    logo: hcaptcha,
    about: 'Clicks the checkbox and answers the canvas grids.',
    docs: DOCS + '/captchas/hcaptcha/'
  },
  cloudflare: {
    name: 'Cloudflare challenge',
    logo: cloudflare,
    about: 'Opens the page and returns its clearance cookie.',
    docs: DOCS + '/captchas/cloudflare/'
  }
};

export const challenge = (id: string): Challenge => CHALLENGES[id] ?? { name: id, about: '' };

export const OUTCOME: Record<Status, { label: string; color: string; badge: 'info' | 'error' | 'warning' }> = {
  success: { label: 'Solved', color: 'var(--solved)', badge: 'info' },
  fail: { label: 'Not solved', color: 'var(--failed)', badge: 'error' },
  error: { label: 'Could not run', color: 'var(--errored)', badge: 'warning' }
};

const REASONS: Record<string, string> = {
  rounds_exhausted: 'Used every round',
  grid_stalled: 'The grid stopped changing',
  blocked: 'The captcha refused this address',
  no_grid: 'No image grid appeared',
  expired: 'The challenge expired',
  slide_no_target: 'The gap was not found',
  verify_rejected: 'The site rejected the token',
  model_unavailable: 'The model did not answer',
  widget_unavailable: 'The captcha did not load',
  proxy_unreachable: 'The proxy did not answer',
  queue_timeout: 'Waited too long in the queue',
  verify_unavailable: 'The site gave no verdict',
  verify_failed: 'The token check broke',
  teardown_failed: 'The browser did not close',
  cancelled: 'Cancelled',
  internal: 'Unexpected error'
};
export const reasonText = (reason: string | null | undefined): string => (reason ? (REASONS[reason] ?? reason) : '');

export const seconds = (ms: number | null | undefined): string => (ms == null ? 'None yet' : (ms / 1000).toFixed(1) + ' s');
export const usd = (value: number): string => '$' + value.toFixed(value === 0 ? 2 : value < 0.01 ? 5 : value < 1 ? 3 : 2);
export const when = (iso: string): string =>
  new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const count = (n: number): string => n.toLocaleString();
