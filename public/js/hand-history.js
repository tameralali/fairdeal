// Hand history: every hand of this game, or of every game of the club, in a list on the left, sorted
// and filtered, with the chosen player's result and cards on each row, and the replayer on the right.
// Stepping past the end of a hand carries straight on into the next hand of the list, and so does Play.
import { esc, dialog, toast } from './ui.js';
import { api } from './api.js';
import { cardHTML, backHTML, slotHTML, prefs, shortHandName, pctText, eqTone } from './cards.js';
import { app, emit, fmt, fmtC, gameShort, gameName } from './table-core.js';
import { ASPECT, geometry, boardFit, middleRoom } from './felt-layout.js';
import { GAME_TYPES } from '/shared/cards.js';
import { bestHand } from '/shared/evaluator.js';
import { equity, oddsKey } from '/shared/equity.js';
import { buildReplay, canReplay } from '/shared/replay.js';
import { fmtMoney } from '/shared/money.js';
import { boardName } from './game-form.js';
import { handDetailsInto, checkBadge } from './table-dialogs.js';
import { FairClient } from './fair-client.js';
import { SORTS, showChoices, runChoices, isShow, isRuns, handKey, pickHands, resultOf, topWinner } from './hand-filter.js';

export const STEP_MS = 1100;
const HOLD_MS = 2400; // how long the result stays up before Play moves on to the next hand
export const LETTER = { flop: 'F', turn: 'T', river: 'R' };
const LOOK_EVERY = 30000; // how often a history of every game looks for new hands while it is open

const when = (at) => new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
export const icon = {
  prevHand: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11.5 6 5.5 12l6 6M18.5 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5.5 8.5 12l6.5 6.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2v13.6L19 12z" fill="currentColor"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.5 5.5h3v13h-3zM13.5 5.5h3v13h-3z" fill="currentColor"/></svg>',
  next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5.5 15.5 12 9 18.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  nextHand: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.5 6l6 6-6 6M12.5 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  share: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 14.5V4M7.8 8 12 3.8 16.2 8M8.5 10.5H7A1.5 1.5 0 0 0 5.5 12v7A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5v-7a1.5 1.5 0 0 0-1.5-1.5h-1.5" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  newTab: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13.5 4.5h6v6M19.2 4.8 11 13M17.5 13.5V18a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 18V8A1.5 1.5 0 0 1 6 6.5h4.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

let current = null; // the open history, so new hands can be added to its list while it is open
const fairs = new Map(); // every game's check of its hands, for the history of every game

// start: the hand to show first (its number, or for every game its key, game.number), at step. sort,
// filter, game, runs, session and who: how the list opens. who is the player whose hands and results
// the list shows; empty or 'all' (Everyone) shows every hand with its pot. view 'details' opens on the
// details. page: the history fills a tab of its own (hands-page.js), with page.actions in its head in
// place of Close; otherwise its head has Open in new tab, which carries on in a new tab exactly where
// this one is. club: { id, data } for the hands of every game of the club (data: what
// /api/clubs/:id/hands answered, if it is at hand already). onClose(choices) hears how the list was
// left when the history closes.
export async function historyDialog({ start = null, sort = null, who = null, filter = null, game = null, runs = null, session = null, step = 0, view = null, page = null, club = null, onClose = null } = {}) {
  if (current) current.close();
  const fetchAll = async () => {
    if (!club) return emit('hands:list', {}, { quiet: true });
    try { return { ok: true, ...(await api.get(`/api/clubs/${encodeURIComponent(club.id)}/hands`)) }; }
    catch (e) { toast(e.message, 'error'); return { ok: false }; }
  };
  const r = club?.data ? { ok: true, ...club.data } : club ? await fetchAll() : await emit('hands:list');
  if (!r.ok) return;
  if (club) {
    // every game: no table of its own, each hand is drawn with its game's money and felt
    app.state ||= { me: { userId: r.me }, table: { id: '', name: 'All games', status: 'ended', settings: {} } };
    app.me ||= { id: r.me };
  }
  const me = club ? r.me : app.state.me.userId;
  const ended = club || app.state.table.status === 'ended';
  const firstSort = club ? 'pot' : ended ? 'old' : 'new'; // every game: biggest pots first
  const sessions = new Map((r.sessions || []).map((x) => [x.id, x]));
  const v = {
    all: r.hands, sort: SORTS.some(([k]) => k === sort) ? sort : firstSort,
    filter: isShow(filter) ? filter : 'all', runs: isRuns(runs) ? String(runs) : 'any',
    session: session && sessions.has(session) ? session : 'all',
    game: game && r.hands.some((h) => h.gameType === game) ? game : 'all', who: null,
    names: r.names || null, seeAll: club ? !!r.seeAll : true, version: r.version || null,
    cur: null, mode: view === 'details' ? 'details' : 'replay', rec: null, R: null, i: 0, playing: false, timer: null, cache: new Map(), loading: 0, layout: 'wide',
  };
  const played = (id) => v.all.some((h) => h.nets[id] !== undefined);
  const names = () => {
    const out = new Map(Object.entries(v.names || {}));
    for (const h of v.all) for (const [id, nm] of Object.entries(h.names || {})) if (!out.has(id)) out.set(id, nm);
    return out;
  };
  v.who = who === 'all' ? '' : who && played(who) ? who : played(me) ? me : '';
  const byKey = (k) => v.all.find((h) => handKey(h) === k) || null;
  // amounts in the list: cents across every game (each game's own unit otherwise)
  const money = club ? (a) => fmtMoney(a, 2, 'always', '') : fmtC;
  const signed = (n) => `${n > 0 ? '+' : ''}${money(n)}`;
  const sessionName = (h) => (club ? sessions.get(h.tableId)?.name || 'Game' : '');

  // the address of this history as it stands, for Open in new tab and for the tab of its own
  const tabURL = () => {
    const q = new URLSearchParams();
    if (v.cur != null) q.set('hand', v.cur);
    if (v.mode === 'details') q.set('view', 'details');
    else if (v.R && v.i > 0) q.set('step', v.i);
    q.set('who', v.who || 'all');
    if (v.session !== 'all') q.set('session', v.session);
    if (v.sort !== firstSort) q.set('sort', v.sort);
    if (v.filter !== 'all') q.set('show', v.filter);
    if (v.runs !== 'any') q.set('runs', v.runs);
    if (v.game !== 'all') q.set('game', v.game);
    return club ? `/hands?${q}` : `/hands/${encodeURIComponent(app.tableId)}?${q}`;
  };
  const newTab = `<a class="btn small hh-newtab" data-newtab href="${esc(tabURL())}" target="_blank" rel="noopener" title="Open the hand history in its own tab">${icon.newTab}<span class="long">Open in new tab</span><span class="short">New tab</span></a>`;
  const dlg = dialog({
    title: club ? 'Hand history, every game' : `Hand history, ${app.state.table.name}`, className: `hh-dlg${page ? ' hh-page' : ''}${club ? ' hh-all' : ''}`, closable: !page,
    actions: page ? page.actions || '' : newTab, body: '<p class="muted" style="padding:1.2rem">Loading…</p>',
  });
  current = { close: () => dlg.close(), refresh };
  const $ = (q) => dlg.el.querySelector(q);
  // keep the address up to date: the link in the head, or this tab's own address
  const syncURL = () => {
    if (page) { try { history.replaceState(null, '', tabURL()); } catch { /* not allowed */ } return; }
    const a = dlg.el.querySelector('[data-newtab]');
    if (a) a.href = tabURL();
  };

  // ----- the list -----
  const list = () => pickHands(v.all, v);
  const whoName = () => (v.who === me ? 'You' : names().get(v.who) || 'Player');
  const winnerText = (h) => {
    const w = topWinner(h);
    return w ? `${w[0] === me ? 'You' : h.names?.[w[0]] || names().get(w[0]) || 'Someone'} +${money(w[1])}` : '';
  };
  // each part kept on one line ("ran 3 times", "10:27 PM"), so a long line breaks only between parts
  const keep = (t) => String(t).replace(/ /g, '\u00a0');
  const flagsOf = (h) => [h.isBomb ? 'bomb pot' : '', h.doubleBoard ? 'two boards' : '', h.runCount > 1 ? `ran ${h.runCount} times` : ''].filter(Boolean).map(keep).join(', ');
  const subOf = (h) => [sessionName(h), keep(when(h.at)), gameShort(h.gameType), flagsOf(h)].filter(Boolean).join(', ');
  const rowHTML = (h) => {
    const k = handKey(h);
    const on = k === v.cur;
    if (!v.who) {
      const big = v.sort === 'won' || v.sort === 'lost' ? resultOf(h, '', v.sort) : null;
      return `<button type="button" class="hh-row ${on ? 'on' : ''}" data-h="${esc(k)}" role="option" aria-selected="${on}">
      <span class="hh-n">${h.handNumber}</span>
      <span class="hh-net ${big === null ? 'even' : big > 0 ? 'pos' : 'neg'}">${big === null ? money(h.pot) : signed(big)}</span>
      <span class="hh-cards"></span>
      <span class="hh-sub">${esc(subOf(h))}${winnerText(h) ? `<b>${esc(keep(winnerText(h)))}</b>` : ''}</span>
    </button>`;
    }
    const net = h.nets[v.who];
    const cls = net === undefined ? 'out' : net > 0 ? 'pos' : net < 0 ? 'neg' : 'even';
    const cards = h.cards?.[v.who];
    return `<button type="button" class="hh-row ${on ? 'on' : ''}" data-h="${esc(k)}" role="option" aria-selected="${on}">
      <span class="hh-n">${h.handNumber}</span>
      <span class="hh-net ${cls}">${net === undefined ? 'Not in' : signed(net)}</span>
      <span class="hh-cards">${cards ? cards.map((c) => (c ? cardHTML(c) : backHTML())).join('') : ''}</span>
      <span class="hh-sub">${esc(subOf(h))}${v.sort === 'pot' || net === undefined ? `<b>pot&nbsp;${money(h.pot)}</b>` : ''}</span>
    </button>`;
  };
  const sideHTML = () => {
    const L = list();
    const games = [...new Set(v.all.map((h) => h.gameType))];
    const people = [...names().entries()].filter(([id]) => played(id)).sort((a, b) => (a[0] === me ? -1 : b[0] === me ? 1 : a[1].localeCompare(b[1])));
    // a player's total over the hands listed; across every game only your own, unless you see the whole club
    const total = v.who && (v.seeAll || v.who === me) ? L.reduce((sum, h) => sum + (h.nets[v.who] || 0), 0) : null;
    const opt = (pairs, val) => pairs.map(([k, l]) => `<option value="${esc(k)}" ${k === val ? 'selected' : ''}>${esc(l)}</option>`).join('');
    const ran = runChoices(v.all);
    const sess = [...sessions.values()];
    return `
      <div class="hh-side-top"><button type="button" class="btn small" data-list>Back to the hand</button></div>
      <div class="hh-tools">
        ${club ? `<label class="hh-wide"><span class="lbl">Session</span><select data-k="session">${opt([['all', 'Every session'], ...sess.map((x) => [x.id, `${x.name}, ${new Date(x.at).toLocaleDateString([], { month: 'short', day: 'numeric' })}`])], v.session)}</select></label>` : ''}
        <label class="hh-who"><span class="lbl">Player</span><select data-k="who">${opt([['', 'Everyone'], ...people.map(([id, nm]) => [id, id === me ? 'You' : nm])], v.who)}</select></label>
        <label><span class="lbl">Sort</span><select data-k="sort">${opt(SORTS, v.sort)}</select></label>
        <label><span class="lbl">Show</span><select data-k="filter">${opt(showChoices(v.all), v.filter)}</select></label>
        ${ran.length ? `<label><span class="lbl">Times run</span><select data-k="runs">${opt(ran, v.runs)}</select></label>` : ''}
        ${games.length > 1 ? `<label><span class="lbl">Game</span><select data-k="game">${opt([['all', 'All games'], ...games.map((g) => [g, gameShort(g)])], v.game)}</select></label>` : ''}
      </div>
      <p class="hh-sum">${L.length} hand${L.length === 1 ? '' : 's'}${L.length && total !== null ? `, ${esc(whoName())} <b class="${total > 0 ? 'pos' : total < 0 ? 'neg' : ''}">${signed(total)}</b>` : ''}</p>
      <div class="hh-list" role="listbox" aria-label="Hands">${L.length ? L.map(rowHTML).join('') : `<p class="muted hh-empty">${v.all.length ? 'No hands match.' : 'No finished hands yet.'}</p>`}</div>`;
  };
  const drawSide = () => {
    $('.hh-side').innerHTML = sideHTML();
    markRow(true);
  };
  const markRow = (scroll) => {
    dlg.el.querySelectorAll('.hh-row').forEach((b) => {
      const on = b.dataset.h === v.cur;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on);
      if (on && scroll) b.scrollIntoView({ block: 'nearest' });
    });
  };

  // ----- one hand -----
  const neighbor = (d) => {
    const L = list();
    const k = L.findIndex((h) => handKey(h) === v.cur);
    if (k < 0) return L.length ? handKey(L[d > 0 ? 0 : L.length - 1]) : null;
    return L[k + d] ? handKey(L[k + d]) : null;
  };
  const fetchRecord = async (k) => {
    if (!club) {
      const x = await emit('hand:get', { handNumber: Number(k) }, { quiet: true });
      return x.ok ? x.record : null;
    }
    const h = byKey(k);
    if (!h) return null;
    try { return (await api.get(`/api/tables/${encodeURIComponent(h.tableId)}/hands/${h.handNumber}`)).record; }
    catch { return null; }
  };
  const record = async (k) => {
    if (!v.cache.has(k)) {
      const rec = await fetchRecord(k);
      if (!rec) return null;
      v.cache.set(k, rec);
    }
    return v.cache.get(k);
  };
  // across every game, each hand is drawn in its own game's money and felt, and checked as that game's
  const useGameOf = (k) => {
    const h = club && byKey(k);
    if (!h) return;
    const x = sessions.get(h.tableId);
    app.dec = x?.decimals ?? 2;
    app.state.table.settings.feltColor = x?.felt || null;
    if (!fairs.has(h.tableId)) fairs.set(h.tableId, new FairClient(h.tableId, async () => ({ ok: false }), null));
    app.fair = fairs.get(h.tableId);
  };
  const load = async (k, at = 0) => {
    if (k == null) return;
    const ticket = ++v.loading;
    v.cur = k;
    markRow(true);
    const rec = await record(k);
    if (ticket !== v.loading) return; // a later choice won
    useGameOf(k);
    v.rec = rec;
    v.R = rec && canReplay(rec) ? buildReplay(rec, fmt) : null;
    v.i = v.R ? (at === 'last' ? v.R.steps.length - 1 : Math.max(0, Math.min(v.R.steps.length - 1, Number(at) || 0))) : 0;
    drawMain();
    if (v.R) warmReplayOdds(rec, v.R);
    for (const d of [1, -1]) { const n = neighbor(d); if (n != null) record(n); } // ready before it is asked for
  };
  const meta = (rec) => [club ? sessionName(byKey(v.cur) || {}) : '', gameName(rec.gameType), rec.isBomb ? 'bomb pot' : '', rec.doubleBoard ? 'two boards' : '', `blinds ${fmt(rec.smallBlind)}/${fmt(rec.bigBlind)}`, rec.runCount > 1 ? `ran ${rec.runCount} times` : '', when(rec.startedAt)].filter(Boolean).join(', ');
  const drawMain = () => {
    const main = $('.hh-main');
    if (!main) return;
    syncURL();
    const rec = v.rec;
    if (!rec) { main.innerHTML = `<p class="muted">${v.all.length ? (v.cur != null ? 'That hand did not load. Try another one.' : 'Pick a hand from the list.') : 'No finished hands yet. They show up here as soon as one ends.'}</p>`; return; }
    const L = list();
    const pos = L.findIndex((h) => handKey(h) === v.cur);
    main.innerHTML = `
      <div class="hh-head">
        <div><h3>Hand #${rec.handNumber}${pos >= 0 ? `<small>${pos + 1} of ${L.length}</small>` : ''}${checkBadge(rec.handNumber, L[pos]?.revealed ?? rec.revealed)}</h3><p>${esc(meta(rec))}</p></div>
        <div class="hh-views"><button type="button" class="btn small hh-share" data-share title="A link anyone can open to watch this one hand">${icon.share}<span>Share hand</span></button><button type="button" class="btn small hh-list-btn" data-list>Hands</button><div class="seg" data-mode role="group" aria-label="View"><button type="button" data-v="replay" class="${v.mode === 'replay' ? 'on' : ''}">Replay</button><button type="button" data-v="details" class="${v.mode === 'details' ? 'on' : ''}" title="Details and the deck check">Details</button></div></div>
      </div>
      <div class="hh-stage ${v.mode === 'details' ? 'det' : ''}">${v.mode === 'details' ? '<div class="hh-details"></div>' : v.R ? feltHTML(rec, v.R, v.R.steps[v.i], v.who || me, v.layout) : '<p class="muted">This hand was played before hands were recorded action by action, so it cannot be replayed. Details has everything else.</p>'}</div>
      ${v.mode === 'replay' && v.R ? `<div class="hh-step" aria-live="polite"><span class="num">${v.i + 1}/${v.R.steps.length}</span><span>${esc(v.R.steps[v.i].text)}</span></div>` : ''}
      ${controlsHTML()}`;
    if (v.mode === 'details') handDetailsInto(main.querySelector('.hh-details'), rec);
    else { placeFelt(); countOdds(main, v); }
  };
  // the table drawn wide, or upright in a tall space (a phone), and its middle fitted to the seats
  const placeFelt = () => {
    const st = $('.hh-main .rp-stage');
    if (!st || !v.R) return;
    const r = st.getBoundingClientRect();
    const want = feltLayout(r.width, r.height);
    if (want !== v.layout) {
      v.layout = want;
      st.outerHTML = feltHTML(v.rec, v.R, v.R.steps[v.i], v.who || me, v.layout);
    }
    fitFelt($('.hh-main'));
  };
  const controlsHTML = () => {
    const R = v.R;
    const last = R ? R.steps.length - 1 : 0;
    const prevH = neighbor(-1);
    const nextH = neighbor(1);
    const atEnd = !R || v.i === last;
    const btn = (k, label, html, on = true, cls = '') => `<button type="button" class="${cls}" data-c="${k}" title="${label}" aria-label="${label}" ${on ? '' : 'disabled'}>${html}</button>`;
    if (v.mode === 'details') return `<div class="hh-ctrl">${btn('prevHand', 'Previous hand (up arrow)', icon.prevHand, prevH != null)}${btn('nextHand', 'Next hand (down arrow)', icon.nextHand, nextH != null)}</div>`;
    return `<div class="hh-ctrl">
        ${btn('prevHand', 'Previous hand (up arrow)', icon.prevHand, prevH != null)}
        ${btn('back', 'Back a step (left arrow)', icon.back, (R && v.i > 0) || prevH != null)}
        ${btn('play', v.playing ? 'Pause (space)' : 'Play (space)', v.playing ? icon.pause : icon.play, !!R || nextH != null, 'play')}
        ${btn('next', atEnd ? 'Next hand (right arrow)' : 'Next step (right arrow)', icon.next, (R && !atEnd) || nextH != null)}
        ${btn('nextHand', 'Next hand (down arrow)', icon.nextHand, nextH != null)}
      </div>
      ${R && v.mode === 'replay' ? `<div class="hh-line" role="group" aria-label="Steps">${R.steps.map((st, k) => {
        const label = st.dealt === 'run' ? String((st.run ?? 0) + 1) : LETTER[st.dealt] || '';
        const what = st.dealt === 'run' ? `Run ${(st.run ?? 0) + 1}` : st.dealt ? st.dealt[0].toUpperCase() + st.dealt.slice(1) : st.final ? 'Result' : `Step ${k + 1}`;
        return `<button type="button" data-step="${k}" class="${k === v.i ? 'on' : k < v.i ? 'past' : ''}${label ? ' mark' : ''}${st.final ? ' fin' : ''}" title="${esc(what)}" aria-label="${esc(what)}">${label}</button>`;
      }).join('')}</div>` : ''}`;
  };

  // ----- moving -----
  const stop = () => { clearTimeout(v.timer); v.timer = null; v.playing = false; };
  const go = (k) => { if (!v.R) return; v.i = Math.max(0, Math.min(v.R.steps.length - 1, k)); drawMain(); };
  const next = async () => {
    if (v.R && v.i < v.R.steps.length - 1) return go(v.i + 1);
    await load(neighbor(1), 0);
  };
  const back = async () => {
    if (v.R && v.i > 0) return go(v.i - 1);
    await load(neighbor(-1), 'last');
  };
  const tick = async () => {
    if (!v.playing) return;
    const last = v.R ? v.R.steps.length - 1 : 0;
    if (v.R && v.i < last) {
      go(v.i + 1);
      v.timer = setTimeout(tick, v.i === last ? HOLD_MS : STEP_MS);
      return;
    }
    const n = neighbor(1);
    if (n == null) { stop(); drawMain(); return; }
    await load(n, 0);
    if (v.playing) v.timer = setTimeout(tick, STEP_MS);
  };
  const play = () => {
    if (v.playing) { stop(); drawMain(); return; }
    v.playing = true;
    if (v.mode !== 'replay') v.mode = 'replay';
    drawMain();
    tick();
  };
  const act = (k) => {
    if (k === 'play') return play();
    stop();
    if (k === 'next') return next();
    if (k === 'back') return back();
    if (k === 'nextHand') return load(neighbor(1), 0);
    if (k === 'prevHand') return load(neighbor(-1), 0);
  };

  // ----- events -----
  dlg.el.addEventListener('click', (e) => {
    // the history goes on in a tab of its own, so this one closes and the table shows again
    if (e.target.closest('[data-newtab]')) { stop(); syncURL(); setTimeout(() => dlg.close(), 0); return; }
    const row = e.target.closest('[data-h]');
    if (row) { stop(); $('.hh')?.classList.remove('list-open'); load(row.dataset.h, 0); return; }
    if (e.target.closest('[data-list]')) { $('.hh')?.classList.toggle('list-open'); markRow(true); return; }
    const c = e.target.closest('[data-c]');
    if (c && !c.disabled) { act(c.dataset.c); return; }
    const st = e.target.closest('[data-step]');
    if (st) { stop(); go(Number(st.dataset.step)); return; }
    const m = e.target.closest('[data-mode] button');
    if (m && m.dataset.v !== v.mode) { stop(); v.mode = m.dataset.v; drawMain(); }
    if (e.target.closest('[data-share]')) shareHand();
  });

  // ----- one hand by link -----
  // A link anyone can open, signed in or not, to watch this one hand as you saw it (your own cards and
  // any shown, nothing else of the club). On a phone the share sheet; on a computer the link is copied
  // (asked for in the same click, which lets the browser copy it), or shown to copy where it cannot be.
  const shareHand = async () => {
    const rec = v.rec;
    const tableId = club ? byKey(v.cur)?.tableId : app.tableId;
    if (!rec || !tableId) return;
    const ask = api.post(`/api/tables/${encodeURIComponent(tableId)}/hands/${rec.handNumber}/share`).then((x) => new URL(x.url, location.origin).href);
    const title = `Hand #${rec.handNumber}, ${rec.tableName || app.state.table.name}`;
    if (navigator.share && matchMedia('(pointer: coarse)').matches) {
      let url;
      try { url = await ask; } catch (err) { toast(err.message, 'error'); return; }
      try { await navigator.share({ title, url }); } catch (err) { if (err.name !== 'AbortError') linkDialog(url, rec); }
      return;
    }
    let copied = false;
    try {
      if (navigator.clipboard?.write && typeof ClipboardItem === 'function') {
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': ask.then((u) => new Blob([u], { type: 'text/plain' })) })]);
        copied = true;
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(await ask);
        copied = true;
      }
    } catch { /* not allowed here: shown to copy */ }
    let url;
    try { url = await ask; } catch (err) { toast(err.message, 'error'); return; }
    if (copied) toast(`Link to hand #${rec.handNumber} copied. Anyone with it can watch this hand.`);
    else linkDialog(url, rec);
  };
  dlg.el.addEventListener('change', (e) => {
    const k = e.target.dataset.k;
    if (!k) return;
    v[k] = e.target.value;
    drawSide();
    const L = list();
    const keep = (k === 'who' || k === 'game') && L.some((h) => handKey(h) === v.cur);
    if (keep) { drawMain(); return; }
    stop();
    $('.hh-list')?.scrollTo(0, 0);
    if (L.length) load(handKey(L[0]), 0);
    else { v.cur = null; v.rec = null; drawMain(); }
  });
  dlg.el.addEventListener('keydown', (e) => {
    if (e.target.closest('select, input, textarea')) return;
    const k = { ArrowRight: 'next', ArrowLeft: 'back', ArrowDown: 'nextHand', ArrowUp: 'prevHand', ' ': 'play' }[e.key];
    if (!k || (v.mode === 'details' && (k === 'next' || k === 'back' || k === 'play'))) return;
    e.preventDefault();
    act(k);
  });
  // across every game, new hands from games being played join the list while it is open
  let looker = null;
  if (club) {
    const look = async () => {
      if (document.visibilityState !== 'visible' || !dlg.el.open) return;
      try {
        const x = await api.get(`/api/clubs/${encodeURIComponent(club.id)}/hands/version`);
        if (x.version !== v.version) refresh();
      } catch { /* try again next time */ }
    };
    looker = setInterval(look, LOOK_EVERY);
    document.addEventListener('visibilitychange', look);
    dlg.el.addEventListener('close', () => { clearInterval(looker); document.removeEventListener('visibilitychange', look); });
  }
  // a step's odds come once they are worked out: the step is drawn again with them
  onReplayOdds(() => { if (dlg.el.open && v.mode === 'replay' && v.R) drawMain(); });
  dlg.el.addEventListener('close', () => {
    stop();
    onReplayOdds(null);
    if (current && current.refresh === refresh) current = null;
    onClose?.({ who: v.who, sort: v.sort, filter: v.filter, runs: v.runs, game: v.game, session: v.session });
  });

  // New hands join the list while it is open: at a live table as they end, across every game when
  // the club's hands change.
  async function refresh() {
    const x = await fetchAll();
    if (!x.ok || !dlg.el.open) return;
    v.all = x.hands;
    if (club) {
      v.names = x.names || v.names;
      v.version = x.version || v.version;
      sessions.clear();
      for (const s of x.sessions || []) sessions.set(s.id, s);
    }
    if (!dlg.el.querySelector('.hh-side')) return;
    const scroll = $('.hh-list')?.scrollTop || 0;
    drawSide();
    const l = $('.hh-list');
    if (l) l.scrollTop = scroll;
    if (!v.playing) drawMain();
  }

  dlg.setBody('<div class="hh"><aside class="hh-side"></aside><section class="hh-main" tabindex="-1" aria-label="Hand"></section></div>');
  // the window or the panel changing size: the table goes on fitting its place
  const sizer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => placeFelt()) : null;
  if (sizer && $('.hh-main')) sizer.observe($('.hh-main'));
  dlg.el.addEventListener('close', () => sizer?.disconnect());
  drawSide();
  const L = list();
  const want = start == null ? null : String(start);
  const first = want != null && byKey(want) ? want : L[0] ? handKey(L[0]) : null;
  if (first != null && !L.some((h) => handKey(h) === first)) { v.sort = 'new'; v.filter = 'all'; v.game = 'all'; v.runs = 'any'; v.session = 'all'; drawSide(); }
  if (first == null) drawMain();
  else await load(first, want === first ? step : 0);
  // the keys step through the hand from the start, without a ring round the first button in the head
  if (dlg.el.open) $('.hh-main')?.focus({ preventScroll: true });
}

// Called when the table's count of finished hands changes.
export function historyRefresh() { if (current) current.refresh(); }

// The link to one hand, to copy (or share) by hand where the browser would not do it in one click.
function linkDialog(url, rec) {
  const d = dialog({
    title: `Share hand #${rec.handNumber}`, className: 'narrow',
    body: `<p>Anyone with this link can watch this hand, signed in or not: your own cards and any that were shown, and nothing else of the club.</p>
      <input class="input sh-link" readonly value="${esc(url)}" aria-label="Link to the hand">`,
    foot: `${navigator.share ? '<button class="btn" data-sh="share">Share</button>' : ''}<button class="btn primary" data-sh="copy">Copy link</button>`,
  });
  const box = d.$('.sh-link');
  box.addEventListener('focus', () => box.select());
  box.focus();
  d.el.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-sh]');
    if (!b) return;
    if (b.dataset.sh === 'share') { try { await navigator.share({ url }); d.close(); } catch { /* left open */ } return; }
    try { await navigator.clipboard.writeText(url); toast('Link copied'); d.close(); }
    catch { box.focus(); box.select(); toast('Press Ctrl+C (or Cmd+C) to copy it'); }
  });
}

// ---------- the odds, as the table showed them ----------
// Worked out off the page's main thread (odds-worker.js), one question at a time, the step being shown
// first; until an answer comes the step shows none, and is drawn again with it (onReplayOdds).
const RO = { cache: new Map(), queue: [], busy: null, worker: null, off: false, waits: new Set(), redraw: null };
function roWorker() {
  if (RO.worker || RO.off) return RO.worker;
  try {
    const w = new Worker('/js/odds-worker.js', { type: 'module' });
    w.onmessage = ({ data }) => {
      RO.busy = null;
      for (const [k, val] of data.entries) RO.cache.set(k, val);
      while (RO.cache.size > 400) RO.cache.delete(RO.cache.keys().next().value);
      roNext();
      if (data.key && RO.waits.has(data.key)) { RO.waits.clear(); RO.redraw?.(); }
    };
    // no worker after all (an old browser, a blocked script): worked out here when asked again
    w.onerror = () => { RO.off = true; RO.worker = null; RO.busy = null; RO.queue = []; if (RO.waits.size) { RO.waits.clear(); RO.redraw?.(); } };
    RO.worker = w;
  } catch { RO.off = true; }
  return RO.worker;
}
function roNext() {
  if (RO.busy || !RO.worker) return;
  while (RO.queue.length) {
    const job = RO.queue.shift();
    if (RO.cache.has(job.key)) continue;
    RO.busy = job.key;
    RO.worker.postMessage(job);
    return;
  }
}
// the odds for these cards, if worked out already (or where no worker can run); else asked for, and
// null until the answer comes. first: ahead of the rest (the step being shown)
function roOdds(hands, boards, omaha, out, first) {
  const key = oddsKey(hands, boards, omaha, out);
  if (RO.cache.has(key)) return RO.cache.get(key);
  if (RO.off || !roWorker()) {
    let val = null;
    try { val = equity(hands, boards, omaha, out); } catch { /* no odds for these cards */ }
    RO.cache.set(key, val);
    return val;
  }
  if (first) RO.waits.add(key);
  if (RO.busy !== key) {
    const k = RO.queue.findIndex((j) => j.key === key);
    const job = k >= 0 ? RO.queue.splice(k, 1)[0] : { key, hands, boards, omaha, out };
    if (first) RO.queue.unshift(job); else RO.queue.push(job);
  }
  roNext();
  return null;
}
// what draws the step being shown again when its odds come (the history, or a shared hand's page)
export function onReplayOdds(fn) { RO.redraw = fn; RO.waits.clear(); }
// every step's odds asked for as soon as a hand is opened, so they are there as it is played through
export function warmReplayOdds(rec, R) {
  for (const st of R.steps) if (st.runout && !st.final) stepOdds(rec, R, st, false);
}

// From the moment the betting is over before the board is (step.runout: everyone left all in, the
// cards face up), as on the table (seatOdds, runsInfo): each player's chance of winning the run being
// dealt while its cards are to come; once a run's cards are all down, its winner at 100% and the others
// at 0 until the next run's cards come; at the end, each one's share of the runs (two of three is 67%).
// Folded cards count as unknown, but your own. seats: seat -> percent; runs: for each run shown, who
// won it and with what, or each one's chance in it.
function stepOdds(rec, R, step, first = true) {
  if (!step.runout) return null;
  const omaha = !!(GAME_TYPES[rec.gameType] || {}).omaha;
  const live = step.players.filter((p) => !p.folded);
  if (live.length < 2 || !live.every((p) => p.cards && p.cards.length && p.cards.every(Boolean))) return null;
  const bpr = R.bpr;
  const now = R.boards.map((b, i) => b.slice(0, step.cuts[i] || 0));
  const runBoards = (r) => Array.from({ length: bpr }, (_, k) => now[r * bpr + k] || []);
  const full = (r) => runBoards(r).every((b) => b.length >= 5);
  const best = (b) => {
    let top = -1;
    let win = [];
    for (const p of live) {
      const res = bestHand(p.cards, b, omaha);
      const sc = res ? res.score : -1;
      if (sc > top) { top = sc; win = [p.seat]; } else if (sc === top) win.push(p.seat);
    }
    return { win, top };
  };
  const shares = (r) => {
    const out = new Map(live.map((p) => [p.seat, 0]));
    for (const b of runBoards(r)) { const { win } = best(b); for (const seat of win) out.set(seat, out.get(seat) + 100 / bpr / win.length); }
    return out;
  };
  const me = app.state?.me?.userId;
  const folds = step.players.filter((p) => p.folded && p.id === me && p.cards).flatMap((p) => p.cards.filter(Boolean));
  const info = { seats: null, boards: new Map(), odds: null, run: step.run ?? 0 };
  // who won each board whose run is over: board -> { win: [seats], hand }
  for (let r = 0; r < R.runs; r++) {
    if (!full(r)) continue;
    for (let k = 0; k < bpr; k++) { const i = r * bpr + k; const { win, top } = best(now[i]); info.boards.set(i, { win, hand: top >= 0 ? shortHandName(top, true) : '' }); }
  }
  if (step.final) {
    const all = new Map(live.map((p) => [p.seat, 0]));
    for (let r = 0; r < R.runs; r++) for (const [seat, x] of shares(r)) all.set(seat, all.get(seat) + x / R.runs);
    info.seats = all;
    return info;
  }
  const r = info.run;
  if (full(r)) { info.seats = shares(r); return info; }
  const out = [...now.filter((_, i) => Math.floor(i / bpr) !== r).flat(), ...folds];
  const odds = roOdds(live.map((p) => ({ seat: p.seat, hole: p.cards })), runBoards(r), omaha, out, first);
  info.seats = odds;
  info.odds = odds;
  return info;
}

// The table at one step, drawn as the game draws it (felt.css and the same layout): the seats around the
// felt with their cards fanned over the box, each bet in front of its player, the dealer button on the
// dealer's box, and the pot and the boards in the middle. bottomId is the player drawn at the bottom
// (whose results the list shows), else the viewer. layout is 'wide' or, in a tall space, 'portrait'.
const FOLD_MARK = '<span class="foldmark" aria-label="Folded"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.5 5.5l13 13M18.5 5.5l-13 13"/></svg><span>Fold</span></span>';
let feltBoxes = []; // the boxes and bets the board keeps clear of, for fitFelt
export function feltHTML(rec, R, step, bottomId = null, layout = 'wide') {
  const portrait = layout === 'portrait';
  const ps = step.players;
  const n = ps.length;
  const at = (id) => ps.findIndex((p) => p.id === id);
  const rot = Math.max(0, bottomId && at(bottomId) >= 0 ? at(bottomId) : at(app.state?.me.userId));
  const game = GAME_TYPES[rec.gameType] || {};
  const holeN = rec.dealt?.holeCount || game.holeCount || 2;
  // (upright, the seats at the sides keep clear of a middle made taller by its runs or boards, as at the table)
  const geo = geometry(n, portrait, holeN, null, middleRoom(portrait, R.runs, R.bpr), { wide: !portrait, aspect: portrait ? ASPECT.port : ASPECT.wide });
  const nb = R.boards.length;
  const bpr = R.bpr;
  const runs = R.runs;
  const now = R.boards.map((b, i) => b.slice(0, step.cuts[i] || 0));
  // what a hand makes, named as on the table (madeHand): on the run being dealt, one name a board, the
  // short names when it runs more than once, with the run's number
  const run = step.run ?? 0;
  const made = (hole) => {
    const bs = Array.from({ length: bpr }, (_, k) => now[run * bpr + k] || []).filter((b) => b.length >= 3);
    if (!bs.length) return '';
    const list = bs.map((b) => { try { return bestHand(hole, b, !!game.omaha); } catch { return null; } }).filter(Boolean);
    if (!list.length) return '';
    return list.length === 1 ? shortHandName(list[0].score, runs > 1) : list.map((x) => shortHandName(x.score, true)).join(' / ');
  };
  // each one's odds while the hand runs out, and who won each run (stepOdds); at the end, each board's
  // winners as the result has them
  const od = stepOdds(rec, R, step);
  const nameOf = (seat) => ps.find((p) => p.seat === seat)?.name || 'Someone';
  const boardWin = (i) => {
    const x = od && od.boards.get(i);
    if (step.final) {
      // (the main pot's, everyone still in it, as at the table; named the short way the runs are)
      const main = (rec.results?.pots || []).find((pot) => !pot.uncontested);
      const one = main && (main.runs || []).find((w) => (w.b ?? w.run) === i);
      if (one && one.winners?.length) {
        const first = ps.find((p) => p.seat === one.winners[0].seat);
        let hand = x ? x.hand : '';
        if (!hand && first && first.cards && first.cards.every(Boolean)) { try { const r = bestHand(first.cards, R.boards[i], !!game.omaha); hand = r ? shortHandName(r.score, true) : ''; } catch { /* no name */ } }
        return { names: one.winners.map((w) => w.name), hand };
      }
    }
    return x ? { names: x.win.map(nameOf), hand: x.hand } : null;
  };
  // one name, the two who split it, or with more, how many ways it split (as on the table)
  const winText = (w) => esc(w.names.length === 1 ? w.names[0] : w.names.length === 2 ? `${w.names[0]}, ${w.names[1]} split` : `Split ${w.names.length} ways`);
  feltBoxes = [];
  let seats = '';
  let chips = '';
  ps.forEach((p, k) => {
    const place = (k - rot + n) % n;
    const g = geo[place];
    feltBoxes.push(g.box, g.bet);
    const me = place === 0;
    const cards = p.cards || [];
    const count = cards.length || holeN;
    const known = cards.length > 0 && cards.every(Boolean);
    const won = step.final && p.won > 0;
    const cls = ['seat', g.upper ? 'upper' : 'lower', g.edge && 'edge', me && 'me', step.actor === p.seat && 'actor', p.folded && 'folded', won && 'winner'].filter(Boolean).join(' ');
    // the cards: faces where the record shows them (yours, those shown, every card once the deck is
    // open), backs where it does not; a fold whose cards nobody saw is the fold mark, as at the table
    let fan = '';
    if (p.folded && !cards.some(Boolean)) fan = FOLD_MARK;
    else fan = `<div class="fan n${count}">${(cards.length ? cards : Array.from({ length: count }, () => null)).map((c, i) => (c ? cardHTML(c, p.folded ? 'dim' : '', `--i:${i}`) : backHTML('', `--i:${i}`))).join('')}</div>`;
    // (a folded hand whose cards show keeps its name too, as your own does at the table)
    const name = known ? made(cards) : '';
    const label = name ? `<span class="made n${count}">${runs > 1 ? `<i>#${run + 1}</i>` : ''}${name.split(' / ').map((x) => `<span>${esc(x)}</span>`).join('<span class="sep"> / </span>')}</span>` : '';
    const ch = !p.folded && od && od.seats ? od.seats.get(p.seat) : undefined;
    const eq = ch !== undefined && ch !== null ? `<span class="eq ${eqTone(ch)} n${count}" data-eq-seat="${p.seat}" data-to="${ch}" title="Chance of winning this run, from the cards on the table">${pctText(ch)}</span>` : '';
    const allIn = p.allIn && !p.folded && !step.final;
    // the last action, as at the table; once the hand is over, only what each winner took
    const tag = won ? `+${fmt(p.won)}` : step.final || allIn || (p.folded && !cards.some(Boolean)) ? '' : p.tag;
    const tagCls = won ? 'win' : (tag || '').toLowerCase().replace(/[^a-z]/g, '');
    seats += `<div class="${cls}" data-seat="${p.seat}" style="left:${g.x.toFixed(2)}%;top:${g.y.toFixed(2)}%">
      <div class="plate">
        ${fan}${eq}${label}
        <div class="who"><div class="nm"><span>${esc(p.name)}</span></div><div class="st">${allIn ? 'All In' : fmt(p.stack)}</div></div>
        ${p.seat === rec.buttonSeat ? '<span class="dbtn" title="Dealer" aria-label="Dealer button">D</span>' : ''}
        ${tag ? `<div class="tag ${esc(tagCls)}">${esc(tag)}</div>` : ''}
      </div>
    </div>`;
    if (p.bet > 0) chips += `<div class="bet" data-seat="${p.seat}" style="left:${g.bx.toFixed(2)}%;top:${g.by.toFixed(2)}%">${fmt(p.bet)}</div>`;
  });
  // the middle: the pot (with everything in above it while bets are out), the boards and the hand
  const out = ps.reduce((t, p) => t + p.bet, 0);
  const inPot = step.pot - out;
  const above = step.final
    ? '<div class="pot-spot"><div class="pot ghost" aria-hidden="true"><b>0</b></div></div>'
    : inPot > 0
      ? `<div class="pot">${out > 0 ? `<span class="total"><i>total</i> ${fmt(step.pot)}</span>` : ''}<b>${fmt(inPot)}</b></div>`
      : `<div class="pot"><b><i>total</i> ${fmt(step.pot)}</b></div>`;
  const shownRuns = [...new Set(step.cuts.map((c, b) => (c > 0 ? Math.floor(b / bpr) : -1)).filter((r) => r >= 0))];
  const runsUp = Math.max(1, shownRuns.length);
  const stacked = bpr > 1 && runs === 1;
  const slots = (b) => Array.from({ length: 5 }, (_, j) => (j < (step.cuts[b] || 0) && R.boards[b][j] ? cardHTML(R.boards[b][j]) : slotHTML())).join('');
  // beside a run (or a board of two): its winner and what won, once its cards are down; each one's
  // chance in it while they come
  const runSide = (i, r) => {
    const w = boardWin(i);
    if (w) return `<b class="rwin">${winText(w)}</b>${w.hand && bpr === 1 ? `<span class="rhand">${esc(w.hand)}</span>` : ''}`;
    if (od && od.odds && r === od.run) {
      const list = [...od.odds].sort((a, b) => b[1] - a[1]);
      return `<span class="rodds">${list.map(([seat, x]) => `<span class="${eqTone(x)}"><b>${esc(nameOf(seat))}</b> ${pctText(x)}</span>`).join('')}</span>`;
    }
    return '';
  };
  let grid = '';
  let cols = 'auto';
  let capped = false;
  // Run more than once on one board, as the table draws it, for the whole hand: the cards the runs
  // share once, each run's own cards stacked in their column over the run before, every card full
  // size, so nothing changes size as the runs come; beside each run its winner and hand, or the odds.
  const stackRuns = runs > 1 && bpr === 1;
  if (stackRuns) {
    const sharedN = Math.min(5, rec.dealt?.sharedCount ?? 0);
    for (let j = 0; j < 5; j++) {
      const multi = j >= sharedN;
      const n = multi ? runs : 1;
      let cards = '';
      for (let r = 0; r < n; r++) {
        const under = r < n - 1 ? ' stk' : '';
        const c = j < (step.cuts[r] || 0) ? R.boards[r][j] : null;
        // the runs still to come in this column: one faint place for all of them (as on the table)
        if (!c) { cards += `<span class="card slot rest" aria-hidden="true" style="--r:${r};--n:${n - r}"></span>`; break; }
        cards += cardHTML(c, under, `--r:${r}`);
      }
      grid += `<div class="bcol${multi ? ' multi' : ''}">${cards}</div>`;
    }
    const tags = Array.from({ length: runs }, (_, r) => {
      const w = boardWin(r);
      let body = '';
      if (w) body = `<span class="rbody"><b class="rwin${w.names.length > 1 ? ' split' : ''}">${winText(w)}</b>${w.hand ? `<small class="rhand">${esc(w.hand)}</small>` : ''}</span>`;
      else if (od && od.odds && r === od.run) {
        const list = [...od.odds].sort((a, b) => b[1] - a[1]).slice(0, 3);
        body = `<span class="rbody rodds">${list.map(([seat, x]) => `<span class="${eqTone(x)}"><b>${esc(nameOf(seat))}</b> ${pctText(x)}</span>`).join('')}</span>`;
      }
      return `<span class="rtag${w ? ' done' : body ? ' odds' : ''}" style="--r:${r}"><i><span class="rw">Run </span>${r + 1}</i>${body}</span>`;
    }).join('');
    grid = `<div class="board runs" aria-label="Board, run ${runs} times"><div class="rtags" aria-hidden="true">${tags}</div>${grid}</div>`;
  } else if (stacked) {
    for (let b = 0; b < bpr; b++) grid += `<span class="run">Board ${b + 1}${step.final ? runSide(b, 0) : ''}</span><div class="board" aria-label="Board ${b + 1}">${slots(b)}</div>`;
    cols = 'auto auto';
  } else if (runs > 1 || bpr > 1) {
    if (bpr > 1) grid += `${runs > 1 ? '<span></span>' : ''}${Array.from({ length: bpr }, (_, i) => `<span class="bhead">Board ${i + 1}</span>`).join('')}`;
    for (const r of shownRuns.length ? shownRuns : [0]) {
      if (runs > 1) grid += `<span class="run">Run ${r + 1}${bpr === 1 ? runSide(r, r) : ''}</span>`;
      for (let side = 0; side < bpr; side++) {
        const b = r * bpr + side;
        // two boards a run: each board's winner in a caption under it
        const w = runs > 1 && bpr > 1 ? boardWin(b) : null;
        if (w) capped = true;
        grid += `<div class="board${w ? ' capd' : ''}" aria-label="${esc(boardName(b, bpr, nb) || 'Board')}">${slots(b)}${w ? `<small class="bwin">${winText(w)}</small>` : ''}</div>`;
      }
    }
    cols = `${runs > 1 ? 'auto ' : ''}repeat(${bpr}, auto)`;
  } else {
    grid = `<div class="board" aria-label="Board">${slots(0)}</div>`;
  }
  const bomb = rec.isBomb ? '<span class="bomb">Bomb pot</span>' : '';
  const center = `${above}<div class="boards ${stackRuns ? 'kr stackruns' : `k${Math.min(runsUp, 4)}`} b${bpr}${stacked ? ' stacked' : ''}${capped ? ' capped' : ''}" style="grid-template-columns:${cols}${stackRuns ? `;--k:${runs}` : ''}">${grid}</div>
    <div class="below"><div class="meta">${bomb}<span>${esc(gameShort(rec.gameType))} hand ${rec.handNumber}</span></div></div>`;
  return `<div class="rp-stage" data-layout="${portrait ? 'portrait' : 'wide'}" style="--felt:${esc(prefs.felt || app.state?.table.settings.feltColor || '#507a4e')}">
    <div class="table-area ${portrait ? 'portrait' : 'wide'}">
      <div class="felt"></div>
      <div class="center"${feltBk || feltBy ? ` style="${feltBk ? `--bk:${feltBk.toFixed(3)};` : ''}${feltBy ? `--by:${feltBy.toFixed(2)}` : ''}"` : ''}>${center}</div>
      <div class="layer">${chips}</div>
      <div class="layer">${seats}</div>
    </div>
  </div>`;
}

// After a step is drawn, its odds count from what the step next to it showed to their own, as the
// table's do after each card (a quick count, a little longer to 100% and 0% when a run is won); a jump
// to a step further off, or another hand, shows them at once. v keeps what was shown, and where.
export function countOdds(root, v) {
  const items = [...root.querySelectorAll('.rp-stage .plate .eq[data-eq-seat]')].map((el) => ({ el, seat: Number(el.dataset.eqSeat), to: Number(el.dataset.to) }));
  if (!items.length) return;
  const was = v.eqAt && v.eqAt.cur === v.cur && Math.abs(v.eqAt.i - v.i) <= 1 ? v.eqWas : null;
  v.eqAt = { cur: v.cur, i: v.i };
  v.eqWas = new Map(items.map((x) => [x.seat, x.to]));
  cancelAnimationFrame(v.eqRaf || 0);
  const moving = was ? items.filter((x) => was.has(x.seat) && Math.abs(was.get(x.seat) - x.to) > 0.05).map((x) => ({ ...x, from: was.get(x.seat) })) : [];
  if (!moving.length || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const length = moving.every((x) => x.to === 0 || x.to === 100) ? 500 : 250;
  const paint = (x, val) => { x.el.textContent = pctText(val); x.el.classList.remove('up', 'down', 'even'); x.el.classList.add(eqTone(val)); };
  for (const x of moving) paint(x, x.from);
  let start = null;
  const step = (t) => {
    if (start === null) start = t;
    const k = Math.max(0, Math.min(1, (t - start) / length));
    const ease = 1 - (1 - k) ** 3;
    for (const x of moving) paint(x, x.from + (x.to - x.from) * ease);
    if (k < 1) v.eqRaf = requestAnimationFrame(step);
  };
  v.eqRaf = requestAnimationFrame(step);
}

// After a step is drawn: the middle as large as it can be with the board clear of every box and bet,
// kept from one step to the next so the board stays one size through the hand.
// (moved up or down a little where that lets it be larger, as at the table)
let feltBk = 0;
let feltBy = 0;
export function fitFelt(root) {
  const area = root && root.querySelector('.rp-stage .table-area');
  const center = area && area.querySelector('.center');
  if (!area || !center) return;
  const set = (t, y) => {
    if (t && t < 1) center.style.setProperty('--bk', t.toFixed(3)); else center.style.removeProperty('--bk');
    if (Math.abs(y) >= 0.05) center.style.setProperty('--by', y.toFixed(2)); else center.style.removeProperty('--by');
  };
  const was = feltBk || 1;
  let bk = was;
  let by = feltBy;
  let got = { t: was, by };
  for (let i = 0; i < 4; i++) {
    got = boardFit({ area, center, boxes: feltBoxes, portrait: area.classList.contains('portrait'), bk, by, shift: true });
    if (Math.abs(got.t - bk) <= 0.003 && Math.abs(got.by - by) <= 0.1) break;
    bk = got.t;
    by = got.by;
    set(bk, by);
  }
  if (Math.abs(got.t - was) > 0.012 || (got.t === 1 && feltBk && feltBk !== 1) || Math.abs(got.by - feltBy) > 0.25) {
    feltBk = got.t;
    feltBy = got.by;
  }
  set(feltBk, feltBy);
  fitFeltBets(area, center);
  // beside a hand run more than once, a run's tag too tall for its row leaves out its lowest odds,
  // then the hand, so it never runs into the next run's tag (as on the table)
  if (!area.classList.contains('portrait')) {
    const tags = [...center.querySelectorAll('.rtags .rtag')];
    for (const el of center.querySelectorAll('.rtags .cut')) el.classList.remove('cut');
    for (let i = 0; i < tags.length - 1; i++) {
      const room = tags[i + 1].getBoundingClientRect().top - 2;
      for (let guard = 0; guard < 4 && tags[i].getBoundingClientRect().bottom > room; guard++) {
        const odds = [...tags[i].querySelectorAll('.rodds > span:not(.cut)')];
        const hand = tags[i].querySelector('.rhand:not(.cut)');
        if (odds.length > 1) odds.at(-1).classList.add('cut');
        else if (hand) hand.classList.add('cut');
        else break;
      }
    }
  }
}
// A bet never sits on anyone's box, cards or labels, on the pot or the board, or on another bet (as at
// the table): one that would moves to the nearest clear place on the felt, nearest its player first.
function fitFeltBets(area, center) {
  const bets = [...area.querySelectorAll('.layer .bet')];
  if (!bets.length) return;
  const A = area.getBoundingClientRect();
  const F = area.querySelector('.felt')?.getBoundingClientRect();
  if (!A.width || !F || !F.width) return;
  const pad = 2;
  const box = (r) => ({ l: r.left - pad, r: r.right + pad, t: r.top - pad, b: r.bottom + pad });
  const hit = (a, c) => a.l < c.r && c.l < a.r && a.t < c.b && c.t < a.b;
  const keep = [];
  const add = (el) => { const r = el.getBoundingClientRect(); if (r.width && r.height) keep.push(box(r)); };
  area.querySelectorAll('.seat .plate, .seat .fan .card, .seat .foldmark, .seat .made, .seat .eq, .seat .tag, .seat .dbtn').forEach(add);
  center.querySelectorAll('.pot:not(.ghost), .pot .total, .boards, .meta, .rit-note').forEach(add);
  const fx = (F.left + F.right) / 2, fy = (F.top + F.bottom) / 2, frx = F.width / 2, fry = F.height / 2;
  const onFelt = (q) => [[q.l, q.t], [q.r, q.t], [q.l, q.b], [q.r, q.b]].every(([x, y]) => ((x - fx) / frx) ** 2 + ((y - fy) / fry) ** 2 <= 1);
  const rects = bets.map((b) => b.getBoundingClientRect());
  const maxR = Math.max(96, (A.width / 100) * 18);
  bets.forEach((b, i) => {
    const r = rects[i];
    const others = rects.filter((_, j) => j !== i).map(box);
    const at = (dx, dy) => ({ l: r.left + dx, r: r.right + dx, t: r.top + dy, b: r.bottom + dy });
    const clear = (q) => !keep.some((k) => hit(q, k)) && !others.some((k) => hit(q, k));
    if (clear(at(0, 0))) return;
    const o = area.querySelector(`.seat[data-seat="${b.dataset.seat}"] .plate`)?.getBoundingClientRect();
    const ox = o ? (o.left + o.right) / 2 : fx, oy = o ? (o.top + o.bottom) / 2 : fy;
    const cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
    for (let d = 3; d <= maxR; d += 3) {
      let best = null;
      const n = Math.max(24, Math.ceil((2 * Math.PI * d) / 8));
      for (let k = 0; k < n; k++) {
        const th = (k / n) * 2 * Math.PI;
        const dx = d * Math.cos(th), dy = d * Math.sin(th);
        const q = at(dx, dy);
        if (!clear(q) || !onFelt(q)) continue;
        const near = Math.hypot(cx + dx - ox, cy + dy - oy);
        if (!best || near < best.near) best = { dx, dy, near };
      }
      if (best) {
        b.style.left = `${((cx + best.dx - A.left) / A.width) * 100}%`;
        b.style.top = `${((cy + best.dy - A.top) / A.height) * 100}%`;
        rects[i] = b.getBoundingClientRect();
        return;
      }
    }
  });
}
// the layout for a space of this size: upright in a tall one, as on a phone
export const feltLayout = (w, h) => (w && h && w / h < 0.95 ? 'portrait' : 'wide');
