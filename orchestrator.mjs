import fs from 'node:fs';
import path from 'node:path';
const base = 'https://kawaflix.com.br';
const dir = process.env.KAWA_STATE_DIR || path.join(process.env.TEMP || '/tmp', 'kawa', 'auth');
fs.mkdirSync(dir, { recursive: true });
const raw = (process.env.KAWA_COOKIE || (fs.existsSync(path.join(dir, 'cookie.txt')) ? fs.readFileSync(path.join(dir, 'cookie.txt'), 'utf8') : '')).trim();
if (!raw) { console.error('KAWA_COOKIE missing'); process.exit(1); }
const headersBase = { Cookie: raw, Accept: 'application/json' };
const STATUS_FILE = path.join(dir, 'orchestrator_status.json');
const LOG_FILE = path.join(dir, 'orchestrator.log');
const REPROCESS_DONE_FILE = path.join(dir, 'reprocess_done.json');
const COMMENTED_FILE = path.join(dir, 'commented_episodes.json');
let reprocessDone = new Set();
let commentedEps = new Set();
function loadReprocessDone() {
  try {
    const arr = JSON.parse(fs.readFileSync(REPROCESS_DONE_FILE, 'utf8'));
    reprocessDone = new Set(Array.isArray(arr) ? arr : []);
  } catch { reprocessDone = new Set(); }
  return reprocessDone;
}
function markReprocessDone(id) {
  reprocessDone.add(id);
  try { fs.writeFileSync(REPROCESS_DONE_FILE, JSON.stringify([...reprocessDone], null, 1)); } catch {}
}
function loadCommented() {
  try {
    const arr = JSON.parse(fs.readFileSync(COMMENTED_FILE, 'utf8'));
    commentedEps = new Set(Array.isArray(arr) ? arr : []);
  } catch { commentedEps = new Set(); }
  return commentedEps;
}
function saveCommented() {
  try { fs.writeFileSync(COMMENTED_FILE, JSON.stringify([...commentedEps], null, 1)); } catch {}
}
function fmtTempo(sec) {
  const b = Math.max(0, Math.floor(sec));
  const h = Math.floor(b / 3600), m = Math.floor((b % 3600) / 60), s = String(b % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
const COMMENT_PREFIX = 'Estou Aqui Novamente';
function isMyComment(c) {
  if (!c) return false;
  const autor = c.autor ?? {};
  const perfilId = typeof autor === 'object' ? autor.perfilId : null;
  if (perfilId && perfilId === ME) return true;
  for (const r of c.respostas ?? []) if (isMyComment(r)) return true;
  return false;
}
async function hasCommentOnServer(epId) {
  try {
    const r = await call('GET', `/api/interacoes/episodios/${epId}`);
    if (r.status !== 200) {
      log(`COMMENT CHECK ${epId.slice(0, 8)} -> ${r.status}; skipping comment to avoid duplicate`);
      return true;
    }
    const list = r.j?.comentarios ?? [];
    return list.some(c => isMyComment(c));
  } catch {
    log(`COMMENT CHECK ${epId.slice(0, 8)} -> net error; skipping comment to avoid duplicate`);
    return true;
  }
}
// One comment per episode, ever. Skips if this episode was already commented in a
// previous run/slot (state/commented_episodes.json) or already has a comment by this
// account on the server. Text: `Estou Aqui Novamente #1 @m:ss` (no parentheses).
async function postEpComment(sess, whenLabel) {
  const epId = sess.ep.id;
  if (COMMENTS_DISABLED) {
    log(`COMMENT DISABLED ${sess.ep.obra}#${sess.ep.numero} (${whenLabel})`);
    return false;
  }
  if (commentedEps.has(epId)) {
    log(`COMMENT SKIP ${sess.ep.obra}#${sess.ep.numero} (${whenLabel}) already commented (local)`);
    return false;
  }
  if (await hasCommentOnServer(epId)) {
    commentedEps.add(epId); saveCommented();
    log(`COMMENT SKIP ${sess.ep.obra}#${sess.ep.numero} (${whenLabel}) already commented (server)`);
    return false;
  }
  // reserve now so two concurrent sessions never comment the same episode
  commentedEps.add(epId);
  const marker = '@' + fmtTempo(sess.ep.dur);
  const texto = `${COMMENT_PREFIX} #1 ${marker}`;
  let r = await call('POST', `/api/interacoes/episodios/${sess.ep.id}/comentarios`, { texto });
  if (r.status === 429) { await sleep(3000); r = await call('POST', `/api/interacoes/episodios/${sess.ep.id}/comentarios`, { texto }); }
  if (r.status === 200 || r.status === 201) {
    saveCommented();
    log(`COMMENT ${sess.ep.obra}#${sess.ep.numero} (${whenLabel}) -> ${r.j?.id} | ${texto}`);
    return true;
  }
  commentedEps.delete(epId); // failed -> allow a retry later
  log(`COMMENT FAIL ${sess.ep.obra}#${sess.ep.numero} -> ${r.status} ${r.txt.slice(0, 100)}`);
  return false;
}
const RUN_SECONDS = Number(process.env.RUN_SECONDS || 8 * 3600);
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS || 4);
const PROFILE_PIN = (process.env.KAWA_PIN || '').trim();
const COMMENTS_DISABLED = process.env.COMMENTS_DISABLED === '1';
const START = Date.now();
const END_AT = START + RUN_SECONDS * 1000;
const ME = '1a3e53cc-9595-40a8-b1ad-9a234981536e';
const MAIN_SLUG = 'o-melhor-curandeiro-da-academia-de-magia-ofensiva';
const NEW_SLUGS = new Set([
  'o-rei-cavaleiro-que-voltou-com-um-deus', 'o-criador-de-finais-ruins', 'o-mestre-espadachim-que-abraca-as-estrelas',
  'sobrevivendo-como-um-genio-com-os-dias-contados', 'o-escolhido-de-rank-sss', 'a-saga-de-cultivo-do-regressor',
  'iniciando-o-sistema-da-seita', 'o-melhor-curandeiro-da-academia-de-magia-ofensiva',
]);
const log = (...a) => {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${a.join(' ')}`;
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch {}
  console.log(line);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function call(method, p, body, timeoutMs = 25000) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const headers = { ...headersBase };
      const init = { method, headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) };
      if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
      const res = await fetch(base + p, init);
      const txt = await res.text();
      let j = null; try { j = JSON.parse(txt); } catch {}
      return { status: res.status, txt, j };
    } catch (e) {
      if (attempt === 2) throw e;
      await sleep(1500);
    }
  }
}
async function getStats() {
  try {
    const [rt, jr, cl] = await Promise.all([call('GET', '/api/jornada/retrospectiva'), call('GET', '/api/jornada'), call('GET', '/api/comunidade/classificacao')]);
    const tables = {};
    for (const t of cl.j?.tabelas ?? []) tables[t.codigo] = { minha: t.minhaPosicao ?? null, top1: t.top?.[0] ? { nome: t.top[0].nome, valor: t.top[0].valor } : null, topLen: t.top?.length ?? 0 };
    const comp = (jr.j?.conquistas ?? []).find(c => c.codigo === 'completista');
    return {
      retro: { episodios: rt.j?.episodios, terminados: rt.j?.terminados, horas: rt.j?.horas, dez: rt.j?.minutosPorMes?.[11] },
      jornada: { xp: jr.j?.xp, rank: jr.j?.rank?.letra, numeros: jr.j?.numeros, completista: comp?.obtidaEm ?? null },
      tables, geradaEm: cl.j?.geradaEm,
    };
  } catch (e) { return { error: String(e) }; }
}
function writeStatus(extra = {}) {
  try {
    fs.writeFileSync(STATUS_FILE, JSON.stringify({
      updatedAt: new Date().toISOString(), startedAt: new Date(START).toISOString(), endAt: new Date(END_AT).toISOString(),
      elapsedSec: Math.round((Date.now() - START) / 1000),
      ...extra,
    }, null, 1));
  } catch {}
}
let active = [];
let pending = [];
let filler = [];
let fillerIdx = 0;
let completed = [];
const status = { opened: 0, completions: 0, errors: 0, lastStats: null };
async function loginFallback() {
  const email = process.env.KAWA_EMAIL, senha = process.env.KAWA_SENHA;
  if (!email || !senha) return false;
  try {
    const r = await fetch(base + '/api/contas/entrar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, senha }) });
    const sc = r.headers.getSetCookie?.() ?? [];
    const cookies = sc.map(c => c.split(';')[0]).filter(Boolean);
    if (r.ok && cookies.length) { headersBase.Cookie = cookies.join('; '); log('re-login ok; cookies', cookies.length); return true; }
  } catch (e) { log('login fallback err', String(e)); }
  return false;
}
async function ensureMainProfile() {
  let eu = await call('GET', '/api/contas/eu');
  if (eu.status === 401) { if (await loginFallback()) eu = await call('GET', '/api/contas/eu'); }
  const main = (eu.j?.perfis ?? []).find(p => p.id === ME);
  const locked = !!main?.trancado;
  if (eu.j?.perfilAtual !== ME || locked) {
    const body = { id: ME };
    if (locked || main?.temPin) body.pin = PROFILE_PIN;
    const sw = await call('POST', '/api/contas/perfil', body);
    log(`profile select/unlock -> ${sw.status}${body.pin ? ' with PIN' : ''}${sw.status === 423 ? ' ' + sw.txt.slice(0, 80) : ''}`);
    if (sw.status === 200) eu = await call('GET', '/api/contas/eu');
  }
  log('account profile:', eu.j?.perfilAtual?.slice(0, 8), 'plano', eu.j?.assinatura?.plano?.id, 'telas', eu.j?.assinatura?.plano?.telas);
}
async function loadQueue() {
  const cat = await call('GET', '/api/catalogo');
  const done = loadReprocessDone();
  const qs = []; const fs2 = []; let skipped = 0;
  for (const o of cat.j?.obras ?? []) {
    for (const a of o.arcos ?? []) for (const e of a.episodios ?? []) {
      const prog = Math.max(0, Math.min(1, Number(e.progresso) || 0));
      const item = { id: e.id, dur: e.duracaoSeg, prog, obra: o.slug, numero: e.numero ?? 0, titulo: e.titulo ?? '' };
      if (prog >= 0.999) fs2.push(item);
      if (done.has(item.id)) { skipped++; continue; }
      qs.push({ ...item, recount: prog > 0.001 });
    }
  }
  // Reprocess the ENTIRE catalog once. Old 100% episodes (the ~320 that never
  // credited maratonista/completista/XP) go first, shortest first; then remaining
  // partial/fresh episodes. State/reprocess_done.json prevents repeats across slots.
  qs.sort((a, b) => {
    const ca = a.prog >= 0.999 ? 0 : 1, cb = b.prog >= 0.999 ? 0 : 1;
    if (ca !== cb) return ca - cb;
    return a.dur - b.dur;
  });
  fs2.sort((a, b) => b.dur - a.dur);
  pending = qs;
  filler = fs2.slice(0, 40);
  const totalWall = Math.round(qs.reduce((s, e) => s + e.dur / 2, 0) / MAX_SESSIONS);
  log(`queue loaded: ALL remaining=${pending.length} skippedDone=${skipped} maxSessions=${MAX_SESSIONS} totalWall=${totalWall}s (~${(totalWall / 3600).toFixed(1)}h) first=${pending[0]?.obra}#${pending[0]?.numero} dur=${pending[0]?.dur} prog=${pending[0]?.prog}`);
}
async function openWithRetry(ep) {
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const r = await call('POST', '/api/reproducao', { episodioId: ep.id, forcar: false });
      if (r.status === 201 && r.j?.sessao) return r.j;
      if (r.status === 429) { log('open 429; sleep 61s'); await sleep(61000); continue; }
      if (r.status === 409) {
        const f = await call('POST', '/api/reproducao', { episodioId: ep.id, forcar: true });
        if (f.status === 201 && f.j?.sessao) return f.j;
        if (f.status === 429) { log('open forcar 429; sleep 61s'); await sleep(61000); continue; }
        log('open forcar fail', f.status, f.txt.slice(0, 100)); await sleep(4000); continue;
      }
      log('open fail', r.status, r.txt.slice(0, 120)); await sleep(4000);
    } catch (e) { log('open net err', String(e)); await sleep(3000); }
  }
  return null;
}
async function startNextSession() {
  let ep, isCompletion;
  if (pending.length) { ep = pending.shift(); isCompletion = true; }
  else if (filler.length) { ep = filler[fillerIdx++ % filler.length]; isCompletion = false; }
  else return false;
  let j = await openWithRetry(ep);
  if (!j) { if (isCompletion) pending.unshift(ep); return false; }
  let ini = isCompletion ? Math.max(0, Number(j.inicioSeg) || 0) : 0;
  if (isCompletion && (ini > 0 || ep.recount)) {
    // Reset a partial/recount episode to 0, close the reset session, then reopen clean at inicioSeg=0.
    // This makes the completion session identical to a fresh watch for terminados/XP/maratonista.
    const rz = await call('POST', `/api/reproducao/${j.sessao}/sinal`, { segundos: 0, concluido: false });
    await call('POST', `/api/reproducao/${j.sessao}/encerrar`, {});
    if (rz.status === 200) {
      const j2 = await openWithRetry(ep);
      if (!j2) { if (isCompletion) pending.unshift(ep); return false; }
      j = j2; ini = Math.max(0, Number(j2.inicioSeg) || 0);
      log(`RESET ${ep.obra}#${ep.numero}${ep.recount ? ' (recount)' : ''} -> progress 0, reopened ini=${ini}`);
    } else {
      log(`RESET FAIL ${ep.obra}#${ep.numero} -> ${rz.status} ${rz.txt.slice(0, 80)}`);
      if (isCompletion) pending.unshift(ep);
      return false;
    }
  }
  const sess = { sess: j.sessao, ep, isCompletion, ini, openedAt: Date.now(), lastSignalAt: Date.now(), lastSeg: ini, finishing: false };
  active.push(sess);
  status.opened++;
  log(`OPEN ${isCompletion ? 'work' : 'filler'} ${ep.obra}#${ep.numero} ${ep.id.slice(0, 8)} dur=${ep.dur} ini=${ini} session=${j.sessao.slice(0, 8)} slot=${active.length}/${MAX_SESSIONS}`);
  return true;
}
async function handleDue(sess) {
  const now = Date.now();
  if (sess.finishing) return;
  if (now - sess.lastSignalAt < 29500) return;
  const elapsed = (now - sess.openedAt) / 1000;
  const dur = sess.ep.dur;
  if (sess.isCompletion) {
    const needed = Math.max(0, dur - sess.ini);
    const readyFinal = elapsed * 2 >= needed + 0.5;
    if (readyFinal) {
      sess.finishing = true;
      await postEpComment(sess, 'pre-final');
      let sg = await call('POST', `/api/reproducao/${sess.sess}/sinal`, { segundos: dur, concluido: true });
      log(`FINAL ${sess.ep.obra}#${sess.ep.numero} wall=${Math.round(elapsed)}s -> ${sg.status} ${sg.txt.slice(0, 80)}`);
      if (sg.status !== 200) {
        // retry once after 3s
        await sleep(3000);
        sg = await call('POST', `/api/reproducao/${sess.sess}/sinal`, { segundos: dur, concluido: true });
        log(`FINAL retry -> ${sg.status} ${sg.txt.slice(0, 80)}`);
      }
      await call('POST', `/api/reproducao/${sess.sess}/encerrar`, {});
      if (sg.status === 200) {
        completed.push({ id: sess.ep.id, obra: sess.ep.obra, numero: sess.ep.numero, dur, wallSec: Math.round(elapsed), at: new Date().toISOString() });
        status.completions++;
        markReprocessDone(sess.ep.id);
      } else {
        pending.unshift(sess.ep);
      }
      active = active.filter(x => x !== sess);
      log(`COMPLETE ${sess.ep.obra}#${sess.ep.numero} => completions=${status.completions} pending=${pending.length}`);
      return;
    }
    const seg = Math.min(dur - 1, Math.floor(sess.ini + elapsed * 2));
    const sg = await call('POST', `/api/reproducao/${sess.sess}/sinal`, { segundos: seg, concluido: false });
    if (sg.status === 200) { sess.lastSignalAt = now; sess.lastSeg = seg; }
    else {
      log(`sinal work fail ${sess.ep.id.slice(0, 8)} ${sg.status} ${sg.txt.slice(0, 70)}`);
      if (sg.status === 410 || sg.status === 404) { active = active.filter(x => x !== sess); pending.unshift(sess.ep); }
      else sess.lastSignalAt = now - 20000; // retry soon
    }
  } else {
    // filler rewatch: run full effective duration
    if (elapsed >= dur / 2 + 0.5) {
      sess.finishing = true;
      await postEpComment(sess, 'filler-end');
      const sg = await call('POST', `/api/reproducao/${sess.sess}/sinal`, { segundos: dur, concluido: false });
      log(`FILLER ${sess.ep.obra}#${sess.ep.numero} done wall=${Math.round(elapsed)}s -> ${sg.status}`);
      await call('POST', `/api/reproducao/${sess.sess}/encerrar`, {});
      active = active.filter(x => x !== sess);
      log(`FILLER next; completed=${status.completions}`);
      return;
    }
    const seg = Math.min(dur - 1, Math.floor(elapsed * 2));
    const sg = await call('POST', `/api/reproducao/${sess.sess}/sinal`, { segundos: seg, concluido: false });
    if (sg.status === 200) { sess.lastSignalAt = now; sess.lastSeg = seg; }
    else {
      log(`sinal filler fail ${sess.ep.id.slice(0, 8)} ${sg.status}`);
      if (sg.status === 410 || sg.status === 404) { active = active.filter(x => x !== sess); }
      else sess.lastSignalAt = now - 20000;
    }
  }
}
let lastStatusLog = 0;
async function main() {
  loadCommented();
  log(`ORCHESTRATOR start run=${RUN_SECONDS}s commentedEps=${commentedEps.size}`);
  await ensureMainProfile();
  await loadQueue();
  let lastSnapshot = 0;
  while (Date.now() < END_AT) {
    while (active.length < MAX_SESSIONS) {
      const ok = await startNextSession();
      if (!ok) break;
    }
    if (!active.length && !pending.length) { log('nothing active and no pending; sleeping'); await sleep(30000); continue; }
    const now = Date.now();
    for (const s of [...active]) {
      try { await handleDue(s); } catch (e) { log('handleDue err', String(e)); }
    }
    if (Date.now() - lastSnapshot >= 60000 || Date.now() - lastStatusLog >= 60000) {
      lastSnapshot = Date.now(); lastStatusLog = Date.now();
      const st = await getStats();
      status.lastStats = st;
      const pendingPreview = pending.slice(0, 3).map(e => `${e.obra}#${e.numero}`).join(',');
      log(`STATUS active=${active.length} pending=${pending.length} comp=${status.completions} retro=${JSON.stringify(st.retro)} jornada=${JSON.stringify(st.jornada)}`);
      const rk = Object.entries(st.tables ?? {}).map(([k, v]) => `${k}:${v.minha?.posicao ?? '-'}(${v.minha?.valor ?? '-'})/1º=${v.top1?.nome}:${v.top1?.valor}`).join(' | ');
      log(`RANK ${rk}`);
      writeStatus({ active: active.map(s => ({ sess: s.sess.slice(0, 8), obra: s.ep.obra, num: s.ep.numero, id: s.ep.id.slice(0, 8), completion: s.isCompletion, ini: s.ini, elapsedSec: Math.round((Date.now() - s.openedAt) / 1000) })), pendingCount: pending.length, pendingPreview, completed, stats: status, lastStats: st });
    } else {
      writeStatus({ active: active.map(s => ({ sess: s.sess.slice(0, 8), obra: s.ep.obra, num: s.ep.numero, completion: s.isCompletion, elapsedSec: Math.round((Date.now() - s.openedAt) / 1000) })), pendingCount: pending.length, completed, stats: status, lastStats: status.lastStats });
    }
    await sleep(1000);
  }
  log('TIME UP; closing active sessions');
  for (const s of active) {
    try { await call('POST', `/api/reproducao/${s.sess}/encerrar`, {}); } catch {}
  }
  const st = await getStats();
  writeStatus({ finished: true, active: [], pendingCount: pending.length, completed, stats: status, lastStats: st });
  log('ORCHESTRATOR end', JSON.stringify(st.retro), JSON.stringify(st.jornada), 'completed=' + status.completions);
  fs.writeFileSync(path.join(dir, 'orchestrator_final.json'), JSON.stringify({ finishedAt: new Date().toISOString(), elapsedSec: Math.round((Date.now() - START) / 1000), completed, status, stats: st }, null, 1));
}
main().catch(async e => { log('FATAL', String(e), e?.stack ?? ''); writeStatus({ fatal: String(e) }); try { for (const s of active) await call('POST', `/api/reproducao/${s.sess}/encerrar`, {}); } catch {} process.exit(1); });
