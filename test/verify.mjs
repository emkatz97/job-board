// Independent browser verification of the job board, run in headless Chrome.
// Checks core behaviour plus the fixes for six bugs found in an audit (deadline handling, import dates, merge fields, duplicate ids, bad saved data, save failures).
// Writes test-output/verify-results.json and screenshots under test-output/.
// Drives headless Chrome over the DevTools protocol with Node's built-in WebSocket. No installs.
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir, rm, readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const proof = path.join(root, 'test-output');
const shots = path.join(proof, 'screenshots');
await mkdir(shots, { recursive: true });
const profile = '/tmp/jobboard-verify-profile';
const downloads = '/tmp/jobboard-verify-downloads';
await mkdir(proof, { recursive: true });
await rm(profile, { recursive: true, force: true });
await rm(downloads, { recursive: true, force: true }); await mkdir(downloads, { recursive: true });

const results = [];
const log = (name, pass, detail) => { results.push({ name, pass, detail }); console.log((pass ? 'PASS ' : 'FAIL ') + name + ' :: ' + detail); };

const chrome = spawn('/usr/bin/google-chrome', ['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
let ws;
try {
  let portFile;
  for (let i = 0; i < 100; i++) { try { portFile = await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8'); break; } catch { await delay(100); } }
  if (!portFile) throw new Error('Chrome did not start');
  const port = Number(portFile.split('\n')[0]);
  let targets;
  for (let i = 0; i < 50; i++) { try { targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json(); break; } catch { await delay(100); } }
  ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
  let id = 0; const pending = new Map(); const events = [];
  ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); } else if (m.method) events.push(m); });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params })); });
  const js = async expr => { const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || '')); return r.result?.value; };
  await cdp('Page.enable'); await cdp('Runtime.enable'); await cdp('Network.enable');
  await cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true }).catch(e => console.log('download behavior:', e.message));
  const requests = [];
  const origHandler = null;
  const mobile = (dark = false) => Promise.all([
    cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }),
    cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] }),
  ]);
  const shot = async (name, full = false) => { const r = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: full }); await writeFile(path.join(shots, name), Buffer.from(r.data, 'base64')); };
  const page = 'file://' + path.join(root, 'index.html');
  const reload = async () => { await cdp('Page.reload'); await delay(600); };
  const dialogs = [];
  // auto-accept confirms, record alerts
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: "window.__dialogs=[];window.confirm=(m)=>{window.__dialogs.push('confirm:'+m);return window.__confirmAnswer!==false};window.alert=(m)=>{window.__dialogs.push('alert:'+m); if(/XSS/.test(String(m))) window.__xss=(window.__xss||0)+1};" });

  await mobile(false);
  await cdp('Page.navigate', { url: page }); await delay(800);
  await js("localStorage.clear()"); await reload();

  // network requests
  const reqs = async () => (await cdp('Runtime.evaluate', { expression: "performance.getEntriesByType('resource').map(e=>e.name)", returnByValue: true })).result.value;

  // 1. initial list
  const cards = await js("[...document.querySelectorAll('.card')].map(c=>({id:c.dataset.id,text:c.innerText.replace(/\\n+/g,' | ')}))");
  log('examples render', cards.length === 4, cards.length + ' cards');
  log('sorted: upcoming soonest first, undated, past last', JSON.stringify(cards.map(c => c.id)) === JSON.stringify(['ex-1','ex-2','ex-4','ex-3']), cards.map(c => c.id).join(','));
  log('example label on each card', cards.every(c => c.text.includes('Example data')), '');
  await shot('01-mobile-example-list.png');
  await shot('01b-mobile-example-list-full.png', true);

  // 2. deadline badges on examples (today = 2026-12-15 local)
  const today = await js("(()=>{const d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')})()");
  const badges = await js("[...document.querySelectorAll('.card')].map(c=>c.dataset.id+': '+[...c.querySelectorAll('.badge')].map(b=>b.textContent+'['+b.className+']').join(', ')+' past='+c.classList.contains('past'))");
  console.log('today', today); badges.forEach(b => console.log('  ', b));
  log('deadline badge: ex-1 (Dec 16) closes in 1 day', /ex-1: .*Closes in 1 days?\[badge urgent\]/.test(badges.find(b => b.startsWith('ex-1'))), badges.find(b => b.startsWith('ex-1')));
  log('deadline badge: ex-3 (Dec 10) past + greyed', /Past deadline/.test(badges.find(b => b.startsWith('ex-3'))) && /past=true/.test(badges.find(b => b.startsWith('ex-3'))), badges.find(b => b.startsWith('ex-3')));
  log('deadline badge: ex-2 (Dec 18, 3 days out) shows closes-in badge', /Closes in 3 days/.test(badges.find(b => b.startsWith('ex-2'))), badges.find(b => b.startsWith('ex-2')));

  // 2b. sort scenario: add a second past posting, then check order
  await js("(()=>{const s=JSON.parse(JSON.stringify(window.board.state));s.postings.push({id:'lab-past-2',title:'Lab Older Past Fake Role',company:'Test Org (fake)',town:'Faketown',payLow:50000,payHigh:55000,deadline:'2026-12-05',link:'https://example.com/jobs/lab-past-2',notes:'',status:'Found',example:false});s.postings.push({id:'lab-undated-2',title:'Lab Undated Fake Role',company:'Test Org (fake)',town:'Faketown',payLow:50000,payHigh:55000,deadline:'',link:'https://example.com/jobs/lab-undated-2',notes:'',status:'Found',example:false});localStorage.setItem('jobHuntBoard.v1',JSON.stringify(s))})()"); await reload();
  const order2 = await js("[...document.querySelectorAll('.card')].map(c=>c.dataset.id)");
  const grey2 = await js("[...document.querySelectorAll('.card')].filter(c=>c.classList.contains('past')).map(c=>c.dataset.id)");
  const upcomingOk = JSON.stringify(order2.slice(0,2)) === JSON.stringify(['ex-1','ex-2']);
  const undatedOk = order2.slice(2,4).sort().join() === 'ex-4,lab-undated-2';
  const pastOk = JSON.stringify(order2.slice(4)) === JSON.stringify(['lab-past-2','ex-3']);
  log('sort scenario: upcoming (ex-1, ex-2), then 2 undated, then past last (lab-past-2 Dec 5, ex-3 Dec 10)', upcomingOk && undatedOk && pastOk && grey2.sort().join() === 'ex-3,lab-past-2', order2.join(',') + '; greyed: ' + grey2.join(','));
  await shot('11-mobile-sort-past-last-full.png', true);
  await js("localStorage.clear()"); await reload();

  // 2c. yearly pay labels
  await js("document.querySelector('#add').click()"); await delay(200);
  const labels = await js("({low:document.querySelector('label[for=payLow]').textContent, high:document.querySelector('label[for=payHigh]').textContent, floor:document.querySelector('label[for=payFloor]').textContent})");
  log('pay labels say yearly ($/yr)', /yr/i.test(labels.low) && /yr/i.test(labels.high) && /yr/i.test(labels.floor), JSON.stringify(labels));
  await shot('02-mobile-add-form.png');
  await js("document.querySelector('#cancel').click()"); await delay(150);

  // 3. pay floor badge
  const under = await js("[...document.querySelectorAll('.card')].filter(c=>c.innerText.includes('Below pay floor')).map(c=>c.dataset.id)");
  log('pay-floor badge (floor 60000): ex-1 52000 and ex-3 45000 only', JSON.stringify(under.sort()) === JSON.stringify(['ex-1','ex-3']), under.join(','));

  // 4. add a fake job with a realistic (non-example.com) link
  await js("document.querySelector('#add').click()"); await delay(200);
  const fill = (vals) => js("(()=>{const v=" + JSON.stringify(vals) + ";for(const k in v){document.querySelector('#'+k).value=v[k]}document.querySelector('#postingForm').requestSubmit();return window.__dialogs.slice()})()");
  let dlg = await fill({ title: 'Lab Test Fake Inspector', company: 'Test Org (fake)', town: 'Faketown', payLow: '58000', payHigh: '72000', deadline: today, link: 'https://jobs.example.org/posting/123', notes: 'Added by Lab verification', status: 'Found' });
  await delay(200);
  const addedReal = await js("document.body.innerText.includes('Lab Test Fake Inspector')");
  log('add fake job with a non-example.com https link', addedReal, addedReal ? 'added' : 'rejected; dialogs: ' + JSON.stringify(dlg) + '; form link field: ' + await js("document.querySelector('label[for=link]').textContent"));
  const modalOpen = await js("!document.querySelector('#modal').classList.contains('hidden')");
  if (modalOpen) { await js("document.querySelector('#cancel').click()"); }
  // add with example.com link regardless
  await js("document.querySelector('#add').click()"); await delay(150);
  await fill({ title: 'Lab Test Second Fake Role', company: 'Test Org (fake)', town: 'Faketown', payLow: '58000', payHigh: '72000', deadline: today, link: 'https://example.com/jobs/lab-test', notes: 'Added by Lab verification', status: 'Found' });
  await delay(200);
  const added = await js("[...document.querySelectorAll('.card')].some(c=>c.innerText.includes('Lab Test Second Fake Role')) && [...document.querySelectorAll('.card')].some(c=>c.innerText.includes('Lab Test Fake Inspector'))");
  log('add fake job through the form', added, 'v3: requires the SECOND added job (Lab Test Second Fake Role) and the first to be on the board; cards: ' + (await js("document.querySelectorAll('.card').length")));
  await reload();
  const persisted = await js("[...document.querySelectorAll('.card')].some(c=>c.innerText.includes('Lab Test Fake Inspector'))");
  const storedAdded = await js("(()=>{const s=JSON.parse(localStorage.getItem('jobHuntBoard.v1')||'null');const p=s&&s.postings.find(p=>p.title==='Lab Test Fake Inspector');const q=s&&s.postings.find(p=>p.title==='Lab Test Second Fake Role');return {p,q}})()");
  const pa = storedAdded && storedAdded.p, qa = storedAdded && storedAdded.q;
  const fieldsOk = !!pa && pa.company === 'Test Org (fake)' && pa.town === 'Faketown' && pa.payLow === 58000 && pa.payHigh === 72000 && pa.deadline === today && pa.link === 'https://jobs.example.org/posting/123' && pa.notes === 'Added by Lab verification' && pa.status === 'Found' && typeof pa.id === 'string' && pa.id.length > 0 && !!qa && qa.link === 'https://example.com/jobs/lab-test';
  log('added job persists after reload (localStorage)', persisted && fieldsOk, 'v3: stored first job fields match what was typed: ' + fieldsOk + '; ' + JSON.stringify(pa));
  const todayBadge = await js("(()=>{const c=[...document.querySelectorAll('.card')].find(c=>c.innerText.includes('Lab Test Fake Inspector'));return c?[...c.querySelectorAll('.badge')].map(b=>b.textContent).join(', '):'missing'})()");
  log('deadline badge: closes today', /Closes today/.test(todayBadge), todayBadge);
  await js("(()=>{const c=[...document.querySelectorAll('.card')].find(c=>c.innerText.includes('Lab Test Fake Inspector'));c&&c.scrollIntoView()})()"); await delay(150);
  await shot('03-mobile-added-fake-job.png');
  await js("window.scrollTo(0,0)");

  // 5. edit + status change
  await js("(()=>{const c=[...document.querySelectorAll('.card')].find(c=>c.innerText.includes('Lab Test Fake Inspector'));c.querySelector('.edit').click()})()"); await delay(150);
  const prefill = await js("document.querySelector('#title').value + ' / ' + document.querySelector('#status').value");
  await js("document.querySelector('#status').value='Interview';document.querySelector('#town').value='Faketown Edited';document.querySelector('#postingForm').requestSubmit()"); await delay(200);
  const editedObj = await js("(()=>{const s=JSON.parse(localStorage.getItem('jobHuntBoard.v1'));return s.postings.find(p=>p.title==='Lab Test Fake Inspector')||null})()");
  const edited = editedObj ? editedObj.status + ' / ' + editedObj.town : 'missing';
  const untouched = !!editedObj && editedObj.company === 'Test Org (fake)' && editedObj.payLow === 58000 && editedObj.payHigh === 72000 && editedObj.deadline === today && editedObj.link === 'https://jobs.example.org/posting/123' && editedObj.notes === 'Added by Lab verification' && !!pa && editedObj.id === pa.id;
  log('edit posting and change status', edited === 'Interview / Faketown Edited' && untouched, 'prefill ' + prefill + '; after ' + edited + '; v3 untouched fields and id kept: ' + untouched);

  // 6. filter chips and counts
  const chips = await js("[...document.querySelectorAll('.chip')].map(c=>c.textContent)");
  await js("[...document.querySelectorAll('.chip')].find(c=>c.textContent.startsWith('Interview')).click()"); await delay(150);
  const filtered = await js("[...document.querySelectorAll('.card')].map(c=>c.querySelector('h2').textContent)");
  const filteredStatuses = await js("[...document.querySelectorAll('.card')].map(c=>[...c.querySelectorAll('.badge')].map(b=>b.textContent)).map(bs=>bs.includes('Interview'))");
  const storedInterview = await js("JSON.parse(localStorage.getItem('jobHuntBoard.v1')).postings.filter(p=>p.status==='Interview').length");
  const chipInterview = chips.find(c => c.startsWith('Interview')) || '';
  log('filter chip Interview shows only Interview postings', filtered.length === 2 && filtered.includes('Lab Test Fake Inspector') && filteredStatuses.length === filtered.length && filteredStatuses.every(Boolean) && storedInterview === filtered.length && chipInterview === 'Interview (' + filtered.length + ')', chips.join(' ') + ' -> ' + filtered.join(', ') + '; v3 every card Interview: ' + filteredStatuses.every(Boolean) + '; stored Interview ' + storedInterview);
  await js("window.scrollTo(0,0)"); await shot('04-mobile-filter-interview.png');
  await js("document.querySelector('.chip').click()"); await delay(100);

  // 7. pay floor change
  await js("document.querySelector('#payFloor').value='70000';document.querySelector('#payFloor').dispatchEvent(new Event('change',{bubbles:true}))"); await delay(150);
  const under2 = await js("[...document.querySelectorAll('.card')].filter(c=>c.innerText.includes('Below pay floor')).map(c=>c.dataset.id)");
  const expectUnder = await js("JSON.parse(localStorage.getItem('jobHuntBoard.v1')).postings.filter(p=>p.payLow!==''&&p.payLow!=null&&Number(p.payLow)<70000).map(p=>p.id).sort()");
  log('pay floor change to 70000 adds ex-2 (65000) and both lab jobs (58000)', under2.includes('ex-2') && JSON.stringify([...under2].sort()) === JSON.stringify(expectUnder), under2.join(',') + '; v3 expected exactly ' + expectUnder.join(','));
  await shot('05-mobile-pay-floor-70000-full.png', true);
  await js("document.querySelector('#payFloor').value='60000';document.querySelector('#payFloor').dispatchEvent(new Event('change',{bubbles:true}))"); await delay(100);

  // 8. export via the real button
  await js("document.querySelector('#export').click()"); await delay(1200);
  const dl = (await readdir(downloads)).filter(f => f.endsWith('.json'));
  let exported = null;
  if (dl.length) { exported = JSON.parse(await readFile(path.join(downloads, dl[0]), 'utf8')); await writeFile(path.join(proof, '06-export-download.json'), JSON.stringify(exported, null, 2) + '\n'); }
  const stored = JSON.parse(await js("localStorage.getItem('jobHuntBoard.v1')"));
  const canon = (b) => JSON.stringify({ settings: b.settings, postings: [...b.postings].sort((x, y) => String(x.id).localeCompare(String(y.id))) });
  log('Export button downloads JSON matching the board', !!exported && canon(exported) === canon(stored), dl.length ? dl.join(',') + ' with ' + exported.postings.length + ' postings; v3 full content equal to stored board: ' + (exported && canon(exported) === canon(stored)) : 'no download captured');

  // 9. import merge tests
  const importFile = async (file, confirmAnswer = true) => {
    const doc = (await cdp('DOM.getDocument')).root.nodeId;
    const input = await cdp('DOM.querySelector', { nodeId: doc, selector: '#importFile' });
    // Setting the file fires the input's change event, which runs the import. Read the dialogs it recorded.
    await js("window.__dialogs=[];window.__confirmAnswer=" + (confirmAnswer ? 'true' : 'false'));
    await cdp('DOM.setFileInputFiles', { files: [file], nodeId: input.nodeId });
    await delay(900);
    return await js('window.__dialogs');
  };
  await js("window.confirm=(m)=>{window.__dialogs.push('confirm:'+m);return window.__confirmAnswer!==false}");
  const board = async () => JSON.parse(await js("localStorage.getItem('jobHuntBoard.v1')"));
  const setBoard = async (b) => { await js("localStorage.setItem('jobHuntBoard.v1'," + JSON.stringify(JSON.stringify(b)) + ")"); await reload(); };
  const base = { settings: { payFloor: 60000 }, postings: [
    { id: 'm-a', title: 'Merge Fake Role A', company: 'Test Org (fake)', town: 'Faketown', payLow: 50000, payHigh: 60000, deadline: '2026-12-20', link: 'https://example.com/jobs/m-a', notes: 'original A', status: 'Found', example: false },
    { id: 'm-b', title: 'Merge Fake Role B', company: 'Test Org (fake)', town: 'Faketown', payLow: 70000, payHigh: 80000, deadline: '', link: 'https://jobs.example.org/m-b', notes: 'original B', status: 'Applied', example: false },
    { id: 'm-c', title: 'Merge Fake Role C', company: 'Test Org (fake)', town: 'Faketown', payLow: 65000, payHigh: 75000, deadline: '2026-12-22', link: 'https://example.com/jobs/m-c', notes: 'original C', status: 'Found', example: false },
  ] };
  const imp1 = { settings: { payFloor: 62000 }, postings: [
    { id: 'm-a', title: 'Merge Fake Role A', company: 'Test Org (fake)', town: 'Faketown', payLow: 55000, payHigh: 65000, deadline: '2026-12-20', link: 'https://example.com/jobs/m-a', notes: 'imported A', status: 'Interview', example: false },
    { title: '  merge fake role b ', company: 'Test Org (fake)', town: 'Faketown', payLow: 71000, payHigh: 81000, deadline: '', link: 'HTTPS://JOBS.EXAMPLE.ORG/M-B ', notes: 'imported B by link+title', status: 'Offer', example: false },
    { id: 'm-d', title: 'Merge Fake Role D', company: 'Test Org (fake)', town: 'Faketown', payLow: 80000, payHigh: 90000, deadline: '2026-12-30', link: 'https://example.com/jobs/m-d', notes: 'new D', status: 'Found', example: false },
    { title: 'Merge Fake Role E (no id)', company: 'Test Org (fake)', town: 'Faketown', payLow: 40000, payHigh: 45000, deadline: '', link: 'https://example.com/jobs/m-e', notes: 'new E without id', status: 'Found', example: false },
  ] };
  await writeFile('/tmp/jobboard-verify-merge1.json', JSON.stringify(imp1));

  // 9a. cancel
  await setBoard(base);
  const beforeCancel = JSON.stringify(await board());
  let d1 = await importFile('/tmp/jobboard-verify-merge1.json', false);
  const afterCancel = JSON.stringify(await board());
  log('merge import: cancelling the confirm changes nothing', beforeCancel === afterCancel, JSON.stringify(d1));

  // 9b. merge with counts
  await setBoard(base);
  d1 = await importFile('/tmp/jobboard-verify-merge1.json', true);
  const m = await board();
  const byId = Object.fromEntries(m.postings.map(p => [p.id, p]));
  const counts = d1.find(x => x.startsWith('confirm:')) || '';
  log('merge import: confirm shows counts (2 new, 2 updated)', /add 2 new/.test(counts) && /update 2 existing/.test(counts), counts);
  log('merge import: keeps postings not in the file (C)', !!byId['m-c'] && byId['m-c'].notes === 'original C', m.postings.map(p => p.id).join(','));
  log('merge import: match by id, imported overrides (A -> Interview, imported A)', byId['m-a'] && byId['m-a'].status === 'Interview' && byId['m-a'].notes === 'imported A', JSON.stringify(byId['m-a'] && { status: byId['m-a'].status, notes: byId['m-a'].notes }));
  const bMatch = m.postings.filter(p => /merge fake role b/i.test(p.title.trim()));
  log('merge import: no id, match by link+title (trimmed, case-insensitive) overrides B, keeps id m-b', bMatch.length === 1 && bMatch[0].id === 'm-b' && bMatch[0].status === 'Offer', JSON.stringify(bMatch.map(p => ({ id: p.id, status: p.status, notes: p.notes }))));
  const eNew = m.postings.find(p => p.title === 'Merge Fake Role E (no id)');
  log('merge import: new items added (D with id, E without id gets a new id)', !!byId['m-d'] && !!eNew && typeof eNew.id === 'string' && eNew.id.length > 0 && m.postings.length === 5, 'count ' + m.postings.length + '; E id ' + (eNew && eNew.id));
  log('merge import: pay floor from file applied (62000)', String(m.settings.payFloor) === '62000', String(m.settings.payFloor));
  const ids = m.postings.map(p => p.id);
  log('merge import: no duplicate ids', new Set(ids).size === ids.length, ids.join(','));
  await shot('07-mobile-after-merge-import-full.png', true);

  // 9c. file without pay floor keeps current floor
  const imp2 = { settings: {}, postings: [{ id: 'm-f', title: 'Merge Fake Role F', company: 'Test Org (fake)', town: 'Faketown', payLow: 50000, payHigh: 60000, deadline: '', link: 'https://example.com/jobs/m-f', notes: '', status: 'Found', example: false }] };
  await writeFile('/tmp/jobboard-verify-merge2.json', JSON.stringify(imp2));
  d1 = await importFile('/tmp/jobboard-verify-merge2.json', true);
  const m2 = await board();
  log('merge import: file without pay floor keeps current floor; adds 1 new, updates 0', String(m2.settings.payFloor) === '62000' && m2.postings.length === 6 && /add 1 new/.test(d1.join(' ')) && /update 0 existing/.test(d1.join(' ')), 'floor ' + m2.settings.payFloor + '; count ' + m2.postings.length + '; ' + JSON.stringify(d1));

  // 9d. invalid import leaves board unchanged
  await writeFile('/tmp/jobboard-verify-bad.json', '{not json');
  const beforeBad = JSON.stringify(await board());
  d1 = await importFile('/tmp/jobboard-verify-bad.json', true);
  log('invalid import file leaves board unchanged', beforeBad === JSON.stringify(await board()) && /alert:Import failed/.test(d1.join(' ')), JSON.stringify(d1));
  const badLink = { settings: {}, postings: [{ id: 'm-g', title: 'Merge Fake Role G', company: 'Test Org (fake)', town: '', payLow: '', payHigh: '', deadline: '', link: 'javascript:alert(1)', notes: '', status: 'Found' }] };
  await writeFile('/tmp/jobboard-verify-badlink.json', JSON.stringify(badLink));
  d1 = await importFile('/tmp/jobboard-verify-badlink.json', true);
  log('import with javascript: link rejected, board unchanged', beforeBad === JSON.stringify(await board()), JSON.stringify(d1));

  // 9e. export then clear, then import back (round trip into empty board)
  await js("localStorage.clear()"); await reload();
  await js("document.querySelector('#add').click()"); await delay(150);
  await fill({ title: 'Lab Round Trip Fake Role', company: 'Test Org (fake)', town: 'Faketown', payLow: '58000', payHigh: '72000', deadline: '', link: 'https://jobs.example.org/posting/rt', notes: '', status: 'Found' });
  await delay(200);
  const rtBefore = await board();
  await rm(downloads, { recursive: true, force: true }); await mkdir(downloads, { recursive: true });
  await js("document.querySelector('#export').click()"); await delay(1500);
  const dl2 = (await readdir(downloads)).filter(f => f.endsWith('.json'));
  await js("localStorage.clear()"); await reload();
  if (dl2.length) d1 = await importFile(path.join(downloads, dl2[0]), true);
  const rtAfter = await board();
  const sameIds = JSON.stringify(rtAfter.postings.map(p => p.id).sort()) === JSON.stringify(rtBefore.postings.map(p => p.id).sort());
  log('export then import into a cleared board restores the same postings', sameIds && String(rtAfter.settings.payFloor) === String(rtBefore.settings.payFloor) && canon(rtAfter) === canon(rtBefore), 'before ' + rtBefore.postings.length + ', after ' + rtAfter.postings.length + '; downloads ' + dl2.join(',') + '; v3 full content equal: ' + (canon(rtAfter) === canon(rtBefore)) + '; ' + JSON.stringify(d1));
  await shot('07b-mobile-after-roundtrip.png');

  // reset board for delete / clear checks: examples plus two fake user postings
  await js("localStorage.clear()"); await reload();
  for (const t of ['Lab Test Fake Inspector', 'Lab Test Second Fake Role']) { await js("document.querySelector('#add').click()"); await delay(150); await fill({ title: t, company: 'Test Org (fake)', town: 'Faketown', payLow: '58000', payHigh: '72000', deadline: '', link: 'https://example.com/jobs/lab-del', notes: '', status: 'Found' }); await delay(200); }

  // 10. delete with confirm
  await js("window.__dialogs=[];(()=>{const c=[...document.querySelectorAll('.card')].find(c=>c.innerText.includes('Lab Test Fake Inspector'));c.querySelector('.delete').click()})()"); await delay(200);
  const delGone = await js("!document.body.innerText.includes('Lab Test Fake Inspector')");
  log('delete removes posting after confirm', delGone, JSON.stringify(await js('window.__dialogs')));
  // v3: cancelling the delete confirm keeps the posting
  const delTarget = await js("(()=>{const c=[...document.querySelectorAll('.card')].find(c=>!c.innerText.includes('Example data'));return c?c.querySelector('h2').textContent:null})()");
  await js("window.__confirmAnswer=false; window.__dialogs=[]; (()=>{const c=[...document.querySelectorAll('.card')].find(c=>!c.innerText.includes('Example data'));c&&c.querySelector('.delete').click()})()"); await delay(200);
  const stillThere = delTarget && await js("document.body.innerText.includes(" + JSON.stringify(delTarget) + ")");
  const storedStill = delTarget && await js("JSON.parse(localStorage.getItem('jobHuntBoard.v1')).postings.some(p=>p.title===" + JSON.stringify(delTarget) + ")");
  log('v3 delete: cancelling the confirm keeps the posting', !!delTarget && !!stillThere && !!storedStill, 'target ' + delTarget + '; ' + JSON.stringify(await js('window.__dialogs')));
  await js("window.__confirmAnswer=true");

  // 11. clear examples
  await js("document.querySelector('#clearExamples').click()"); await delay(200);
  const left = await js("document.querySelectorAll('.card').length");
  const leftInfo = await js("[...document.querySelectorAll('.card')].map(c=>c.querySelector('h2').textContent + (c.innerText.includes('Example data')?' [example]':' [user]')).join(', ')");
  log('clear examples removes only example postings, keeps user postings', left === 1 && !/\[example\]/.test(leftInfo), left + ' cards left: ' + leftInfo);
  await js("localStorage.clear()"); await reload();

  // 11b. javascript: link rejected
  await js("document.querySelector('#add').click()"); await delay(150);
  await js("window.__dialogs=[]");
  await fill({ title: 'Lab Bad Link Test', company: 'Test Org (fake)', town: 'Faketown', payLow: '', payHigh: '', deadline: '', link: 'javascript:alert(1)', notes: '', status: 'Found' });
  await delay(200);
  const badAdded = await js("[...document.querySelectorAll('.card')].some(c=>c.innerText.includes('Lab Bad Link Test'))");
  log('javascript: link rejected on save', !badAdded, JSON.stringify(await js('window.__dialogs')));
  await js("if(!document.querySelector('#modal').classList.contains('hidden'))document.querySelector('#cancel').click()");

  // 11c. form fits phone width
  await js("document.querySelector('#add').click()"); await delay(300);
  const fb = await js("(()=>{const ids=['title','company','town','payLow','payHigh','deadline','status','link','notes'];const r=ids.map(i=>{const b=document.querySelector('#'+i).getBoundingClientRect();return i+':'+Math.round(b.left)+'-'+Math.round(b.right)});const btns=['cancel'].concat([]);const cb=document.querySelector('#cancel').getBoundingClientRect(), sb=document.querySelector('#postingForm button[type=submit]').getBoundingClientRect();return {iw:innerWidth, fields:r, maxRight:Math.max(...ids.map(i=>document.querySelector('#'+i).getBoundingClientRect().right)), dialogScroll:[document.querySelector('.dialog').scrollWidth, document.querySelector('.dialog').clientWidth], cancelH:cb.height, saveH:sb.height}})()");
  log('add form fields fit inside 390 px phone width', fb.maxRight <= fb.iw && fb.dialogScroll[0] <= fb.dialogScroll[1], 'viewport ' + fb.iw + '; ' + fb.fields.join(' ') + '; dialog scroll ' + fb.dialogScroll.join('/') + '; cancel/save heights ' + fb.cancelH + '/' + fb.saveH);
  await shot('02-mobile-add-form.png');
  await js("document.querySelector('#cancel').click()"); await delay(150);
  const lab = await js("[...document.querySelectorAll('.card a')].map(a=>a.textContent)");
  console.log('card link labels:', JSON.stringify(lab));
  const sb = await js("getComputedStyle(document.querySelector('.filter-list')).scrollbarWidth");
  console.log('filter scrollbar-width:', sb);

  // 12. layout: horizontal overflow on mobile
  const ov = await js("({sw:document.documentElement.scrollWidth,cw:document.documentElement.clientWidth, smallButtons:[...document.querySelectorAll('button')].filter(b=>b.getBoundingClientRect().height<43.5).map(b=>(b.textContent||'').trim()+' '+b.getBoundingClientRect().height), allBtnHeights:[...new Set([...document.querySelectorAll('button')].map(b=>Math.round(b.getBoundingClientRect().height)))]})");
  log('mobile layout: no page-wide horizontal overflow', ov.sw <= ov.cw, 'scrollWidth ' + ov.sw + ', clientWidth ' + ov.cw + '; buttons under 44px tall: ' + JSON.stringify(ov.smallButtons));

  // 13. dark mode
  await mobile(true); await delay(200);
  await shot('08-mobile-dark-list.png');
  await shot('08b-mobile-dark-list-full.png', true);
  await mobile(false);

  // 14. desktop
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }); await delay(200);
  await shot('09-desktop-list.png');

  // ===== v3: audit-fix checks (#1-#6) and extra edge cases =====
  const KEY = 'jobHuntBoard.v1';
  const rawBoard = async () => js("localStorage.getItem('" + KEY + "')");
  const writeFixture = async (name, obj) => { const f = '/tmp/jobboard-verify-' + name + '.json'; await writeFile(f, typeof obj === 'string' ? obj : JSON.stringify(obj)); return f; };
  const setRaw = async (raw) => { await js("localStorage.setItem('" + KEY + "'," + JSON.stringify(raw) + ")"); };
  const cardInfo = () => js("[...document.querySelectorAll('.card')].map(c=>({id:c.dataset.id,title:c.querySelector('h2')?.textContent,badges:[...c.querySelectorAll('.badge')].map(b=>b.textContent),href:c.querySelector('a')?.getAttribute('href')||null,imgs:c.querySelectorAll('img,script,svg').length}))");
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: "window.__errs=[];window.addEventListener('error',e=>window.__errs.push(String(e.message)));" });
  const full = (id, title, extra = {}) => ({ id, title, company: 'Test Org (fake)', town: 'Faketown', payLow: 50000, payHigh: 70000, deadline: '2026-12-20', link: 'https://jobs.example.org/' + id, notes: 'notes ' + id, status: 'Applied', example: false, ...extra });

  // #1 XSS via imported deadline
  await js("localStorage.clear()"); await reload();
  await js("window.__xss=0");
  let dx = await importFile(await writeFixture('xss-deadline', { settings: {}, postings: [{ id: 'x-1', title: 'Fake XSS deadline', company: 'Test Org (fake)', status: 'Found', deadline: '"><img src=x onerror="window.__xss=(window.__xss||0)+1;alert(\'XSS-deadline\')">' }] }), true);
  await delay(300);
  let xssN = await js("window.__xss||0");
  let ci = await cardInfo();
  const injected = ci.reduce((n, c) => n + c.imgs, 0);
  const xssStored = ((await board()) || { postings: [] }).postings.find(p => p.id === 'x-1');
  log('v3 #1 imported deadline cannot inject HTML/script', xssN === 0 && injected === 0, 'xss handler fires: ' + xssN + '; injected elements: ' + injected + '; dialogs ' + JSON.stringify(dx) + '; stored deadline ' + JSON.stringify(xssStored && xssStored.deadline));
  await shot('12-xss-deadline.png', true);
  await js("localStorage.clear()"); await reload();
  await js("window.__xss=0");
  await importFile(await writeFixture('xss-title', { settings: {}, postings: [{ id: 'x-2', title: '<img src=x onerror="alert(\'XSS-title\')">', company: 'Test Org (fake)', status: 'Found', notes: '<svg onload="alert(\'XSS-notes\')">' }] }), true);
  ci = await cardInfo();
  log('v3 XSS in imported title/notes stays escaped', (await js("window.__xss||0")) === 0 && ci.reduce((n, c) => n + c.imgs, 0) === 0 && ci.some(c => c.id === 'x-2'), JSON.stringify(ci.filter(c => c.id === 'x-2')));

  // #1b stored (not imported) deadline payload: startup cleans invalid deadlines, and nothing executes
  await js("localStorage.clear()"); await reload();
  await js("window.__xss=0");
  await setRaw(JSON.stringify({ settings: {}, postings: [{ id: 'x-3', title: 'Fake Stored XSS Deadline', company: 'Test Org (fake)', status: 'Found', deadline: '<img src=x onerror="window.__xss=(window.__xss||0)+1;alert(\'XSS-stored\')">' }] }));
  await reload(); await delay(300);
  const ci3 = await cardInfo();
  log('v3 #1 stored deadline payload does not execute and does not crash', (await js("window.__xss||0")) === 0 && ci3.reduce((n, c) => n + c.imgs, 0) === 0 && ci3.some(c => c.id === 'x-3') && (await js("window.__errs||[]")).length === 0, JSON.stringify(ci3.filter(c => c.id === 'x-3')) + '; errors ' + JSON.stringify(await js("window.__errs||[]")));

  // #6 invalid imported deadlines rejected, board unchanged
  for (const [label, dl] of [['2026-02-31', '2026-02-31'], ['soon', 'soon'], ['12/20/2026', '12/20/2026'], ['2026-13-01', '2026-13-01'], ['number 20261220', 20261220]]) {
    await js("localStorage.clear()"); await reload();
    const before = await rawBoard();
    const dd = await importFile(await writeFixture('bad-date', { settings: {}, postings: [full('bd-ok', 'Fake Valid Alongside'), { id: 'bd-bad', title: 'Fake Bad Date', company: 'Test Org (fake)', status: 'Found', deadline: dl }] }), true);
    const after = await rawBoard();
    log('v3 #6 import with invalid deadline rejected, board unchanged: ' + label, before === after && dd.some(x => x.startsWith('alert:')) && !dd.some(x => x.startsWith('confirm:')), JSON.stringify(dd));
  }
  await js("localStorage.clear()"); await reload();
  let dg = await importFile(await writeFixture('good-dates', { settings: {}, postings: [full('gd-1', 'Fake Leap Day', { deadline: '2028-02-29' }), full('gd-2', 'Fake Empty Deadline', { deadline: '' }), { id: 'gd-3', title: 'Fake Missing Deadline', company: 'Test Org (fake)', status: 'Found' }] }), true);
  const gdb = await board();
  log('v3 #6 valid deadlines (leap day 2028-02-29, empty, missing) still import', ['gd-1', 'gd-2', 'gd-3'].every(id => gdb.postings.some(p => p.id === id)) && /add 3 new/.test(dg.join(' ')), JSON.stringify(dg));
  await importFile(await writeFixture('nonleap', { settings: {}, postings: [full('nl-1', 'Fake Non Leap', { deadline: '2027-02-29' })] }), true);
  log('v3 #6 non-leap 2027-02-29 rejected', !(await board()).postings.some(p => p.id === 'nl-1'), '');

  // #2 merge keeps omitted fields
  await setBoard({ settings: { payFloor: 60000 }, postings: [full('keep-1', 'Fake Keep Role A'), full('keep-2', 'Fake Keep Role B')] });
  let dpart = await importFile(await writeFixture('partial-id', { settings: {}, postings: [{ id: 'keep-1', title: 'Fake Keep Role A', company: 'Test Org (fake)', status: 'Interview' }] }), true);
  let k1 = (await board()).postings.find(p => p.id === 'keep-1');
  const keptAll = (p) => !!p && p.town === 'Faketown' && p.payLow === 50000 && p.payHigh === 70000 && p.deadline === '2026-12-20' && String(p.notes).startsWith('notes ') && p.example === false;
  log('v3 #2 merge by id keeps fields the file omits', keptAll(k1) && k1.status === 'Interview' && k1.link === 'https://jobs.example.org/keep-1', JSON.stringify(k1) + ' ' + JSON.stringify(dpart));
  await importFile(await writeFixture('partial-lt', { settings: {}, postings: [{ title: ' fake keep role b ', company: 'Test Org (fake)', status: 'Offer', link: 'HTTPS://JOBS.EXAMPLE.ORG/KEEP-2' }] }), true);
  let k2 = (await board()).postings.find(p => p.id === 'keep-2');
  log('v3 #2 merge by link+title keeps omitted fields and existing id', keptAll(k2) && k2.status === 'Offer', JSON.stringify(k2));
  await importFile(await writeFixture('blank-field', { settings: {}, postings: [{ id: 'keep-1', title: 'Fake Keep Role A', company: 'Test Org (fake)', status: 'Interview', notes: '' }] }), true);
  k1 = (await board()).postings.find(p => p.id === 'keep-1');
  log('v3 #2 a field present but blank in the file does replace the old value', !!k1 && k1.notes === '' && k1.town === 'Faketown', JSON.stringify(k1));
  await setBoard({ settings: { payFloor: 60000 }, postings: [full('ex-keep', 'Fake Example Kept', { example: true })] });
  await importFile(await writeFixture('partial-ex', { settings: {}, postings: [{ id: 'ex-keep', title: 'Fake Example Kept', company: 'Test Org (fake)', status: 'Interview' }] }), true);
  const ek = (await board()).postings.find(p => p.id === 'ex-keep');
  log('v3 #2 example flag kept when the file omits it', !!ek && ek.example === true, JSON.stringify(ek));

  // #3 duplicate ids inside one import file
  await js("localStorage.clear()"); await reload();
  let ddup = await importFile(await writeFixture('dup-new', { settings: {}, postings: [{ id: 'dup-1', title: 'Fake Dup First', company: 'Test Org (fake)', status: 'Found' }, { id: 'dup-1', title: 'Fake Dup Second', company: 'Test Org (fake)', status: 'Found' }] }), true);
  let dups = (await board()).postings.filter(p => p.id === 'dup-1');
  log('v3 #3 duplicate new ids in one file: last wins, confirm says add 1 new', dups.length === 1 && dups[0].title === 'Fake Dup Second' && /add 1 new/.test(ddup.join(' ')) && /update 0 existing/.test(ddup.join(' ')), 'count ' + dups.length + ' ' + JSON.stringify(dups.map(p => p.title)) + ' ' + JSON.stringify(ddup));
  await setBoard({ settings: { payFloor: 60000 }, postings: [full('dup-x', 'Fake Dup Existing')] });
  ddup = await importFile(await writeFixture('dup-existing', { settings: {}, postings: [{ id: 'dup-x', title: 'Fake Dup Existing', company: 'Test Org (fake)', status: 'Interview' }, { id: 'dup-x', title: 'Fake Dup Existing', company: 'Test Org (fake)', status: 'Offer' }, { id: 'dup-y', title: 'Fake Dup New Y', company: 'Test Org (fake)', status: 'Found' }] }), true);
  const dxs = (await board()).postings.filter(p => p.id === 'dup-x');
  log('v3 #3 duplicate ids matching an existing posting: last wins, confirm says add 1 new and update 1 existing', dxs.length === 1 && dxs[0].status === 'Offer' && /add 1 new/.test(ddup.join(' ')) && /update 1 existing/.test(ddup.join(' ')), JSON.stringify(dxs.map(p => p.status)) + ' ' + JSON.stringify(ddup));

  // #4 bad saved entries at startup
  const startupCase = async (name, raw) => {
    await js("localStorage.clear()"); await reload();
    await setRaw(raw);
    await reload();
    const errs = await js("window.__errs||[]");
    const cards = await cardInfo();
    const addWorks = await js("(()=>{document.querySelector('#add').click();const open=!document.querySelector('#modal').classList.contains('hidden');document.querySelector('#cancel').click();return open})()");
    return { name, errs, cards, addWorks };
  };
  let sc = await startupCase('null entry', '{"postings":[null,{"id":"ok-1","title":"Fake Good Entry","company":"Test Org (fake)","status":"Found"}],"settings":{}}');
  log('v3 #4 stored null entry skipped, good entry still shown, no crash', sc.errs.length === 0 && sc.cards.length === 1 && sc.cards[0].id === 'ok-1' && sc.addWorks, 'errors ' + JSON.stringify(sc.errs) + '; cards ' + JSON.stringify(sc.cards.map(c => c.id)));
  sc = await startupCase('numeric deadline', JSON.stringify({ settings: {}, postings: [full('n1', 'Fake Numeric Deadline', { deadline: 20261220 }), full('n2', 'Fake Normal')] }));
  log('v3 #4 stored numeric deadline does not crash; both entries shown', sc.errs.length === 0 && sc.cards.length === 2 && sc.addWorks, 'errors ' + JSON.stringify(sc.errs) + '; cards ' + JSON.stringify(sc.cards.map(c => c.id + ':' + c.badges.join('/'))));
  sc = await startupCase('missing fields', JSON.stringify({ settings: {}, postings: [{ id: 'mf-1' }, 'text', 42, full('mf-ok', 'Fake OK')] }));
  log('v3 #4 stored entries missing title/company/status or not objects are skipped', sc.errs.length === 0 && sc.cards.length === 1 && sc.cards[0].id === 'mf-ok', 'errors ' + JSON.stringify(sc.errs) + '; cards ' + JSON.stringify(sc.cards.map(c => c.id)));
  sc = await startupCase('stored js link', JSON.stringify({ settings: {}, postings: [full('jl-1', 'Fake Stored JS Link', { link: 'javascript:alert(1)' })] }));
  log('v3 stored javascript: link is not rendered as a link', sc.errs.length === 0 && sc.cards.length === 1 && !(sc.cards[0].href || '').toLowerCase().startsWith('javascript:'), JSON.stringify(sc.cards));
  await js("localStorage.clear()"); await reload();
  await setRaw('not json {');
  await reload();
  const backupKeys = await js("Object.keys(localStorage).filter(k=>k!=='" + KEY + "').map(k=>k+'='+localStorage.getItem(k))");
  const notice = await js("window.__dialogs.slice()");
  log('v3 #4 unreadable stored text is backed up under a separate key before fallback', backupKeys.some(k => k.endsWith('=not json {')), 'other keys: ' + JSON.stringify(backupKeys) + '; dialogs ' + JSON.stringify(notice) + '; cards ' + (await cardInfo()).length);

  // #5 save failure
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: "(()=>{const o=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){if(k==='" + KEY + "'&&sessionStorage.getItem('__quotaFull')){throw new DOMException('quota','QuotaExceededError')}return o.call(this,k,v)}})()" });
  await js("localStorage.clear()"); await reload();
  await js("sessionStorage.setItem('__quotaFull','1')"); await reload();
  const beforeQuota = await rawBoard();
  await js("window.__dialogs=[];document.querySelector('#add').click()"); await delay(150);
  await fill({ title: 'Fake Quota Job', company: 'Test Org (fake)', town: 'Faketown', payLow: '', payHigh: '', deadline: '', link: '', notes: '', status: 'Found' });
  await delay(300);
  const qDlg = await js("window.__dialogs.slice()");
  const qVisible = await js("document.body.innerText.includes('Fake Quota Job')");
  log('v3 #5 add when saving fails: error shown, posting not shown as saved, storage unchanged', qDlg.some(x => x.startsWith('alert:')) && !qVisible && (await rawBoard()) === beforeQuota, 'dialogs ' + JSON.stringify(qDlg) + '; visible ' + qVisible);
  await js("if(!document.querySelector('#modal').classList.contains('hidden'))document.querySelector('#cancel').click()");
  await js("window.__dialogs=[];document.querySelector('#payFloor').value='71000';document.querySelector('#payFloor').dispatchEvent(new Event('change',{bubbles:true}))"); await delay(200);
  const qDlg2 = await js("window.__dialogs.slice()");
  const floorShown = await js("document.querySelector('#payFloor').value");
  log('v3 #5 pay floor change when saving fails: error shown, storage unchanged', qDlg2.some(x => x.startsWith('alert:')) && (await rawBoard()) === beforeQuota, JSON.stringify(qDlg2) + '; field shows ' + floorShown);
  await js("window.__dialogs=[];document.querySelector('#clearExamples').click()"); await delay(200);
  const qDlg3 = await js("window.__dialogs.slice()");
  const exCards = await js("[...document.querySelectorAll('.card')].filter(c=>c.innerText.includes('Example data')).length");
  log('v3 #5 clear examples when saving fails: error shown, examples still on board and in storage', qDlg3.some(x => x.startsWith('alert:')) && exCards === 4 && (await rawBoard()) === beforeQuota, JSON.stringify(qDlg3) + '; example cards ' + exCards);
  await js("sessionStorage.removeItem('__quotaFull')"); await reload();
  await js("document.querySelector('#add').click()"); await delay(150);
  await fill({ title: 'Fake Saved Job', company: 'Test Org (fake)', town: 'Faketown', payLow: '', payHigh: '', deadline: '', link: '', notes: '', status: 'Found' }); await delay(200);
  await js("sessionStorage.setItem('__quotaFull','1')");
  const beforeDel = await rawBoard();
  await js("window.__dialogs=[];(()=>{const c=[...document.querySelectorAll('.card')].find(c=>c.innerText.includes('Fake Saved Job'));c&&c.querySelector('.delete').click()})()"); await delay(200);
  const qDlg4 = await js("window.__dialogs.slice()");
  log('v3 #5 delete when saving fails: error shown, posting stays', qDlg4.some(x => x.startsWith('alert:')) && (await js("document.body.innerText.includes('Fake Saved Job')")) && (await rawBoard()) === beforeDel, JSON.stringify(qDlg4));
  const beforeImp = await rawBoard();
  const qImp = await importFile(await writeFixture('quota-import', { settings: {}, postings: [full('qi-1', 'Fake Quota Import')] }), true);
  log('v3 #5 import when saving fails: error shown, board unchanged', qImp.some(x => x.startsWith('alert:')) && (await rawBoard()) === beforeImp && !(await js("document.body.innerText.includes('Fake Quota Import')")), JSON.stringify(qImp));
  await js("sessionStorage.removeItem('__quotaFull')"); await reload();
  await js("localStorage.clear()"); await reload();

  const res = await reqs();
  log('no external resource loads', res.every(u => u.startsWith('file:') || u.startsWith('data:') || u.startsWith('blob:')), JSON.stringify(res));
} catch (e) {
  console.error('ERROR', e.stack || e); results.push({ name: 'script error', pass: false, detail: String(e) });
} finally {
  await writeFile(path.join(proof, 'verify-results.json'), JSON.stringify(results, null, 2) + '\n');
  if (ws) ws.close(); chrome.kill('SIGTERM'); await delay(300);
  console.log('SUMMARY: ' + results.filter(r => r.pass).length + ' passed, ' + results.filter(r => !r.pass).length + ' failed');
}
