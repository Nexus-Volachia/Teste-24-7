import fs from 'node:fs';

// Kawa Defender: keeps the account in the top KEEP_RANK of the live tables (evento, disputa_mes)
// with a small lead over the first position outside the guaranteed zone.
// Reference row is top[KEEP_RANK] (0-based):
//   KEEP_RANK=2 -> top[2] = 3rd place. In 1st/2nd: gap = myVal - 3rd. In 3rd/4th+: gap <= 0 -> run.
//   Fewer than KEEP_RANK+1 rows -> +Infinity (nothing to chase).
//   Not ranked at all -> -Infinity (must run).
const ME = '1a3e53cc-9595-40a8-b1ad-9a234981536e';
const REPO = 'Nexus-Volachia/Teste-24-7';
const START_GAP = Number(process.env.DEFEND_START_MIN || 10);
const STOP_GAP = Number(process.env.DEFEND_STOP_MIN || 30);
const KEEP_RANK = Number(process.env.KEEP_RANK || 2);
const PAUSED = (process.env.FARM_PAUSED || '').trim() === '1';
const KAWA = 'https://kawaflix.com.br';
const GH = 'https://api.github.com';
// github.token (actions: write) works for workflow_dispatch and force-cancel; PAT is only a fallback.
const GH_TOKENS = [process.env.GH_TOKEN, process.env.GH_DISPATCH_TOKEN].filter(Boolean);
let cookie = (process.env.KAWA_COOKIE || '').trim();

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BROWSER_HEADERS = { Accept: 'application/json, text/plain, */*', 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8', Origin: KAWA, Referer: KAWA + '/', 'User-Agent': UA };

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmtGap = v => v === null ? 'n/a' : Number.isFinite(v) ? `${Math.round(v)}min` : (v > 0 ? '+inf' : '-inf');

async function kawa(method, p, body) {
  const headers = { ...BROWSER_HEADERS, Cookie: cookie };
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
        const r = await fetch(KAWA + '/api/contas/entrar', { method: 'POST', headers: { 'Content-Type': 'application/json', ...BROWSER_HEADERS }, body: JSON.stringify({ email, senha }) });
        const sc = r.headers.getSetCookie?.() ?? [];
        if (r.ok && sc.length) { cookie = sc.map(x => x.split(';')[0]).join('; '); cl = await kawa('GET', '/api/comunidade/classificacao'); }
      }
    }
  }
  if (cl.status !== 200) throw new Error(`classification ${cl.status}: ${cl.txt.slice(0, 160)}`);

  // A fresh login can land on another profile of the account; always read the ME profile.
  const eu = await kawa('GET', '/api/contas/eu');
  if (eu.status === 200 && eu.j?.perfilAtual !== ME) {
    const body = { id: ME };
    const main = (eu.j?.perfis ?? []).find(p => p.id === ME);
    if (main?.trancado || main?.temPin) body.pin = (process.env.KAWA_PIN || '').trim();
    const sw = await kawa('POST', '/api/contas/perfil', body);
    log('profile select', sw.status, sw.txt.slice(0, 90));
    if (sw.status === 200) cl = await kawa('GET', '/api/comunidade/classificacao');
    if (cl.status !== 200) throw new Error(`classification after select ${cl.status}: ${cl.txt.slice(0, 160)}`);
  }
  return cl.j;
}

function gaps(cl) {
  const out = {};
  for (const code of ['evento', 'disputa_mes']) {
    const t = (cl.tabelas ?? []).find(x => x.codigo === code);
    const top = Array.isArray(t?.top) ? t.top : [];
    if (!t || top.length === 0) { out[code] = { myVal: null, myPos: null, ref: null, gap: null }; continue; }
    const myRow = top.find(x => x.perfilId === ME);
    const myVal = t?.minhaPosicao?.valor ?? myRow?.valor ?? null;
    const myPos = t?.minhaPosicao?.posicao ?? (myRow ? top.indexOf(myRow) + 1 : null);
    // top[KEEP_RANK] is the first position outside the guaranteed zone (0-based).
    const ref = top[KEEP_RANK] ?? null;
    const rv = ref ? Number(ref.valor) : NaN;
    const gap = myVal == null ? -Infinity : (ref && Number.isFinite(rv) ? Number(myVal) - rv : Infinity);
    out[code] = { myVal, myPos, ref: ref ? { nome: ref.nome, posicao: KEEP_RANK + 1, valor: rv } : null, gap };
  }
  return out;
}

async function gh(method, p, body) {
  if (!GH_TOKENS.length) throw new Error('GH_TOKEN / GH_DISPATCH_TOKEN missing');
  let last = null;
  for (const token of GH_TOKENS) {
    const res = await fetch(GH + p, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const txt = await res.text();
    let j = null; try { j = JSON.parse(txt); } catch {}
    last = { status: res.status, txt, j };
    if (res.status >= 200 && res.status < 300) return last;
  }
  return last;
}

const MONITOR_SECONDS = Number(process.env.MONITOR_SECONDS || 0);
let summaryInit = false;

function writeSummary(ge, gd, active, action) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  try {
    if (!summaryInit) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '| hora UTC | evento gap | disputa_mes gap | active | ação |\n|---|---|---|---|---|\n');
      summaryInit = true;
    }
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `| ${new Date().toISOString().slice(11, 19)} | ${fmtGap(ge)} | ${fmtGap(gd)} | ${active.length} | ${action} |\n`);
  } catch {}
}

async function tick() {
  const cl = await ensureKawaSession();
  const g = gaps(cl);
  const ge = g.evento.gap;
  const gd = g.disputa_mes.gap;
  log('GAPS', JSON.stringify({
    geradaEm: cl.geradaEm, keepRank: KEEP_RANK, start: START_GAP, stop: STOP_GAP, paused: PAUSED,
    evento: { ...g.evento, gap: g.evento.gap === null ? null : fmtGap(g.evento.gap) },
    disputa_mes: { ...g.disputa_mes, gap: g.disputa_mes.gap === null ? null : fmtGap(g.disputa_mes.gap) },
  }));

  const runsRes = await gh('GET', `/repos/${REPO}/actions/runs?per_page=50`);
  if (runsRes.status !== 200) throw new Error(`list runs ${runsRes.status}: ${runsRes.txt.slice(0, 160)}`);
  const active = (runsRes.j.workflow_runs ?? []).filter(r =>
    ['in_progress', 'queued', 'waiting', 'requested', 'pending'].includes(r.status) &&
    r.name === 'Kawa 24h Runner'
  );
  log('ACTIVE', JSON.stringify(active.map(r => ({ id: r.id, name: r.name, status: r.status }))));

  const gapsKnown = [ge, gd].filter(v => v !== null);
  const shouldRun = !PAUSED && gapsKnown.some(v => v <= START_GAP);
  const canStop = PAUSED || (gapsKnown.length > 0 && gapsKnown.every(v => v >= STOP_GAP));

  let action;
  if (active.length) {
    if (canStop) {
      action = PAUSED ? 'STOP(paused)' : 'STOP(gap)';
      for (const r of active) {
        const cr = await gh('POST', `/repos/${REPO}/actions/runs/${r.id}/force-cancel`);
        log('CANCEL', r.id, r.name, cr.status);
      }
    } else {
      action = 'KEEP';
      log('KEEP RUNNING; need both gaps >=', STOP_GAP, 'got', fmtGap(ge), fmtGap(gd));
    }
  } else if (shouldRun) {
    action = 'DISPATCH';
    const dr = await gh('POST', `/repos/${REPO}/actions/workflows/kawa-24h.yml/dispatches`, { ref: 'main' });
    log('DISPATCH kawa-24h.yml', dr.status, dr.txt.slice(0, 160));
  } else {
    action = 'IDLE';
    log('IDLE; both gaps above start threshold');
  }
  writeSummary(ge, gd, active, action);
}

async function main() {
  if (MONITOR_SECONDS <= 0) {
    await tick();
    return;
  }
  const deadline = Date.now() + MONITOR_SECONDS * 1000;
  log('MONITOR START', JSON.stringify({ monitorSeconds: MONITOR_SECONDS, start: START_GAP, stop: STOP_GAP, keepRank: KEEP_RANK, paused: PAUSED }));
  let errors = 0;
  while (true) {
    try { await tick(); errors = 0; }
    catch (e) {
      errors++;
      log('TICK ERROR', errors, String(e));
      if (errors >= 10) throw new Error(`10 consecutive tick errors: ${e}`);
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.max(1000, Math.min(120000, deadline - Date.now())));
  }
  log('MONITOR WINDOW END; dispatching next monitor');
  const dr = await gh('POST', `/repos/${REPO}/actions/workflows/kawa-defender.yml/dispatches`, { ref: 'main' });
  log('SELF DISPATCH', dr.status, dr.txt.slice(0, 160));
  // A non-2xx self-dispatch used to end green and kill the chain silently.
  if (dr.status < 200 || dr.status >= 300) throw new Error(`self-dispatch failed: ${dr.status}`);
}

main().catch(e => { console.error('DEFENDER ERROR', String(e)); process.exit(1); });
