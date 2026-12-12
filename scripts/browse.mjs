// Headless Chrome driver over CDP: node scripts/browse.mjs <url> <out.png> [waitMs] [js-to-run-before-screenshot]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const [url, out, waitMs = '4000', preJs = ''] = process.argv.slice(2);
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--remote-debugging-port=9333', '--window-size=1500,1000', '--user-data-dir=/tmp/cdp-profile-' + Date.now(), 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let wsUrl;
for (let i = 0; i < 40 && !wsUrl; i++) { try { const t = await (await fetch('http://localhost:9333/json')).json(); wsUrl = t.find((x) => x.type === 'page')?.webSocketDebuggerUrl; } catch {} await sleep(250); }
const ws = new WebSocket(wsUrl); await new Promise((r) => (ws.onopen = r));
let id = 0; const pending = new Map(); const logs = [];
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d.result ?? d.error); pending.delete(d.id); } else if (d.method === 'Runtime.consoleAPICalled') logs.push(`[${d.params.type}] ` + d.params.args.map((a) => a.value ?? a.description).join(' ')); else if (d.method === 'Runtime.exceptionThrown') logs.push('[exception] ' + (d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text)); else if (d.method === 'Network.loadingFailed') logs.push('[netfail] ' + d.params.errorText + ' ' + (d.params.blockedReason ?? '')); };
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
await send('Runtime.enable'); await send('Network.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url }); await sleep(Number(waitMs));
if (preJs) { const r = await send('Runtime.evaluate', { expression: preJs, awaitPromise: true, returnByValue: true }); if (r?.result?.value !== undefined) console.log('JS ->', JSON.stringify(r.result.value).slice(0, 500)); await sleep(1500); }
const shot = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
const text = await send('Runtime.evaluate', { expression: 'document.body.innerText.slice(0,400)', returnByValue: true }); console.log('TEXT:', JSON.stringify(text.result.value));
console.log('LOGS:', logs.slice(0, 12).join('\n') || '(none)');
ws.close(); chrome.kill();
