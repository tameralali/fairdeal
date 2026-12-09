// One hand shared by link (/h/:token), for anyone who has the link, signed in or not: the hand as the
// player who shared it saw it (their own cards and any shown), played step by step on the replayer's
// table (hand-history.js) with its hand names and odds. Nothing else of the club shows.
import { esc } from './ui.js';
import { applyPrefs } from './cards.js';
import { app, fmt, gameName } from './table-core.js';
import { buildReplay, canReplay } from '/shared/replay.js';
import { feltHTML, fitFelt, feltLayout, countOdds, onReplayOdds, warmReplayOdds, icon, STEP_MS, LETTER } from './hand-history.js';
// The page is drawn into the body anew, keeping the suits' drawings (cards.js puts them first in the
// body, and every card's suit points at them)
function setBody(html) {
  const sprite = document.getElementById('suit-sprite');
  document.body.innerHTML = html;
  if (sprite) document.body.prepend(sprite);
}
import { wordmarkHTML } from './brand.js';

applyPrefs();
const token = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() || '');
const when = (at) => new Date(at).toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const HOLD_MS = 2400;

function fatal(msg) {
  setBody(`<main class="sh-gone"><a class="sh-brand" href="/">${wordmarkHTML(26)}</a><h2>${esc(msg)}</h2><p class="muted">Ask whoever sent it for a new link.</p></main>`);
}

async function start() {
  let data = null;
  try {
    const r = await fetch(`/api/shared/${encodeURIComponent(token)}`, { headers: { Accept: 'application/json' } });
    data = await r.json().catch(() => null);
    if (!r.ok) return fatal(data?.error || 'This link does not lead to a hand');
  } catch { return fatal('The hand did not load. Check your connection and try again.'); }
  const { record: rec, table, by } = data;
  if (!rec || !canReplay(rec)) return fatal('This hand cannot be replayed');
  // the replayer's table as the sharer sees it: their money, their place at the bottom
  app.dec = rec.decimals ?? 0;
  app.state = { me: { userId: by.id }, table: { id: rec.tableId, name: table.name, status: 'ended', settings: { feltColor: table.felt } } };
  const v = { cur: token, rec, R: buildReplay(rec, fmt), i: 0, playing: false, timer: null, layout: 'wide' };
  const last = v.R.steps.length - 1;
  document.title = `Hand #${rec.handNumber}, ${table.name} | The Aquarium`;
  const meta = [table.name, gameName(rec.gameType), rec.isBomb ? 'bomb pot' : '', rec.doubleBoard ? 'two boards' : '', `blinds ${fmt(rec.smallBlind)}/${fmt(rec.bigBlind)}`, rec.runCount > 1 ? `ran ${rec.runCount} times` : '', when(rec.startedAt)].filter(Boolean).join(', ');

  setBody(`<main class="hh-main sh-main" tabindex="-1" aria-label="Hand">
    <header class="sh-top"><a class="sh-brand" href="/" title="The Aquarium">${wordmarkHTML(22)}</a><span class="sh-by">Shared by ${esc(by.name || 'a player')}</span></header>
    <div class="hh-head"><div><h3>Hand #${rec.handNumber}</h3><p>${esc(meta)}</p></div></div>
    <div class="hh-stage"></div>
    <div class="hh-step" aria-live="polite"></div>
    <div class="sh-ctrl"></div>
  </main>`);
  const main = document.querySelector('.sh-main');
  const $ = (q) => main.querySelector(q);

  const controls = () => {
    const btn = (k, label, html, on = true, cls = '') => `<button type="button" class="${cls}" data-c="${k}" title="${label}" aria-label="${label}" ${on ? '' : 'disabled'}>${html}</button>`;
    return `<div class="hh-ctrl">
        ${btn('back', 'Back a step (left arrow)', icon.back, v.i > 0)}
        ${btn('play', v.playing ? 'Pause (space)' : 'Play (space)', v.playing ? icon.pause : icon.play, true, 'play')}
        ${btn('next', 'Next step (right arrow)', icon.next, v.i < last)}
      </div>
      <div class="hh-line" role="group" aria-label="Steps">${v.R.steps.map((st, k) => {
        const label = st.dealt === 'run' ? String((st.run ?? 0) + 1) : LETTER[st.dealt] || '';
        const what = st.dealt === 'run' ? `Run ${(st.run ?? 0) + 1}` : st.dealt ? st.dealt[0].toUpperCase() + st.dealt.slice(1) : st.final ? 'Result' : `Step ${k + 1}`;
        return `<button type="button" data-step="${k}" class="${k === v.i ? 'on' : k < v.i ? 'past' : ''}${label ? ' mark' : ''}${st.final ? ' fin' : ''}" title="${esc(what)}" aria-label="${esc(what)}">${label}</button>`;
      }).join('')}</div>`;
  };
  // the table wide, or upright in a tall space (a phone), its middle fitted to the seats
  const place = () => {
    const st = $('.rp-stage');
    if (!st) return;
    const r = st.getBoundingClientRect();
    const want = feltLayout(r.width, r.height);
    if (want !== v.layout) { v.layout = want; st.outerHTML = feltHTML(rec, v.R, v.R.steps[v.i], by.id, v.layout); }
    fitFelt(main);
  };
  const draw = () => {
    const st = v.R.steps[v.i];
    $('.hh-stage').innerHTML = feltHTML(rec, v.R, st, by.id, v.layout);
    $('.hh-step').innerHTML = `<span class="num">${v.i + 1}/${v.R.steps.length}</span><span>${esc(st.text)}</span>`;
    $('.sh-ctrl').innerHTML = controls();
    place();
    countOdds(main, v);
  };

  const stop = () => { clearTimeout(v.timer); v.timer = null; v.playing = false; };
  const go = (k) => { v.i = Math.max(0, Math.min(last, k)); draw(); };
  const tick = () => {
    if (!v.playing) return;
    if (v.i < last) { go(v.i + 1); v.timer = setTimeout(tick, v.i === last ? HOLD_MS : STEP_MS); return; }
    stop();
    draw();
  };
  const act = (k) => {
    if (k === 'play') {
      if (v.playing) { stop(); draw(); return; }
      v.playing = true;
      if (v.i === last) v.i = 0; // from the start again
      draw();
      v.timer = setTimeout(tick, STEP_MS);
      return;
    }
    stop();
    if (k === 'next') go(v.i + 1);
    if (k === 'back') go(v.i - 1);
  };
  main.addEventListener('click', (e) => {
    const c = e.target.closest('[data-c]');
    if (c && !c.disabled) { act(c.dataset.c); return; }
    const s = e.target.closest('[data-step]');
    if (s) { stop(); go(Number(s.dataset.step)); }
  });
  document.addEventListener('keydown', (e) => {
    const k = { ArrowRight: 'next', ArrowLeft: 'back', ' ': 'play' }[e.key];
    if (!k || e.metaKey || e.ctrlKey || e.altKey) return;
    e.preventDefault();
    act(k);
  });
  // a step's odds come once they are worked out: the step is drawn again with them
  onReplayOdds(() => draw());
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => place()).observe(main);
  draw();
  warmReplayOdds(rec, v.R);
  main.focus({ preventScroll: true });
}

start();
