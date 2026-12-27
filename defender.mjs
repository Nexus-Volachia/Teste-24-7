import fs from 'node:fs';

const ME = '1a3e53cc-9595-40a8-b1ad-9a234981536e';
const REPO = 'Nexus-Volachia/Teste-24-7';
const START_GAP = Number(process.env.DEFEND_START_MIN || 60);
const STOP_GAP = Number(process.env.DEFEND_STOP_MIN || 120);
const KAWA = 'https://kawaflix.com.br';
const GH = 'https://api.github.com';
const GH_TOKEN = (process.env.GH_DISPATCH_TOKEN || '').trim();
let cookie = (process.env.KAWA_COOKIE || '').trim();

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function kawa(method, p, body) {
  const headers = { Cookie: cookie, Accept: 'application/json' };
  const init = { method, headers, redirect: 'manual' };
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(KAWA + p, init);
  const sc = res.headers.getSetCookie?.() ?? [];
  if (sc.length) {
    const jar = new Map(cookie.split(/;\s*/).filter(Boolean).map(c => { const i = c.indexOf('='); return [c.slice(0, i), c.slice(i + 1)]; }));
    for (const c of sc) { const kv = c.split(';')[0]; const i = kv.indexOf('='); if (i > 0) jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  const txt = await res.text();
  let j = null; try { j = JSON.parse(txt); } catch {}
  return { status: res.status, txt, j };
}

async function ensureKawaSession() {
  let cl = await kawa('GET', '/api/comunidade/classificacao');
  if (cl.status === 423 || cl.status === 401) {
    const pin = (process.env.KAWA_PIN || '').trim();
    if (cl.status === 423 && pin) {
      const un = await kawa('POST', '/api/contas/perfil', { id: ME, pin });
      log('profile unlock', un.status, un.txt.slice(0, 100));
      cl = await kawa('GET', '/api/comunidade/classificacao');
    }
    if (cl.status === 401) {
      const email = process.env.KAWA_EMAIL, senha = process.env.KAWA_SENHA;
      if (email && senha) {
        const r = await fetch(KAWA + '/api/contas/entrar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, senha }) });
        const sc = r.headers.getSetCookie?.() ?? [];
        if (r.ok && sc.length) { cookie = sc.map(x => x.split(';')[0]).join('; '); cl = await kawa('GET', '/api/comunidade/classificacao'); }
      }
    }
  }
  if (cl.status !== 200) throw new Error(`classification ${cl.status}: ${cl.txt.slice(0, 160)}`);
  return cl.j;
}

function gaps(cl) {
  const out = {};
  for (const code of ['evento', 'disputa_mes']) {
    const t = (cl.tabelas ?? []).find(x => x.codigo === code);
    const top = t?.top ?? [];
    const mine = top.find(x => x.perfilId === ME);
    const myVal = t?.minhaPosicao?.valor ?? mine?.valor ?? null;
    const third = top.find(x => x.posicao === 3) ?? top[2] ?? null;
    if (myVal == null || !third) {
      out[code] = { myVal, thirdVal: third?.valor ?? null, thirdName: third?.nome ?? null, gap: null };
    } else {
      out[code] = { myVal, thirdVal: third.valor, thirdName: third.nome, gap: myVal - third.valor };
    }
  }
  return out;
}

async function gh(method, p, body) {
  if (!GH_TOKEN) throw new Error('GH_DISPATCH_TOKEN missing');
  const res = await fetch(GH + p, {
    method,
    headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const txt = await res.text();
  let j = null; try { j = JSON.parse(txt); } catch {}
  return { status: res.status, txt, j };
}

const MONITOR_SECONDS = Number(process.env.MONITOR_SECONDS || 0);

async function tick() {
  const cl = await ensureKawaSession();
  const g = gaps(cl);
  const ge = g.evento.gap;
  const gd = g.disputa_mes.gap;
  log('GAPS', JSON.stringify({ geradaEm: cl.geradaEm, evento: g.evento, disputa_mes: g.disputa_mes, start: START_GAP, stop: STOP_GAP }));

  const runsRes = await gh('GET', `/repos/${REPO}/actions/runs?per_page=50`);
  if (runsRes.status !== 200) throw new Error(`list runs ${runsRes.status}: ${runsRes.txt.slice(0, 160)}`);
  const active = (runsRes.j.workflow_runs ?? []).filter(r =>
    ['in_progress', 'queued', 'waiting', 'requested', 'pending'].includes(r.status) &&
    ['Kawa 24h Runner', 'Kawa Cycle 2'].includes(r.name)
  );
  log('ACTIVE', JSON.stringify(active.map(r => ({ id: r.id, name: r.name, status: r.status }))));

  const shouldRun = (ge == null) || (gd == null) || ge <= START_GAP || gd <= START_GAP;
  const canStop = ge != null && gd != null && ge >= STOP_GAP && gd >= STOP_GAP;

  if (active.length) {
    if (canStop) {
      for (const r of active) {
        const cr = await gh('POST', `/repos/${REPO}/actions/runs/${r.id}/force-cancel`);
        log('CANCEL', r.id, r.name, cr.status);
      }
    } else {
      log('KEEP RUNNING; need both gaps >=', STOP_GAP);
    }
  } else if (shouldRun) {
    const dr = await gh('POST', `/repos/${REPO}/actions/workflows/kawa-24h.yml/dispatches`, { ref: 'main' });
    log('DISPATCH kawa-24h.yml', dr.status, dr.txt.slice(0, 160));
  } else {
    log('IDLE; both gaps above start threshold');
  }
}

async function main() {
  if (MONITOR_SECONDS <= 0) {
    await tick();
    return;
  }
  const deadline = Date.now() + MONITOR_SECONDS * 1000;
  log('MONITOR START', JSON.stringify({ monitorSeconds: MONITOR_SECONDS, stop: STOP_GAP, start: START_GAP }));
  while (true) {
    try { await tick(); } catch (e) { log('TICK ERROR', String(e)); }
    if (Date.now() >= deadline) break;
    await sleep(Math.max(1000, Math.min(120000, deadline - Date.now())));
  }
  log('MONITOR WINDOW END; dispatching next monitor');
  const dr = await gh('POST', `/repos/${REPO}/actions/workflows/kawa-defender.yml/dispatches`, { ref: 'main' });
  log('SELF DISPATCH', dr.status, dr.txt.slice(0, 160));
}

main().catch(e => { console.error('DEFENDER ERROR', String(e)); process.exit(1); });
