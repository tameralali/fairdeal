import { api, ensureIdentity } from './api.js';
import { esc, $, $$, toast, clock, dialog } from './ui.js';
import { cardHTML, backHTML, slotHTML, prefs, savePrefs, applyPrefs, suitText, shortHandName, rankLabel, SUIT, pctText, eqTone } from './cards.js';
import { equity, oddsKey } from '/shared/equity.js';
import { playSound, unlockSound } from './sounds.js';
import { sealSVG } from './seal.js';
import { FairClient } from './fair-client.js';
import { bestHand, score5 } from '/shared/evaluator.js';
import { GAME_TYPES } from '/shared/cards.js';
import { app, emit, fmt, inp, parse, gameShort, now } from './table-core.js';
import * as D from './table-dialogs.js';
import * as S from './table-stats.js';
import * as H from './hand-history.js';
import * as VC from './voice.js';
import { boardName, stepLabel } from './game-form.js';
import { ASPECT, geometry, boardFit, middleRoom } from './felt-layout.js';

import { wordmarkHTML } from './brand.js';
const TIMES = ['', 'once', 'twice', 'three times', 'four times'];
const els = {};

applyPrefs();

async function main() {
  for (const id of ['top', 'stage', 'area', 'felt', 'center', 'seats', 'chips', 'mybar', 'actions', 'drawer', 'log', 'chat', 'chatfab', 'pnchat', 'pnbox', 'pnmsgs', 'pnform', 'pninput', 'pnmore', 'pnvoice', 'pnname']) els[id] = document.getElementById(id);
  let me;
  try { me = await ensureIdentity(); }
  catch (e) { fatal(e.message); return; }
  app.me = me.user;
  app.fair = new FairClient(app.tableId, (ev, p) => emit(ev, p, { quiet: true }), onVerified);
  // Where the chat goes: on a wide screen bottom left, as on PokerNow, with the log in a panel opened by
  // Log / Ledger; narrower, in the side panel; on a phone from the chat button.
  app.unread = 0;
  chatMode();
  WIDE_CHAT.addEventListener('change', () => { chatMode(); resize(); render(); });
  bindPnChat();
  keepAboveKeyboard();
  // browsers only allow sound after a tap or key press on the page
  for (const ev of ['pointerdown', 'keydown', 'touchstart']) document.addEventListener(ev, unlockSound, { capture: true, passive: true });
  connect();
  new ResizeObserver(resize).observe(els.stage);
  resize();
  setInterval(tick, 200);
  bindEvents();
}

function fatal(msg) {
  document.body.innerHTML = `<div style="display:grid;place-items:center;height:100dvh;padding:24px;text-align:center"><div><h2>${esc(msg)}</h2><p><a href="/">Back to the lobby</a></p></div></div>`;
}

// ---------- realtime ----------
function connect() {
  const socket = window.io({ auth: { token: api.token }, transports: ['websocket', 'polling'], reconnectionDelayMax: 4000 });
  app.socket = socket;
  VC.bindVoice(socket, () => { if (app.state) renderBottom(app.state); VC.paintVoice(); });
  window.aquariumVoice = { peers: VC.voicePeers, stats: VC.voiceStats, state: VC.voice }; // for checking calls from the console
  socket.on('connect', () => {
    setConn(true);
    if (app.fair) app.fair.reconnected();
    VC.voiceReconnected();
    socket.emit('table:join', { tableId: app.tableId }, (ack) => { if (!ack || !ack.ok) fatal(ack?.error || 'Could not open this table'); });
  });
  socket.on('disconnect', (reason) => {
    setConn(false);
    // closed by the server (signed out, removed from the club, the site moved): the library does not
    // come back on its own after that, so ask again; the answer says what happened (connect_error)
    if (reason === 'io server disconnect') setTimeout(() => socket.connect(), 500);
  });
  // back on the network, or the page looked at again (a laptop opened, a phone unlocked) while cut off:
  // try at once rather than at the library's next spaced-out attempt, up to 4 seconds away
  const retryNow = () => { if (!socket.connected && !app.removed) { socket.disconnect(); socket.connect(); } };
  window.addEventListener('online', retryNow);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') retryNow(); });
  socket.on('table:removed', (p) => { app.removed = true; socket.close(); fatal(p?.reason || 'This game was removed.'); });
  socket.on('connect_error', (e) => {
    setConn(false);
    if (e.message === 'auth') { api.token = null; location.reload(); }
    if (e.message === 'moved') location.reload();
  });
  socket.on('state', onState);
  socket.on('log:reset', (entries) => { app.logs = entries; app.logHeld = []; app.logFor = new WeakMap(); renderLog(); renderPnChat(); });
  socket.on('log', (entries) => {
    // chat shows at once; the game's own lines come with the state sent just after them, and go into
    // the log as the table draws it (each action waits for its moment on screen), so the log never
    // tells what the table has not shown yet: an action, a winner, a bounty
    const game = entries.filter((e) => e.kind !== 'chat');
    if (game.length) (app.logHeld ||= []).push(...game);
    const chat = entries.filter((e) => e.kind === 'chat');
    if (chat.length) takeLog(chat);
  });
  socket.on('toast', (t) => toast(t.text));
  socket.on('request', (r) => {
    if (prefs.sound) playSound('request');
    toast(`${r.name} ${r.type === 'seat' ? 'asked for a seat' : 'asked to add chips'} (${r.amount})`);
  });
  socket.on('hands:revealed', ({ through }) => app.fair.onRevealed(through, fetchRecord));
}

// New lines for the log, the chat and the bubbles.
function takeLog(entries) {
  // a ping: always for someone adding chips, and for someone else's message unless chat sounds are off
  // (Sound, in the menu on the left or the speaker in the top bar, still silences everything)
  const others = entries.filter((e) => e.kind === 'chat' && (e.note ? e.by !== myId() : !!e.userId && e.userId !== myId()));
  if (others.length && soundOn() && (others.some((e) => e.note) || prefs.chatSound !== false)) playSound('ping');
  app.logs.push(...entries);
  if (app.logs.length > 900) app.logs.splice(0, app.logs.length - 900);
  appendLog(entries);
  appendPn(entries);
  bubbles(entries);
  for (const e of entries) {
    if (!/bounty/.test(e.kind || '')) continue;
    const m = /^(.+?) won with 7-2 and collects the (.+?) bounty from (.+): (.+)$/.exec(e.text);
    if (m) announce(`${m[1]} won with 7-2`, `${m[4]} bounty: ${m[2]} from ${m[3]}`, 'bounty');
  }
  if (!wideChat() && els.drawer.classList.contains('collapsed')) {
    const fresh = entries.filter((e) => e.kind === 'chat' && (e.note ? e.by !== myId() : e.userId !== myId())).length;
    if (fresh) { app.unread += fresh; paintUnread(); }
  }
}

// What a seated player says shows for a few seconds in a bubble by their seat.
const BUBBLE_MS = 6000;
function bubbles(entries) {
  let any = false;
  for (const e of entries) {
    if (e.kind !== 'chat' || e.spectator || !e.userId) continue;
    app.bubbles.set(e.userId, { text: e.text, until: Date.now() + BUBBLE_MS, fresh: true });
    any = true;
  }
  if (!any) return;
  if (app.state) renderTable(app.state);
  clearTimeout(app.bubbleTimer);
  app.bubbleTimer = setTimeout(function expire() {
    const t = Date.now();
    for (const [k, b] of app.bubbles) if (b.until <= t) app.bubbles.delete(k);
    if (app.state) renderTable(app.state);
    if (app.bubbles.size) app.bubbleTimer = setTimeout(expire, Math.max(200, Math.min(...[...app.bubbles.values()].map((b) => b.until)) - t));
  }, BUBBLE_MS + 50);
}

export async function fetchRecord(n) {
  const r = await emit('hand:get', { handNumber: n }, { quiet: true });
  return r.record;
}

function setConn(ok) {
  app.connected = ok;
  const dot = document.querySelector('.conn');
  if (dot) { dot.classList.toggle('off', !ok); dot.title = ok ? 'Connected' : 'Reconnecting'; }
}

// ---------- pacing ----------
// States come in as fast as people act. Drawn the moment they came, a run of quick actions (snap calls,
// Call any, the clock acting for a player who left) landed together, chips and sounds on top of each
// other, and the last call of a street never showed its chips: they went into the pot with the rest in
// the same instant. So the table is drawn at a player's pace:
// - another player's action waits until the one before has had its moment (ACT_GAP; less when several
//   are waiting, so the table is never more than a moment behind) and until the cards being dealt have
//   landed; your turn comes with the action before it, so it waits the same
// - the last action of a betting round shows first, its chips going out with the bets still there,
//   and the bets go into the pot a moment later (ROUND_HOLD); a hand that ends with a fold shows the
//   fold, then the pot going to the winner
// - what comes after the bets go in (the next street's cards, the showdown) waits for them to get there
// - at a showdown the cards turn over first, with what they make, and who won (the pot going to them,
//   the sound) comes a moment later (SHOW_HOLD)
// The clock and the sealed deck go by each state as it comes; only the drawing waits. A hidden page
// draws at once (it is not being watched, and its timers are slowed).
const ACT_GAP = 450, ACT_GAP_BUSY = 220, ROUND_HOLD = 700, SHOW_HOLD = 1000, AFTER_SWEEP = 220, AFTER_DEAL = 120;
function onState(s) {
  app.offset = s.serverNow - Date.now();
  app.fair.onState(s);
  // the log's lines sent just before this state go in when it is drawn
  if (app.logHeld?.length) { (app.logFor ||= new WeakMap()).set(s, app.logHeld); app.logHeld = []; }
  (app.queue ||= []).push(s);
  pump();
}
// a background tab's timers are slowed (to once a minute after a while): coming back to it draws what
// is waiting at once
document.addEventListener('visibilitychange', () => { if (!document.hidden && app.queue?.length) pump(); });

function pump() {
  clearTimeout(app.pumpTimer);
  app.pumpTimer = null;
  const q = app.queue;
  while (q.length) {
    const prev = app.state;
    const real = q[0];
    // your own action, drawn when you pressed it, stays on until the table's answer has it
    const s = app.pending ? mineOver(real) : real;
    const hurry = document.hidden || q.length > 6;
    // the end of a betting round: its last action first, the bets still out; a showdown: the cards first
    const round = !hurry && !app.closed?.has(real) ? roundEnd(prev, s) : null;
    const reveal = !hurry && !round && !app.closed?.has(real) ? showdownFirst(prev, s) : null;
    const close = round || reveal;
    const next = close || s;
    const wait = hurry ? 0 : waitFor(prev, next, q.length);
    if (wait > 0) { app.pumpTimer = setTimeout(pump, wait); return; }
    if (close) (app.closed ||= new WeakSet()).add(real);
    else q.shift();
    const now = Date.now();
    if (acted(prev, next)) app.actAt = now;
    if (close) app.holdUntil = now + (round ? ROUND_HOLD : SHOW_HOLD);
    // bets that were out and are gone (into the pot): the next street's cards wait for them
    if (prev?.hand && next.hand && prev.hand.number === next.hand.number && prev.hand.players.some((p) => p.bet > 0) && next.hand.players.every((p) => !p.bet)) app.sweptAt = now;
    show(next, prev);
    // the log catches up with what is drawn: a round's last action with its chips; at a showdown the
    // hands shown with the cards turning over, and who collected the pot with it going to them
    const lines = app.logFor?.get(real);
    if (lines) {
      const now = reveal ? lines.filter((e) => e.kind === 'show') : lines;
      const later = reveal ? lines.filter((e) => e.kind !== 'show') : [];
      if (later.length) app.logFor.set(real, later); else app.logFor.delete(real);
      if (now.length) takeLog(now);
    }
  }
}

// how long the next state waits, in ms, after what is drawn now
function waitFor(prev, s, waiting) {
  const now = Date.now();
  let t = (app.holdUntil || 0) - now;
  const was = prev?.hand, h = s.hand;
  if (!was || !h || was.number !== h.number) return t;
  // whatever comes after the bets went in (the next cards, the showdown) waits for them to get there
  t = Math.max(t, (app.sweptAt || 0) + SWEEP_MS + AFTER_SWEEP - now);
  // the bets going in (or the pot to a winner) come a round's hold after the last action drawn, yours
  // too: drawn when you pressed it, the table's answer that sweeps them can come just after
  if (was.players.some((p) => p.bet > 0) && h.players.every((p) => !p.bet)) t = Math.max(t, (app.actAt || 0) + ROUND_HOLD - now);
  if (acted(prev, s, true)) {
    // the more that wait, the shorter the gap (the action just before your turn gets its moment too: it
    // is the one you most need to see)
    const gap = waiting > 2 ? ACT_GAP_BUSY : waiting > 1 ? (ACT_GAP + ACT_GAP_BUSY) / 2 : ACT_GAP;
    t = Math.max(t, (app.actAt || 0) + gap - now, (app.dealEnd || 0) + AFTER_DEAL - now);
  }
  return t;
}

// a new action in s against prev, in the same hand and street (others' only, with others)
function acted(prev, s, others = false) {
  const was = prev?.hand, h = s.hand;
  if (!was || !h || was.number !== h.number || was.street !== h.street) return false;
  const before = new Map(was.players.map((p) => [p.seat, p]));
  return h.players.some((p) => {
    const b = before.get(p.seat);
    if (!b || (others && p.id === s.me.userId)) return false;
    return p.lastAction !== b.lastAction || p.folded !== b.folded || p.bet > b.bet || p.stack < b.stack;
  });
}

// The table just before a betting round ended (or the hand, with a fold), with its last action made:
// that player's label and their chips going out, the bets all still out, nobody to act and no winner
// yet. Null when s did not just end a round.
function roundEnd(prev, s) {
  const was = prev?.hand, h = s.hand;
  if (!was || !h || was.number !== h.number || was.phase !== 'betting') return null;
  if (h.phase === 'betting' && h.street === was.street) return null;
  const before = new Map(was.players.map((p) => [p.seat, p]));
  const moved = h.players.filter((p) => {
    const b = before.get(p.seat);
    return b && (p.lastAction !== b.lastAction || p.folded !== b.folded || p.stack < b.stack);
  });
  if (!moved.length) return null;
  const view = structuredClone(prev);
  for (const p of view.hand.players) {
    const now = moved.find((x) => x.seat === p.seat);
    if (!now) continue;
    p.bet += Math.max(0, p.stack - now.stack);
    Object.assign(p, { lastAction: now.lastAction, folded: now.folded, allIn: now.allIn, stack: now.stack });
  }
  Object.assign(view.hand, { actorSeat: null, legal: null, turn: null });
  return view;
}

// A hand ended at a showdown: the table with the cards turned over (and what they make) but nobody yet
// named the winner, nor the pot moved. Null when s is not the end of a showdown with cards to turn.
function showdownFirst(prev, s) {
  const was = prev?.hand, h = s.hand;
  if (!was || !h || was.number !== h.number || was.phase === 'done' || h.phase !== 'done' || !h.results || h.results.uncontested) return null;
  const before = new Map(was.players.map((p) => [p.seat, p]));
  const turned = h.players.some((p) => p.hole?.some(Boolean) && !before.get(p.seat)?.hole?.some(Boolean));
  if (!turned) return null;
  const view = structuredClone(s);
  Object.assign(view.hand, { phase: 'pending', results: null, actorSeat: null, legal: null, turn: null });
  // the stacks as they were: the winner's goes up when the pot gets to them
  for (const p of view.hand.players) { const b = before.get(p.seat); if (b) p.stack = b.stack; }
  for (const info of view.seats) { const b = info && was.players.find((x) => x.id === info.userId); if (b) info.stack = b.stack; }
  return view;
}

// Your own action, drawn the moment you press it, as its sound plays: your chips go out, your label
// shows, your buttons go. The table's answer comes a round trip later (about a fifth of a second from
// Dubai to the server) and is drawn over it with nothing to change. Until it comes, a state drawn in
// between (someone's chat, a seat) keeps your action on it; if the table says no, the table goes back
// to how it is. Null when s is no longer the turn the action was for.
function mineView(s, mine) {
  const h = s?.hand, L = h?.legal;
  if (!L || h.number !== mine.n || `${h.street}|${L.currentBet}|${L.toCall}` !== mine.key) return null;
  const v = structuredClone(s);
  const m = v.hand.players.find((p) => p.id === s.me.userId);
  if (!m) return null;
  const put = Math.max(0, mine.type === 'call' ? Math.min(L.toCall, L.stack) : mine.type === 'raise' ? Math.min(mine.to - L.myBet, L.stack) : 0);
  if (mine.type === 'fold') { m.folded = true; m.lastAction = 'Fold'; }
  else if (mine.type === 'check') m.lastAction = 'Check';
  else if (mine.type === 'call' || mine.type === 'raise') {
    m.lastAction = put >= L.stack ? 'All-in' : mine.type === 'call' ? 'Call' : L.isBet ? 'Bet' : 'Raise';
    m.bet += put; m.committed = (m.committed || 0) + put; m.stack -= put;
    if (m.stack <= 0) { m.stack = 0; m.allIn = true; }
    v.hand.potTotal += put;
    v.hand.currentBet = Math.max(v.hand.currentBet || 0, m.bet);
  } else return null;
  Object.assign(v.hand, { actorSeat: null, legal: null, turn: null });
  return v;
}
function drawMine(payload) {
  const s = app.state, h = s?.hand, L = h?.legal;
  // only over the table as it is, with nothing still waiting to be drawn
  if (!L || app.queue?.length || app.pending) return;
  const mine = { n: h.number, key: `${h.street}|${L.currentBet}|${L.toCall}`, type: payload.type, to: payload.to, real: s };
  const v = mineView(s, mine);
  if (!v) return;
  app.pending = mine;
  app.actAt = Date.now();
  clearTimeout(app.pendingTimer);
  // no answer at all (the connection gone): the table as it is, once the emit has given up
  app.pendingTimer = setTimeout(undoMine, 11000);
  show(v, s);
}
// a state as it is drawn: with your action on it while the table has not answered it yet
function mineOver(real) {
  const v = app.pending && mineView(real, app.pending);
  if (v) { app.pending.real = real; return v; }
  if (app.pending) { app.pending = null; clearTimeout(app.pendingTimer); }
  return real;
}
// the table said no (or never answered): back to the table as it is, your buttons with it
function undoMine() {
  const p = app.pending;
  app.pending = null;
  clearTimeout(app.pendingTimer);
  if (p && !app.queue?.length) show(p.real, app.state);
}

// Draws a state (or a moment before it: roundEnd, showdownFirst), with its sounds; the clock and the
// seal go by the real states as they come (onState).
function show(s, prev) {
  if (app.foldAsk && !(s.hand?.legal && s.hand.legal.canCheck)) app.foldAsk.close();
  const first = !prev;
  // cards already on the table when the page opens are not dealt again
  app.quietDeal = first;
  app.state = s;
  app.dec = s.table.decimals;
  const L = s.hand?.legal;
  const turnKey = L ? `${s.hand.number}|${s.hand.street}|${L.currentBet}|${L.toCall}` : null;
  const newTurn = turnKey && turnKey !== app.turnKey;
  app.turnKey = turnKey;
  const h = s.hand;
  if (prev && h?.isBomb && h.phase !== 'done' && (!prev.hand || prev.hand.number !== h.number)) bombIntro(h.number);
  if (h?.rit?.canChoose && h.rit.myChoice === null && prefs.autoRun !== 'ask' && app.autoRan !== h.number) {
    app.autoRan = h.number;
    emit('rit', { runs: prefs.autoRun === 'once' ? 1 : 'any' }, { quiet: true });
  }
  if (first) app.fair.onRevealed(s.table.revealedThrough, fetchRecord);
  // the odds' worker starts once the table is up, so it is ready before the first all in
  if (first) setTimeout(oddsWorker, 1500);
  render();
  // your turn's call comes just after the sound of the action that brought it, not on top of it, and
  // not before you can see what you act on (your cards being dealt, the board's turning over)
  if (newTurn && prefs.sound) playSound('turn', Math.max(acted(prev, s, true) ? 0.3 : 0, ((app.seeAt || 0) - Date.now()) / 1000));
  // the vote on running it more than once wants an answer too
  const newVote = !!(h?.rit?.canChoose && h.rit.myChoice === null && app.voteSeen !== h.number);
  if (newVote) app.voteSeen = h.number;
  if (newTurn || newVote) clearTheButtons();
  // A finished game opens on its hand history; an open history picks up each hand as it ends. A link
  // with ?hand=N (from the game's summary page) opens the replayer on that hand.
  const want = first ? Number(new URLSearchParams(location.search).get('hand')) || null : null;
  if (first && s.table.hands > 0 && (want || s.table.status === 'ended')) H.historyDialog(want ? { start: want, sort: 'pot' } : {});
  else if (prev && prev.table.hands !== s.table.hands) H.historyRefresh();
  tableSounds(prev, s);
  announceSeats(prev, s);
  announceVote(prev, s);
  announceBlinds(prev, s);
  D.onState(s);
}

// The blinds going up (a new level of a tourney, the next step of the game's format, the host's
// change): a banner for the whole table, from the hand they start in.
function announceBlinds(prev, s) {
  const a = prev?.table?.settings, b = s.table?.settings;
  if (!a || !b || (a.smallBlind === b.smallBlind && a.bigBlind === b.bigBlind)) return;
  const up = b.bigBlind > a.bigBlind || (b.bigBlind === a.bigBlind && b.smallBlind > a.smallBlind);
  const tv = s.table.tourney;
  const where = tv && tv.levels ? `Level ${tv.level + 1} of ${tv.levels.length}, from this hand` : 'From this hand';
  announce(`${up ? 'Blinds up to' : 'Blinds now'} ${fmt(b.smallBlind)} / ${fmt(b.bigBlind)}`, `${where}. They were ${fmt(a.smallBlind)} / ${fmt(a.bigBlind)}.`, up ? '' : 'soft');
}

// Calling 30 is announced across the table for everyone, as well as the countdown on the seat: when
// someone calls it, when a big pot starts their 30 minutes again, and when they take it back.
const CLOCK = '<svg class="an-clock" viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="17" fill="none" stroke="currentColor" stroke-width="3"/><path class="an-hand" d="M20 20V8.5" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/><path d="M20 20l6.5 4" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/></svg>';
const notices = [];
function announceSeats(prev, s) {
  if (!prev || !prev.seats) return;
  for (const info of s.seats) {
    if (!info) continue;
    const was = prev.seats.find((x) => x && x.userId === info.userId);
    // sat down while a hand is played, with the players spaced round the table as the hand began: they
    // take their place from the next hand, and everyone knows they are there
    if (!was && info.userId !== s.me.userId && app.evenAt && s.hand && !app.evenAt.seats.includes(info.seat)) {
      announce(`${info.name} sat down`, 'Takes a place at the table from the next hand', 'soft');
      continue;
    }
    if (!was || info.leaving) continue;
    // a time bank used on their turn: why the table is waiting, and how long
    if ((info.timeBanks || 0) < (was.timeBanks || 0) && s.hand?.turn?.seat === info.seat && s.hand.turn.usingBank) {
      const you = info.userId === s.me.userId;
      const left = info.timeBanks || 0;
      announce(you ? 'You used a time bank' : `${info.name} used a time bank`, `${BANK_SECONDS} more seconds on the clock, ${left ? `${left} time bank${left === 1 ? '' : 's'} left` : 'no more time banks'}`, 'soft');
    }
    const you = info.userId === s.me.userId;
    if (info.leaveAt && !was.leaveAt) announce(you ? 'You called 30' : `${info.name} called 30`, you ? 'You leave in 30 minutes' : 'Leaving in 30 minutes');
    else if (info.leaveAt && was.leaveAt && info.leaveAt - was.leaveAt > 60000) announce(you ? 'Your 30 minutes start again' : `${info.name}'s 30 minutes start again`, 'Won a pot over the line');
    else if (!info.leaveAt && was.leaveAt) announce(you ? 'You are staying' : `${info.name} is staying`, 'Called 30 is taken back', 'soft');
  }
}
function announce(title, sub, kind = '') {
  notices.push({ title, sub, kind });
  if (notices.length === 1) nextNotice();
}
function nextNotice() {
  const a = notices[0];
  if (!a || !els.stage) return;
  const el = document.createElement('div');
  el.className = `announce ${a.kind}`;
  el.setAttribute('role', 'status');
  el.innerHTML = `${CLOCK}<div class="an-txt"><b>${esc(a.title)}</b><small>${esc(a.sub)}</small></div>`;
  els.stage.appendChild(el);
  if (prefs.sound && a.kind !== 'soft') playSound(a.kind === 'bounty' ? 'win' : 'call30');
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => { el.remove(); notices.shift(); nextNotice(); }, 450);
  }, a.kind === 'soft' ? 2400 : 3800);
}

// Chips for bets and calls, a slide for a fold, a knock for a check, and the pot pushed to a winner,
// worked out from what changed since the last update. Cards dealt make their sound as they land.
function tableSounds(prev, s) {
  if (!prefs.tableSounds) { app.dealt = []; return; }
  const dealt = app.dealt || [];
  app.dealt = [];
  dealt.slice(0, 30).forEach((d) => playSound(d.kind, d.ms / 1000));
  const h = s.hand;
  const was = prev && prev.hand;
  if (!h || !was || was.number !== h.number) return;
  const before = new Map(was.players.map((p) => [p.seat, p]));
  let delay = 0;
  for (const p of h.players) {
    const b = before.get(p.seat);
    if (!b || !p.lastAction) continue;
    // a new action, or more chips in on the same one (a bet swept into the pot at the end of a street is not)
    if (p.lastAction === b.lastAction && !(p.bet > b.bet) && p.folded === b.folded) continue;
    // your own action already sounded when you pressed it
    if (p.id === s.me.userId && app.mine && app.mine.n === h.number && Date.now() - app.mine.at < 5000) { app.mine = null; continue; }
    const a = p.lastAction;
    const kind = a === 'Fold' ? 'fold' : a === 'Check' ? 'check' : a === 'All-in' ? 'allin' : a === 'Call' ? 'call' : a === 'Bet' ? 'bet' : 'raise';
    playSound(kind, delay);
    delay += 0.09;
  }
  if (h.phase === 'done' && was.phase !== 'done' && h.results) {
    playSound('win', 0.12);
    // you won it, all of the pot or part of it: a bright ding over the sweep, as on PokerNow
    if (h.results.payouts.some((x) => x.id === s.me.userId && x.amount > 0)) playSound('won', 0.2);
  }
}

// Your own action sounds the moment you press it, not a round trip later when the table answers.
function soundMine(type, L, to) {
  const h = app.state && app.state.hand;
  if (!prefs.tableSounds || !h || !L) return;
  const kind = type === 'fold' ? 'fold' : type === 'check' ? 'check'
    : type === 'call' ? (L.toCall >= L.stack ? 'allin' : 'call')
      : to >= L.allInTo ? 'allin' : L.isBet ? 'bet' : 'raise';
  playSound(kind);
  app.mine = { n: h.number, at: Date.now() };
}

function onVerified(n, res) {
  if (!prefs.verifyNotes) return;
  const e = {
    id: 'v' + n, at: Date.now(), kind: res.ok ? 'verify' : 'verify badv',
    text: res.ok ? `Hand #${n} checked in your browser: every card matches the sealed deck` : `Hand #${n} did not pass the check in your browser. Open Hands to see which check failed.`,
  };
  app.logs.push(e);
  appendLog([e]);
}

function resize() {
  const wide = wideChat();
  if (wide) return resizeWide();
  els.area.style.left = els.area.style.top = '';
  const w = els.stage.clientWidth;
  const h = els.stage.clientHeight;
  if (!w || !h) return;
  const portrait = w / h < 0.95;
  let aspect = ASPECT.land;
  if (portrait) {
    // Upright, the table takes the height there is with the action buttons showing, worked out from
    // the window so that nothing moves when my turn comes and the buttons appear.
    const room = Math.max(240, window.innerHeight - (els.top.offsetHeight || 46) - 176);
    aspect = Math.max(0.56, Math.min(ASPECT.portMax, (w * 0.985) / (room * 0.97)));
  }
  // a little room above and below for the action tags and what my hand makes
  const W = Math.min(w * 0.985, h * 0.955 * aspect);
  const H = W / aspect;
  placeArea(W, H, portrait, false, aspect);
}

// On a wide screen the table spreads across the window, as on PokerNow, with its corners left for the
// menu (top left), the game and blinds (top right), the chat (bottom left) and the buttons (bottom
// right). Those are drawn for a 1650 by 954 window and scaled with it (--pk); the table sits just above
// the chat and the buttons, and is centred across.
const PN = { w: 1650, h: 954, side: 104, top: 10, bottom: 186 };
function resizeWide() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  // room kept under the game's notes top right (clearOfInfo), worked out again when the window changes
  const fresh = app.pnSize !== `${vw}x${vh}`;
  if (fresh) { app.pnSize = `${vw}x${vh}`; app.pnReserve = 0; }
  const k = Math.max(0.6, Math.min(1.7, Math.min(vw / PN.w, vh / PN.h)));
  document.body.style.setProperty('--pk', k.toFixed(4));
  const side = PN.side * k, top = PN.top * k + (app.pnReserve || 0), bottom = PN.bottom * k;
  const W = Math.max(300, Math.min(vw - 2 * side, (vh - top - bottom) * ASPECT.wide));
  const H = W / ASPECT.wide;
  els.area.style.left = ((vw - W) / 2).toFixed(1) + 'px';
  els.area.style.top = (top + Math.max(0, vh - top - bottom - H) * 0.6).toFixed(1) + 'px';
  placeArea(W, H, false, true, ASPECT.wide);
  // at a new size the room starts again from none: worked out now, not at the next change at the table
  if (fresh) clearOfInfo();
}

function placeArea(W, H, portrait, wide, aspect) {
  els.area.style.width = W + 'px';
  els.area.style.height = H + 'px';
  els.area.classList.toggle('portrait', portrait);
  els.area.classList.toggle('wide', wide);
  els.area.style.setProperty('--au', (portrait ? W / 64 : W / 100) + 'px');
  if (app.portrait !== portrait || app.wide !== wide || Math.abs((app.aspect || 0) - aspect) > 0.005) {
    app.portrait = portrait;
    app.wide = wide;
    app.aspect = aspect;
    render();
  } else fitAll();
}

// ---------- render ----------
function render() {
  const s = app.state;
  if (!s) return;
  document.documentElement.style.setProperty('--felt', prefs.felt || s.table.settings.feltColor);
  renderTop(s);
  renderTable(s);
  renderBottom(s);
  renderPauseVote(s);
  document.title = `${s.hand?.legal ? 'Your turn | ' : ''}${s.table.name}`;
  document.body.classList.toggle('my-turn', !!(s.hand && (s.hand.legal || (s.hand.rit && s.hand.rit.canChoose && s.hand.rit.myChoice === null))));
  // the controls round the table are drawn after it (the buttons, your own bar, the pause vote): what
  // keeps clear of them places itself again now they are there
  atRest(() => {
    fitTags();
    fitBets();
    fitBubbles();
  });
  S.hudRefresh();
}
app.render = render;

const SIDEWAYS = window.matchMedia('(max-height: 520px) and (orientation: landscape)');

// A vote to pause the tourney: a card at the top of the table while it is open, with the two answers for
// everyone who votes (the one you gave lit), how many yes it needs and the seconds left.
function renderPauseVote(s) {
  const v = s.table.pauseVote;
  let el = document.getElementById('pvote');
  if (!v) { el?.remove(); app.pvOpen = false; return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'pvote';
    el.setAttribute('role', 'status');
  }
  // bottom right above the buttons on a wide screen (with them, in the bar along the bottom), at the top
  // of the column beside the table on a phone on its side, over the top bar otherwise
  const host = document.body.classList.contains('pn') || SIDEWAYS.matches ? els.mybar.parentNode : els.stage;
  if (el.parentNode !== host) host.appendChild(el);
  // the card with the two buttons until you have voted; then, and for the one who asked, a slim line
  // with the count (tap it to change your vote), so it covers as little of the table as it can
  const mine = v.by === s.me.userId;
  const full = v.canVote && (!v.mine || app.pvOpen);
  const when = s.hand && s.hand.phase !== 'done' ? ' after this hand' : '';
  const so = `${v.yes} of ${v.need} yes so far, <span data-vote-until="${v.until}"></span> left`;
  el.className = `pvote${full ? '' : ' slim'}`;
  if (full) {
    el.innerHTML = `<div class="pv-txt"><b>${esc(v.name)} asks to pause<span class="pv-long">${when}</span></b><small><span class="pv-long">For a few minutes. </span>${so}</small></div>`
      + `<div class="pv-btns"><button type="button" class="btn ${v.mine === 'no' ? 'chosen' : ''}" data-pvote="no" aria-pressed="${v.mine === 'no'}">Keep playing</button><button type="button" class="btn primary ${v.mine === 'yes' ? 'chosen' : ''}" data-pvote="yes" aria-pressed="${v.mine === 'yes'}">Pause</button></div>`;
  } else {
    const what = mine ? `You asked to pause${when}` : v.mine === 'yes' ? `You voted to pause for ${esc(v.name)}` : v.mine === 'no' ? 'You voted to keep playing' : `${esc(v.name)} asks to pause${when}`;
    el.innerHTML = v.canVote
      ? `<button type="button" class="pv-slim" data-pvopen title="Change your vote">${what}. ${so}</button>`
      : `<span class="pv-slim">${what}. ${so}</span>`;
  }
  paintVoteClock();
}
function paintVoteClock() {
  const t = now();
  for (const el of document.querySelectorAll('[data-vote-until]')) el.textContent = `${Math.max(0, Math.ceil((Number(el.dataset.voteUntil) - t) / 1000))}s`;
}

// a vote opening, and how it came out, said across the top of the table
function announceVote(prev, s) {
  const was = prev?.table.pauseVote;
  const v = s.table.pauseVote;
  if (v && !was) {
    if (v.by !== s.me.userId && v.canVote) playSound('ping');
    return;
  }
  if (was && !v) {
    if (s.table.paused && s.table.pausedFor) announce(`Paused for ${s.table.pausedFor.name}`, s.hand && s.hand.phase !== 'done' ? 'After this hand. The tourney clock has stopped.' : 'The tourney clock has stopped.');
    else if (!s.table.paused) announce('No pause', 'Not enough of the table said yes', 'soft');
  }
  if (prev?.table.paused && !s.table.paused && prev.table.pausedFor) announce(`${prev.table.pausedFor.name} is back`, 'The game goes on', 'soft');
}

function renderTop(s) {
  const t = s.table;
  const st = t.settings;
  const live = s.hand && s.hand.phase !== 'done';
  const first = st.format[0];
  const game = live ? s.hand.gameType : t.rotation ? t.rotation.current : first.game;
  const dbNow = live ? s.hand.doubleBoard : t.rotation ? t.rotation.currentDouble : first.doubleBoard;
  let rot = '';
  if (t.rotation) {
    const r = t.rotation;
    const cur = stepLabel({ game: r.current, doubleBoard: r.currentDouble });
    const next = stepLabel({ game: r.next, doubleBoard: r.nextDouble });
    const more = (k) => `${k} more hand${k === 1 ? '' : 's'}`;
    if (r.unit === 'orbits' && r.count > 1) {
      rot = r.lastOrbit
        ? (r.handsLeft > 0 ? `${cur}, last orbit of ${r.count}: ${more(r.handsLeft)}, then ${next}` : `${next} from the next hand`)
        : `${cur}, orbit ${r.orbit} of ${r.count}, then ${next}`;
    } else rot = r.handsLeft > 0 ? `${cur} for ${more(r.handsLeft)}, then ${next}` : `${next} from the next hand`;
  }
  let bomb = '';
  const bm = st.bombPot.mode;
  if (t.bombNext) bomb = '<span class="pill brass">Bomb pot next hand</span>';
  else {
    if (bm === 'every' || bm === 'both') {
      const left = Math.max(1, st.bombPot.every - t.handsSinceBomb);
      bomb += `<span class="pill soft">Bomb pot ${left === 1 ? 'next hand' : `in ${left} hands`}</span>`;
    }
    if (bm === 'percent' || bm === 'both') bomb += `<span class="pill soft" title="Each hand has this chance of being a bomb pot">${bm === 'both' ? `or ${st.bombPot.percent}% sooner` : `Bomb pots ${st.bombPot.percent}%`}</span>`;
  }
  let status = '';
  if (t.status === 'ended') status = '<span class="pill warn">Game over</span>';
  else if (t.status === 'waiting') status = '<span class="pill soft">Not started</span>';
  else if (t.paused) status = `<span class="pill warn">${t.pausedFor ? `Paused for ${esc(t.pausedFor.name)}` : 'Paused'}</span>`;
  if (t.endAfterHand) status += '<span class="pill warn">Last hand</span>';
  const ends = t.session && t.session.endsAt;
  const reqs = s.requests ? s.requests.length : 0;
  const f = s.fairness;
  if (wideChat()) {
    els.top.innerHTML = pnTopHTML(s, { game, dbNow, rot, status, ends, reqs });
    els.pnname.innerHTML = `<b>${esc(t.name)}</b><a href="/">${esc(t.clubName || 'The Aquarium')}</a>`;
    tick();
    return;
  }
  // a tourney's level and clock need room: the table name gives some up
  els.top.classList.toggle('tb-tour', !!t.tourney);
  els.top.innerHTML = `
    <span class="conn ${app.connected ? '' : 'off'}" title="${app.connected ? 'Connected' : 'Reconnecting'}"></span>
    <a class="wordmark" href="/" title="Back to the club">${wordmarkHTML(26)}</a>
    <div class="tb-title" style="--tmin:${Math.min(72, 9 * [...t.name].length)}px"><strong>${esc(t.name)}</strong><a href="/">${esc(t.clubName || 'The Aquarium')}</a></div>
    <div class="tb-game">
      <span class="pill brass" title="${esc(GAME_TYPES[game]?.name || '')}">${esc(gameShort(game))}</span>${dbNow ? '<span class="pill soft" title="Two boards, each pot split between them">Double board</span>' : ''}
      <span class="pill num">${fmt(st.smallBlind)}/${fmt(st.bigBlind)}</span>
      ${t.tourney ? tourneyPills(t.tourney, true) : ''}
      ${st.sevenDeuce ? `<span class="pill s72" title="Win a Hold’em hand with 7-2 and show it: everyone else dealt in pays ${esc(fmt(st.sevenDeuce))}">7-2 ${fmt(st.sevenDeuce)}</span>` : ''}${st.straddle ? '<span class="pill soft sm-hide" title="The player under the gun can straddle">Straddle</span>' : ''}
      ${rot ? `<span class="tb-note">${esc(rot)}</span>` : ''}
      ${bomb}${status}
    </div>
    ${ends && t.status === 'running' ? `<${s.me.isHost ? 'button type="button" data-open="clock"' : 'div'} class="tb-clock" data-ends="${ends}" title="Time left in this game${s.me.isHost ? '. Add time or remove the clock' : ''}"><b>--:--</b><small>left</small></${s.me.isHost ? 'button' : 'div'}>` : ''}
    ${t.session && t.session.clockAtFirstHand && st.sessionMinutes ? `<span class="pill soft tb-wait" title="The time limit starts with the first hand">${st.sessionMinutes} min game, clock starts with the first hand</span>` : ''}
    <div class="tb-actions">
      <button class="seal-btn" data-open="fair" title="Deck seal for the next hand">${sealSVG(f.commitment, 30)}<span class="txt"><b>Hand #${f.handNumber} sealed</b>${f.contributions} player input${f.contributions === 1 ? '' : 's'}</span></button>
      ${reqs ? `<button class="btn primary small" data-open="requests">Requests <span class="count">${reqs}</span></button>` : ''}
      ${s.me.isHost && t.status === 'running' && !ends && !t.session?.clockAtFirstHand ? '<button class="btn small sm-hide" data-open="clock" title="Start a clock for this game">Clock</button>' : ''}
      ${s.me.isHost ? '<button class="btn small sm-hide" data-open="options">Options</button>' : ''}
      <button class="btn small sm-hide" data-open="ledger">Ledger</button>
      <button class="btn small sm-hide md-hide" data-open="stats">Stats</button>
      ${hudButton('btn small sm-hide md-hide hud-btn')}
      <button class="btn small sm-hide md-hide" data-open="hands">Hands</button>
      <button class="btn small sm-hide md-hide" data-open="look">Look</button>
      <button class="btn small sm-hide chat-btn ${els.drawer.classList.contains('collapsed') ? '' : 'primary'}" data-open="log">Chat<span class="unread" ${app.unread ? '' : 'hidden'}>${app.unread > 9 ? '9+' : app.unread || ''}</span></button>
      ${soundButton('btn small tb-sound')}
      <button class="btn small menu-btn" data-open="menu">Menu</button>
    </div>`;
  tick();
}

// ---------- the corners, on a wide screen ----------
const svg = (d, extra = '') => `<svg viewBox="0 0 24 24" aria-hidden="true" ${extra}>${d}</svg>`;
const PN_ICON = {
  menu: svg('<path d="M3.5 6h17M3.5 12h17M3.5 18h17" stroke-width="3"/>'),
  hands: svg('<rect x="3.5" y="6.5" width="10.5" height="14" rx="1.8"/><path d="M10.3 4.3l1.2-.6a1.8 1.8 0 0 1 2.4.8l5.4 10.7a1.8 1.8 0 0 1-.8 2.4l-3.1 1.6"/>'),
  chips: svg('<circle cx="10" cy="13" r="7"/><circle cx="10" cy="13" r="2.8"/><path d="M10 6v2.2M10 17.8V20M3 13h2.2M14.8 13H17M19.5 3v6M16.5 6h6"/>'),
  away: svg('<path d="M19.5 14.8A8 8 0 0 1 9.2 4.5a8 8 0 1 0 10.3 10.3z"/>'),
  back: svg('<path d="M7.5 3.5v8.5h9.5"/><path d="M5.5 12h13.5l-1.4 3.4H6.9z"/><path d="M12 15.4v4.6M7.8 20.5h8.4"/>'),
  clock: svg('<circle cx="12" cy="12.5" r="8.5"/><path d="M12 8v4.8l3.2 2"/>'),
  straddle: svg('<text x="12" y="16.6" text-anchor="middle" font-size="12.5" font-weight="900" fill="currentColor" stroke="none">2×</text><rect x="2.5" y="4.5" width="19" height="15" rx="3"/>'),
  leave: svg('<path d="M13.5 4H6.5A1.5 1.5 0 0 0 5 5.5v13A1.5 1.5 0 0 0 6.5 20h7"/><path d="M10 12h10.5M16.8 8.2l3.8 3.8-3.8 3.8"/>'),
  bell: svg('<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.6 2H4.4z"/><path d="M10 20.6a2.1 2.1 0 0 0 4 0"/>'),
  soundOn: svg('<path d="M4 9.3h3.6L12.2 5v14l-4.6-4.3H4z" fill="currentColor" stroke="none"/><path d="M15.6 9a4.2 4.2 0 0 1 0 6M18.2 6.4a7.8 7.8 0 0 1 0 11.2"/>'),
  soundOff: svg('<path d="M4 9.3h3.6L12.2 5v14l-4.6-4.3H4z" fill="currentColor" stroke="none"/><path d="M15.8 9.4l5 5.2M20.8 9.4l-5 5.2"/>'),
  pause: svg('<rect x="6.5" y="5" width="3.6" height="14" rx="1" fill="currentColor" stroke="none"/><rect x="13.9" y="5" width="3.6" height="14" rx="1" fill="currentColor" stroke="none"/>'),
  play: svg('<path d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l10.6-6.8a.8.8 0 0 0 0-1.4L9.2 4.5A.8.8 0 0 0 8 5.2z" fill="currentColor" stroke="none"/>'),
  bomb: svg('<circle cx="10.5" cy="14" r="6.8" fill="currentColor" stroke="none"/><path d="M14.6 9.6l2.4-2.4M18.4 3.6v1.6M20.8 6.2h-1.6M20.4 4l-1.1 1.1"/>'),
};
const soundOn = () => !!(prefs.sound || prefs.tableSounds);
// the one button that mutes every sound at the table (the game, your turn, the chat) and brings them back
const soundButton = (cls, label = false) => {
  const on = soundOn();
  const tip = on ? 'Mute the game sounds' : 'Turn the game sounds back on';
  return `<button type="button" class="${cls} snd ${on ? '' : 'muted'}" data-sound title="${tip}" ${label ? '' : `aria-label="${tip}"`}>${on ? PN_ICON.soundOn : PN_ICON.soundOff}${label ? `<span>${on ? 'Sound' : 'Muted'}</span>` : ''}</button>`;
};
// opens the HUD panel: the HUD on or off, and a switch for each player
const hudButton = (cls) => {
  const on = S.hudOn();
  return `<button type="button" class="${cls} ${on ? 'on' : 'off'}" data-open="hud" aria-haspopup="dialog" aria-expanded="false" title="HUD, the stats on each seat: ${on ? 'on' : 'off'}. Switch it on or off for each player"><span>HUD</span></button>`;
};

function pnTopHTML(s, { game, dbNow, rot, status, ends, reqs }) {
  const t = s.table;
  const st = t.settings;
  const f = s.fairness;
  // the game now and, when they take turns, the next one, as PokerNow shows them
  let games = `<span class="pn-g" title="${esc(GAME_TYPES[game]?.name || '')}"><b>${esc(gameShort(game))}</b>${dbNow ? '<small>Double board</small>' : ''}</span>`;
  if (t.rotation) {
    const r = t.rotation;
    const cap = r.unit === 'orbits' && r.count > 1
      ? (r.lastOrbit ? (r.handsLeft > 0 ? 'Last orbit' : 'Last hand') : `Orbit ${r.orbit} of ${r.count}`)
      : (r.handsLeft > 0 ? `${r.handsLeft} more hand${r.handsLeft === 1 ? '' : 's'}` : 'Last hand');
    games = `<span class="pn-games" title="${esc(rot)}"><span class="pn-g"><b>${esc(gameShort(r.current))}${r.currentDouble ? ' <i>DB</i>' : ''}</b><small>${cap}</small></span><span class="pn-to" aria-hidden="true">&raquo;</span><span class="pn-g next"><b>${esc(gameShort(r.next))}${r.nextDouble ? ' <i>DB</i>' : ''}</b><small>Next</small></span></span>`;
  }
  let bomb = '';
  const bm = st.bombPot.mode;
  if (t.bombNext) bomb = '<span class="pn-bomb hot" title="Bomb pot next hand">' + PN_ICON.bomb + '<small>Next</small></span>';
  else if (bm === 'every' || bm === 'both') {
    const left = Math.max(1, st.bombPot.every - t.handsSinceBomb);
    bomb = `<span class="pn-bomb" title="Bomb pot ${left === 1 ? 'next hand' : `in ${left} hands`}${bm === 'both' ? `, or sooner: each hand has a ${st.bombPot.percent}% chance` : ''}">${PN_ICON.bomb}<small>${left === 1 ? 'Next' : left}</small></span>`;
  } else if (bm === 'percent') bomb = `<span class="pn-bomb" title="Each hand has this chance of being a bomb pot">${PN_ICON.bomb}<small>${st.bombPot.percent}%</small></span>`;
  const notes = [
    t.tourney && tourneyPills(t.tourney),
    st.sevenDeuce && `<span class="pill s72" title="Win a Hold’em hand with 7-2 and show it: everyone else dealt in pays ${esc(fmt(st.sevenDeuce))}">7-2 pays ${fmt(st.sevenDeuce)}</span>`,
    st.straddle && '<span class="pill soft" title="The player under the gun can straddle">Straddle</span>',
    ends && t.status === 'running' && `<${s.me.isHost ? 'button type="button" data-open="clock"' : 'div'} class="tb-clock" data-ends="${ends}" title="Time left in this game${s.me.isHost ? '. Add time or remove the clock' : ''}"><b>--:--</b><small>left</small></${s.me.isHost ? 'button' : 'div'}>`,
    t.session && t.session.clockAtFirstHand && st.sessionMinutes && `<span class="pill soft" title="The time limit starts with the first hand">${st.sessionMinutes} min game, clock starts with the first hand</span>`,
    status,
  ].filter(Boolean).join('');
  // the menu down the left, with what you can do in your seat under it
  const it = (attrs, icon, label, cls = '') => `<button type="button" class="pn-it ${cls}" ${attrs}>${PN_ICON[icon]}<span>${label}</span></button>`;
  let side = it('data-open="menu" title="Game options, ledger, stats, look and feel"', 'menu', 'Options') + it('data-open="hands" title="Hand history and the replayer"', 'hands', 'Hands');
  side += soundButton('pn-it', true);
  if (reqs) side += `<button type="button" class="pn-it hot" data-open="requests" title="Players waiting for you">${PN_ICON.bell}<span>Requests</span><b class="pn-n">${reqs}</b></button>`;
  if (s.me.seated) {
    const out = s.me.sittingOut || s.me.sitOutNext;
    const live = t.status !== 'ended';
    side += out ? it('data-my="back" title="Back in from the next hand"', 'back', 'I’m back', 'go') : it(`data-my="sitout" title="${awayTip(s)}"`, 'away', 'Away');
    if (live && !t.tourney) side += it('data-my="chips" title="Add chips to your stack"', 'chips', 'Add chips');
    if (live && t.tourney && t.tourney.canBuyIn && myStack(s) === 0) side += it('data-my="rebuy" title="Rebuy for the tourney buy-in"', 'chips', 'Rebuy', 'go');
    if (st.straddle && live) side += it(`data-my="straddle" aria-pressed="${!!s.me.straddle}" title="Post a straddle, twice the big blind, whenever you are under the gun"`, 'straddle', 'Straddle', s.me.straddle ? 'on' : '');
    if (s.me.leaveAt && !s.me.leaving) side += `<button type="button" class="pn-it warn" data-my="stay" title="Take back calling it">${PN_ICON.clock}<span><b data-leave-at="${s.me.leaveAt}">--:--</b> Stay</span></button>`;
    else if (!s.me.leaving && live) side += it('data-my="call30" title="Tell the table you are leaving in 30 minutes. A pot over 1,000 starts the 30 minutes again."', 'clock', 'Call 30');
    // a tourney: ask the table to pause while you step out, and start it again when you are back
    if (t.tourney && t.status === 'running') {
      if (t.paused && t.pausedFor?.userId === s.me.userId) side += it('data-my="unpause" title="You are back: start the game again"', 'play', 'Resume', 'go');
      else if (!t.paused && !t.pauseVote) side += it('data-my="pause" title="Ask the table to pause the tourney for a few minutes while you step out"', 'pause', 'Pause');
    }
    if (!s.me.leaving) side += it('data-my="stand" title="Stand up and leave your seat"', 'leave', 'Leave seat');
  }
  return `
    <a class="pn-brand wordmark" href="/" title="Back to the club"><span class="conn ${app.connected ? '' : 'off'}" title="${app.connected ? 'Connected' : 'Reconnecting'}"></span>${wordmarkHTML(24)}</a>
    <nav class="pn-menu" aria-label="Table">${side}</nav>
    <div class="pn-info">
      <div class="pn-game">${games}<span class="pn-tilde" aria-hidden="true">~</span><span class="pn-blinds" title="Small and big blind">${fmt(st.smallBlind)} / ${fmt(st.bigBlind)}</span>${bomb}</div>
      <div class="pn-row2">${notes ? `<div class="pn-notes">${notes}</div>` : ''}
        <button type="button" class="pn-tool seal" data-open="fair" title="Hand #${f.handNumber} sealed, ${f.contributions} player input${f.contributions === 1 ? '' : 's'}. How the deal can be checked">${sealSVG(f.commitment, 34)}</button>
        ${hudButton('pn-tool hud-tool')}
      </div>
    </div>`;
}

function resultInfo(h) {
  const info = { won: new Map(), handCards: new Map(), boardUsed: [] };
  if (!h || h.phase !== 'done' || !h.results) return info;
  for (const p of h.results.payouts) info.won.set(p.seat, (info.won.get(p.seat) || 0) + p.amount);
  if (!h.results.uncontested) {
    h.results.pots.forEach((pot, pi) => pot.runs.forEach((r) => {
      const used = (info.boardUsed[r.b ?? r.run] ||= new Set());
      for (const w of r.winners) {
        if (!w.cards) continue;
        if (pi === 0) w.cards.forEach((c) => used.add(c));
        const hc = info.handCards.get(w.seat) || new Set();
        w.cards.forEach((c) => hc.add(c));
        info.handCards.set(w.seat, hc);
      }
    }));
  }
  return info;
}

// A card's place in the deal. The first time a card shows up it gets a delay; the table is drawn again
// often (each browser adding its input to the next seal, a message, a clock), and a card drawn again
// before its delay is up waits out the rest of it, rather than turning up early: under a bomb pot's
// burst, or partway through a deal.
// when each new card lands is kept (its deal takes .3s); others' actions wait for the last (pump), and
// your turn for your own cards and the board's (seeAt: you act once you can see what you act on)
function dealDelay(key, ms, see = false) {
  app.sched?.set(key, Date.now() + ms);
  app.dealEnd = Math.max(app.dealEnd || 0, Date.now() + ms + 300);
  if (see) app.seeAt = Math.max(app.seeAt || 0, Date.now() + ms + 300);
  if (see === 'board') boardLanded(Date.now() + ms + CARD_SEEN);
  return ms;
}
// A board card counts for the hands' names once it is turned far enough to read (madeHand): not one new
// to this drawing, nor one still turning over, so a name never gives away a card before it shows.
const CARD_SEEN = 150;
function boardDown(h, i, j, c) {
  if (app.quietDeal) return true;
  const bpr = h.boardsPerRun || 1;
  const r = Math.floor(i / bpr);
  // a later run's copy of the cards the runs share is the first run's card
  const key = r > 0 && j < (h.sharedCount ?? 0) ? `r${i % bpr}${j}${c}` : `r${i}${j}${c}`;
  if (!app.seen?.has(key)) return false;
  const at = app.sched?.get(key);
  return at === undefined || at + CARD_SEEN <= Date.now();
}
// how many of board i's cards can be read so far, from the first
function readLen(h, i, b) {
  let j = 0;
  while (j < b.length && boardDown(h, i, j, b[j])) j++;
  return j;
}
// the seats drawn again as the board's last new card can be read, so the names take it in
function boardLanded(at) {
  if (app.landTimer && app.landAt >= at) return;
  clearTimeout(app.landTimer);
  app.landAt = at;
  app.landTimer = setTimeout(() => { app.landTimer = null; if (app.state) renderTable(app.state); }, Math.max(0, at - Date.now()) + 20);
}
function stillToCome(key) {
  const at = app.sched?.get(key);
  return at !== undefined && at > Date.now() ? Math.round(at - Date.now()) : null;
}

// How far into its fold a seat is, in ms, while the cards are still going in and the fold mark coming
// up (table.css: .fan.toss and .foldmark.late); null once that is over, or for a fold already made when
// the page opened. Like a card's deal, it goes on from where it was when the table is drawn again.
const TOSS_MS = 560;
function tossInto(seat) {
  const key = `fold${seat}`;
  let at = app.sched?.get(key);
  if (at === undefined) {
    if (!fresh(key)) return null;
    at = Date.now();
    app.sched?.set(key, at);
  }
  const into = Date.now() - at;
  return into < TOSS_MS ? into : null;
}

// True the first time a card shows up in this hand (and not when the page has just opened).
function fresh(key) {
  if (app.seen.has(key)) return false;
  app.seen.add(key);
  return !app.quietDeal;
}

// The run being dealt: the first whose boards are not all complete, or the last one.
// The run the seats talk about (what each hand makes, the odds over the cards): the one being dealt
// once its own cards can be read, enough of them to name a hand (its flop, or the first card past
// those the runs share); until then the one just finished, so what each hand made on it, and who won
// it, stays up while the next run's cards come and turn over (their odds show beside the board).
// done: that run's cards are all down.
// (All by the cards that can be read: a run counts as over once its river can be read, not when the
// river is sent, so neither its winner nor its 100% shows before the card does.)
function shownRun(h) {
  const cur = readRun(h);
  if (cur.r === 0) return cur;
  const shared = Math.min(5, h.sharedCount ?? 0);
  const view = readBoards(h);
  const bpr = h.boardsPerRun || 1;
  if (cur.boards.some((b) => b.length > Math.max(shared, 2))) return cur;
  const r = cur.r - 1;
  return { r, boards: view.slice(r * bpr, r * bpr + bpr), others: view.filter((_, i) => i < r * bpr || i >= r * bpr + bpr), done: true };
}

// The cards of each board that can be read so far (boardDown): the odds, the hands' names and each
// run's winner go by these, never by cards still on their way or turning over.
function readBoards(h) {
  return (h.boards || [h.board]).map((b, i) => (b ? b.slice(0, readLen(h, i, b)) : []));
}
// the odds go street by street: a flop counts once all three of its cards can be read
const byStreet = (b) => (b && b.length >= 3 ? b : []);
// The run being dealt as far as its cards can be read: the first whose boards cannot all be read to the
// river yet, or the last one; others: the cards of the other runs that can be read; sent: the run's
// boards as they are (cards still on their way included).
function readRun(h) {
  const view = readBoards(h);
  const bpr = h.boardsPerRun || 1;
  const runs = Math.max(1, Math.round(view.length / bpr));
  let r = 0;
  while (r < runs - 1 && view.slice(r * bpr, r * bpr + bpr).every((b) => b.length >= 5)) r++;
  return { r, boards: view.slice(r * bpr, r * bpr + bpr), others: view.filter((_, i) => i < r * bpr || i >= r * bpr + bpr), sent: (h.boards || [h.board]).slice(r * bpr, r * bpr + bpr) };
}
const foldedSeen = (h) => h.players.filter((p) => p.folded && p.hole).flatMap((p) => p.hole.filter(Boolean));

function currentRun(h) {
  const boards = h.boards || [h.board];
  const bpr = h.boardsPerRun || 1;
  const runs = Math.max(1, Math.round(boards.length / bpr));
  let r = 0;
  while (r < runs - 1 && boards.slice(r * bpr, r * bpr + bpr).every((b) => b.length >= 5)) r++;
  return { r, boards: boards.slice(r * bpr, r * bpr + bpr), others: boards.filter((_, i) => i < r * bpr || i >= r * bpr + bpr) };
}

// The odds are worked out off the page's main thread (odds-worker.js), so a card turning over never
// waits for them: until the answer comes back (a few ms, a little more for hands all in before the
// flop) the seat or the run keeps the numbers it had, and the table is drawn again with the answer.
// Where the browser cannot run the worker they are worked out here, as they used to be.
// The worker answers one question at a time. Only the newest question for each seat's odds or run
// waits its turn (a card dealt since makes an older one stale), the run being dealt first, so the
// numbers never trail the cards by more than one sum.
const ODDS = { cache: new Map(), want: new Map(), busy: null, last: new Map(), hand: null, worker: null, off: false, redraw: 0 };
function chances(slot, h, hands, boards, omaha, out) {
  if (ODDS.hand !== h.number) { ODDS.hand = h.number; ODDS.last.clear(); ODDS.want.clear(); }
  const key = oddsKey(hands, boards, omaha, out);
  let v = ODDS.cache.get(key);
  if (!v && !ODDS.off) askOdds(slot, { key, hands, boards, omaha, out });
  if (!v && ODDS.off) v = equity(hands, boards, omaha, out);
  if (v) { ODDS.last.set(slot, v); if (ODDS.want.get(slot)?.key === key) ODDS.want.delete(slot); return v; }
  return ODDS.last.get(slot) || null;
}
function oddsWorker() {
  if (ODDS.worker || ODDS.off) return ODDS.worker;
  try {
    const w = new Worker('/js/odds-worker.js', { type: 'module' });
    w.onmessage = ({ data }) => {
      ODDS.busy = null;
      for (const [k, v] of data.entries) ODDS.cache.set(k, v);
      while (ODDS.cache.size > 400) ODDS.cache.delete(ODDS.cache.keys().next().value);
      nextOdds();
      // drawn again with the answer, once a frame however many come back
      if (data.entries.length && data.key && !ODDS.redraw) ODDS.redraw = requestAnimationFrame(() => { ODDS.redraw = 0; if (app.state) renderTable(app.state); });
    };
    // no worker after all (an old browser, a blocked script): the odds are worked out here
    w.onerror = () => { ODDS.off = true; ODDS.worker = null; ODDS.busy = null; ODDS.want.clear(); if (app.state) renderTable(app.state); };
    ODDS.worker = w;
    // a first small sum, so the worker has its code loaded and warm before the first all in
    w.postMessage({ key: null, hands: [{ seat: 0, hole: ['As', 'Kd'] }, { seat: 1, hole: ['Qh', 'Qc'] }], boards: [['2c', '7d', 'Jh']], omaha: false, out: [] });
    ODDS.busy = 'warm';
  } catch { ODDS.off = true; }
  return ODDS.worker;
}
function askOdds(slot, job) {
  if (ODDS.want.get(slot)?.key === job.key || ODDS.busy === job.key) return;
  ODDS.want.set(slot, job);
  if (!oddsWorker()) return;
  nextOdds();
}
// Asked ahead: the odds for cards already sent but still on their way or turning over, so the moment
// they can be read their numbers are there (not shown before then).
function oddsAhead(slot, h, hands, boards, omaha, out) {
  if (ODDS.off) return;
  if (ODDS.hand !== h.number) { ODDS.hand = h.number; ODDS.last.clear(); ODDS.want.clear(); }
  const key = oddsKey(hands, boards, omaha, out);
  if (!ODDS.cache.has(key)) askOdds(slot, { key, hands, boards, omaha, out });
}
function nextOdds() {
  if (ODDS.busy || !ODDS.worker) return;
  // the seats' odds (the run being dealt) first, then the runs in order, then those asked ahead
  const rank = (k) => (k.startsWith('seat') ? 0 : k.startsWith('ahead') ? 2 : 1);
  const order = [...ODDS.want.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  for (const slot of order) {
    const job = ODDS.want.get(slot);
    ODDS.want.delete(slot);
    if (ODDS.cache.has(job.key)) continue;
    ODDS.busy = job.key;
    ODDS.worker.postMessage(job);
    return;
  }
}

// Everyone left is all in with their cards face up and cards still to come: each one's chance of
// winning this run, worked out here from the cards on the table (folded cards count as unknown).
// They go by the cards that can be read (readRun): a card on its way or turning over changes nothing
// until it can be read, and then its numbers are ready (asked for ahead, as soon as it was sent).
// (Once the hand is over, still so while its last cards turn over.)
function allInChances(h) {
  if (!h || (h.actorSeat !== null && h.actorSeat !== undefined)) return null;
  const live = h.players.filter((p) => !p.folded);
  if (live.length < 2 || !live.every((p) => p.hole && p.hole.length && p.hole.every(Boolean))) return null;
  const cur = readRun(h);
  if (cur.boards.every((b) => b.length >= 5)) return null;
  const seen = [...cur.others.flat(), ...foldedSeen(h)];
  const hands = live.map((p) => ({ seat: p.seat, hole: p.hole }));
  const omaha = GAME_TYPES[h.gameType].omaha;
  const now = cur.boards.map(byStreet);
  const ahead = cur.sent.map((b) => byStreet(b || []));
  if (ahead.some((b, i) => b.length !== now[i].length)) oddsAhead(`ahead|${cur.r}`, h, hands, ahead, omaha, seen);
  // this run's cards all sent: the next run's first odds too (every other run's cards counted out, as
  // they will be once these can be read)
  const all = h.boards || [h.board];
  const bpr = h.boardsPerRun || 1;
  const next = all.slice((cur.r + 1) * bpr, (cur.r + 2) * bpr);
  if (next.length && cur.sent.every((b) => b && b.length >= 5)) {
    const nextOut = [...all.filter((_, i) => i < (cur.r + 1) * bpr || i >= (cur.r + 2) * bpr).flat(), ...foldedSeen(h)];
    oddsAhead(`ahead|${cur.r + 1}`, h, hands, next.map((b) => byStreet(b || [])), omaha, nextOut);
  }
  try { return chances(`seat|${cur.r}`, h, hands, now, omaha, seen); }
  catch { return null; }
}

// What a hand makes on the run being dealt, one name per board: "Two pair (5,4) / Flush". brief: the
// short form (Straight (9), not Straight (9 high)), as the runouts use.
function madeHand(h, hole, brief = false) {
  if (!hole || !hole.length || !hole.every(Boolean)) return '';
  const sr = shownRun(h);
  const bpr = h.boardsPerRun || 1;
  // the cards that can be read so far (boardDown)
  const boards = sr.boards.map((b, side) => (b ? b.slice(0, readLen(h, sr.r * bpr + side, b)) : []));
  if (!boards[0] || boards[0].length < 3) return '';
  const made = boards.map((b) => bestHand(hole, b, GAME_TYPES[h.gameType].omaha)).filter(Boolean);
  if (made.length < 2) return made.length ? shortHandName(made[0].score, brief) : '';
  return made.map((r) => shortHandName(r.score, true)).join(' / ');
}

// Who won each board, once the hand is over: board index -> [{ seat, name, amount }], the most first.
function boardWinners(h) {
  const r = h && h.phase === 'done' && h.results;
  if (!r || r.uncontested || !r.pots) return null;
  const per = new Map();
  // the main pot's (everyone still in it): a side pot someone else won on the same board is not a
  // split of that board, and shows in what they won on their seat
  const main = r.pots.find((pot) => !pot.uncontested);
  for (const pot of main ? [main] : []) {
    for (const run of pot.runs || []) {
      const i = run.b ?? run.run;
      const m = per.get(i) || new Map();
      for (const w of run.winners) {
        const cur = m.get(w.seat) || { seat: w.seat, name: w.name, amount: 0 };
        cur.amount += w.amount;
        m.set(w.seat, cur);
      }
      per.set(i, m);
    }
  }
  return new Map([...per].map(([i, m]) => [i, [...m.values()].sort((a, b) => b.amount - a.amount)]));
}

const MARK_MS = 400;
const runCount = (h) => Math.max(1, Math.round((h.boards || [h.board]).length / (h.boardsPerRun || 1)));

// Run more than once on one board: for each run, who won it as soon as its last card is down (the
// server's word once the hand is over), or, while its cards are still to come and everyone left is all
// in with their cards face up, each one's chance of winning that run. Cards dealt to the other runs
// cannot come in this one, so they count as seen.
// All of it by the cards that can be read (readBoards): a run's winner shows once its river can be read,
// and only the run being dealt shows odds (one still to come waits for its first cards).
function runsInfo(h, wins) {
  const view = readBoards(h);
  const cur = readRun(h);
  const omaha = GAME_TYPES[h.gameType].omaha;
  const left = h.players.filter((p) => !p.folded);
  const live = left.filter((p) => p.hole && p.hole.length && p.hole.every(Boolean));
  const faceUp = live.length >= 2 && live.length === left.length;
  const betting = h.actorSeat !== null && h.actorSeat !== undefined;
  const handOn = (hole, b) => { const r = hole && hole.every(Boolean) ? bestHand(hole, b, omaha) : null; return r ? shortHandName(r.score, true) : ''; };
  return view.map((b, r) => {
    const server = b.length >= 5 && wins && wins.get(r);
    if (server && server.length) {
      const first = h.players.find((p) => p.seat === server[0].seat);
      return { done: true, winners: server.map((w) => w.seat), hand: first ? handOn(first.hole, b) : '' };
    }
    if (b.length >= 5 && faceUp) {
      let best = -1;
      let winners = [];
      for (const p of live) {
        const res = bestHand(p.hole, b, omaha);
        const sc = res ? res.score : -1;
        if (sc > best) { best = sc; winners = [p.seat]; } else if (sc === best) winners.push(p.seat);
      }
      return { done: true, winners, hand: best >= 0 ? shortHandName(best, true) : '' };
    }
    if (faceUp && !betting && r === cur.r) {
      const seen = [...view.filter((_, i) => i !== r).flat(), ...foldedSeen(h)];
      try {
        const odds = chances(`run|${r}`, h, live.map((p) => ({ seat: p.seat, hole: p.hole })), [byStreet(b)], omaha, seen);
        if (odds) return { done: false, odds };
      } catch { /* no odds */ }
    }
    return { done: false };
  });
}


// Once a run's cards are all down, each player's share of it as a percent: 100 for its one winner,
// split between ties, and half a share for each board when there are two.
function runShares(h, r) {
  const boards = h.boards || [h.board];
  const bpr = h.boardsPerRun || 1;
  const omaha = GAME_TYPES[h.gameType].omaha;
  const live = h.players.filter((p) => !p.folded && p.hole && p.hole.length && p.hole.every(Boolean));
  if (live.length < 2) return null;
  const out = new Map(live.map((p) => [p.seat, 0]));
  for (const b of boards.slice(r * bpr, r * bpr + bpr)) {
    if (!b || b.length < 5) return null;
    let best = -1;
    let win = [];
    for (const p of live) {
      const res = bestHand(p.hole, b, omaha);
      const sc = res ? res.score : -1;
      if (sc > best) { best = sc; win = [p.seat]; } else if (sc === best) win.push(p.seat);
    }
    for (const seat of win) out.set(seat, out.get(seat) + 100 / bpr / win.length);
  }
  return out;
}

// Every run's shares together, each run an equal part: what each player won of the runs, as a percent.
function allRunShares(h) {
  const n = runCount(h);
  let out = null;
  for (let r = 0; r < n; r++) {
    const one = runShares(h, r);
    if (!one) return null;
    out ||= new Map([...one.keys()].map((seat) => [seat, 0]));
    for (const [seat, v] of one) out.set(seat, (out.get(seat) || 0) + v / n);
  }
  return out;
}

// The last run whose cards can all be read, or -1.
function lastRunDone(h) {
  const boards = readBoards(h);
  const bpr = h.boardsPerRun || 1;
  let last = -1;
  for (let r = 0; r < Math.max(1, Math.round(boards.length / bpr)); r++) {
    if (boards.slice(r * bpr, r * bpr + bpr).every((b) => b && b.length >= 5)) last = r;
  }
  return last;
}

// The odds on each seat: the chance of winning the run being dealt while its cards are to come. When a
// run's last card is down, its winner goes to 100% (the others to 0) and that stays up until the next
// run's own cards start coming (shownRun), or for a moment after the last run. The numbers count from
// where they were to where they go (animateOdds).
const EQ_HOLD = 1800;
function seatOdds(h) {
  if (!h) return null;
  // runs already over when this hand is first seen (a reload mid-runout) are not held again
  if (!app.eq || app.eq.hand !== h.number) app.eq = { hand: h.number, shown: new Map(), had: false, done: lastRunDone(h), at: 0, final: null, timer: null, raf: 0 };
  const e = app.eq;
  // the hand over after running it more than once: each player's share of the runs (two runs of three
  // is 67%), not the last run's 100% and 0%, which would show a player who won most of it at 0%
  if (h.phase === 'done' && runCount(h) > 1 && e.had && lastRunDone(h) === runCount(h) - 1) {
    const all = allRunShares(h);
    if (all) { e.runNow = 'all'; return all; }
  }
  // between runs: the one just finished, with its winner, as the hands' labels show it (and while the
  // next run's first odds are on their way, still that)
  const sr = shownRun(h);
  if (sr.done && h.phase !== 'done' && (h.actorSeat === null || h.actorSeat === undefined)) {
    const shares = e.had || allInChances(h) ? runShares(h, sr.r) : null;
    if (shares) {
      e.had = true;
      if (sr.r > e.done) { e.done = sr.r; e.final = shares; e.at = Date.now(); }
      e.runNow = sr.r;
      return shares;
    }
  }
  const live = allInChances(h);
  if (live) e.had = true;
  if (e.had) {
    const r = lastRunDone(h);
    if (r > e.done) {
      const shares = runShares(h, r);
      if (shares) { e.done = r; e.at = Date.now(); e.final = shares; }
    }
  }
  const held = e.final && (!live || Date.now() - e.at < EQ_HOLD);
  if (held && live) {
    clearTimeout(e.timer);
    e.timer = setTimeout(() => { if (app.state && app.state.hand && app.state.hand.number === e.hand) renderTable(app.state); }, EQ_HOLD - (Date.now() - e.at) + 30);
  }
  e.runNow = held ? e.done : readRun(h).r;
  return held ? e.final : live;
}

// Counts each seat's odds from what it showed to its new number, the colour following the number: a
// quick count after each card, a little longer when a run is won and they go to 100% and 0%.
const EQ_COUNT = 250;
const EQ_COUNT_WON = 500;
function animateOdds() {
  const e = app.eq;
  if (!e) return;
  cancelAnimationFrame(e.raf);
  const items = [...els.seats.querySelectorAll('.plate .eq[data-eq-seat]')].map((el) => ({ el, seat: Number(el.dataset.eqSeat), from: Number(el.dataset.from), to: Number(el.dataset.to) }));
  for (const x of items) e.shown.set(x.seat, x.from);
  const moving = items.filter((x) => Math.abs(x.to - x.from) > 0.05);
  for (const x of items) if (!moving.includes(x)) e.shown.set(x.seat, x.to);
  if (!moving.length) return;
  const won = moving.every((x) => x.to === 0 || x.to === 100);
  const length = won ? EQ_COUNT_WON : EQ_COUNT;
  // the clock starts on the first frame drawn (a frame's time can be from before this was called)
  let start = null;
  const step = (now) => {
    if (start === null) start = now;
    const k = Math.max(0, Math.min(1, (now - start) / length));
    const ease = 1 - (1 - k) ** 3;
    for (const x of moving) {
      const v = x.from + (x.to - x.from) * ease;
      e.shown.set(x.seat, v);
      x.el.textContent = pctText(v);
      x.el.classList.remove('up', 'down', 'even');
      x.el.classList.add(eqTone(v));
    }
    if (k < 1) e.raf = requestAnimationFrame(step);
  };
  e.raf = requestAnimationFrame(step);
}

// Away, where the cards would be: in red, with how long they have been away (kept up by tick)
// ---------- a bomb pot going off ----------
// Before a bomb pot is dealt: a lit bomb drops onto the felt, shakes and goes off in a comic burst with
// BOMB POT across it, the felt jolting and sparks flying; then the cards come. The server holds the
// first player's clock for as long (DELAYS.bombIntro).
const BOMB_INTRO = 2000;
// a jagged burst: n spikes, each a little different, squashed to sx by sy
function burstPoints(n, rOut, rIn, sx = 1, sy = 1, jitter = 0) {
  const pts = [];
  for (let i = 0; i < n * 2; i++) {
    const a = (Math.PI * i) / n - Math.PI / 2;
    const r = i % 2 ? rIn : rOut * (1 - jitter / 2 + (((i * 37) % 11) / 10) * jitter);
    pts.push(`${(Math.cos(a) * r * sx).toFixed(1)},${(Math.sin(a) * r * sy).toFixed(1)}`);
  }
  return pts.join(' ');
}
const BOMB_SVG = (() => {
  const star = (r) => `<polygon points="${burstPoints(5, r, r * 0.45)}" fill="#ffc533" stroke="#1b1b1f" stroke-width="3" stroke-linejoin="round"/>`;
  const sparks = [[-215, -100], [210, -112], [-240, 36], [236, 50], [-125, 142], [132, 138], [8, -170], [-40, 172]]
    .map(([x, y], i) => `<g class="bi-spark" style="--dx:${x}px;--dy:${y}px;--d:${i * 22}ms">${star(12 + (i % 3) * 4)}</g>`).join('');
  return `<svg class="bi-svg" viewBox="-260 -190 520 380" aria-hidden="true">
    <defs><pattern id="bi-dots" width="9" height="9" patternUnits="userSpaceOnUse" patternTransform="rotate(20)"><circle cx="4.5" cy="4.5" r="1.7" fill="#d98e04"/></pattern></defs>
    <g class="bi-sparks">${sparks}</g>
    <g class="bi-burst">
      <polygon points="${burstPoints(14, 150, 106, 1.36, 0.95, 0.36)}" fill="#ffd23f" stroke="#1b1b1f" stroke-width="7" stroke-linejoin="round"/>
      <polygon points="${burstPoints(14, 150, 106, 1.36, 0.95, 0.36)}" fill="url(#bi-dots)" opacity=".45"/>
      <polygon points="${burstPoints(11, 104, 80, 1.3, 0.88, 0.3)}" fill="#fff3c4" stroke="#1b1b1f" stroke-width="4" stroke-linejoin="round"/>
    </g>
    <g class="bi-text">
      <text class="bi-shadow" x="6" y="30" text-anchor="middle">BOMB POT</text>
      <text class="bi-word" x="0" y="24" text-anchor="middle">BOMB POT</text>
    </g>
    <g class="bi-bomb">
      <circle r="40" fill="#1b1b1f"/>
      <ellipse cx="-14" cy="-15" rx="11" ry="7" fill="#fff" opacity=".8" transform="rotate(-35 -14 -15)"/>
      <rect x="-12" y="-52" width="24" height="15" rx="3" fill="#48484a" stroke="#1b1b1f" stroke-width="3"/>
      <path d="M0 -52 C 6 -72, 26 -70, 30 -86" fill="none" stroke="#9c7a45" stroke-width="5" stroke-linecap="round"/>
      <g transform="translate(30 -88)"><g class="bi-fuse">${star(14)}</g></g>
    </g>
  </svg>`;
})();

function bombIntro(n) {
  app.bombIntro = { hand: n, until: Date.now() + BOMB_INTRO };
  if (prefs.sound) playSound('bomb');
  const area = els.area;
  const feltEl = document.getElementById('felt');
  if (!area || !feltEl) return;
  area.querySelector('.bomb-intro')?.remove();
  const f = feltEl.getBoundingClientRect();
  const box = area.getBoundingClientRect();
  const w = Math.min(f.width * 0.96, 540);
  const el = document.createElement('div');
  el.className = 'bomb-intro';
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', 'Bomb pot');
  el.style.cssText = `left:${f.left - box.left + f.width / 2 - w / 2}px;top:${f.top - box.top + f.height / 2 - w * 0.365}px;width:${w}px`;
  el.innerHTML = BOMB_SVG;
  area.appendChild(el);
  feltEl.classList.remove('bi-jolt');
  void feltEl.offsetWidth; // start the jolt again
  feltEl.classList.add('bi-jolt');
  setTimeout(() => { el.remove(); feltEl.classList.remove('bi-jolt'); }, BOMB_INTRO + 80);
}

// A tourney in the top bar: the level and the time left on it, the blinds after it, and the pool
// (with what each place gets, paid by place). short: the phone's bar, which has less room.
function tourneyPills(tv, short = false) {
  const lv = tv.levels[Math.min(tv.level, tv.levels.length - 1)];
  const next = tv.levels[tv.level + 1];
  const time = !tv.started || !next ? ''
    : tv.levelEndsAt ? `<b data-level-ends="${tv.levelEndsAt}">--:--</b>` : tv.levelLeft !== null && tv.levelLeft !== undefined ? `<b>${clock(tv.levelLeft)}</b>` : '';
  const title = `Level ${tv.level + 1} of ${tv.levels.length}, blinds ${fmt(lv[0])}/${fmt(lv[1])}${next ? `; then ${fmt(next[0])}/${fmt(next[1])}${tv.started ? '' : ` after ${tv.levelMinutes} minutes, from the first hand`}` : '; the last level'}. They go up between hands.`;
  const pays = tv.payouts ? tv.payouts.map((a, i) => `${ordinal(i + 1)} ${fmt(a)}`).join(', ') : 'Chips are cash';
  return `<span class="pill tour" title="${esc(title)}">${short ? 'L' : 'Level '}${tv.level + 1}${time ? ` ${time}` : ''}${next && !short ? ` <small>then ${fmt(next[0])}/${fmt(next[1])}</small>` : ''}</span>`
    + `<span class="pill soft ${short ? 'sm-hide' : ''}" title="${esc(`Prize pool from ${tv.entrants} player${tv.entrants === 1 ? '' : 's'}: ${pays}`)}">Pool ${fmt(tv.pool)}</span>`;
}
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th')}`;
// Away folds you out of a hand you are still in, then you sit out until I'm back
const awayTip = (s) => (s.hand && s.hand.phase !== 'done' && s.hand.players.some((p) => p.id === s.me.userId && !p.folded && !p.allIn)
  ? 'Fold this hand and sit out until I’m back' : 'Sit out until I’m back');
const myStack = (s) => (s.me.seated ? s.seats[s.me.seat]?.stack ?? 0 : 0);

// Waiting: seated, not away, and no hand being dealt (before the first one, or too few players), with
// how long, in the same place as Away
const waitMark = (since) => `<span class="awaymark waitmark" role="img" aria-label="Waiting"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 3h11M6.5 21h11M7.8 3c0 4.4 4.2 5.6 4.2 9s-4.2 4.6-4.2 9M16.2 3c0 4.4-4.2 5.6-4.2 9s4.2 4.6 4.2 9"/><path class="sand" d="M9.4 19.6h5.2L12 16.8z"/></svg><span>Waiting</span>${since ? `<b data-wait-since="${since}">${clock(Math.max(1000, now() - since))}</b>` : ''}</span>`;
const awayMark = (since) => `<span class="awaymark" role="img" aria-label="Away"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.5 14.8A8 8 0 0 1 9.2 4.5a8 8 0 1 0 10.3 10.3z"/></svg><span>Away</span>${since ? `<b data-away-since="${since}">${clock(Math.max(1000, now() - since))}</b>` : ''}</span>`;
const FOLD_MARK = '<span class="foldmark" aria-label="Folded"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.5 5.5l13 13M18.5 5.5l-13 13"/></svg><span>Fold</span></span>';

function renderTable(s) {
  const t = s.table;
  const n = t.settings.maxPlayers;
  const h = s.hand;
  if (h && app.seenHand !== h.number) { app.seenHand = h.number; app.seen = new Set(); app.sched = new Map(); }
  const nextGame = t.rotation ? t.rotation.current : t.settings.format[0].game;
  const holeN = GAME_TYPES[h ? h.gameType : nextGame]?.holeCount || 2;
  const rot0 = s.me.seat ?? 0;
  const myReq0 = s.me.requests.find((r) => r.type === 'seat');
  const asked = new Set((s.requests || []).filter((r) => r.type === 'seat').map((r) => r.seat));
  // which places are drawn, so only those have to keep clear of each other
  const shown = Array.from({ length: n }, (_, i) => {
    const seat = (i + rot0) % n;
    return !!s.seats[seat] || !s.me.seated || asked.has(seat) || (myReq0 && myReq0.seat === seat);
  });
  // Upright, the middle is taller when a hand is run more than once (its runs are listed under the
  // board) or dealt on two boards (one above the other): the seats at the sides keep clear of it.
  const extra = h ? middleRoom(app.portrait, runCount(h), h.boardsPerRun || 1) : 0;
  // The seats are laid out for the most cards any game at this table deals (its format's games and its
  // bomb pots'), so the seats and the board keep their places and size when the game changes from
  // hold'em to Omaha and back, not only through a hand.
  const games = [...(t.settings.format || []).map((f) => f.game), t.settings.bombPot && t.settings.bombPot.mode !== 'off' ? t.settings.bombPot.game : null];
  const layoutN = Math.max(holeN, ...games.map((g) => GAME_TYPES[g]?.holeCount || 2));
  const unitPx = (els.area.clientWidth || 0) / (app.portrait ? 64 : 100);
  // Seated, the free seats are not drawn, and the players are spaced evenly round the table in their
  // order, however many there are: three on one side and one across would otherwise sit bunched with
  // the rest of the table empty. Someone not seated sees every seat in its place, to pick one.
  // The players spaced so are those there when the hand began (or when you sat down): nobody moves while
  // a hand is played, and someone who sits down meanwhile shows from the next hand.
  let drawnAt = shown.map((x, i) => (x ? i : -1)).filter((i) => i >= 0);
  if (s.me.seated) {
    const ev = app.evenAt;
    if (ev && ev.me === s.me.seat && h && ev.hand === h.number) drawnAt = ev.seats.map((seat) => (seat - rot0 + n) % n).sort((a, b) => a - b);
    else app.evenAt = { me: s.me.seat, hand: h ? h.number : null, seats: drawnAt.map((i) => (i + rot0) % n) };
  } else app.evenAt = null;
  const even = s.me.seated && drawnAt.length >= 2 && drawnAt.length < n;
  const laidOut = new Set(drawnAt.map((i) => (i + rot0) % n));
  const geoAll = geometry(even ? drawnAt.length : n, app.portrait, layoutN, even ? null : shown, extra, { wide: app.wide, aspect: app.aspect, unitPx });
  const geo = even ? Array.from({ length: n }, (_, i) => { const k = drawnAt.findIndex((j) => j >= i); return geoAll[k >= 0 && drawnAt[k] === i ? k : Math.max(0, k - 1)] || geoAll[0]; }) : geoAll;
  // Dealing goes one card at a time: one to each player, starting left of the button, then the next
  // round, each card coming from the middle of the table.
  const order = h ? h.players.map((p) => p.seat).sort((a, b) => a - b) : [];
  if (h) { const k = order.findIndex((st) => st > h.buttonSeat); if (k > 0) order.push(...order.splice(0, k)); }
  const step = order.length ? Math.max(45, Math.min(110, 1800 / (order.length * holeN))) : 0;
  const intro = h && app.bombIntro?.hand === h.number ? Math.max(0, app.bombIntro.until - Date.now()) : 0;
  // Spaced again (someone sat down or left, so from the next hand), the players glide to their new
  // places rather than jumping there, and the cards are dealt as they arrive (glideSeats)
  const lay = { rot: rot0, n, at: even ? drawnAt.join(',') : '', w: els.area.clientWidth, h: els.area.clientHeight };
  const lay0 = app.lay;
  app.lay = lay;
  if (lay0 && lay0.at !== lay.at && lay0.rot === lay.rot && lay0.n === lay.n && lay0.w === lay.w && lay0.h === lay.h && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    app.glide = { at: Date.now(), old: seatSpots(), from: null };
  }
  const glideWait = app.glide ? Math.max(0, app.glide.at + GLIDE_MS * 0.7 - Date.now()) : 0;
  const dealAt = (seat, i) => Math.max(intro, glideWait) + Math.round((i * order.length + Math.max(0, order.indexOf(seat))) * step);
  const AW = els.area.clientWidth;
  const AH = els.area.clientHeight;
  app.dealt = [];
  const rot = s.me.seat ?? 0;
  const hp = new Map((h?.players || []).map((p) => [p.seat, p]));
  const R = resultInfo(h);
  // once a hand's result is in, the cards that won light up and the rest dim over a moment rather than
  // at once (--me: how far into it, so drawing the table again carries on rather than starting over)
  if (R.boardUsed.length || R.handCards.size) {
    if (!app.markIn || app.markIn.hand !== h.number) app.markIn = { hand: h.number, at: Date.now() };
    const into = Date.now() - app.markIn.at;
    els.area.classList.toggle('marks-in', into < MARK_MS);
    els.area.style.setProperty('--me', `${-into}ms`);
  } else els.area.classList.remove('marks-in');
  // each player's chance of winning the run being dealt, on their seat (a hand run more than once
  // also lists each runout's odds beside it), going to 100% for a run's winner once its cards are down
  const chances = seatOdds(h);
  // (numbers for another run than those drawn, or the hand's shares at the end: no counting from the old)
  if (chances && app.eq && app.eq.runDrawn !== app.eq.runNow) { app.eq.shown.clear(); app.eq.runDrawn = app.eq.runNow; }
  const myReq = s.me.requests.find((r) => r.type === 'seat');
  const pendingSeats = new Set((s.requests || []).filter((r) => r.type === 'seat').map((r) => r.seat));
  const nowMs = Date.now();
  let seats = '';
  let chips = '';
  // where each seat's bet is now and each seat's middle, for chips on the move (moveChips)
  const betsNow = new Map();
  const seatAt = new Map();
  app.boxes = [];
  for (let seat = 0; seat < n; seat++) {
    const g = geo[(seat - rot + n) % n];
    seatAt.set(seat, { x: g.x, y: g.y });
    const pos = `left:${g.x.toFixed(2)}%;top:${g.y.toFixed(2)}%`;
    const info = s.seats[seat];
    // sat down during this hand: drawn from the next, when the players are spaced again
    if (even && !laidOut.has(seat)) continue;
    const side = g.upper ? 'upper' : 'lower';
    if (!info) {
      const mine = myReq && myReq.seat === seat;
      const canSit = !s.me.seated && !myReq && t.status !== 'ended';
      // a free seat: its number in the corner and, for someone who can take it, the whole box to click
      const no = `<span class="seat-no" aria-hidden="true">${seat + 1}</span>`;
      if (canSit && !pendingSeats.has(seat)) {
        app.boxes.push(g.box);
        seats += `<div class="seat empty open ${side}" style="${pos}"><button type="button" class="plate" data-sit="${seat}" aria-label="Sit in seat ${seat + 1}">${no}<span class="sit-word">Sit</span></button></div>`;
        continue;
      }
      let inner = '';
      if (mine) inner = '<span class="sit-note">Waiting for the host</span>';
      else if (pendingSeats.has(seat)) inner = '<span class="sit-note">Requested</span>';
      // once you are seated, free seats are not drawn at all; one someone has asked for still says so
      if (s.me.seated && !inner) continue;
      app.boxes.push(g.box);
      seats += `<div class="seat empty ${side} ${mine ? 'reserved' : ''} ${inner ? '' : 'quiet'}" style="${pos}"><div class="plate" ${inner ? '' : `title="Seat ${seat + 1} is free"`}>${no}${inner}</div></div>`;
      continue;
    }
    const p = hp.get(seat);
    const isMe = info.userId === s.me.userId;
    const actor = h && h.phase === 'betting' && h.actorSeat === seat;
    const won = R.won.get(seat);
    const live = h && h.phase !== 'done';
    const cls = ['seat', side, g.edge && 'edge', isMe && 'me', actor && 'actor', p && p.folded && 'folded', !p && (info.sittingOut || info.stack === 0) && 'out', won && 'winner'].filter(Boolean).join(' ');

    // the cards, fanned to the left of the box
    let fan = '';
    let extra = '';
    if (p) {
      const count = p.holeCount || (p.hole ? p.hole.length : 0);
      const faces = p.hole && (!p.folded || isMe || p.shown || p.hole.some(Boolean));
      let cards = '';
      // a card seen face down before is turned over in place; a new card is dealt to the seat
      const motion = (key, back, i) => {
        const wait = stillToCome(key);
        if (wait !== null) return ['deal', `;--dd:${wait}ms`];
        if (!fresh(key)) return ['', ''];
        if (app.seen.has(back) && back !== key) return ['flip', ''];
        const ms = dealDelay(key, dealAt(seat, i), isMe);
        app.dealt.push({ ms, kind: 'deal' });
        return ['deal', `;--dd:${ms}ms`];
      };
      if (faces) {
        const hc = R.handCards.get(seat);
        // once the hand is over your own cards can be tapped to show them, as well as the Show buttons
        const canShow = isMe && h && h.canShow;
        cards = p.hole.map((c, i) => {
          if (!c) { const [m, st] = motion(`b${seat}${i}`, `b${seat}${i}`, i); return backHTML(m, `--i:${i}${st}`); }
          const [m, st] = motion(`h${seat}${i}${c}`, `b${seat}${i}`, i);
          const showable = canShow && !(p.showIdx || []).includes(i);
          return cardHTML(c, `${hc ? (hc.has(c) ? 'win' : 'dim') : ''} ${isMe ? '' : 'tint'} ${m}${showable ? ' showable' : ''}`, `--i:${i}${st}`, showable ? `data-show-card="${i}" title="Show this card to the table"` : '');
        }).join('');
      } else if (!p.folded) {
        cards = Array.from({ length: count }, (_, i) => { const [m, st] = motion(`b${seat}${i}`, `b${seat}${i}`, i); return backHTML(m, `--i:${i}${st}`); }).join('');
      }
      // a fold just now: someone else's cards go face down toward the middle and the fold mark comes up
      // where they were; your own stay, darkening
      const into = p.folded && !(info.away || info.sittingOut || info.sitOutNext) ? tossInto(seat) : null;
      const toss = into !== null && !cards ? Array.from({ length: count }, (_, i) => backHTML('', `--i:${i}`)).join('') : '';
      const fx = ((50 - g.x) / 100) * AW;
      const fy = ((47.5 - g.y) / 100) * AH;
      const at = `--fx:${fx.toFixed(0)}px;--fy:${fy.toFixed(0)}px${into !== null ? `;--te:${into}ms` : ''}`;
      if (cards) fan = `<div class="fan n${count}${into !== null ? ' just' : ''}" style="${at}">${cards}</div>`;
      else if (toss) fan = `<div class="fan n${count} toss" style="${at}" aria-hidden="true">${toss}</div>${FOLD_MARK.replace('class="foldmark"', `class="foldmark late" style="--te:${into}ms"`)}`;
      else if (p.folded) fan = FOLD_MARK;
      const ch = chances && chances.get(seat);
      if (ch !== undefined && ch !== null) {
        const from = app.eq.shown.has(seat) ? app.eq.shown.get(seat) : ch;
        extra += `<span class="eq ${eqTone(from)} n${count}" data-eq-seat="${seat}" data-from="${from}" data-to="${ch}" title="Chance of winning this run, from the cards on the table">${pctText(from)}</span>`;
      }
      const seeAll = p.hole && p.hole.length && p.hole.every(Boolean);
      // (not while a bomb pot goes off: the cards are not dealt yet)
      // (your own hand keeps its name under your cards after you fold, as the board comes)
      if (!intro && seeAll && (!p.folded || p.shown || isMe) && (isMe ? prefs.handStrength || !live : true) && (isMe || !live || chances || p.shown)) {
        // One label, over the bottom of the cards only: what the hand makes on the run being dealt (with
        // its number when it runs more than once), and once the hand is over, on the last run, so a
        // hand that folded still shows what it would have made (each runout names its winner as well).
        const runsN = runCount(h);
        const name = madeHand(h, p.hole, runsN > 1);
        // two boards: both hands, on two lines where one would reach over a box (fitLabels)
        const parts = name.split(' / ').map((x) => `<span>${esc(x)}</span>`);
        if (name) extra += `<span class="made n${count}">${runsN > 1 ? `<i>#${shownRun(h).r + 1}</i>` : ''}${parts.join('<span class="sep"> / </span>')}</span>`;
      }
    }

    // Away (ran out of time, left the page or sat out): everyone sees it where the cards would be,
    // with how long, until they are back; cards still in a hand show first
    const away = info.away || info.sittingOut || info.sitOutNext;
    if (away && !fan.startsWith('<div class="fan')) fan = awayMark(info.awaySince);
    else if (!away && !h && s.table.waiting && info.stack > 0 && !fan.startsWith('<div class="fan')) fan = waitMark(info.waitingSince);

    let tag = '';
    let tagCls = '';
    // during the run-it vote each player's pick shows on their seat, for the whole table
    const ritPick = h && h.phase === 'rit' && h.rit ? (h.rit.picks || []).find((x) => x.seat === seat) : null;
    if (won) { tag = '+' + fmt(won); tagCls = 'win'; }
    else if (ritPick) { tag = ritPick.pick === null ? 'Picking' : ritPick.pick === 'any' ? 'Any number' : cap(TIMES[ritPick.pick]); tagCls = ritPick.pick === null ? 'out' : 'pick'; }
    else if (p && live && p.lastAction && !p.allIn && !(p.folded && !isMe) && !away) { tag = p.lastAction; tagCls = p.lastAction.toLowerCase().replace(/[^a-z]/g, ''); }
    else if (info.leaving) { tag = 'Leaving'; tagCls = 'out'; }
    else if (!p && info.stack === 0 && !away) { tag = 'Out of chips'; tagCls = 'out'; }
    let timer = '';
    if (actor && h.turn) {
      timer = `<div class="timer ${h.turn.usingBank ? 'bank' : ''}"><i data-deadline="${h.turn.deadline}" data-total="${h.turn.total || 30000}"></i></div>`;
    }
    const stack = p ? p.stack : info.stack;
    const allIn = p && p.allIn && !p.folded && live;
    const bub = app.bubbles.get(info.userId);
    // the bubble pops in once; later redraws of the table leave it still
    const bubble = bub && bub.until > nowMs ? `<div class="bubble ${g.bubbleIn ? 'in' : 'out'}${bub.fresh ? ' fresh' : ''}" role="status"><span>${esc(bub.text)}</span></div>` : '';
    if (bub) bub.fresh = false;
    const vin = (s.voice || []).find((x) => x.userId === info.userId);
    app.boxes.push(g.box);
    // Every player's bet place counts, whether they are in this hand or not, bet or not: so the board
    // keeps one size through every street, between hands and when someone sits a hand out. (It used to
    // count only the bets on the table, and grew in the pause before each street's cards and shrank back
    // as players acted.) It changes only when a seat is taken or left, or the window changes size.
    app.boxes.push({ ...g.bet, bet: true });
    seats += `<div class="${cls}${bubble ? ' talking' : ''}" style="${pos}" data-uid="${esc(info.userId)}" ${s.me.isHost && !isMe ? `data-player="${esc(info.userId)}" title="Host actions for ${esc(info.name)}"` : ''}>
      <div class="plate">
        ${fan}${extra}
        <div class="who">
          <div class="nm">${info.connected ? '' : '<span class="dot" title="Disconnected"></span>'}<span>${esc(info.name)}</span>${info.isHost ? '<span class="host-mark" title="Host">&#9733;</span>' : ''}${vin ? `<span class="vc ${vin.muted ? 'muted' : ''}" title="${vin.muted ? 'In voice, muted' : 'In voice'}">${vin.muted ? MIC_OFF : MIC}</span>` : ''}</div>
          <div class="st">${allIn ? 'All In' : fmt(stack)}${info.pendingChips ? ` <small>+${fmt(info.pendingChips)}</small>` : ''}</div>
          ${S.hudHTML(s, info.userId)}
        </div>
        ${timer}
        ${info.leaveAt && !info.leaving ? `<span class="c30" title="${esc(info.name)} called 30: they leave when this runs out"><i data-leave-at="${info.leaveAt}">--:--</i> left</span>` : ''}
        ${h && h.buttonSeat === seat ? '<span class="dbtn" title="Dealer" aria-label="Dealer button">D</span>' : ''}
        ${tag ? `<div class="tag ${tagCls}">${esc(tag)}</div>` : ''}
      </div>
      ${bubble}
    </div>`;
    if (p && p.bet > 0) {
      // a bet just made slides out from its player to its place
      const into = slideInto(h, seat, p.bet);
      const from = into === null ? '' : `;--sx:${(((g.x - g.bx) / 100) * AW).toFixed(0)}px;--sy:${(((g.y - g.by) / 100) * AH).toFixed(0)}px;--te:${into}ms`;
      chips += `<div class="bet${into === null ? '' : ' slide'}" data-x="${g.bx.toFixed(2)}" data-y="${g.by.toFixed(2)}" data-uid="${esc(info.userId)}" style="left:${g.bx.toFixed(2)}%;top:${g.by.toFixed(2)}%${from}">${fmt(p.bet)}</div>`;
      betsNow.set(seat, { amount: p.bet, x: g.bx, y: g.by });
    }
  }
  chips += moveChips(h, R, betsNow, seatAt, AW, AH);
  // a new hand: the last one's cards, board and labels fade out over it, rather than vanishing at once
  if (h && app.ghostHand != null && app.ghostHand !== h.number) handGhost();
  if (h) app.ghostHand = h.number;
  els.seats.innerHTML = seats;
  els.chips.innerHTML = chips;
  if (app.glide) glideSeats();
  VC.paintVoice();
  // where the pot is drawn now, so a change in the middle's own layout within a hand (the runs stacked
  // as a runout begins) glides there instead of jumping (fitBoard)
  const potEl = els.center.querySelector('.pot');
  app.potWas = h && potEl && app.potHand === h.number ? { top: potEl.getBoundingClientRect().top, kind: middleKind() } : null;
  app.potHand = h ? h.number : null;
  els.center.innerHTML = centerHTML(s, R);
  fitAll();
  animateOdds();
  clearOfInfo();
  // where the pot is, in % of the table, for the next chips that go into it or out of it
  const pot = els.center.querySelector('.pot');
  if (pot && AW && AH) {
    const A = els.area.getBoundingClientRect();
    const r = pot.getBoundingClientRect();
    if (r.width) app.potAt = { x: ((r.left + r.width / 2 - A.left) / A.width) * 100, y: ((r.top + r.height / 2 - A.top) / A.height) * 100 };
  }
}

// ---------- chips on the move ----------
// A bet slides out from its player (slideInto); at the end of a street the bets go into the pot, and at
// the end of the hand the pot goes to whoever won it (moveChips). Each goes on from where it was when
// the table is drawn again, as a card's deal does, and none plays for what was already there when the
// page opened.
const SLIDE_MS = 300, SWEEP_MS = 340, PUSH_MS = 520;
function slideInto(h, seat, amount) {
  const key = `bet${h.street}${seat}:${amount}`;
  let at = app.sched?.get(key);
  if (at === undefined) {
    if (!fresh(key)) return null;
    at = Date.now();
    app.sched?.set(key, at);
  }
  const into = Date.now() - at;
  return into < SLIDE_MS ? into : null;
}

// the chips flying now, as HTML for the chips layer
function moveChips(h, R, betsNow, seatAt, AW, AH) {
  const t = Date.now();
  app.flights = (app.flights || []).filter((f) => f.n === h?.number && t - f.at < f.wait + f.dur);
  const was = app.betsWere;
  app.betsWere = h ? { n: h.number, bets: betsNow } : null;
  if (!h || app.quietDeal || !AW) return flightsHTML(t, AW, AH);
  const pot = app.potAt || { x: 50, y: 40 };
  // bets gone since the last drawing, with the hand still on: swept into the pot
  let swept = false;
  if (was && was.n === h.number) {
    for (const [seat, b] of was.bets) {
      const now = betsNow.get(seat);
      if (now && now.amount >= b.amount) continue;
      if (!fresh(`sweep${h.street}${seat}:${b.amount}`)) continue;
      app.flights.push({ n: h.number, at: t, wait: 0, dur: SWEEP_MS, x: b.x, y: b.y, tx: pot.x, ty: pot.y, amount: b.amount, kind: 'sweep' });
      swept = true;
    }
  }
  // the hand over: what each winner takes goes from the pot to them, once the bets are in
  if (h.phase === 'done' && h.results) {
    for (const [seat, amount] of R.won) {
      const to = seatAt.get(seat);
      if (!to || amount <= 0 || !fresh(`push${seat}`)) continue;
      app.flights.push({ n: h.number, at: t, wait: swept ? SWEEP_MS - 80 : 60, dur: PUSH_MS, x: pot.x, y: pot.y, tx: to.x, ty: to.y, amount, kind: 'push' });
    }
  }
  return flightsHTML(t, AW, AH);
}
function flightsHTML(t, AW, AH) {
  return (app.flights || []).map((f) => `<div class="chipfly ${f.kind}" aria-hidden="true" style="left:${f.x.toFixed(2)}%;top:${f.y.toFixed(2)}%;--tx:${(((f.tx - f.x) / 100) * AW).toFixed(0)}px;--ty:${(((f.ty - f.y) / 100) * AH).toFixed(0)}px;--fw:${f.wait}ms;--fd:${f.dur}ms;--te:${t - f.at}ms">${fmt(f.amount)}</div>`).join('');
}

// On a wide screen the game, the blinds and their notes sit top right, over the window, and a seat at
// the top of a wide table can reach under them: when one does, the table moves down (and so gets a
// little smaller) just enough to clear them. It only moves down, until the window changes size, so it
// does not grow and shrink as players come and go.
function clearOfInfo() {
  if (!app.wide || !document.body.classList.contains('pn')) return;
  const rects = (sel, root = document) => [...root.querySelectorAll(sel)].map((e) => e.getBoundingClientRect()).filter((r) => r.width && r.height);
  const hit = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
  for (let tries = 0; tries < 4; tries++) {
    const info = rects('.pn-info .pn-game > *, .pn-info .pn-notes > *, .pn-info .pn-tool');
    if (!info.length) return;
    let need = 0;
    for (const p of rects('.seat .plate, .seat .fan, .seat .dbtn', els.seats)) {
      for (const r of info) if (hit(p, r)) need = Math.max(need, r.bottom - p.top + 8);
    }
    if (!need || (app.pnReserve || 0) + need > window.innerHeight * 0.3) return;
    app.pnReserve = (app.pnReserve || 0) + need;
    resizeWide();
  }
}

// Where each player's box is on screen now (part way through a glide too), by who they are
function seatSpots() {
  const m = new Map();
  for (const e of els.seats.querySelectorAll('.seat[data-uid]')) {
    const r = e.getBoundingClientRect();
    m.set(e.dataset.uid, [r.left + r.width / 2, r.top + r.height / 2]);
  }
  return m;
}
// The glide: each box (with its cards, button and labels) and its bet start where they were and come
// to their new places. The table is drawn again often meanwhile, and each new drawing goes on from as
// far into the glide as it has got. What is placed against the boxes is placed against where they are
// going (atRest, felt.css), so nothing is fitted to a box halfway there.
const GLIDE_MS = 420;
function glideSeats() {
  const g = app.glide;
  const el = Date.now() - g.at;
  if (el >= GLIDE_MS) { app.glide = null; return; }
  if (!g.from) {
    g.from = new Map();
    g.fresh = new Set();
    for (const [uid, [x, y]] of seatSpots()) {
      const o = g.old.get(uid);
      if (!o) g.fresh.add(uid);
      else if (Math.abs(o[0] - x) + Math.abs(o[1] - y) > 1) g.from.set(uid, [Math.round(o[0] - x), Math.round(o[1] - y)]);
    }
    g.old = null;
  }
  if (!g.from.size && !g.fresh.size) { app.glide = null; return; }
  const opts = { duration: GLIDE_MS, delay: -el, easing: 'cubic-bezier(.45, 0, .2, 1)' };
  const glide = (e, add) => {
    const d = g.from.get(e.dataset.uid);
    if (!d) return;
    try { e.animate([{ translate: `${d[0]}px ${d[1]}px` }, { translate: '0px 0px' }], add ? { ...opts, composite: 'add' } : opts); } catch { /* an older browser: it jumps */ }
  };
  for (const e of els.seats.querySelectorAll('.seat[data-uid]')) {
    glide(e, false);
    // someone new at the table fades in at their place while the others make room
    if (g.fresh.has(e.dataset.uid)) e.animate([{ opacity: 0 }, { opacity: 1 }], { ...opts, easing: 'ease-out' });
  }
  // a bet slides out from its box as the box moves (added to its own slide)
  for (const e of els.chips.querySelectorAll('.bet[data-uid]')) glide(e, true);
}

// After each drawing, and when the window changes size: the board as big as the seats allow, then
// everything placed round it kept clear of everything else, in this order.
function fitAll() {
  atRest(() => {
    fitBoard();
    fitRuns();
    fitResults();
    fitTotal();
    fitLabels();
    fitOdds();
    fitDealer();
    fitTags();
    fitBets();
    fitBubbles();
  });
}

// What is placed is placed against where everything will be once it stops moving: cards still being
// dealt (or waiting their turn to be), cards turning over and bets sliding out count where they will
// land, not where they have got to (felt.css, .at-rest). The page is drawn only after, so nothing on
// screen jumps and each move goes on as it was.
function atRest(fn) {
  const a = els.area;
  if (!a || a.classList.contains('at-rest')) return fn();
  a.classList.add('at-rest');
  // the board on its way to a new size (glideBoard) counts at that size
  const gl = els.center ? els.center.getAnimations().filter((x) => x.id === 'bk' && x.playState === 'running') : [];
  const at = gl.map((x) => x.currentTime);
  for (const x of gl) x.currentTime = x.effect.getComputedTiming().endTime - 1;
  try { return fn(); } finally {
    gl.forEach((x, i) => { if (x.playState !== 'idle') x.currentTime = at[i]; });
    // a glide begun while measuring was held at its end for the rest of it: it starts now
    for (const x of app.glideNew || []) if (x.playState !== 'idle') x.currentTime = 0;
    app.glideNew = [];
    a.classList.remove('at-rest');
  }
}

// The board never goes under a player: where a seat's box or cards would reach over it, the middle of
// the table is drawn smaller (--bk), just enough to keep clear of them all. The boxes come from the
// layout (in units), not from the page, so cards still flying in from the middle do not count.
// Some of what is in the middle stops shrinking at its smallest size (the pot's figures), so a size
// worked out from the board as drawn at one scale is a little off at another: it is worked out again
// at the new size until it settles, so the board comes out the same whatever size it was before.
// It may be moved up or down a little too (--by), wherever that lets it be drawn larger.
// While a hand run more than once is dealt, nobody can bet and the bets are in the pot: the runs,
// stacked over each other, need only keep clear of the players, and stay the size and in the place
// the board had, overlapping more where they need the room (smaller only if a player is in the way
// even so), so the cards do not change size as the runout starts.
// Where the board does change size (the window, a seat taken or left, a runout with no room to
// overlap), it goes there smoothly, in under half a second, rather than jumping.
function fitBoard() {
  const from = app.bkShown;
  const fromY = app.byShown || 0;
  fitBoardNow();
  const to = app.bk || 1;
  const toY = app.by || 0;
  // the middle's own layout changed within a hand (the runs stacked over each other as a runout begins,
  // taller than the one board was): it starts where the pot was and glides to its place
  let startY = fromY;
  const was = app.potWas;
  app.potWas = null;
  const c = els.center;
  const p = c.querySelector('.pot');
  const au = parseFloat(getComputedStyle(els.area).getPropertyValue('--au')) || els.area.clientWidth / 100;
  if (was && from !== undefined && p && au && middleKind() !== was.kind) {
    // where the pot comes out in the new layout at the size the glide starts from, not moved
    for (const x of c.getAnimations()) if (x.id === 'bk') x.cancel();
    const keep = ['--bk', '--by'].map((k) => c.style.getPropertyValue(k));
    c.style.setProperty('--bk', String(from));
    c.style.setProperty('--by', '0');
    const top0 = p.getBoundingClientRect().top;
    ['--bk', '--by'].forEach((k, i) => { if (keep[i]) c.style.setProperty(k, keep[i]); else c.style.removeProperty(k); });
    startY = (was.top - top0) / au;
  }
  if (from !== undefined && (Math.abs(to - from) > 0.012 || Math.abs(toY - startY) > 0.25)) glideBoard(from, startY, to, toY);
  app.bkShown = to;
  app.byShown = toY;
}
// The hand just over, drawn once more over the next as it fades: its board, the runs and results, and
// each seat's cards and labels (not the boxes, names and stacks, which stay).
function handGhost() {
  for (const x of els.area.querySelectorAll('.hand-ghost')) x.remove();
  if (!els.area.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const g = document.createElement('div');
  g.className = 'hand-ghost';
  g.setAttribute('aria-hidden', 'true');
  for (const el of [els.center, els.seats]) {
    const c = el.cloneNode(true);
    c.removeAttribute('id');
    for (const x of c.querySelectorAll('[id]')) x.removeAttribute('id');
    g.appendChild(c);
  }
  els.area.appendChild(g);
  const a = g.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 260, easing: 'cubic-bezier(.3, .6, .35, 1)', fill: 'forwards' });
  a.onfinish = () => g.remove();
}
// what kind of middle is drawn: one board, two, or the runs stacked (and how many), which sets its height
const middleKind = () => { const b = els.center.querySelector('.boards'); return b ? `${b.className}|${b.style.getPropertyValue('--k')}` : ''; };
function glideBoard(from, fromY, to, toY) {
  const c = els.center;
  if (!c.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  for (const x of c.getAnimations()) if (x.id === 'bk') x.cancel();
  const a = c.animate([{ '--bk': String(from), '--by': String(fromY) }, { '--bk': String(to), '--by': String(toY) }], { duration: 420, easing: 'cubic-bezier(.3, .6, .3, 1)' });
  a.id = 'bk';
  if (els.area.classList.contains('at-rest')) { a.currentTime = 419; (app.glideNew ||= []).push(a); }
}
function fitBoardNow() {
  const c = els.center;
  const set = (t, y) => {
    if (t >= 1) c.style.removeProperty('--bk'); else c.style.setProperty('--bk', t.toFixed(3));
    if (Math.abs(y) < 0.05) c.style.removeProperty('--by'); else c.style.setProperty('--by', y.toFixed(2));
  };
  const was = app.bk || 1;
  const wasY = app.by || 0;
  const sr = c.querySelector('.boards.stackruns');
  if (sr && !app.portrait) {
    const boxes = app.boxes.filter((r) => !r.bet);
    set(was, wasY);
    // the runs overlap a little more where that keeps the cards their size (each covered card's
    // number and suit still show above the next, sized to the strip that shows)
    const k = parseFloat(sr.style.getPropertyValue('--k')) || 2;
    for (let f = 0.5 - 0.05 * k; f > 0.195; f -= 0.01) {
      sr.style.setProperty('--off', `calc(var(--w) * var(--ratio) * ${f.toFixed(2)})`);
      if (boardFit({ area: els.area, center: c, boxes, bk: was, by: wasY }) >= was - 0.003) return;
    }
    const got = boardFit({ area: els.area, center: c, boxes, bk: was, by: wasY, shift: true });
    app.bk = Math.min(was, got.t);
    app.by = got.by;
    set(app.bk, app.by);
    return;
  }
  let bk = was;
  let by = wasY;
  let got = { t: was, by: wasY };
  for (let i = 0; i < 4; i++) {
    got = boardFit({ area: els.area, center: c, boxes: app.boxes, portrait: app.portrait, bk, by, shift: true });
    if (Math.abs(got.t - bk) <= 0.003 && Math.abs(got.by - by) <= 0.1) break;
    bk = got.t;
    by = got.by;
    set(bk, by);
  }
  // a change of a hair is left alone, so the board does not twitch
  if (Math.abs(got.t - was) > 0.012 || (got.t === 1 && was !== 1) || Math.abs(got.by - wasY) > 0.25) {
    app.bk = got.t;
    app.by = got.by;
  }
  set(app.bk || 1, app.by || 0);
}

const rectOf = (el) => el.getBoundingClientRect();
// the controls round the table, which nothing on it should reach: on a computer the bar down the left,
// the chat and the voice box, the game's corner; everywhere the buttons, your turn, your own bar and
// the pause vote (beside the table on a phone on its side)
const controlRects = () => [...document.querySelectorAll('body.pn .pn-side, body.pn .pn-brand, body.pn .pn-info .pn-game > *, body.pn .pn-info .pn-tool, body.pn .pn-box, body.pn .pn-log, body.pn .pn-name, body.pn .pn-voice, #actions .act, #actions .turn-row > *, #actions .rit-box, #actions .show-panel, #mybar > *, #pvote')]
  .map((el) => el.getBoundingClientRect()).filter((r) => r.width > 1 && r.height > 1);
const shows = (r) => r.width > 1 && r.height > 1;
const meets = (a, c, k = 1) => a.left < c.right - k && c.left < a.right - k && a.top < c.bottom - k && c.top < a.bottom - k;
// every seat's box, cards and the labels on them
// who won a run or a board: one name, the two who split it, or with more, how many ways it split
const splitName = (names) => (names.length === 1 ? names[0] : names.length === 2 ? `${names[0]}, ${names[1]} split` : `Split ${names.length} ways`);
const seatParts = (root, sel = '.plate, .fan:not(.toss) .card, .made, .tag, .eq, .dbtn, .c30') => [...root.querySelectorAll(sel)].map(rectOf).filter(shows);

// Beside a hand run more than once, each run's tag sits by its row of cards, on the left. Where one
// would reach a seat or a bet, the first of these that reaches nothing: the tags listed under the
// board, cut to a line each (the winner or the best odds, no hands: the seats show those), both, or
// each run's number alone beside its row. The board itself keeps its size, so the cards never change
// size as the runs come. With none of them clear, whichever covers least. (The lines under the board
// count too, as fitResults would set them.)
function fitRuns() {
  const c = els.center;
  c.classList.remove('runs-under', 'runs-tight', 'runs-bare', 'runs-row');
  const tags = [...c.querySelectorAll('.rtags .rtag')];
  if (!tags.length || app.portrait) {
    for (const el of c.querySelectorAll('.rtag .cut')) el.classList.remove('cut');
    if (tags.length) fitRunList(tags);
    return;
  }
  const parts = [...seatParts(els.seats), ...[...els.chips.querySelectorAll('.bet')].map(rectOf).filter(shows)];
  const setBk = (t) => {
    app.bk = t;
    if (t >= 1) c.style.removeProperty('--bk');
    else c.style.setProperty('--bk', t.toFixed(3));
  };
  const put = (w) => {
    setBk(w.bk);
    c.classList.toggle('runs-under', w.under);
    c.classList.toggle('runs-tight', w.tight);
    c.classList.toggle('runs-bare', !!w.bare);
    c.classList.toggle('runs-row', !!w.row);
    if (!w.under) stackTags(tags);
    fitResults();
  };
  const covered = () => [...c.querySelectorAll('.rtags .rtag, .below .rlist .rtag, .below .results > div')]
    .reduce((n, el) => { const r = rectOf(el); return shows(r) ? n + parts.filter((q) => meets(r, q)).length : n; }, 0);
  const base = app.bk || 1;
  let best = null;
  const tryWay = (w) => {
    put(w);
    const n = covered();
    if (!best || n < best.n) best = { ...w, n };
    return !n;
  };
  if (tryWay({ bk: base, under: false, tight: false })) return;
  if (tryWay({ bk: base, under: true, tight: false })) return;
  if (tryWay({ bk: base, under: false, tight: true })) return;
  if (tryWay({ bk: base, under: true, tight: true })) return;
  // then the list under the board on one line, the runs side by side, where three lines would reach
  // a seat below (a phone held sideways)
  if (tryWay({ bk: base, under: true, tight: false, row: true })) return;
  if (tryWay({ bk: base, under: true, tight: true, row: true })) return;
  // and at the last, beside the board each run's number alone, by its row
  if (tryWay({ bk: base, under: false, tight: true, bare: true })) return;
  put(best);
}

// Upright, the runs are listed under the board, one line each: the two best odds of a run at most (the
// seats show everyone's), and where the list still reaches a seat, only the best, without the hands.
function fitRunList(tags) {
  for (const t of tags) for (const x of [...t.querySelectorAll('.rodds > span')].slice(2)) x.classList.add('cut');
  const parts = seatParts(els.seats);
  if (!tags.some((t) => { const r = rectOf(t); return parts.some((q) => meets(r, q)); })) return;
  for (const t of tags) {
    for (const x of [...t.querySelectorAll('.rodds > span')].slice(1)) x.classList.add('cut');
    for (const x of t.querySelectorAll('.rhand')) x.classList.add('cut');
  }
}

// On three or four runs the rows beside the board are close: a tag too tall for its row drops its
// lowest odds, one at a time, and then the run's winning hand (the seats show it too), until it
// clears the next run's tag.
function stackTags(tags) {
  for (const el of els.center.querySelectorAll('.rtags .cut')) el.classList.remove('cut');
  for (let i = 0; i < tags.length - 1; i++) {
    const room = rectOf(tags[i + 1]).top - 2;
    for (let guard = 0; guard < 4 && rectOf(tags[i]).bottom > room; guard++) {
      const odds = [...tags[i].querySelectorAll('.rodds > span:not(.cut)')];
      const hand = tags[i].querySelector('.rhand:not(.cut)');
      if (odds.length > 1) odds.at(-1).classList.add('cut');
      else if (hand) hand.classList.add('cut');
      else break;
    }
  }
}

// Under the board once a hand is over: who won what. Where the full lines would reach a seat (two
// boards, side pots, a crowded table), they give way to one short line, set smaller if it has to be
// (or left out, with no room even so: the seats show the winnings);
// the hand's number under them steps aside the same way. A run list under the board (fitRuns) goes
// first, leaving out the hands and then all but the best odds of each run. Upright, everything under
// the board is one column that grows both ways as it gets longer: where any of it (Replay hand, the
// runs listed) still reaches a seat, the result lines go altogether, as the winnings on the seats,
// each run's tag and the log say who won what. The note under the board while the players pick how
// many times to run it shortens the same way.
function fitResults() {
  const res = els.center.querySelector('.below .results');
  const meta = els.center.querySelector('.below .meta');
  const note = els.center.querySelector('.below .rit-note');
  if (meta) meta.style.visibility = '';
  if (note) { note.classList.remove('short'); note.style.visibility = ''; }
  for (const el of els.center.querySelectorAll('.rlist .cut')) el.classList.remove('cut');
  if (res) {
    if (res.dataset.full) { res.innerHTML = res.dataset.full; delete res.dataset.full; }
    res.classList.remove('tight');
    res.style.display = '';
  }
  if (!res && !meta && !note) return;
  const parts = seatParts(els.seats);
  const clash = (el) => [...(el.children.length ? el.children : [el])].map(rectOf).filter(shows).some((r) => parts.some((q) => meets(r, q)));
  const list = els.center.classList.contains('runs-under') && els.center.querySelector('.below .rlist');
  if (list && clash(list)) {
    for (const el of list.querySelectorAll('.rhand')) el.classList.add('cut');
    if (clash(list)) for (const el of list.querySelectorAll('.rodds > span:not(:first-child)')) el.classList.add('cut');
  }
  if (res && clash(res)) {
    if (res.dataset.short) { res.dataset.full = res.innerHTML; res.innerHTML = res.dataset.short; }
    if (clash(res)) res.classList.add('tight');
    // and with no room even so (a small window), none: the winnings show on the seats
    if (clash(res)) res.style.display = 'none';
  }
  if (res && app.portrait && [...els.center.querySelectorAll('.below > *, .board .rtag, .boards .card:not(.slot)')].some((el) => shows(rectOf(el)) && clash(el))) res.style.display = 'none';
  if (meta && clash(meta)) meta.style.visibility = 'hidden';
  // while the players pick how many times to run it: the note in a few words, or none (their seats
  // show each pick, and the pickers have the clock on their buttons)
  const meetsSeat = (el) => { const r = rectOf(el); return shows(r) && parts.some((q) => meets(r, q)); };
  if (note && meetsSeat(note)) {
    note.classList.add('short');
    if (meetsSeat(note)) note.style.visibility = 'hidden';
  }
}

// The pot's running total sits over the pot's right end. On a crowded upright table a seat's cards can
// reach down to it: then it goes beside the pot, right or left, or with no room there either it steps
// aside (the pot and the bets still show what is in the middle).
function fitTotal() {
  const t = els.center.querySelector('.pot .total');
  if (!t) return;
  t.classList.remove('side', 'l');
  t.style.visibility = '';
  const parts = seatParts(els.seats);
  const clear = () => { const r = rectOf(t); return !parts.some((q) => meets(r, q)); };
  if (clear()) return;
  for (const cls of [['side'], ['side', 'l']]) {
    t.classList.add(...cls);
    if (clear()) return;
    t.classList.remove('side', 'l');
  }
  t.style.visibility = 'hidden';
}

// A chat message shows for a few seconds by the player's box, on the outside of the table where
// there is room. Where it would cover a bet, someone's cards or box, or the board, it goes to the
// other side of the box, or slides along it, or sits beside it, to the first place that covers
// nothing (or the least: then it shows over the neighbour's box rather than under it). Past the
// edge of the window, or where every place would hide a good deal, it does not show: the message
// is in the chat all the same.
const BUBBLE_NONE = 5;
function fitBubbles() {
  for (const x of els.seats.querySelectorAll('.seat.over')) x.classList.remove('over');
  const bubbles = [...els.seats.querySelectorAll('.bubble')];
  if (!bubbles.length) return;
  for (const b of bubbles) { b.style.translate = ''; b.classList.remove('none'); }
  const seats = [...els.seats.querySelectorAll('.seat')];
  const bets = [...els.chips.querySelectorAll('.bet')].map(rectOf).filter(shows);
  const middle = [...els.center.querySelectorAll('.boards .card:not(.slot), .pot:not(.ghost), .pot .total, .replay-btn, .results > div, .rit-note, .rtag')].map(rectOf).filter(shows);
  const top = els.top ? [...els.top.querySelectorAll(':scope > *, :scope > * > *')].map(rectOf).filter(shows) : [];
  const chrome = controlRects();
  const W = window.innerWidth, H = window.innerHeight;
  const placed = [];
  for (const b of bubbles) {
    const own = b.closest('.seat');
    // What a place covers counts by how much it hides: a bet, the board, the pot or a control drawn
    // over the message hides it (3); another player's box or cards, another message, or the talker's
    // own labels or cards face up (2); the talker's own cards face down, or a free seat (1), unless the
    // talker is you: your own cards count as much as anyone's.
    const mine = (el) => (el.matches('.card:not(.face)') && !own.classList.contains('me') ? 1 : 2);
    const avoid = [
      ...seats.filter((x) => x !== own).flatMap((x) => seatParts(x).map((q) => [q, x.classList.contains('empty') ? 1 : 2])),
      ...[...own.querySelectorAll('.fan:not(.toss) .card, .made, .tag, .eq, .dbtn, .c30')].map((el) => [rectOf(el), mine(el)]).filter(([q]) => shows(q)),
      ...[...bets, ...middle, ...top, ...chrome].map((q) => [q, 3]),
    ];
    const cost = () => {
      const r = rectOf(b);
      let n = 0;
      for (const [q, k] of avoid) if (meets(r, q)) n += k;
      for (const q of placed) if (meets(r, q)) n += 2;
      // past the edge of the window the message is cut off: no use (a pixel or two aside)
      if (r.left < -2 || r.top < -2 || r.right > W + 2 || r.bottom > H + 2) n += 12;
      return n;
    };
    const plate = rectOf(own.querySelector('.plate'));
    const w = plate.width;
    // which side of the box is toward the middle of the table
    const A = rectOf(els.area);
    const toward = (plate.left + plate.right) / 2 < (A.left + A.right) / 2 ? 'r' : 'l';
    const h = plate.height;
    const side = b.classList.contains('in') ? 'in' : 'out';
    const ways = [];
    for (const at of [side, side === 'in' ? 'out' : 'in']) for (const f of [0, -0.3, -0.6, 0.25, 0.5]) ways.push({ at, f, g: 0 });
    // then each side again a little closer to the box, into the gap kept between them (its pointer
    // touching the box), where that clears a bet or a neighbour just beyond it
    const u = parseFloat(getComputedStyle(els.area).getPropertyValue('--au')) || 10;
    const upper = own.classList.contains('upper');
    for (const at of [side, side === 'in' ? 'out' : 'in']) {
      const below = upper ? at === 'in' : at === 'out';
      for (const f of [0, -0.3, 0.25]) ways.push({ at, f, g: ((below ? -1 : 1) * 0.6 * u) / h });
    }
    // beside the box: toward the middle of the table first, then the outside, level with it or a
    // little higher or lower
    for (const by of [toward, toward === 'r' ? 'l' : 'r']) for (const g of [0, -0.35, 0.35]) ways.push({ at: 'by', side: by, f: 0, g });
    // last, over the talker's own name and stack for those few seconds, as PokerNow does: it hides only
    // their own numbers (1 when they have folded, 2 otherwise), better than another player's or a bet
    ways.push({ at: 'on', f: 0, g: 0, base: own.classList.contains('folded') ? 1 : 2 });
    // Slid along the box to the right, its pointer moves back along the bubble by as much, so it still
    // points at the box and not at the felt beyond it; a slide the bubble is too short for is not tried.
    const em = parseFloat(getComputedStyle(b).fontSize) || 12;
    const put = (x) => {
      b.classList.remove('in', 'out', 'by', 'l', 'r', 'on');
      if (x.at === 'by') b.classList.add('by', x.side); else b.classList.add(x.at);
      b.style.translate = x.f || x.g ? `${(x.f * w).toFixed(0)}px ${(x.g * h).toFixed(0)}px` : '';
      if (x.at !== 'by' && x.at !== 'on' && x.f > 0) b.style.setProperty('--tail', `calc(1.1em + ${(x.f * w).toFixed(0)}px)`);
      else b.style.removeProperty('--tail');
    };
    let best = null;
    for (const x of ways) {
      put(x);
      if (x.at !== 'by' && x.at !== 'on' && x.f > 0 && x.f * w + 2.6 * em > rectOf(b).width) continue;
      const c = cost() + (x.base || 0);
      if (!best || c < best.c) best = { ...x, c };
      if (!c) break;
    }
    put(best);
    // where every place would hide a good deal (a phone with seven at the table), there is no bubble:
    // the message is in the chat
    const none = best.c >= BUBBLE_NONE;
    b.classList.toggle('none', none);
    // with no clear place on a crowded table, the message at least shows over the neighbour's box
    if (best.c && !none && best.at !== 'on') {
      const r = rectOf(b);
      if (seats.some((x) => x !== own && seatParts(x).some((q) => meets(r, q)))) own.classList.add('over');
    }
    if (!none) placed.push(rectOf(b));
  }
}

// What a hand makes hangs under the cards. A long one could reach over the player's own name and
// numbers: then it moves left as far as the window allows, and on two boards it can go on two lines;
// where it would still reach down over the player below, it moves up a little over the foot of the
// cards, and where it reaches a player on its left, right just clear of them. Whichever covers least
// (on a tie the label stays as it is).
function fitLabels() {
  const seats = [...els.seats.querySelectorAll('.seat')];
  if (!seats.some((x) => x.querySelector('.plate > .made'))) return;
  const hit = (a, c, k = 1) => a.left < c.right - k && c.left < a.right - k && a.top < c.bottom - k && c.top < a.bottom - k;
  const box = (r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
  const rect = (el) => box(el.getBoundingClientRect());
  const real = (r) => r.right > r.left && r.bottom > r.top;
  // Measured once: what stays put while the labels move (everyone's box and cards, each player's own
  // name and numbers) and where each label is. A way to place a label is then worked out from those
  // numbers; the page is measured again only for a label's shape on two lines.
  const fixed = seats.map((x) => [...x.querySelectorAll('.plate, .fan .card')].map(rect).filter(real));
  const who = seats.map((x) => { const w = x.querySelector('.who'); return w ? rect(w) : null; });
  // the player's own Call 30 countdown under their box, which a long label (two boards) could reach
  const own = seats.map((x) => [...x.querySelectorAll('.c30')].map(rect).filter(real));
  const labels = seats.map((x) => x.querySelector('.plate > .made'));
  for (const m of labels) if (m) { m.classList.remove('two'); m.style.marginLeft = m.style.marginTop = ''; }
  const at = labels.map((m) => (m ? rect(m) : null));
  const mv = (r, dx, dy) => ({ left: r.left - dx, right: r.right - dx, top: r.top - dy, bottom: r.bottom - dy });
  const others = (i) => seats.flatMap((x, j) => (j === i ? [] : at[j] ? [...fixed[j], at[j]] : fixed[j]));
  // the board and the pot, and what hangs under the board, count too (a seat beside a small board)
  const middle = [...els.center.querySelectorAll('.boards .card:not(.slot), .pot:not(.ghost), .rtag, .results > div, .replay-btn, .rit-note')].map(rect).filter(real);
  const cost = (r, i) => {
    let n = r.left < 1 || r.right > window.innerWidth - 1 ? 1 : 0;
    if (who[i] && hit(r, who[i], 2)) n++;
    for (const q of own[i]) if (hit(r, q)) n++;
    for (const q of others(i)) if (hit(r, q)) n++;
    for (const q of middle) if (hit(r, q)) n++;
    return n;
  };
  // left, clear of the player's own name, as far as the window allows
  const left = (r, i) => { const over = who[i] ? r.right - who[i].left + 3 : 0; return Math.max(0, Math.min(over, r.left - 2)); };
  // up, just clear of whoever is below (or the board, beside a tall one), by at most two thirds of the
  // label's height
  const up = (r, i) => {
    let need = 0;
    for (const q of [...others(i), ...middle]) if (hit(r, q) && q.top > r.top) need = Math.max(need, r.bottom - q.top + 2);
    return need > 0 && need <= (r.bottom - r.top) * 0.65 ? need : 0;
  };
  labels.forEach((m, i) => {
    if (!m) return;
    const one = at[i];
    let two = null;
    if (m.querySelector('.sep')) { m.classList.add('two'); two = rect(m); m.classList.remove('two'); }
    const ways = [{ r: one, dx: 0 }, { r: one, dx: left(one, i) }];
    if (two) ways.push({ r: two, dx: 0, two: true }, { r: two, dx: left(two, i), two: true });
    const dx = left(one, i);
    ways.push({ r: one, dx, dy: up(mv(one, dx, 0), i) });
    // or right, just clear of whoever it reaches on its left, inside the window; or, moved left clear
    // of the name, down off the foot of the cards just clear of what it reaches above
    for (const w of [{ r: one }, two && { r: two, two: true }]) {
      if (!w) continue;
      let need = 0;
      for (const q of others(i)) if (hit(w.r, q) && q.left < w.r.left) need = Math.max(need, q.right - w.r.left + 2);
      if (need && w.r.right + need <= window.innerWidth - 2) ways.push({ ...w, dx: -need });
      const lx = left(w.r, i);
      const r = mv(w.r, lx, 0);
      let drop = 0;
      for (const q of [...others(i), ...(who[i] ? [who[i]] : [])]) if (hit(r, q) && q.top < r.top) drop = Math.max(drop, q.bottom - r.top + 2);
      if (drop && drop <= (r.bottom - r.top) * 0.65) ways.push({ ...w, dx: lx, dy: -drop });
    }
    let best = null;
    for (const w of ways) {
      const r = mv(w.r, w.dx, w.dy || 0);
      const n = cost(r, i);
      if (!best || n < best.n) best = { ...w, n, at: r };
      if (!n) break;
    }
    m.classList.toggle('two', !!best.two);
    m.style.marginLeft = best.dx ? `${-best.dx}px` : '';
    m.style.marginTop = best.dy ? `${-best.dy}px` : '';
    at[i] = best.at;
  });
}

// A player's last action sits just outside their box, on the side away from the middle, so it covers
// none of their name, stack or numbers; where another player's box, cards or labels are there, or the
// edge of the window, it goes on the inside of the box instead.
function fitTags() {
  const seats = [...els.seats.querySelectorAll('.seat')];
  const tags = seats.map((x) => x.querySelector('.plate > .tag')).filter(Boolean);
  if (!tags.length) return;
  const hit = (a, c) => a.left < c.right - 1 && c.left < a.right - 1 && a.top < c.bottom - 1 && c.top < a.bottom - 1;
  const rectsOf = (x, sel) => [...x.querySelectorAll(sel)].map((el) => el.getBoundingClientRect()).filter((r) => r.width && r.height);
  const parts = seats.map((x) => rectsOf(x, '.plate, .fan .card, .made, .eq, .c30, .dbtn'));
  // the bar along the top: on a computer its parts sit on their own (the bar itself takes no room),
  // so each part counts, the game and blinds, the tags under them and the buttons
  const top = els.top ? [...els.top.querySelectorAll(':scope > *, :scope > * > *')].map((el) => el.getBoundingClientRect()).filter((q) => q.width && q.height) : [];
  const chrome = controlRects();
  // the middle of the table too: the board, the pot, and beside a hand run more than once each run's
  // name and who won it, which a win under a seat by the board could reach over
  const middle = [...els.center.querySelectorAll('.boards .card:not(.slot), .pot:not(.ghost), .rtag, .results > div, .replay-btn, .rit-note')].map((el) => el.getBoundingClientRect()).filter((q) => q.width && q.height);
  const cost = (tag, own) => {
    const r = tag.getBoundingClientRect();
    let n = 0;
    for (const q of middle) if (hit(r, q)) n++;
    seats.forEach((x, i) => {
      // its own name and stack too, which a short box (a phone on its side) can leave right at its edge
      if (x === own) { for (const q of rectsOf(x, '.made, .eq, .dbtn, .nm, .st')) if (hit(r, q)) n++; return; }
      for (const q of parts[i]) if (hit(r, q)) n++;
      const t = x.querySelector('.plate > .tag');
      if (t && hit(r, t.getBoundingClientRect())) n++;
    });
    if (r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth || top.some((q) => hit(r, q)) || chrome.some((q) => hit(r, q))) n += 2;
    return n;
  };
  // outside first, then inside, each also slid along the edge of the box either way: the first place
  // that covers nothing, or else the one that covers least
  for (const tag of tags) {
    const own = tag.closest('.seat');
    const w = own.querySelector('.plate').getBoundingClientRect().width;
    let best = null;
    for (const inside of [false, true]) {
      tag.classList.toggle('in', inside);
      for (const f of [0, 0.28, -0.28, 0.5, -0.5]) {
        tag.style.translate = f ? `${(f * w).toFixed(0)}px 0` : '';
        const c = cost(tag, own);
        if (!best || c < best.c) best = { c, inside, f };
        if (!c) break;
      }
      if (!best.c) break;
    }
    tag.classList.toggle('in', best.inside);
    tag.style.translate = best.f ? `${(best.f * w).toFixed(0)}px 0` : '';
  }
}

// Each player's odds sit over the top of their cards. Where that reaches over another player (seats
// side by side or one above another, all in together) or the board, they move to the first clear place
// round their own box: over its right end, beside it, under its right end, beside the cards.
function fitOdds() {
  const odds = [...els.seats.querySelectorAll('.plate > .eq')];
  if (!odds.length) return;
  const R = (el) => el.getBoundingClientRect();
  const ok = (r) => r.width > 1 && r.height > 1;
  const hit = (a, c) => a.left < c.right - 1 && c.left < a.right - 1 && a.top < c.bottom - 1 && c.top < a.bottom - 1;
  const seats = [...els.seats.querySelectorAll('.seat')];
  const partsOf = (x) => [...x.querySelectorAll('.plate, .fan:not(.toss) .card, .made, .tag, .dbtn')].map(R).filter(ok);
  const middle = [...els.center.querySelectorAll('.boards .card:not(.slot), .pot:not(.ghost), .rtag, .results > div, .replay-btn, .rit-note')].map(R).filter(ok);
  const W = window.innerWidth, H = window.innerHeight;
  for (const el of odds) { el.style.left = el.style.top = el.style.right = el.style.transform = ''; }
  for (const el of odds) {
    const own = el.closest('.seat');
    const others = seats.filter((x) => x !== own).flatMap(partsOf);
    const mine = [...own.querySelectorAll('.made, .tag, .dbtn')].map(R).filter(ok);
    const placed = odds.filter((o) => o !== el).map(R).filter(ok);
    const cost = () => {
      const r = R(el);
      let n = 0;
      for (const q of others) if (hit(r, q)) n++;
      for (const q of placed) if (hit(r, q)) n++;
      for (const q of mine) if (hit(r, q)) n++;
      for (const q of middle) if (hit(r, q)) n++;
      if (r.left < 0 || r.top < 0 || r.right > W || r.bottom > H) n += 2;
      return n;
    };
    let best = { c: cost(), at: null };
    if (!best.c) continue;
    const P = R(own.querySelector('.plate'));
    const e = R(el);
    const cards = [...own.querySelectorAll('.fan:not(.toss) .card')].map(R).filter(ok);
    const cl = cards.length ? Math.min(...cards.map((r) => r.left)) - P.left : 0;
    const gap = 4;
    for (const [x, y] of [
      [P.width - e.width - gap * 2, -e.height - gap],
      [P.width + gap, (P.height - e.height) / 2],
      [P.width - e.width - gap * 2, P.height + gap],
      [cl - e.width - gap, (P.height - e.height) / 2],
      [P.width + gap, -e.height / 2],
      [P.width + gap, P.height - e.height / 2],
    ]) {
      el.style.left = `${x.toFixed(0)}px`; el.style.top = `${y.toFixed(0)}px`; el.style.right = 'auto'; el.style.transform = 'none';
      const c = cost();
      if (c < best.c) best = { c, at: [x, y] };
      if (!c) break;
    }
    if (best.at) { el.style.left = `${best.at[0].toFixed(0)}px`; el.style.top = `${best.at[1].toFixed(0)}px`; el.style.right = 'auto'; el.style.transform = 'none'; }
    else { el.style.left = el.style.top = el.style.right = el.style.transform = ''; }
  }
}

// The dealer button rides on the top right corner of the dealer's box; where that corner meets another
// player's box, cards or labels, it moves to another corner of the box, the first that is clear.
function fitDealer() {
  const d = els.seats.querySelector('.plate > .dbtn');
  if (!d) return;
  const own = d.closest('.seat');
  const hit = (a, c) => a.left < c.right - 1 && c.left < a.right - 1 && a.top < c.bottom - 1 && c.top < a.bottom - 1;
  const others = [...els.seats.querySelectorAll('.seat')].filter((x) => x !== own)
    .flatMap((x) => [...x.querySelectorAll('.plate, .fan .card, .made, .eq, .tag')].map((el) => el.getBoundingClientRect()))
    .filter((r) => r.width && r.height);
  const mine = [...own.querySelectorAll('.made, .eq')].map((el) => el.getBoundingClientRect()).filter((r) => r.width && r.height);
  const middle = [...els.center.querySelectorAll('.boards .card:not(.slot), .pot:not(.ghost), .pot .total, .replay-btn, .results > div, .rit-note, .rtag')].map((el) => el.getBoundingClientRect()).filter((r) => r.width && r.height);
  for (const corner of ['', 'br', 'tl', 'bl']) {
    d.dataset.corner = corner;
    const r = d.getBoundingClientRect();
    if (!others.some((q) => hit(r, q)) && !mine.some((q) => hit(r, q)) && !middle.some((q) => hit(r, q))) return;
  }
  d.dataset.corner = '';
}

// A bet never sits on anyone's box, cards or labels, on the pot or the board, or on another bet. The
// layout places bets for a pill of the usual size, so a long amount, or a pot pushed up by a taller
// middle, can still reach over something: such a bet moves to the nearest clear place on the felt
// around where it was put, the side nearest its player first.
function fitBets() {
  const bets = [...els.chips.querySelectorAll('.bet')];
  if (!bets.length) return;
  // start from where the layout put them
  for (const b of bets) { b.style.left = `${b.dataset.x}%`; b.style.top = `${b.dataset.y}%`; }
  const A = els.area.getBoundingClientRect();
  const F = els.felt.getBoundingClientRect();
  if (!A.width || !F.width) return;
  const pad = 2;
  const grow = (r) => ({ l: r.left - pad, r: r.right + pad, t: r.top - pad, b: r.bottom + pad });
  const hit = (a, c) => a.l < c.r && c.l < a.r && a.t < c.b && c.t < a.b;
  const keep = [];
  const add = (el) => { const r = el.getBoundingClientRect(); if (r.width && r.height) keep.push(grow(r)); };
  els.seats.querySelectorAll('.plate, .fan:not(.toss) .card, .foldmark, .awaymark, .waitmark, .made, .eq, .tag, .hud, .dbtn, .c30').forEach(add);
  els.center.querySelectorAll('.pot:not(.ghost), .pot .total, .boards, .meta, .rit-note').forEach(add);
  const fx = (F.left + F.right) / 2, fy = (F.top + F.bottom) / 2, frx = F.width / 2, fry = F.height / 2;
  const onFelt = (q) => [[q.l, q.t], [q.r, q.t], [q.l, q.b], [q.r, q.b]].every(([x, y]) => ((x - fx) / frx) ** 2 + ((y - fy) / fry) ** 2 <= 1);
  // where each bet comes to rest: its place in the layer, not where a bet sliding out has got to
  const C = els.chips.getBoundingClientRect();
  const rest = (b) => { const w = b.offsetWidth, h = b.offsetHeight, x = C.left + b.offsetLeft - w / 2, y = C.top + b.offsetTop - h / 2; return { left: x, right: x + w, top: y, bottom: y + h, width: w, height: h }; };
  const rects = bets.map(rest);
  const u = parseFloat(getComputedStyle(els.area).getPropertyValue('--au')) || A.width / 100;
  const maxR = Math.max(96, u * 18);
  bets.forEach((b, i) => {
    const r = rects[i];
    const others = rects.filter((_, j) => j !== i).map(grow);
    const at = (dx, dy) => ({ l: r.left + dx, r: r.right + dx, t: r.top + dy, b: r.bottom + dy });
    const clear = (q) => !keep.some((k) => hit(q, k)) && !others.some((k) => hit(q, k));
    if (clear(at(0, 0))) return;
    // the player's own box, to keep the bet on their side
    const own = els.seats.querySelector(`.seat[data-uid="${CSS.escape(b.dataset.uid || '')}"] .plate`);
    const o = own && own.getBoundingClientRect();
    const ox = o ? (o.left + o.right) / 2 : fx, oy = o ? (o.top + o.bottom) / 2 : fy;
    const cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
    for (let d = 3; d <= maxR; d += 3) {
      let best = null;
      // round each ring every 8px or so, so a narrow gap between two things is not stepped over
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
        rects[i] = rest(b);
        return;
      }
    }
  });
}

function centerHTML(s, R) {
  const h = s.hand;
  const t = s.table;
  if (!h) return waitingHTML(s);
  const boards = h.boards || [h.board];
  const bpr = h.boardsPerRun || 1;
  const runs = Math.max(1, Math.round(boards.length / bpr));
  // A double board with one run is stacked, board 1 above board 2, so the cards stay big.
  const stacked = bpr > 1 && runs === 1;
  // a board dealt with the hands (a bomb pot's flop) waits until the hands are out
  const boardStart = app.dealt && app.dealt.length ? Math.max(...app.dealt.map((d) => d.ms)) + 350 : 0;
  let turned = 0;
  let grid = '';
  let runList = '';
  if (bpr > 1 && !stacked) grid += `${runs > 1 ? '<span></span>' : ''}${Array.from({ length: bpr }, (_, i) => `<span class="bhead">Board ${i + 1}</span>`).join('')}`;
  // once the hand is over, each run (or board) names who won it
  const wins = boardWinners(h);
  const winNames = (i) => {
    const list = wins && wins.get(i);
    if (!list || !list.length) return '';
    return esc(splitName(list.map((w) => w.name)));
  };
  const runWin = (i) => { const n = winNames(i); return n ? `<b class="rwin">${n}</b>` : ''; };
  // Run more than once on one board: the cards the runs share are drawn once, and each run's own cards
  // stack in their column, each later run over the one before, so every card stays full size and every
  // run's number and suit still show. Who won each run is named beside its row.
  const stackRuns = runs > 1 && bpr === 1;
  if (stackRuns) {
    const sharedN = Math.min(5, h.sharedCount ?? 0);
    const used = R.boardUsed.slice(0, runs);
    let cols = '';
    for (let j = 0; j < 5; j++) {
      const stack = j >= sharedN;
      const n = stack ? runs : 1;
      let cards = '';
      for (let r = 0; r < n; r++) {
        const c = (boards[r] || [])[j];
        const under = r < n - 1 ? ' stk' : '';
        // the runs still to come in this column: one faint place for all of them, not one each
        // (overlapping, those would stripe the felt)
        if (!c && !boards.slice(r, n).some((b) => b && b[j])) { cards += `<span class="card slot rest" aria-hidden="true" style="--r:${r};--n:${n - r}"></span>`; break; }
        if (!c) { cards += `<span class="card slot${under}" aria-hidden="true" style="--r:${r}"></span>`; continue; }
        const key = `r${r}${j}${c}`;
        const wait = stillToCome(key);
        const isNew = wait !== null || fresh(key);
        let style = `--r:${r}`;
        if (wait !== null) style += `;--dd:${wait}ms`;
        else if (isNew) { const ms = dealDelay(key, boardStart + turned * 240, 'board'); turned++; app.dealt.push({ ms, kind: 'board' }); style += `;--dd:${ms}ms`; }
        // a shared card is lit when any run's winner used it
        const u = stack ? (used[r] ? [used[r]] : []) : used.filter(Boolean);
        const mark = u.length ? (u.some((x) => x.has(c)) ? 'win' : 'dim') : '';
        cards += cardHTML(c, [isNew ? 'flip' : '', under, mark].join(' '), style);
      }
      cols += `<div class="bcol${stack ? ' multi' : ''}">${cards}</div>`;
    }
    // beside each run: its winner and their hand once its cards are all down, its odds until then
    const nameOf = (seat) => { const n = s.seats[seat]?.name || `Seat ${seat + 1}`; return n.length > 10 ? `${n.slice(0, 9)}…` : n; };
    const info = runsInfo(h, wins);
    const tags = info.map((x, r) => {
      let body = '';
      if (x.done && x.winners && x.winners.length) {
        const who = esc(splitName(x.winners.map(nameOf)));
        body = `<span class="rbody"><b class="rwin${x.winners.length > 1 ? ' split' : ''}">${who}</b>${x.hand ? `<small class="rhand">${esc(x.hand)}</small>` : ''}</span>`;
      } else if (x.odds && x.odds.size) {
        const list = [...x.odds].sort((a, b) => b[1] - a[1]).slice(0, 3);
        body = `<span class="rbody rodds">${list.map(([seat, ch]) => `<span class="${eqTone(ch)}"><b>${esc(nameOf(seat))}</b> ${pctText(ch)}</span>`).join('')}</span>`;
      }
      return `<span class="rtag${x.done ? ' done' : x.odds ? ' odds' : ''}" style="--r:${r}"><i><span class="rw">Run </span>${r + 1}</i>${body}</span>`;
    }).join('');
    const label = info.map((x, r) => `Run ${r + 1}: ${x.done && x.winners ? `${x.winners.map(nameOf).join(' and ')}${x.hand ? `, ${x.hand}` : ''}` : x.odds ? [...x.odds].map(([seat, ch]) => `${nameOf(seat)} ${pctText(ch)}`).join(', ') : 'to come'}`).join('. ');
    grid = `<div class="board runs" aria-label="${esc(label)}"><div class="rtags" aria-hidden="true">${tags}</div>${cols}</div>`;
    // the same tags as a list under the board, for when beside it they would reach a seat (fitRuns)
    if (!app.portrait) runList = `<div class="rlist" aria-hidden="true">${tags}</div>`;
  }
  for (let r = 0; r < (stackRuns ? 0 : runs); r++) {
    // one board a run: the winner under the run's name; two boards a run: under each board instead
    if (runs > 1) grid += `<span class="run">Run ${r + 1}${bpr > 1 ? '' : runWin(r)}</span>`;
    for (let side = 0; side < bpr; side++) {
      const i = r * bpr + side;
      if (stacked) grid += `<span class="run">Board ${side + 1}${runWin(i)}</span>`;
      const b = boards[i] || [];
      const used = R.boardUsed[i];
      let slots = '';
      for (let j = 0; j < 5; j++) {
        const c = b[j];
        if (!c) { slots += slotHTML(); continue; }
        // new cards are turned over one after another; a later run's copy of the shared cards just shows
        const shared = r > 0 && j < (h.sharedCount ?? 0);
        const key = `r${i}${j}${c}`;
        const wait = shared ? null : stillToCome(key);
        const isNew = wait !== null || (fresh(key) && !shared);
        let style = '';
        if (wait !== null) style = `--dd:${wait}ms`;
        else if (isNew) { const ms = dealDelay(key, boardStart + turned * 240, 'board'); turned++; app.dealt.push({ ms, kind: 'board' }); style = `--dd:${ms}ms`; }
        const cls = [isNew ? 'flip' : '', shared ? 'shared' : '', used ? (used.has(c) ? 'win' : 'dim') : ''].join(' ');
        slots += cardHTML(c, cls, style);
      }
      const cap = bpr > 1 && runs > 1 ? winNames(i) : '';
      grid += `<div class="board${cap ? ' capd' : ''}" aria-label="${esc(boardName(i, bpr, boards.length) || 'Board')}">${slots}${cap ? `<small class="bwin">${cap}</small>` : ''}</div>`;
    }
  }
  const cols = stackRuns ? 'auto' : stacked ? 'auto auto' : `${runs > 1 ? 'auto ' : ''}repeat(${bpr}, auto)`;
  let below = '';
  let above = '';
  if (h.phase === 'done' && h.results) {
    // the pot's place is kept, so the board stays where it was as the results come in under it
    const again = `<button type="button" class="replay-btn" data-replay="${h.number}">Replay hand #${h.number}</button>`;
    above = `<div class="pot-spot"><div class="pot ghost" aria-hidden="true"><b>0</b></div>${app.portrait ? '' : again}</div>`;
    // and one short line ready for when the full lines would reach a seat (fitResults)
    const full = resultLines(h).map((l) => `<div>${l}</div>`).join('');
    const short = resultLines(h, true).map((l) => `<div>${l}</div>`).join('');
    below = `${runList}<div class="results"${short !== full ? ` data-short="${esc(short)}"` : ''}>${full}</div>${app.portrait ? again : ''}`;
    if (t.waiting && t.waiting !== 'Waiting for players') below += `<div class="waiting"><small>${esc(t.waiting)}</small></div>`;
  } else {
    // the pot in the middle, and above it everything in, bets in front of the players included
    const out = h.potTotal - (h.pot ?? h.potTotal);
    above = h.pot > 0
      ? `<div class="pot">${out > 0 ? `<span class="total"><i>total</i> ${fmt(h.potTotal)}</span>` : ''}<b>${fmt(h.pot)}</b></div>`
      : `<div class="pot"><b><i>total</i> ${fmt(h.potTotal)}</b></div>`;
    below += runList;
    if (h.phase === 'rit') {
      below += `<div class="rit-note"><span class="rn-long">All in: picking how many times to run it, </span><span class="rn-short">Run it: </span><span data-ritclock>${ritLeft(h)}</span></div>`;
    } else if (h.rit && h.rit.result > 1 && !stackRuns) below += `<div class="rit-note">Running it ${TIMES[h.rit.result]}</div>`;
  }
  const bombWhy = h.bombReason === 'manual' ? 'called by the host' : h.bombReason === 'every' ? 'scheduled' : h.bombReason === 'percent' ? 'random' : '';
  const bomb = h.isBomb ? `<span class="bomb" title="${esc(bombWhy)}">Bomb pot</span>` : '';
  // what goes under the board hangs below it, so the board does not move when it comes and goes
  return `${above}<div class="boards ${stackRuns ? `kr` : `k${Math.min(runs, 4)}`} b${bpr}${stacked ? ' stacked' : ''}${stackRuns ? ' stackruns' : ''}${wins && bpr > 1 && runs > 1 ? ' capped' : ''}" style="grid-template-columns:${cols}${stackRuns ? `;--k:${runs}` : ''}">${grid}</div>
    <div class="below">${below}<div class="meta">${bomb}<span>${esc(gameShort(h.gameType))} hand ${h.number}</span></div></div>`;
}

// The lines under the board once a hand is over. short: one line, each winner and what they take in
// all (the boards and the seats show the rest), for when the full lines would reach a seat.
function resultLines(h, short = false) {
  const r = h.results;
  if (r.uncontested) {
    const w = r.payouts[0];
    return [`<b>${esc(w.name)}</b> wins ${fmt(w.amount)}`];
  }
  const nb = r.boards.length;
  const bpr = h.boardsPerRun || 1;
  if (short) {
    const word = bpr === 1 && nb > 1 ? 'runs' : 'boards';
    const pays = r.payouts.filter((x) => x.amount > 0).sort((a, b) => b.amount - a.amount);
    if (!pays.length) return [];
    if (pays.length === 1) return [`<b>${esc(pays[0].name)}</b> wins ${fmt(pays[0].amount)}`];
    const parts = pays.slice(0, 3).map((x) => `<b>${esc(x.name)}</b> ${fmt(x.amount)}`);
    const list = pays.length > 3 ? `${parts.join(', ')} and ${pays.length - 3} more` : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
    return [nb > 1 ? `${list} over ${nb} ${word}` : list];
  }
  // each board: every winner's total on it and the hand that won
  const per = Array.from({ length: nb }, () => new Map());
  const alone = new Map();
  r.pots.forEach((pot) => pot.runs.forEach((run) => {
    for (const w of run.winners) {
      if (pot.uncontested) { alone.set(w.name, (alone.get(w.name) || 0) + w.amount); continue; }
      const m = per[run.b ?? run.run];
      // the hand in its short name, with its ranks, as on the seats: Two pair (4,2)
      let hand = w.hand;
      try { if (w.cards && w.cards.length === 5) hand = shortHandName(score5(w.cards), true); } catch { /* keep the server's name */ }
      const cur = m.get(w.seat) || { name: w.name, amount: 0, hand };
      cur.amount += w.amount;
      m.set(w.seat, cur);
    }
  }));
  const lines = [];
  // run more than once on one board, each board is a run, and the line says so
  const word = (h.boardsPerRun || 1) === 1 && nb > 1 ? 'runs' : 'boards';
  // Three or more boards, a hand run more than once on one board, or two boards on a phone (each run
  // or board already names its winner beside it, and the seats their hands): one line for the winners,
  // so the felt stays readable (the log has every board).
  if (nb > 2 || (nb > 1 && (bpr === 1 || app.portrait))) {
    const tot = new Map();
    per.forEach((m) => m.forEach((x, seat) => {
      const t = tot.get(seat) || { name: x.name, amount: 0, boards: 0 };
      t.amount += x.amount;
      t.boards++;
      tot.set(seat, t);
    }));
    const list = [...tot.values()].sort((a, b) => b.amount - a.amount);
    if (list.length === 1) {
      const x = list[0];
      lines.push(`<b>${esc(x.name)}</b> wins ${fmt(x.amount)} ${x.boards === nb ? (nb === 2 ? `on both ${word}` : `on all ${nb} ${word}`) : `on ${x.boards} of ${nb} ${word}`}`);
    } else if (list.length) {
      const parts = list.map((x) => `<b>${esc(x.name)}</b> ${fmt(x.amount)}`);
      lines.push(`${parts.slice(0, -1).join(', ')} and ${parts.at(-1)} over ${nb} ${word}`);
    }
  } else {
    per.forEach((m, i) => {
      const parts = [...m.values()].sort((a, b) => b.amount - a.amount).map((x) => `<b>${esc(x.name)}</b> ${fmt(x.amount)} with ${esc(x.hand)}`);
      if (!parts.length) return;
      const label = boardName(i, bpr, nb);
      if (label) lines.push(`${label}: ${parts.join(', ')}`);
      else if (parts.length === 1) lines.push(parts[0].replace('</b> ', '</b> wins '));
      else lines.push(parts.join(', '));
    });
  }
  for (const [name, amount] of alone) lines.push(`<b>${esc(name)}</b> takes ${fmt(amount)} from a side pot nobody else was left in`);
  return lines.slice(0, 5);
}

function waitingHTML(s) {
  const t = s.table;
  let btn = '';
  if (t.status === 'waiting' && s.me.isHost) btn = '<button class="btn primary" data-host="start">Start the game</button>';
  else if (t.status === 'running' && t.paused && t.pausedFor?.userId === s.me.userId) btn = '<button class="btn primary" data-my="unpause">I’m back: start the game</button>';
  else if (t.status === 'running' && t.paused && s.me.isHost) btn = '<button class="btn primary" data-host="resume">Resume the game</button>';
  let extra = '';
  if (t.status === 'waiting' && s.me.isHost) extra = '<small class="muted">Share this page’s link so your players can request seats.</small>';
  return `<div class="waiting">${t.waiting ? `<span>${esc(t.waiting)}</span>` : ''}${btn}${extra}</div>`;
}

const MIC = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
const MIC_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor" opacity=".55"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" opacity=".55"/><path d="M4 4l16 16" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>';

function voiceHTML(s) {
  const v = VC.voice;
  const inVoice = s.voice || [];
  const others = inVoice.filter((x) => x.userId !== s.me.userId);
  const names = others.map((x) => x.name + (x.muted ? ' (muted)' : '')).join(', ');
  const who = others.length ? `<span class="vwho" title="${esc(names)}">${others.length === 1 ? `${esc(others[0].name)} is` : `${others.length} others are`} in voice</span>` : '';
  if (!v.on) {
    if (s.table.status === 'ended' && !inVoice.length) return '';
    return `<span class="vgroup"><button class="btn vbtn" data-voice="join" ${v.joining ? 'disabled' : ''}>${MIC}<span>${v.joining ? 'Joining voice' : 'Join voice'}</span></button>${who}</span>`;
  }
  return `<span class="vgroup on"><button class="btn vbtn ${v.muted ? 'muted' : 'live'}" data-voice="mute" aria-pressed="${v.muted}" title="${v.muted ? 'Your microphone is off' : 'Your microphone is on'}">${v.muted ? MIC_OFF : MIC}<span>${v.muted ? 'Unmute' : 'Mute'}</span></button><button class="btn ghost small" data-voice="leave">Leave voice</button>${who || '<span class="vwho">Nobody else in voice yet</span>'}</span>`;
}

// The voice box beside the chat on a wide screen, as PokerNow has it: Join, then the microphone.
function pnVoiceHTML(s) {
  const v = VC.voice;
  const inVoice = s.voice || [];
  const others = inVoice.filter((x) => x.userId !== s.me.userId);
  const names = others.map((x) => x.name + (x.muted ? ' (muted)' : '')).join(', ');
  if (!v.on) {
    return `<button type="button" class="pv-join" data-voice="join" ${v.joining ? 'disabled' : ''} title="${others.length ? `In voice: ${esc(names)}` : 'Join voice chat'}"><span class="pv-l">${v.joining ? 'Joining' : 'Join'}</span><span class="pv-mic">${MIC}</span>${others.length ? `<span class="pv-n">${others.length} in</span>` : ''}</button>`;
  }
  return `<div class="pv-on"><span class="pv-l">Voice</span><button type="button" class="pv-mic ${v.muted ? 'muted' : 'live'}" data-voice="mute" aria-pressed="${v.muted}" title="${v.muted ? 'Your microphone is off: unmute' : 'Your microphone is on: mute'}">${v.muted ? MIC_OFF : MIC}</button><button type="button" class="pv-leave" data-voice="leave" title="${others.length ? `With ${esc(names)}` : 'Nobody else in voice yet'}">Leave</button></div>`;
}

function renderBottom(s) {
  if (wideChat()) els.pnvoice.innerHTML = s.table.status === 'ended' && !(s.voice || []).length && !VC.voice.on ? '' : pnVoiceHTML(s);
  const wide = wideChat();
  let my = wide ? '' : voiceHTML(s);
  if (s.me.seated) {
    // on a wide screen these are in the menu down the left, as on PokerNow
    if (!wide) {
      const out = s.me.sittingOut || s.me.sitOutNext;
      my += out
        ? '<button class="btn primary" data-my="back">I’m back</button>'
        : `<button class="btn" data-my="sitout" title="${awayTip(s)}">Away</button>`;
      if (s.table.status !== 'ended' && !s.table.tourney) my += '<button class="btn" data-my="chips">Add chips</button>';
      if (s.table.status !== 'ended' && s.table.tourney?.canBuyIn && myStack(s) === 0) my += '<button class="btn primary" data-my="rebuy">Rebuy</button>';
      if (s.table.settings.straddle && s.table.status !== 'ended') my += `<button class="btn tog ${s.me.straddle ? 'on' : ''}" data-my="straddle" aria-pressed="${!!s.me.straddle}" title="Post a straddle, twice the big blind, whenever you are under the gun">Straddle</button>`;
      if (s.me.leaveAt && !s.me.leaving) my += `<span class="status-line call30">Leaving in <b data-leave-at="${s.me.leaveAt}">--:--</b></span><button class="btn ghost" data-my="stay" title="Take back calling it">Stay</button>`;
      else if (!s.me.leaving && s.table.status !== 'ended') my += '<button class="btn" data-my="call30" title="Tell the table you are leaving in 30 minutes. A pot over 1,000 starts the 30 minutes again.">Call 30</button>';
      const tt = s.table;
      if (tt.tourney && tt.status === 'running') {
        if (tt.paused && tt.pausedFor?.userId === s.me.userId) my += '<button class="btn primary" data-my="unpause">I’m back: resume</button>';
        else if (!tt.paused && !tt.pauseVote) my += '<button class="btn" data-my="pause" title="Ask the table to pause the tourney for a few minutes while you step out">Pause</button>';
      }
      if (!s.me.leaving) my += '<button class="btn ghost" data-my="stand">Stand up</button>';
    }
    if (s.hand && s.hand.canShow) {
      const mine = s.hand.players.find((p) => p.id === s.me.userId);
      const st72 = s.table.settings.sevenDeuce;
      const won = (s.hand.results?.payouts || []).some((w) => w.id === s.me.userId && w.amount > 0);
      if (st72 && won && mine?.hole?.length === 2 && mine.hole.map((c) => c && c[0]).sort().join('') === '27') my += `<span class="status-line s72-hint">Show both cards to collect the 7-2 bounty</span>`;
    }
    if (s.me.requests.some((r) => r.type === 'chips')) my += '<span class="status-line">Chip request sent to the host</span>';
  } else if (s.me.requests.length) {
    my += '<span class="status-line">Waiting for the host to approve your seat</span><button class="btn ghost small" data-my="cancel">Cancel request</button>';
  } else if (s.table.tourney && s.table.status !== 'ended' && s.table.tourney.myPlace) {
    my += `<span class="status-line">You are out in ${ordinal(s.table.tourney.myPlace)} place${s.table.tourney.canBuyIn ? '. Pick an empty seat to buy in again.' : '.'}</span>`;
  } else if (s.table.status !== 'ended') {
    my += '<span class="status-line">You are watching. Pick an empty seat to play.</span>';
  }
  // a tourney that is over: the places, and what each was paid
  const places = s.table.tourney?.places;
  if (s.table.status === 'ended' && places?.length) {
    my += `<span class="status-line t-places">${places.slice(0, 6).map((x) => `<b>${ordinal(x.place)}</b> ${esc(x.name)}${x.payout ? ` ${fmt(x.payout)}` : ''}`).join(', ')}</span>`;
  }
  els.mybar.innerHTML = my;
  renderActions(s);
}

function presetList(L) {
  const full = L.potTotal + (L.currentBet - L.myBet);
  const clampTo = (x) => Math.max(L.minTo, Math.min(L.maxTo, Math.round(x)));
  const list = [{ label: 'Min', to: L.minTo }];
  for (const [f, label] of [[0.5, '½ pot'], [0.75, '¾ pot'], [1, 'Pot']]) list.push({ label, to: clampTo(L.currentBet + f * full) });
  if (L.limit === 'nl') list.push({ label: 'All-in', to: L.maxTo });
  return list;
}

// The action bar, as PokerNow lays it out: CALL, RAISE, CHECK and FOLD, outlined, each with its key in
// a gap in the top edge, and above them YOUR TURN with ACTIVATE EXTRA TIME. For a seated player it keeps
// its size, so the table never shifts as the turn moves round: on your turn the buttons work; otherwise
// the same places hold pre-clicks while you are in the hand (Call or Call any, Check, Check/Fold or Fold),
// or sit greyed out. RAISE opens a panel over the table with a big slider, the bet sizes and the amount.
const BANK_SECONDS = 30; // each time bank (TIME_BANK_SECONDS on the server)
function slot(cls, label, key, { act = null, pre = null, on = false, preAmount = null } = {}) {
  const live = act || pre;
  const attrs = act ? ` data-act="${act}"` : pre ? ` data-pre="${pre}" aria-pressed="${on}"${preAmount !== null ? ` data-pre-amount="${preAmount}"` : ''}` : ' disabled';
  return `<button type="button" class="act ${cls}${pre ? ' pre' : ''}${on ? ' on' : ''}${live ? '' : ' off'}"${attrs}>${pre ? '<span class="box" aria-hidden="true"></span>' : ''}<span class="al">${label}</span><kbd aria-hidden="true">${key}</kbd></button>`;
}
const idleRow = () => slot('call', 'Call', 'C') + slot('raise', 'Raise', 'R') + slot('check', 'Check', 'K') + slot('fold', 'Fold', 'F');

// YOUR TURN, the seconds left, and extra time from the time bank (T); empty but kept when it is not your turn
function turnRow(s, mine) {
  if (!mine) return '<div class="turn-row" aria-hidden="true"></div>';
  const me = s.seats[s.me.seat];
  const banks = me?.timeBanks || 0;
  const v = VC.voice;
  // on a phone the buttons under the table give way on your turn, so the mute comes along
  const mute = v.on ? `<button type="button" class="btn act-mute ${v.muted ? 'muted' : 'live'}" data-voice="mute" aria-pressed="${v.muted}" title="${v.muted ? 'Unmute' : 'Mute'}">${v.muted ? MIC_OFF : MIC}</button>` : '';
  return `<div class="turn-row">${mute}<span class="yt"><i aria-hidden="true"></i>Your turn <b data-actclock></b></span>${banks ? `<button type="button" class="xt" data-extra title="Use a time bank: ${BANK_SECONDS} more seconds. You have ${banks}.">Extra time <b>+${BANK_SECONDS}s</b><small>${banks} left</small><kbd aria-hidden="true">T</kbd></button>` : ''}</div>`;
}

// the raise panel: what to raise to, the bet sizes, and a big slider
function raisePanel(L) {
  const to = Math.max(L.minTo, Math.min(L.maxTo, app.raiseTo ?? L.minTo));
  app.raiseTo = to;
  // two rows on a computer (the sizes and the amount; Back, the slider and Raise), so it covers as
  // little of the table as it can; on a phone the same parts stacked, the amount on top
  return `<div class="raise-panel" role="group" aria-label="${L.isBet ? 'Bet' : 'Raise'}">
    <div class="rp-row">
      <div class="rp-sizes">${presetList(L).map((p) => `<button type="button" data-to="${p.to}">${p.label}</button>`).join('')}</div>
      <label class="rp-amt"><span class="rp-what">${L.isBet ? 'Bet' : 'Raise to'}</span><input type="number" inputmode="decimal" step="${app.dec ? '0.01' : '1'}" value="${inp(to)}" data-amount aria-label="${L.isBet ? 'Bet' : 'Raise to'}"></label>
    </div>
    <div class="rp-row">
      <button type="button" class="btn ghost rp-back" data-raise-back>Back</button>
      <div class="rp-slide">
        <button type="button" class="rp-step" data-step="-1" aria-label="${fmt(L.bigBlind)} less" title="${fmt(L.bigBlind)} less (down arrow); hold to keep going"${to <= L.minTo ? ' disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/></svg></button>
        <input type="range" class="big-range" min="${L.minTo}" max="${L.maxTo}" step="1" value="${to}" data-range aria-label="Amount">
        <button type="button" class="rp-step" data-step="1" aria-label="${fmt(L.bigBlind)} more" title="${fmt(L.bigBlind)} more (up arrow); hold to keep going"${to >= L.maxTo ? ' disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M12 5v14"/></svg></button>
      </div>
      <button type="button" class="act raise go" data-act="raise"><span class="al"><span data-raise-label>${raiseLabel(L, to)}</span> <span data-raise-amt>${fmt(to)}</span></span><kbd aria-hidden="true">Enter</kbd></button>
    </div>
  </div>`;
}

// A pre-click is for the betting round it was picked in, and is dropped once it no longer fits. When the
// turn comes it goes in after a short pause, so a row of pre-clicks plays out one after another the
// table can follow rather than all at once; Call any goes in at once.
const preKey = (h) => `${h.number}|${h.street}`;
const PRE_PAUSE = [800, 1300]; // ms, a little different each time
function firePre(h, L) {
  const pre = app.pre;
  app.pre = null;
  if (!pre || pre.key !== preKey(h)) return false;
  let type = null;
  if (pre.kind === 'checkfold') type = L.canCheck ? 'check' : 'fold';
  else if (pre.kind === 'check') type = L.canCheck ? 'check' : null;
  else if (pre.kind === 'call') type = L.canCheck ? 'check' : L.toCall === pre.amount ? 'call' : null;
  else if (pre.kind === 'callany') type = L.canCheck ? 'check' : 'call';
  if (!type) return false;
  const turn = `${h.number}|${h.street}|${L.currentBet}|${L.toCall}`;
  const go = () => {
    app.preTimer = null;
    // still this turn, as it was when the pause began
    const hh = app.state?.hand;
    const LL = hh && hh.legal;
    if (!LL || `${hh.number}|${hh.street}|${LL.currentBet}|${LL.toCall}` !== turn) return;
    soundMine(type, LL);
    app.myActAt = Date.now();
    // drawn once the table being drawn now is done (Call any goes in from inside that drawing)
    queueMicrotask(() => drawMine({ type }));
    emit('action', { type }).then((ack) => { if (!ack.ok) { undoMine(); app.actionKey = null; render(); } });
  };
  clearTimeout(app.preTimer);
  if (pre.kind === 'callany') go();
  else app.preTimer = setTimeout(go, PRE_PAUSE[0] + Math.random() * (PRE_PAUSE[1] - PRE_PAUSE[0]));
  return true;
}

// When your turn (or a vote) comes, a chat or HUD panel over your buttons is put away, so they are there
// to press: on a phone both open as sheets over the bottom of the screen, and a turn under one could
// run out unseen. What you were typing stays in the box for when the chat is opened again.
function clearTheButtons() {
  const btns = $$('#actions .act, #actions .rit-box button').map(rectOf).filter(shows);
  if (!btns.length) return;
  const over = (el) => { if (!el) return false; const r = rectOf(el); return shows(r) && btns.some((b) => meets(r, b)); };
  if (!wideChat() && !els.drawer.classList.contains('collapsed') && over(els.drawer)) {
    if (els.drawer.contains(document.activeElement)) document.activeElement.blur();
    toggleLog();
  }
  const hud = document.querySelector('.hud-pop');
  if (hud && over(hud)) S.closeHudPanel();
}

// draws the table again when the cards you act on are down, so your turn comes then (renderActions)
function seeTurn(wait) {
  if (app.seeTimer && app.seeTimerAt >= Date.now() + wait) return;
  clearTimeout(app.seeTimer);
  app.seeTimerAt = Date.now() + wait;
  app.seeTimer = setTimeout(() => { app.seeTimer = null; render(); }, wait + 10);
}
// whether your turn is still waiting for cards to come down (the keys wait too)
const seeing = () => (app.seeAt || 0) - Date.now() > 60 && !app.raiseOpen;

function renderActions(s) {
  const h = s.hand;
  const L = h && h.legal;
  const seated = !!(s.me.seated && s.table.status !== 'ended');
  document.body.classList.toggle('bar-fixed', seated);
  document.body.classList.remove('rit-open');
  if (L) {
    const v = VC.voice;
    const bank = s.seats[s.me.seat]?.timeBanks || 0;
    // Your turn comes once you can see what you act on: your cards still being dealt, or the board's new
    // cards turning over. Till then the buttons show what they will be, not lit, and Your turn and its
    // clock wait; the table is drawn again when the cards are down (seeTurn).
    const wait = (app.seeAt || 0) - Date.now();
    const dealing = wait > 60 && !app.raiseOpen;
    if (dealing) seeTurn(wait);
    const key = `${h.number}|${h.street}|${L.currentBet}|${L.toCall}|${L.minTo}|${L.maxTo}|${L.canRaise}|${v.on ? (v.muted ? 'm' : 'u') : ''}|${bank}|${app.raiseOpen ? 'R' : ''}|${dealing ? 'D' : ''}`;
    if (key === app.actionKey) return;
    if (!app.raiseOpen && firePre(h, L)) {
      app.actionKey = key;
      $$('.act', els.actions).forEach((b) => { b.disabled = true; });
      return;
    }
    app.actionKey = key;
    const allIn = L.toCall >= L.stack;
    const call = L.canCheck ? slot('call', 'Call', 'C') : slot('call', `${allIn ? 'All in' : 'Call'} <span class="amt">${fmt(L.toCall)}</span>`, 'C', { act: 'call' });
    // one size only: the raise is all in, straight from the button
    const onlyAllIn = L.canRaise && L.minTo >= L.maxTo;
    const raise = !L.canRaise ? slot('raise', L.isBet ? 'Bet' : 'Raise', 'R')
      : onlyAllIn ? slot('raise', `All in <span class="amt">${fmt(L.maxTo)}</span>`, 'R', { act: 'raise' })
        : slot('raise', L.isBet ? 'Bet' : 'Raise', 'R', { act: 'open-raise' });
    if (onlyAllIn) app.raiseTo = L.maxTo;
    els.actions.innerHTML = `${turnRow(s, !dealing)}<div class="act-row slots${dealing ? ' dealing' : ''}">${call}${raise}${slot('check', 'Check', 'K', L.canCheck ? { act: 'check' } : {})}${slot('fold', 'Fold', 'F', { act: 'fold' })}</div>${app.raiseOpen && L.canRaise && !onlyAllIn ? raisePanel(L) : ''}`;
    if (dealing) $$('.act-row.slots > .act', els.actions).forEach((b) => { b.disabled = true; });
    markSlots();
    if (app.raiseOpen) {
      fillRange($('[data-range]', els.actions));
      const a = $('[data-amount]', els.actions);
      if (a && !window.matchMedia('(pointer: coarse)').matches) { a.focus(); a.select(); }
    }
    tick();
    return;
  }
  app.actionKey = null;
  app.raiseOpen = false;
  app.raiseTo = null;
  // The vote stays open while it lasts, so a pick can be changed to meet the others'. What the others
  // picked shows on the buttons themselves: their number gets a faint ring and their name, and the
  // numbers nobody else picked are dimmed, so meeting them is one tap.
  if (h && h.rit && h.rit.canChoose) {
    const mine = h.rit.myChoice;
    const others = (h.rit.picks || []).filter((x) => x.seat !== s.me.seat);
    const nameOf = (x) => s.seats[x.seat]?.name || `Seat ${x.seat + 1}`;
    const by = new Map();
    for (const x of others) if (typeof x.pick === 'number') by.set(x.pick, [...(by.get(x.pick) || []), nameOf(x)]);
    const waiting = others.filter((x) => x.pick === null).map(nameOf);
    const any = others.filter((x) => x.pick === 'any').map(nameOf);
    const notes = [];
    if (by.size === 1) {
      const [k] = [...by.keys()];
      if (mine !== k) notes.push(`${[...by.values()][0].join(' and ')} picked ${TIMES[k]}: pick the same to run it ${TIMES[k]}.`);
    } else if (by.size > 1) notes.push('The picks differ: settle on one number.');
    if (any.length) notes.push(`${any.join(' and ')} ${any.length === 1 ? 'goes' : 'go'} with any number.`);
    if (waiting.length) notes.push(`Waiting for ${waiting.join(' and ')}.`);
    const buttons = Array.from({ length: h.rit.max }, (_, i) => {
      const k = i + 1;
      const names = by.get(k) || [];
      const dim = by.size > 0 && k > 1 && !names.length && mine !== k;
      return `<button class="act ${k === 1 ? 'call' : 'raise'}${mine === k ? ' on' : ''}${names.length ? ' theirs' : ''}${dim ? ' dim' : ''}" data-run="${k}" aria-pressed="${mine === k}"${names.length ? ` aria-label="${esc(cap(TIMES[k]))}, picked by ${esc(names.join(' and '))}"` : ''}><span>${cap(TIMES[k])}</span>${names.length ? `<small class="who">${esc(names.join(', '))}</small>` : ''}</button>`;
    }).join('');
    const box = `<div class="rit-box${seated ? ' over' : ''}" role="group" aria-label="Pick how many times to run it"><p>Run it how many times? <span data-ritclock>${ritLeft(h)}</span><small class="rit-why">It runs more than once only if everyone picks the same number. Picking once settles it, and so does time running out before you agree.</small>${notes.length ? `<small class="rit-picks">${esc(notes.join(' '))}</small>` : ''}</p><div class="rit-runs">${buttons}</div></div>`;
    // the vote sits over the bar's usual places, which keep their room underneath it
    els.actions.innerHTML = seated ? `${turnRow(s, false)}<div class="act-row slots ghost" aria-hidden="true">${idleRow()}</div>${box}` : box;
    if (seated) document.body.classList.add('rit-open');
    tick();
    return;
  }
  let status = '';
  if (h && h.phase !== 'done') {
    if (h.phase === 'rit') {
      status = `The players in the hand are picking how many times to run it: everyone has to pick the same number, or it runs once. <span data-ritclock>${ritLeft(h)}</span>`;
    } else if (h.actorSeat !== null && h.actorSeat !== undefined) {
      const a = s.seats[h.actorSeat];
      if (a && a.userId !== s.me.userId) status = `Waiting for ${esc(a.name)}`;
    }
  }
  if (!seated) {
    app.pre = null;
    els.actions.innerHTML = status ? `<div class="status-line">${status}</div>` : '';
    if (status) tick();
    return;
  }
  const mine = h && h.players.find((p) => p.id === s.me.userId);
  const live = !!(h && h.phase === 'betting' && mine && !mine.folded && !mine.allIn);
  // once the hand is over, the places hold the panel to show your cards
  const away = s.me.sittingOut || s.me.sitOutNext;
  const backRow = '<div class="act-row"><button type="button" class="act back-big" data-my="back">I’m back</button></div>';
  const panel = h && h.canShow ? showPanel(s) : '';
  if (panel) {
    app.pre = null;
    // it comes up where the buttons were: a click already on its way to them is not taken as a show
    if (app.showFor !== h.number) { app.showFor = h.number; app.showAt = Date.now(); }
    els.actions.innerHTML = `${turnRow(s, false)}<div class="act-row slots ghost" aria-hidden="true">${idleRow()}</div>${panel}`;
    return;
  }
  // away, and out of the hand: one big I'm back, as on PokerNow
  if (away && !live && !(mine && !mine.folded && h && h.phase !== 'done')) {
    app.pre = null;
    els.actions.innerHTML = `${turnRow(s, false)}${status ? `<div class="ghost-note"><span>${status}</span></div>` : ''}${backRow}`;
    if (status) tick();
    return;
  }
  let row = idleRow();
  if (live) {
    const toCall = Math.max(0, Math.min((h.currentBet || 0) - (mine.bet || 0), mine.stack));
    const pre = app.pre;
    if (pre && (pre.key !== preKey(h) || (pre.kind === 'check' && toCall > 0) || (pre.kind === 'call' && toCall !== pre.amount))) app.pre = null;
    const on = (k) => !!(app.pre && app.pre.kind === k);
    row = (toCall > 0 ? slot('call', `Call <span class="amt">${fmt(toCall)}</span>`, 'C', { pre: 'call', on: on('call'), preAmount: toCall }) : slot('call', 'Call any', 'C', { pre: 'callany', on: on('callany') }))
      + slot('raise', 'Raise', 'R')
      + (toCall > 0 ? slot('check', 'Check', 'K') : slot('check', 'Check', 'K', { pre: 'check', on: on('check') }))
      + slot('fold', toCall > 0 ? 'Fold' : 'Check/<wbr>Fold', 'F', { pre: 'checkfold', on: on('checkfold') });
  } else app.pre = null;
  els.actions.innerHTML = `${turnRow(s, false)}${status ? `<div class="ghost-note"><span>${status}</span></div>` : ''}<div class="act-row slots${live ? ' pre-row' : ''}">${row}</div>`;
  markSlots();
  if (status) tick();
}

// After the hand, as on PokerNow: one green panel to show all your cards (S) or one at a time (1 to 5)
const pipSVG = (su) => `<svg class="sp-su" aria-hidden="true" focusable="false"><use href="#su-${su}"/></svg>`;
function showPanel(s) {
  const mine = s.hand.players.find((p) => p.id === s.me.userId);
  const hole = mine?.hole || [];
  const shown = new Set(mine?.showIdx || []);
  const left = hole.filter((c, i) => c && !shown.has(i)).length;
  if (!left) return '';
  const one = (c, i) => (!c || shown.has(i)
    ? `<span class="sp-one done${c ? ` s-${c[1]}` : ''}" title="Shown">${c ? `${esc(rankLabel(c))}${pipSVG(c[1])}` : ''}</span>`
    : `<button type="button" class="sp-one s-${c[1]}" data-show="${i}" title="Show this card" aria-label="Show ${esc(rankLabel(c))}${esc(SUIT[c[1]])}">${esc(rankLabel(c))}${pipSVG(c[1])}<kbd aria-hidden="true">${i + 1}</kbd></button>`);
  // away: I'm back, big, on top of the panel, so it is the first thing seen after the hand
  const back = s.me.sittingOut || s.me.sitOutNext ? '<button type="button" class="act back-big sp-back" data-my="back">I’m back</button>' : '';
  return `<div class="show-panel n${hole.length}${back ? ' with-back' : ''}" role="group" aria-label="Show your cards">${back}<button type="button" class="sp-all" data-show="all">${left === hole.length ? 'Show all<span class="sp-x"> cards</span>' : 'Show the rest'}<kbd aria-hidden="true">S</kbd></button><div class="sp-row">${hole.map(one).join('')}</div></div>`;
}

// picking a pre-click, or picking it again to take it back
// Each of the four places keeps its job (call, raise, check, fold); what it says can change when someone
// acts: Check/Fold becomes Fold once there is a bet, Call any becomes Call and the amount, Raise becomes
// All in. A click that lands on a place in the half second after its words changed was aimed at what it
// said before, so it is ignored and the place flashes its new words instead.
const SLOT_GUARD_MS = 500;
function markSlots() {
  const now = Date.now();
  // a new hand starts afresh: nothing was aimed at the last hand's buttons
  const hn = app.state?.hand?.number ?? null;
  if (app.slotHand !== hn) { app.slotHand = hn; app.slotWords = null; app.slotAt = []; }
  const btns = $$('.act-row.slots > .act', els.actions);
  // after your own action the buttons change too: still no click for that half second (a double click
  // does not land on the next button), but no flash, as nothing changed that you did not do
  const quiet = now - (app.myActAt || 0) < 1500;
  const was = app.slotWords;
  const at = app.slotAt || [];
  const words = btns.map((b) => (b.querySelector('.al')?.textContent || '').replace(/\s+/g, ' ').trim());
  words.forEach((w, i) => {
    if (was && w !== was[i]) at[i] = now;
    // still inside its half second after a redraw: the flash goes on from where it was
    const b = btns[i];
    if (at[i] && now - at[i] < SLOT_GUARD_MS && !b.disabled && !quiet) { b.classList.add('changed'); b.style.setProperty('--ce', `${now - at[i]}ms`); }
  });
  app.slotWords = words;
  app.slotAt = at;
}
function slotJustChanged(btn) {
  const i = $$('.act-row.slots > .act', els.actions).indexOf(btn);
  return i >= 0 && !!app.slotAt?.[i] && Date.now() - app.slotAt[i] < SLOT_GUARD_MS;
}

function togglePre(btn) {
  const h = app.state && app.state.hand;
  if (!h) return;
  const kind = btn.dataset.pre;
  const amount = btn.dataset.preAmount ? Number(btn.dataset.preAmount) : null;
  const same = app.pre && app.pre.kind === kind && app.pre.amount === amount;
  app.pre = same ? null : { kind, amount, key: preKey(h) };
  renderActions(app.state);
}

// the raise panel opens from RAISE (or R), closes with Back (or Escape) and after acting
function openRaise() {
  const L = app.state?.hand?.legal;
  if (!L || !L.canRaise) return;
  if (L.minTo >= L.maxTo) return act('raise');
  app.raiseOpen = true;
  app.raiseAt = Date.now();
  app.actionKey = null;
  renderActions(app.state);
}
function closeRaise() {
  stopStep();
  if (!app.raiseOpen) return;
  app.raiseOpen = false;
  app.actionKey = null;
  renderActions(app.state);
}

const cap = (t) => t[0].toUpperCase() + t.slice(1);
// a pick in the run-it vote, as shown on a seat
function pickWord(x) {
  return x === 'any' ? 'goes with the others' : TIMES[x];
}

function raiseLabel(L, to) {
  if (to >= L.allInTo) return 'All-in';
  return L.isBet ? 'Bet' : 'Raise to';
}

// the slider's track is green up to the amount
function fillRange(range) {
  if (!range) return;
  const lo = Number(range.min), hi = Number(range.max);
  range.style.setProperty('--fill', `${hi > lo ? ((Number(range.value) - lo) / (hi - lo)) * 100 : 100}%`);
}

function setRaise(to, from) {
  const L = app.state?.hand?.legal;
  if (!L) return;
  if (!Number.isFinite(to)) return;
  to = Math.max(L.minTo, Math.min(L.maxTo, Math.round(to)));
  app.raiseTo = to;
  const range = $('[data-range]', els.actions);
  const amount = $('[data-amount]', els.actions);
  if (range && from !== 'range') range.value = to;
  fillRange(range);
  if (amount && from !== 'amount') amount.value = inp(to);
  const lbl = $('[data-raise-label]', els.actions);
  const amt = $('[data-raise-amt]', els.actions);
  if (lbl) lbl.textContent = raiseLabel(L, to);
  if (amt) amt.textContent = fmt(to);
  paintSteps(L, to);
}

// The minus and plus beside the slider: one big blind less or more, to the next round amount (from 1.75
// with a 0.50 big blind, plus goes to 2.00 and minus back to the smallest raise); held down, they keep
// going. The arrow keys do the same in the amount and on the slider.
function stepRaise(dir) {
  const L = app.state?.hand?.legal;
  if (!L) return;
  const bb = Math.max(1, L.bigBlind || 1);
  const cur = app.raiseTo ?? L.minTo;
  const to = dir > 0 ? (Math.floor(cur / bb) + 1) * bb : (Math.ceil(cur / bb) - 1) * bb;
  setRaise(to);
  if ((dir > 0 && app.raiseTo >= L.maxTo) || (dir < 0 && app.raiseTo <= L.minTo)) stopStep();
}
function paintSteps(L, to) {
  const less = $('[data-step="-1"]', els.actions);
  const more = $('[data-step="1"]', els.actions);
  if (less) less.disabled = to <= L.minTo;
  if (more) more.disabled = to >= L.maxTo;
}
let stepTimer = null;
function stopStep() { clearTimeout(stepTimer); clearInterval(stepTimer); stepTimer = null; }

async function act(type, sure = false) {
  const L = app.state?.hand?.legal;
  if (!L) return;
  // as on PokerNow: folding when you could check for free asks first, with Check the ready answer
  if (type === 'fold' && L.canCheck && !sure) { askFold(); return; }
  const buttons = $$('.act', els.actions);
  buttons.forEach((b) => { b.disabled = true; });
  let payload = { type };
  if (type === 'raise') {
    const amount = $('[data-amount]', els.actions);
    let to = app.raiseTo ?? L.minTo;
    if (amount) { const v = parse(amount.value); if (Number.isFinite(v)) to = v; }
    payload = { type: 'raise', to: Math.max(L.minTo, Math.min(L.maxTo, to)) };
  }
  soundMine(payload.type, L, payload.to);
  app.myActAt = Date.now();
  const raising = app.raiseOpen;
  app.raiseOpen = false;
  drawMine(payload);
  const ack = await emit('action', payload);
  if (ack.ok) return;
  undoMine();
  app.raiseOpen = raising;
  buttons.forEach((b) => { b.disabled = false; });
  app.actionKey = null;
  render();
}

function askFold() {
  if (app.foldAsk) return;
  const dlg = dialog({
    title: 'Fold?', className: 'narrow fold-ask',
    body: '<p>Nobody has bet, so you can check for free.</p>',
    foot: '<button type="button" class="btn ghost" data-fold>Fold anyway</button><button type="button" class="btn primary" data-check>Check</button>',
    onClose: () => { if (app.foldAsk === dlg) app.foldAsk = null; },
  });
  app.foldAsk = dlg;
  dlg.$('[data-check]').addEventListener('click', () => { dlg.close(); act('check'); });
  dlg.$('[data-fold]').addEventListener('click', () => { dlg.close(); act('fold', true); });
  setTimeout(() => dlg.$('[data-check]')?.focus(), 30);
}

// ---------- clock ----------
// the seconds left to pick how many times to run it, written in at once so what holds it has its
// width from the start (tick keeps it going)
const ritLeft = (h) => (h && h.ritDeadline ? `${Math.max(0, Math.ceil((h.ritDeadline - now()) / 1000))}s left` : '');

function tick() {
  const t = now();
  paintVoteClock();
  for (const el of document.querySelectorAll('[data-deadline]')) {
    const left = Number(el.dataset.deadline) - t;
    const total = Number(el.dataset.total) || 1;
    el.style.transform = `scaleX(${Math.max(0, Math.min(1, left / total)).toFixed(3)})`;
  }
  const h = app.state && app.state.hand;
  const ac = document.querySelector('[data-actclock]');
  if (ac && h && h.turn) {
    const left = h.turn.deadline - t;
    ac.textContent = `${Math.max(0, Math.ceil(left / 1000))}s${h.turn.usingBank ? ' with extra time' : ''}`;
    ac.classList.toggle('low', left < 8000);
    // a nudge when half of your clock has gone, and a second when only a fifth is left (each time
    // bank's clock gets its own two)
    const total = h.turn.total || 0;
    const key = `${h.number}|${h.turn.deadline}`;
    if (total >= 5000 && left > 0) {
      if (app.hurried?.key !== key) app.hurried = { key, half: false, late: false };
      const hu = app.hurried;
      if (left <= total * 0.2 && !hu.late) { hu.late = hu.half = true; if (prefs.sound) playSound('hurry2'); }
      else if (left <= total * 0.5 && !hu.half) { hu.half = true; if (prefs.sound) playSound('hurry'); }
    }
  }
  for (const rc of document.querySelectorAll('[data-ritclock]')) {
    if (h && h.ritDeadline) rc.textContent = `${Math.max(0, Math.ceil((h.ritDeadline - t) / 1000))}s left`;
  }
  for (const el of document.querySelectorAll('[data-away-since]')) el.textContent = clock(Math.max(1000, t - Number(el.dataset.awaySince)));
  for (const el of document.querySelectorAll('[data-wait-since]')) el.textContent = clock(Math.max(1000, t - Number(el.dataset.waitSince)));
  for (const el of document.querySelectorAll('[data-leave-at]')) {
    const left = Number(el.dataset.leaveAt) - t;
    el.textContent = left > 0 ? clock(left) : '0:00';
  }
  for (const el of document.querySelectorAll('[data-level-ends]')) {
    const left = Number(el.dataset.levelEnds) - t;
    el.textContent = left > 0 ? clock(left) : 'next hand';
    el.closest('.tour')?.classList.toggle('low', left < 60000);
  }
  const clk = document.querySelector('[data-ends]');
  if (clk) {
    const left = Number(clk.dataset.ends) - t;
    const b = clk.querySelector('b');
    if (b) b.textContent = left > 0 ? clock(left) : '0:00';
    clk.classList.toggle('low', left < 10 * 60000);
  }
}

// ---------- log & chat ----------
function entryHTML(e) {
  if (e.kind === 'hand-end') return '';
  if (e.kind === 'chat' && e.note) return `<div class="e k-chat note">${CHIP_SVG}<span class="msg">${esc(e.text)}</span></div>`;
  if (e.kind === 'chat') {
    const mine = !!e.userId && e.userId === myId();
    const at = e.at ? new Date(e.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
    return `<div class="e k-chat ${e.spectator ? 'spec' : ''} ${mine ? 'mine' : ''}"><b>${esc(mine ? 'You' : e.name)}</b>${at ? `<time>${at}</time>` : ''} <span class="msg">${esc(e.text)}</span></div>`;
  }
  let text = e.text;
  const m = /^-- starting hand #(\d+) \((.+?)\) \(dealer: (.+)\) --$/.exec(text);
  if (m) text = `Hand #${m[1]}, ${m[2].replace('BOMB POT, ', 'bomb pot, ').replace('DOUBLE BOARD, ', 'double board, ')}, dealer ${m[3]}`;
  const kinds = String(e.kind).split(' ').map((k) => 'k-' + k.replace(/[^a-z-]/g, '')).join(' ');
  return `<div class="e ${kinds}">${suitText(esc(text))}</div>`;
}

function logFilter(e) { return app.logOnlyChat ? e.kind === 'chat' : !e.note; }

function renderLog() {
  const shown = app.logs.filter(logFilter);
  els.log.innerHTML = shown.length || !app.logOnlyChat ? shown.map(entryHTML).join('') : '<p class="chat-empty">No messages yet. Say something to the table below.</p>';
  els.log.scrollTop = els.log.scrollHeight;
}

const myId = () => app.state?.me?.userId || app.me?.id;

// ---------- the chat bottom left, on a wide screen ----------
const WIDE_CHAT = window.matchMedia('(min-width: 1100px) and (min-height: 600px)');
const wideChat = () => WIDE_CHAT.matches;
function chatMode() {
  const wide = wideChat();
  document.body.classList.toggle('pn', wide);
  // the side panel: the log on a wide screen (shut until opened), the chat and log when narrower
  const pref = localStorage.getItem(wide ? 'fd:logpanel' : 'fd:chatpanel');
  els.drawer.classList.toggle('collapsed', wide ? pref !== 'open' : pref === 'closed' || (pref === null && window.innerWidth < 900));
  app.logOnlyChat = wide ? false : localStorage.getItem('fd:logtab') !== 'log';
  $$('[data-logfilter]').forEach((b) => b.classList.toggle('on', (b.dataset.logfilter === 'chat') === app.logOnlyChat));
  els.log.classList.toggle('chat-view', app.logOnlyChat);
  if (wide) { app.unread = 0; paintUnread(); }
  renderLog();
  renderPnChat();
  if (app.state) renderPauseVote(app.state);
}
function toggleLog() {
  els.drawer.classList.toggle('collapsed');
  const shut = els.drawer.classList.contains('collapsed');
  localStorage.setItem(wideChat() ? 'fd:logpanel' : 'fd:chatpanel', shut ? 'closed' : 'open');
  if (!shut) { app.unread = 0; paintUnread(); els.log.scrollTop = els.log.scrollHeight; }
  resize();
  render();
}
const CHIP_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4"/><path d="M12 3.5v3M12 17.5v3M3.5 12h3M17.5 12h3"/></svg>';
// a note in the chat from the table itself: someone adding chips
const noteLine = (e) => `<div class="pm note">${CHIP_SVG}<span>${esc(e.text)}</span></div>`;
const pnLine = (e) => {
  if (e.note) return noteLine(e);
  const mine = !!e.userId && e.userId === myId();
  return `<div class="pm${mine ? ' mine' : ''}${e.spectator ? ' spec' : ''}"><b>${esc(mine ? 'You' : e.name)}</b> <span>${esc(e.text)}</span></div>`;
};
const PN_EMPTY = '<p class="pn-empty">It’s a bit quiet here.<br>Click on the balloon and send a message!</p>';
function renderPnChat() {
  if (!els.pnmsgs) return;
  const msgs = (app.logs || []).filter((e) => e.kind === 'chat').slice(-120);
  els.pnmsgs.innerHTML = msgs.length ? msgs.map(pnLine).join('') : PN_EMPTY;
  els.pnmsgs.scrollTop = els.pnmsgs.scrollHeight;
}
function appendPn(entries) {
  const msgs = entries.filter((e) => e.kind === 'chat');
  if (!msgs.length || !els.pnmsgs) return;
  const near = els.pnmsgs.scrollHeight - els.pnmsgs.scrollTop - els.pnmsgs.clientHeight < 60;
  if (els.pnmsgs.querySelector('.pn-empty')) els.pnmsgs.innerHTML = '';
  els.pnmsgs.insertAdjacentHTML('beforeend', msgs.map(pnLine).join(''));
  // a long night's chat keeps its latest 400 lines, as the log keeps its latest 900
  while (els.pnmsgs.childElementCount > 400) els.pnmsgs.firstElementChild.remove();
  if (near || msgs.some((e) => e.userId === myId())) els.pnmsgs.scrollTop = els.pnmsgs.scrollHeight;
}
// the field opens under the messages and they move up to make room, the latest line just above it
function openPnInput() {
  els.pnform.hidden = false;
  els.pnbox.classList.add('typing');
  els.pnmsgs.scrollTop = els.pnmsgs.scrollHeight;
  els.pninput.focus();
}
function closePnInput() {
  els.pnform.hidden = true;
  els.pnbox.classList.remove('typing');
  els.pnmsgs.scrollTop = els.pnmsgs.scrollHeight;
}
function bindPnChat() {
  $('#pnballoon').addEventListener('click', () => (els.pnform.hidden ? openPnInput() : els.pninput.focus()));
  els.pnmore.addEventListener('click', () => {
    const tall = els.pnbox.classList.toggle('tall');
    els.pnmore.setAttribute('aria-expanded', String(tall));
    els.pnmore.setAttribute('aria-label', tall ? 'Show less of the chat' : 'Show more of the chat');
    els.pnmsgs.scrollTop = els.pnmsgs.scrollHeight;
  });
  els.pnform.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = els.pninput.value.trim();
    if (!text) return closePnInput();
    const ack = await emit('chat', { text });
    if (ack.ok) els.pninput.value = '';
  });
  els.pninput.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); els.pninput.value = ''; closePnInput(); els.pninput.blur(); } });
  els.pninput.addEventListener('blur', () => { setTimeout(() => { if (!els.pninput.value.trim() && document.activeElement !== els.pninput) closePnInput(); }, 150); });
}

// unread chat from the others, on the Chat button and the phone's chat button, while the chat is shut
function paintUnread() {
  const n = app.unread || 0;
  const label = n > 9 ? '9+' : String(n);
  for (const el of document.querySelectorAll('.unread')) { el.hidden = !n; el.textContent = label; }
  if (els.chatfab) els.chatfab.setAttribute('aria-label', n ? `Chat, ${n} new` : 'Chat');
}

// On a phone the chat opens from the bottom; when the keyboard comes up it keeps the box above it.
function keepAboveKeyboard() {
  const vv = window.visualViewport;
  if (!vv) return;
  const fit = () => {
    const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    document.documentElement.style.setProperty('--kb', `${Math.round(kb)}px`);
    document.documentElement.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  fit();
}

function appendLog(entries) {
  if (app.logOnlyChat && entries.some((e) => e.kind === 'chat') && els.log.querySelector('.chat-empty')) els.log.innerHTML = '';
  const nearBottom = els.log.scrollHeight - els.log.scrollTop - els.log.clientHeight < 80;
  els.log.insertAdjacentHTML('beforeend', entries.filter(logFilter).map(entryHTML).join(''));
  while (els.log.childElementCount > 900) els.log.firstElementChild.remove();
  if (nearBottom) els.log.scrollTop = els.log.scrollHeight;
}

// ---------- sound ----------
// ---------- events ----------
// A press whose button is drawn again before it is let go gets no click from the browser at all, and
// the table is drawn again whenever anything happens at it (about once a second while others play),
// so about one click in ten on a waiting button (Check/Fold, I'm back, a seat's stats) was lost. The
// press is noted, and let go over the same button as drawn now (the same kind of button, by its data),
// with no click of the browser's own, it is clicked then. A button that changed under the press is a
// different one, so that click is still not taken (as with the half second after the buttons change).
const PRESSABLE = 'button, [data-stats], [data-player], [data-show-card], [data-replay]';
const pressKey = (el) => `${el.tagName}#${el.id}|${Object.entries(el.dataset).sort().map(([k, v]) => `${k}=${v}`).join('&')}`;
function bindPressRescue() {
  let press = null;
  let rescued = null;
  document.addEventListener('pointerdown', (e) => {
    press = null;
    if (e.button !== 0 || !e.isPrimary) return;
    const el = e.target.closest?.(PRESSABLE);
    // (the raise steps go on the press itself; dialogs draw their own)
    if (!el || el.closest('dialog, .hud-pop') || el.matches('[data-step]') || (!el.id && !Object.keys(el.dataset).length)) return;
    press = { el, key: pressKey(el), at: Date.now(), clicked: false };
  }, true);
  document.addEventListener('pointercancel', () => { press = null; }, true);
  document.addEventListener('click', (e) => {
    const el = e.target.closest?.(PRESSABLE);
    // the browser clicked the button itself after all (one that only goes to the row round it, as
    // some browsers send, is no click on it)
    if (press && el && pressKey(el) === press.key) press.clicked = true;
    // the browser's own click coming after one already made for it (a tap's click can come late)
    if (rescued && e.isTrusted && Date.now() - rescued.at < 800) {
      const twin = el && pressKey(el) === rescued.key;
      rescued = null;
      if (twin) { e.stopImmediatePropagation(); e.preventDefault(); }
    }
  }, true);
  document.addEventListener('pointerup', (e) => {
    const p = press;
    if (!p || p.el.isConnected || Date.now() - p.at > 2000) return;
    setTimeout(() => {
      if (press === p) press = null;
      if (p.clicked) return;
      const now = document.elementFromPoint(e.clientX, e.clientY)?.closest(PRESSABLE);
      if (!now || now.disabled || pressKey(now) !== p.key) return;
      rescued = { key: p.key, at: Date.now() };
      now.click();
    }, 0);
  }, true);
}

function bindEvents() {
  bindPressRescue();
  document.addEventListener('click', async (e) => {
    const sit = e.target.closest('[data-sit]');
    if (sit) return D.seatDialog(Number(sit.dataset.sit));
    const vb = e.target.closest('[data-voice]');
    if (vb) { const k = vb.dataset.voice; return k === 'join' ? VC.joinVoice() : k === 'mute' ? VC.toggleMute() : VC.leaveVoice(); }
    const my = e.target.closest('[data-my]');
    if (my) {
      const k = my.dataset.my;
      if (k === 'sitout') emit('sitout', { value: true });
      else if (k === 'back') emit('sitout', { value: false });
      else if (k === 'chips') D.chipsDialog();
      else if (k === 'rebuy') D.rebuyNow();
      else if (k === 'stand') D.standDialog();
      else if (k === 'call30') emit('call30');
      else if (k === 'straddle') emit('straddle', { value: !app.state.me.straddle });
      else if (k === 'stay') emit('call30:cancel');
      else if (k === 'show') emit('show', {});
      else if (k === 'cancel') emit('seat:cancel');
      else if (k === 'pause') emit('pause:ask');
      else if (k === 'unpause') emit('pause:resume');
      return;
    }
    const pv = e.target.closest('[data-pvote]');
    if (pv) { app.pvOpen = false; emit('pause:vote', { yes: pv.dataset.pvote === 'yes' }); return; }
    if (e.target.closest('[data-pvopen]')) { app.pvOpen = true; if (app.state) renderPauseVote(app.state); return; }
    if (e.target.closest('[data-sound]')) {
      const on = !soundOn();
      savePrefs({ sound: on, tableSounds: on });
      return render();
    }
    const host = e.target.closest('[data-host]');
    if (host) {
      if (host.dataset.host === 'start') emit('host:start');
      if (host.dataset.host === 'resume') emit('host:pause', { value: false });
      return;
    }
    const open = e.target.closest('[data-open]');
    if (open) {
      const k = open.dataset.open;
      if (k === 'log') return toggleLog();
      if (k === 'clock') return D.hostDialog({ tab: 'time' });
      ({ options: D.hostDialog, ledger: D.ledgerDialog, stats: S.statsDialog, hands: D.handsDialog, look: D.lookDialog, fair: D.fairDialog, requests: D.requestsDialog, menu: D.menuDialog, hud: S.hudPanel })[k]?.();
      return;
    }
    if (e.target.closest('dialog')) return; // dialogs handle their own buttons
    const rp = e.target.closest('[data-replay]');
    if (rp) return S.replayDialog(Number(rp.dataset.replay), { onDetails: (n) => D.handDetailDialog(n) });
    const hud = e.target.closest('[data-stats]');
    if (hud) return S.playerSheet(hud.dataset.stats);
    const player = e.target.closest('[data-player]');
    if (player) return D.playerDialog(player.dataset.player);
    const sl = e.target.closest('.act-row.slots > .act');
    if (sl && els.actions.contains(sl) && slotJustChanged(sl)) return;
    const a = e.target.closest('[data-act]');
    // the panel's Raise, where on a phone it opens over the buttons: a second tap of a double tap on
    // RAISE would land on it, so for half a second after the panel opens it takes no tap (Enter still
    // raises at once)
    if (a && a.closest('.raise-panel') && Date.now() - (app.raiseAt || 0) < SLOT_GUARD_MS) return;
    if (a && els.actions.contains(a)) return a.dataset.act === 'open-raise' ? openRaise() : act(a.dataset.act);
    if (e.target.closest('[data-raise-back]')) return closeRaise();
    const xt = e.target.closest('[data-extra]');
    if (xt) { xt.disabled = true; return emit('timebank'); }
    const pre = e.target.closest('[data-pre]');
    if (pre && els.actions.contains(pre)) return togglePre(pre);
    const pr = e.target.closest('[data-to]');
    if (pr && els.actions.contains(pr)) return setRaise(Number(pr.dataset.to));
    const st = e.target.closest('[data-step]');
    if (st && els.actions.contains(st)) { if (e.detail === 0) stepRaise(Number(st.dataset.step)); return; }
    const sc = e.target.closest('[data-show-card]');
    if (sc && !sc.classList.contains('sent')) {
      sc.classList.add('sent');
      return emit('show', { cards: [Number(sc.dataset.showCard)] });
    }
    const sh = e.target.closest('[data-show]');
    if (sh && (els.mybar.contains(sh) || els.actions.contains(sh))) {
      if (els.actions.contains(sh) && Date.now() - (app.showAt || 0) < SLOT_GUARD_MS) return;
      sh.disabled = true;
      return emit('show', sh.dataset.show === 'all' ? {} : { cards: [Number(sh.dataset.show)] });
    }
    const run = e.target.closest('[data-run]');
    if (run) {
      $$('[data-run]').forEach((b) => { b.disabled = true; });
      return emit('rit', { runs: Number(run.dataset.run) });
    }
    const lf = e.target.closest('[data-logfilter]');
    if (lf) {
      app.logOnlyChat = lf.dataset.logfilter === 'chat';
      try { localStorage.setItem('fd:logtab', app.logOnlyChat ? 'chat' : 'log'); } catch { /* storage blocked */ }
      els.log.classList.toggle('chat-view', app.logOnlyChat);
      $$('[data-logfilter]').forEach((b) => b.classList.toggle('on', b === lf));
      renderLog();
    }
  });
  els.actions.addEventListener('pointerdown', (e) => {
    const st = e.target.closest('[data-step]');
    if (!st || st.disabled || !els.actions.contains(st)) return;
    // (keeps the focus in the amount, so Enter still raises)
    e.preventDefault();
    const dir = Number(st.dataset.step);
    stopStep();
    stepRaise(dir);
    stepTimer = setTimeout(() => { stepTimer = setInterval(() => stepRaise(dir), 70); }, 380);
  });
  for (const ev of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(ev, stopStep);
  els.actions.addEventListener('pointerout', (e) => { if (e.target.closest('[data-step]')) stopStep(); });
  els.actions.addEventListener('input', (e) => {
    if (e.target.matches('[data-range]')) setRaise(Number(e.target.value), 'range');
    if (e.target.matches('[data-amount]')) {
      const v = parse(e.target.value);
      const L = app.state?.hand?.legal;
      if (Number.isFinite(v) && L) {
        app.raiseTo = Math.max(L.minTo, Math.min(L.maxTo, v));
        const range = $('[data-range]', els.actions);
        if (range) { range.value = app.raiseTo; fillRange(range); }
        const lbl = $('[data-raise-label]', els.actions);
        const amt = $('[data-raise-amt]', els.actions);
        if (lbl) lbl.textContent = raiseLabel(L, app.raiseTo);
        if (amt) amt.textContent = fmt(app.raiseTo);
        paintSteps(L, app.raiseTo);
      }
    }
  });
  document.addEventListener('keydown', (e) => {
    if (document.querySelector('dialog[open]')) return;
    const L = app.state?.hand?.legal;
    const inAmount = e.target.matches && e.target.matches('[data-amount]');
    if (inAmount) {
      if (e.key === 'Enter') { e.preventDefault(); act('raise'); }
      if (e.key === 'Escape') { e.preventDefault(); closeRaise(); }
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && L) {
        e.preventDefault();
        stepRaise(e.key === 'ArrowUp' ? 1 : -1);
      }
      return;
    }
    // on the slider or a bet size in the raise panel, Enter raises and Escape closes it, as in the amount
    if (e.target.closest && e.target.closest('.raise-panel')) {
      if (e.key === 'Escape') { e.preventDefault(); closeRaise(); return; }
      if (e.key === 'Enter' && e.target.matches('[data-range]')) { e.preventDefault(); act('raise'); return; }
      if (e.target.matches('[data-range]') && /^Arrow(Up|Down|Left|Right)$/.test(e.key)) { e.preventDefault(); stepRaise(e.key === 'ArrowUp' || e.key === 'ArrowRight' ? 1 : -1); return; }
    }
    if (e.target.closest && e.target.closest('input, textarea, select, .hud-pop')) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (wideChat() && (k === 'm' || k === 'l')) { e.preventDefault(); if (k === 'm') openPnInput(); else toggleLog(); return; }
    const sp = $('.show-panel', els.actions);
    if (sp && (k === 's' || /^[1-5]$/.test(k))) {
      const b = $(k === 's' ? '[data-show="all"]' : `[data-show="${Number(k) - 1}"]`, sp);
      if (b && !b.disabled) { e.preventDefault(); b.click(); }
      return;
    }
    if (!L) return;
    if (k === 'escape') return closeRaise();
    if (seeing()) return;
    if (k === 'f') act('fold');
    else if (k === 'c' && !L.canCheck) act('call');
    else if (k === 'k' && L.canCheck) act('check');
    else if (k === 'c' && L.canCheck) act('check');
    else if (k === 't') { const xt = $('[data-extra]', els.actions); if (xt) { xt.disabled = true; emit('timebank'); } }
    else if (k === 'r' && L.canRaise) {
      const amount = $('[data-amount]', els.actions);
      if (amount) { amount.focus(); amount.select(); } else openRaise();
    }
  });
  els.chat.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = els.chat.querySelector('input');
    const text = input.value.trim();
    if (!text) return;
    const ack = await emit('chat', { text });
    if (ack.ok) input.value = '';
  });
}

main();
