import { startWidgetProxy } from './dist/core/proxy.js';
import { openWidgetPage, clickCheckbox, widgetPageHtml } from './dist/services/hcaptcha/page.js';
import { findChallengeFrame, canvasBox, canvasImage, readPrompt } from './dist/services/hcaptcha/dom.js';
import { contentOf } from './dist/services/hcaptcha/solve.js';
import sharp from 'sharp';
for (let t=1;t<=6;t++) {
  const proxy = await startWidgetProxy({ targetHost: 'accounts.hcaptcha.com', page: widgetPageHtml('a5f74b19-9e45-40e0-b45d-47ff91b7a6c2'), port: 0, certDir: '/tmp/hcap-certs' });
  const w = await openWidgetPage({ targetHost: 'accounts.hcaptcha.com', proxyPort: proxy.port, headless: false, timeoutMs: 30000 });
  await new Promise(r=>setTimeout(r,2500)); await clickCheckbox(w.page);
  let f=null; for (let i=0;i<30;i++){ f = await findChallengeFrame(w.page); if (f) break; await new Promise(r=>setTimeout(r,300)); }
  if (f) {
    await new Promise(r=>setTimeout(r,2500));
    const b = await canvasBox(f); const img = await canvasImage(f); const m = await sharp(img).metadata();
    console.log('prompt', JSON.stringify(await readPrompt(f)));
    console.log('canvasBox', JSON.stringify(b), 'imagem', m.width, m.height, 'content', JSON.stringify(await contentOf(f, img)));
    await w.close(); await proxy.close(); break;
  }
  await w.close(); await proxy.close();
}
