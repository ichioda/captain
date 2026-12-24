import { startWidgetProxy } from '/private/var/folders/xk/8mbfnj5s2r76nrn2k0k_wy9m0000gn/T/opencode/nfce-analysis/captain-fork/dist/core/proxy.js';
import { openWidgetPage, clickCheckbox, widgetPageHtml } from '/private/var/folders/xk/8mbfnj5s2r76nrn2k0k_wy9m0000gn/T/opencode/nfce-analysis/captain-fork/dist/services/hcaptcha/page.js';
import { findChallengeFrame, readPrompt, canvasBox } from '/private/var/folders/xk/8mbfnj5s2r76nrn2k0k_wy9m0000gn/T/opencode/nfce-analysis/captain-fork/dist/services/hcaptcha/dom.js';
import { humanClickBox } from '/private/var/folders/xk/8mbfnj5s2r76nrn2k0k_wy9m0000gn/T/opencode/nfce-analysis/captain-fork/dist/core/humanize.js';
for (let t=1;t<=6;t++) {
  const proxy = await startWidgetProxy({ targetHost: 'accounts.hcaptcha.com', page: widgetPageHtml('a5f74b19-9e45-40e0-b45d-47ff91b7a6c2'), port: 0, certDir: '/tmp/hcap-certs' });
  const w = await openWidgetPage({ targetHost: 'accounts.hcaptcha.com', proxyPort: proxy.port, headless: false, timeoutMs: 30000 });
  await new Promise(r=>setTimeout(r,2500));
  await clickCheckbox(w.page);
  let f=null; for (let i=0;i<30;i++){ f = await findChallengeFrame(w.page); if (f) break; await new Promise(r=>setTimeout(r,300)); }
  const p = f ? await readPrompt(f) : '';
  if (/pattern/i.test(p)) {
    await new Promise(r=>setTimeout(r,2000));
    const b = await canvasBox(f);
    await humanClickBox(w.page, { x: b.x + b.width/2, y: b.y + b.height/2, width: 1, height: 1 }, 0.05);
    await new Promise(r=>setTimeout(r,800));
    const atual = await findChallengeFrame(w.page);
    console.log('mesma frame?', atual === f, 'prompt2', JSON.stringify(await readPrompt(atual ?? f)));
    const btn = (atual ?? f).locator('.button-submit').first();
    console.log('count', await btn.count());
    try { await btn.click({ timeout: 4000 }); console.log('clicou ok'); }
    catch (e) { console.log('ERRO', e.message.split('\n').slice(0,6).join(' | ')); }
    await w.page.screenshot({ path: '/tmp/pr.png' });
    await w.close(); await proxy.close(); break;
  }
  await w.close(); await proxy.close();
}
