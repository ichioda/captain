import { startWidgetProxy } from '/private/var/folders/xk/8mbfnj5s2r76nrn2k0k_wy9m0000gn/T/opencode/nfce-analysis/captain-fork/dist/core/proxy.js';
import { openWidgetPage, clickCheckbox, widgetPageHtml } from '/private/var/folders/xk/8mbfnj5s2r76nrn2k0k_wy9m0000gn/T/opencode/nfce-analysis/captain-fork/dist/services/hcaptcha/page.js';
import { findChallengeFrame, canvasBox, canvasImage, readPrompt } from '/private/var/folders/xk/8mbfnj5s2r76nrn2k0k_wy9m0000gn/T/opencode/nfce-analysis/captain-fork/dist/services/hcaptcha/dom.js';
import { contentOf } from '/private/var/folders/xk/8mbfnj5s2r76nrn2k0k_wy9m0000gn/T/opencode/nfce-analysis/captain-fork/dist/services/hcaptcha/solve.js';
import sharp from 'sharp';
for (let t=1;t<=6;t++) {
  const proxy = await startWidgetProxy({ targetHost: 'accounts.hcaptcha.com', page: widgetPageHtml('a5f74b19-9e45-40e0-b45d-47ff91b7a6c2'), port: 0, certDir: '/tmp/hcap-certs' });
  const w = await openWidgetPage({ targetHost: 'accounts.hcaptcha.com', proxyPort: proxy.port, headless: false, timeoutMs: 30000 });
  await new Promise(r=>setTimeout(r,2500)); await clickCheckbox(w.page);
  let f=null; for (let i=0;i<30;i++){ f = await findChallengeFrame(w.page); if (f) break; await new Promise(r=>setTimeout(r,300)); }
  if (f) {
    await new Promise(r=>setTimeout(r,2500));
    const b = await canvasBox(f);
    const img = await canvasImage(f);
    const meta = await sharp(img).metadata();
    const c = await contentOf(img);
    console.log('canvasBox', JSON.stringify(b), 'content', JSON.stringify(c));
    console.log('imagem', meta.width, meta.height);
    console.log('iframe offset test', await f.evaluate(() => { const r = window.frameElement?.getBoundingClientRect(); return r ? [r.x, r.y] : null; }));
    await w.close(); await proxy.close(); break;
  }
  await w.close(); await proxy.close();
}
