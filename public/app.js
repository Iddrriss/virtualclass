import { icon, brandMark } from './icons.js';
import { contextUrl, createViewer, startBroadcast } from './media.js';

const $ = (selector) => document.querySelector(selector);
const workspace = $('#workspace');
const dialog = $('#dialog');
const nav = [
  ['classrooms', 'layers', 'Classrooms'],
  ['classroom', 'classroom', 'Classroom'],
  ['library', 'library', 'Course library'],
  ['assignments', 'assignment', 'Assignments'],
  ['calendar', 'calendar', 'Calendar'],
  ['insights', 'chart', 'Class insights']
];
let state, directory, profile, classroomId, directPeerId;
let view = 'classroom', tab = 'discussion', role = 'learner';
let position = 0, edgeBase = 0, edgeAt = 0, lastTick = performance.now();
let playing = true, following = true, lowData = false, activeChapter = '';
let roleMenu = false, assistantMessages = [], assistantBusy = false, assistantPending = '', toastTimer;
let recognition;
let updates, viewer, viewerId, broadcast, broadcastStarting = false;
const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let lastSignature = '', lastPoll = 0;
try {
  lowData = localStorage.getItem('lectureloop-data-saver') === 'true';
} catch {}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function time(seconds) {
  const n = Math.max(0, Math.floor(seconds || 0));
  return Math.floor(n / 60) + ':' + String(n % 60).padStart(2, '0');
}
function dateLabel(date, options = {}) {
  return new Date(date).toLocaleString(undefined, { month: 'short', day: 'numeric', ...options });
}
function clockLabel(date) {
  return new Date(date).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}
function edge() {
  if (!state) return 0;
  return Math.min(state.course.duration, edgeBase + (state.live ? (performance.now() - edgeAt) / 1000 : 0));
}
function chapterAt(value) {
  return [...state.course.chapters].reverse().find((c) => c.start <= value) || state.course.chapters[0];
}
function lessonPhase(chapter) {
  const chapters = state.course.chapters;
  const next = chapters[chapters.indexOf(chapter) + 1]?.start || state.course.duration;
  return Math.min(2, Math.max(0, Math.floor((position - chapter.start) / (next - chapter.start) * 3)));
}
function notify(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('visible'), 3000);
}
async function request(url, body) {
  if (['/api/state', '/api/action', '/api/guide', '/api/assistant', '/api/resource-draft'].includes(url)) {
    url = contextUrl(url, currentContext());
  }
  const response = await fetch(url, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Something went wrong.');
  return result;
}
function currentContext() { return { classroom: classroomId, actor: profile.id }; }
function connectUpdates() {
  updates?.close();
  updates = null;
  if (!state || !classroomId || lowData) return;
  updates = new EventSource(contextUrl('/api/updates', currentContext()));
  updates.onmessage = () => refresh();
}
function releaseViewer() {
  viewer?.dispose();
  viewer = null;
  viewerId = null;
}
function mountViewer() {
  if (view !== 'classroom' || !state?.media || lowData) { releaseViewer(); return; }
  const stage = $('#media-stage');
  if (!stage) return;
  const id = state.media.id;
  if (viewerId !== id) {
    releaseViewer();
    viewerId = id;
    viewer = createViewer(currentContext(), state.media, {
      onPosition: (value, follow, isPlaying) => {
        if (viewerId !== id || scrubbing) return;
        position = value;
        following = follow;
        playing = isPlaying;
        paintPlayer();
      },
      onStatus: (message) => {
        if (viewerId === id && $('#media-status')) $('#media-status').textContent = message;
      },
      onVolume: () => paintPlayer()
    });
  }
  stage.prepend(viewer.video);
}
function rememberSelection() {
  try {
    sessionStorage.setItem('lectureloop-profile', profile.id);
    if (classroomId) sessionStorage.setItem('lectureloop-classroom', classroomId);
    else sessionStorage.removeItem('lectureloop-classroom');
  } catch {}
  const url = new URL(location.href);
  if (classroomId) url.searchParams.set('classroom', classroomId);
  else url.searchParams.delete('classroom');
  history.replaceState(null, '', url);
}
async function loadClassroom(id) {
  if (broadcast || broadcastStarting) throw new Error('End the current broadcast before switching classrooms.');
  classroomId = id;
  const next = await request('/api/state');
  acceptState(next);
  role = profile.role;
  directPeerId = role === 'tutor'
    ? state.members.find((m) => m.role === 'learner')?.id
    : state.course.tutorId;
  assistantMessages = [];
  position = edge();
  if (state.media) position = 0;
  following = !state.media?.endedAt;
  playing = true;
  lastTick = performance.now();
  rememberSelection();
  connectUpdates();
}
async function selectProfile(id) {
  if (broadcast || broadcastStarting) throw new Error('End the current broadcast before switching profiles.');
  const next = directory.profiles.find((p) => p.id === id);
  if (!next) return;
  profile = next;
  role = next.role;
  roleMenu = false;
  const available = directory.classrooms.filter((c) => c.memberIds.includes(next.id));
  const selected = available.find((c) => c.id === classroomId) || available[0];
  if (selected) await loadClassroom(selected.id);
  else {
    classroomId = null;
    state = null;
    connectUpdates();
    rememberSelection();
  }
  view = 'classrooms';
  renderWorkspace();
}
async function refreshDirectory() {
  directory = await request('/api/workspace');
}
function initialsFor(name) {
  return name.replace(/^Dr\.\s*/i, '').split(/\s+/).slice(0, 2).map((p) => p[0]).join('').toUpperCase();
}
function signature(s) {
  return JSON.stringify([s.live, s.media?.id, s.media?.endedAt, s.recordings?.map((r) => [r.id, r.endedAt]), s.course, s.members, s.assignments, s.quiz, s.quizOpen, s.messages, s.directMessages, s.bookmarks, s.attemptHistory, s.rewinds, s.submissions, s.resources, s.events, s.attendance, s.attendanceHistory, s.notifications, s.readNotifications]);
}
function acceptState(next) {
  state = next;
  edgeBase = next.edge;
  edgeAt = performance.now();
  lastSignature = signature(next);
}
async function act(type, payload = {}) {
  const next = await request('/api/action', { type, role, ...payload });
  acceptState(next);
  return next;
}
function btn(action, label, glyph, style = 'secondary', extra = '') {
  return `<button type="button" class="btn btn-${style}" data-action="${action}" aria-label="${esc(label)}" ${extra}>${glyph ? icon(glyph, 17) : ''}<span>${label}</span></button>`;
}
function avatar(initials, variant = '') {
  return `<span class="avatar ${variant}">${esc(initials)}</span>`;
}
function renderShell() {
  const person = profile.name;
  const initials = initialsFor(person);
  const unread = state?.notifications.filter((n) => n.audience === role && !state.readNotifications[role].includes(n.id)).length || 0;
  $('#sidebar').innerHTML = `
    <div class="brand">${brandMark()}<span>LectureLoop</span></div>
    <div class="institution"> <span class="institution-icon">${icon('school', 21)}</span>
      <span><strong>LectureLoop</strong><small>Local workspace</small></span>
    </div>
    <div class="nav-label">WORKSPACE</div>
    <nav aria-label="Workspace navigation">${nav.map(([id, glyph, label]) => `
      <button class="nav-item ${view === id ? 'selected' : ''}" data-view="${id}" ${view === id ? 'aria-current="page"' : ''}>
        ${icon(glyph, 20)}<span>${label}</span>${view === id ? '<i></i>' : ''}
      </button>`).join('')}</nav>
    <div class="sidebar-bottom">
      <div class="demo-label"><span class="demo-dot"></span> Local profiles</div>
      <button class="profile" data-action="toggle-role" aria-expanded="${roleMenu}">
        ${avatar(initials, 'profile-avatar')}<span><strong>${esc(person)}</strong><small>${role === 'tutor' ? 'Tutor' : 'Learner'}</small></span>${icon('down', 16)}
      </button>
    </div>`;
  $('#topbar').innerHTML = `
    <div class="breadcrumbs"><span>Workspace</span>${icon('chevron', 15)}<strong>${nav.find((n) => n[0] === view)[2]}</strong></div>
    <div class="top-actions">
      <button class="data-toggle ${lowData ? 'enabled' : ''}" data-action="toggle-data" aria-pressed="${lowData}" title="Toggle text-first, low-bandwidth mode">${icon('wifi', 18)}<span>Data saver</span></button>
      <button class="notification-btn" data-action="notifications" aria-label="Notifications, ${unread} unread" ${state ? '' : 'disabled'}>${icon('bell', 19)}${unread ? `<i>${unread > 9 ? '9+' : unread}</i>` : ''}</button>
      <div class="role-wrap">
        <button class="role-button" data-action="toggle-role" aria-expanded="${roleMenu}">${avatar(initials, 'top-avatar')}<span>${esc(person)}</span>${icon('down', 16)}</button>
        ${roleMenu ? `<div class="role-menu">
          <div class="menu-caption">Switch local profile</div>
          ${directory.profiles.map((p) => `<button data-action="set-profile" data-id="${esc(p.id)}">${icon(p.role === 'tutor' ? 'school' : 'users', 17)} <span>${esc(p.name)}<small>${esc(p.role)}</small></span> ${profile.id === p.id ? icon('check', 16) : ''}</button>`).join('')}
          <button data-action="new-profile">${icon('plus', 17)} Create profile</button>
        </div>` : ''}
      </div>
    </div>`;
}
function boardArt() {
  if (state.course.id !== 'calculus-a') return `<svg class="board-art" viewBox="0 0 300 240" aria-hidden="true">
    <g fill="none" stroke="#b4aaff" stroke-width="2">
      <rect x="58" y="40" width="180" height="142" rx="16" stroke-opacity=".32"/>
      <rect x="45" y="54" width="180" height="142" rx="16" fill="#39315e"/>
      <path d="M72 87h87M72 111h126M72 133h105M72 155h70" stroke-linecap="round"/>
      <circle cx="223" cy="170" r="23" fill="#766bff"/><path d="m213 170 7 7 13-15" stroke="#fff" stroke-linecap="round" stroke-linejoin="round"/>
    </g></svg>`;
  return `<svg class="board-art" viewBox="0 0 300 240" aria-hidden="true">
    <defs><linearGradient id="curve" x1="0" x2="1" y1="1" y2="0"><stop stop-color="#9888ff"/><stop offset="1" stop-color="#d4caff"/></linearGradient></defs>
    <g stroke="#8680b8" stroke-opacity=".24" stroke-width="1">
      <path d="M34 34v172M66 34v172M98 34v172M130 34v172M162 34v172M194 34v172M226 34v172M258 34v172"/>
      <path d="M22 46h253M22 78h253M22 110h253M22 142h253M22 174h253M22 206h253"/>
    </g>
    <path d="M19 206h258l-7-4m7 4-7 4M34 213V24l-4 7m4-7 4 7" stroke="#a5a0c9" stroke-width="1.6" fill="none"/>
    <path d="M37 190C82 194 103 181 128 158S175 107 194 88 235 48 266 34" stroke="url(#curve)" stroke-width="4" fill="none" stroke-linecap="round"/>
    <path d="M113 166l130-99" stroke="#f4b87b" stroke-width="2.5" stroke-linecap="round"/>
    <path d="M161 128v78M34 128h127" stroke="#b3a1ff" stroke-opacity=".65" stroke-dasharray="4 5" fill="none"/>
    <circle cx="161" cy="128" r="9" fill="#c6b7ff" fill-opacity=".2"/><circle cx="161" cy="128" r="4.5" fill="#f6c18f" stroke="#2d2851" stroke-width="1.5"/>
    <g fill="#c5bfeb" font-family="Segoe UI, sans-serif" font-size="12"><text x="274" y="225">x</text><text x="10" y="27">y</text><text x="170" y="121">P</text><text x="210" y="48">f(x)</text></g>
  </svg>`;
}
function stageMarkup() {
  const c = chapterAt(position);
  const index = state.course.chapters.indexOf(c) + 1;
  const phase = lessonPhase(c);
  const sentences = c.note.match(/[^.!?]+[.!?]?(?:\s|$)/g) || [c.note];
  const detail = sentences[Math.min(phase, sentences.length - 1)].trim();
  if (lowData) return `<div class="text-board">
    <span class="board-kicker">${icon('wifi', 15)} TEXT-FIRST PREVIEW</span>
    <h3>${esc(c.heading)}</h3><div class="formula">${esc(c.formula)}</div><p>${esc(c.note)}</p>
  </div>`;
  return `<div class="lesson-board">
    <div class="board-top"><span class="board-kicker">${icon('layers', 15)} LESSON BOARD</span><span class="board-index">${String(index).padStart(2, '0')} / ${String(state.course.chapters.length).padStart(2, '0')}</span></div>
    <div class="board-content"><div class="board-copy">
      <div class="board-topic">LESSON NOTES</div>
      <h3>${esc(c.heading)}</h3><div class="formula">${esc(c.formula)}</div>
      <p class="board-detail">${esc(detail)}</p>
    </div>${boardArt()}</div>
    <div class="board-footer"><span class="board-line"></span> Tutor’s lesson board · Step ${phase + 1} of 3</div>
  </div>`;
}
function mediaStage() {
  return '<div class="media-stage" id="media-stage"><span class="media-status" id="media-status">Opening lesson video…</span></div>';
}
function playerMarkup() {
  return `<section class="card player-card" aria-label="Lesson preview player">
    <div id="stage">${state.media && !lowData ? mediaStage() : stageMarkup()}</div>
    <div class="player-controls">
      <div class="scrub-row">
        <input id="scrubber" class="scrubber" type="range" min="0" max="${Math.floor(edge())}" value="${Math.floor(position)}" aria-label="Lesson playback position">
      </div>
      <div class="control-row">
        <div class="control-group">
          <button class="icon-btn play-btn" data-action="play" aria-label="${playing ? 'Pause preview' : 'Play preview'}" id="play-button">${icon(playing ? 'pause' : 'play', 19)}</button>
          <button class="icon-btn" data-action="rewind" aria-label="Rewind 15 seconds" title="Rewind 15 seconds">${icon('rewind', 20)}</button>
          ${state.media && !lowData ? `<button class="icon-btn" id="sound-button" data-action="sound" aria-label="Unmute audio" title="Unmute audio">${icon('muted', 19)}</button>` : ''}
          <span class="time-readout" id="time-readout"></span>
          <button class="live-btn" data-action="go-live" id="live-button">${icon('live', 16)} <span>${state.live ? 'Live edge' : 'End'}</span></button>
        </div>
        <button class="icon-btn" data-action="bookmark" aria-label="Save this moment" title="Save this moment">${icon('bookmark', 19)}</button>
      </div>
    </div>
  </section>`;
}
function chapterMarkup() {
  const current = chapterAt(position);
  return `<section class="card chapters-card">
    <div class="section-heading"><div><div class="eyebrow">LESSON NAVIGATION</div><h2>Chapters</h2></div>
      ${btn('bookmarks', 'Saved', 'bookmark', 'quiet')}</div>
    <div class="chapter-list">${state.course.chapters.map((c, i) => {
      const available = c.start <= edge();
      return `<button class="chapter-row ${current.id === c.id ? 'current' : ''}" data-action="seek" data-time="${c.start}" ${available ? '' : 'disabled'}>
        <span class="chapter-number">${String(i + 1).padStart(2, '0')}</span>
        <span class="chapter-name">${esc(c.title)}</span><span class="chapter-time">${available ? time(c.start) : 'Upcoming'}</span>
        ${icon('chevron', 15)}
      </button>`;
    }).join('')}</div>
  </section>`;
}
function discussionMarkup() {
  return `<div class="feed-body" id="feed-body">
    <div class="feed-intro"><span class="feed-dot"></span> Classroom discussion</div>
    <div class="messages">${state.messages.filter((m) => role === 'tutor' || !m.hidden).map((m, i) => `<article class="message">
      ${avatar(m.initials, m.role === 'tutor' ? 'violet' : i % 2 ? 'peach' : 'mint')}
      <div class="message-content"><div class="message-meta"><strong>${esc(m.author)}</strong>${m.role === 'tutor' ? '<span class="tutor-tag">Tutor</span>' : ''}</div>
      <div class="message-time">${clockLabel(m.at)}</div><p>${esc(m.text)}</p>
      <div class="message-tools">
        ${m.flagged && role === 'tutor' ? `<span class="flag-label">${esc(m.flagged)}</span>` : ''}
        ${role === 'tutor' ? `
          ${m.flagged ? `<button data-action="approve-message" data-id="${esc(m.id)}">Approve</button>` : ''}
          <button data-action="moderate-message" data-id="${esc(m.id)}" data-hidden="${!m.hidden}">${m.hidden ? 'Restore' : 'Hide'}</button>` :
          m.actorId !== profile.id && !m.flagged ? `<button data-action="flag-message" data-id="${esc(m.id)}">${icon('flag', 12)} Flag</button>` :
          m.flagged ? '<span class="flag-label">Reported</span>' : ''}
      </div>
      </div>
    </article>`).join('')}</div>
  </div>
  <form class="compose" data-form="message"><label class="sr-only" for="message-input">Message the classroom</label>
    <input id="message-input" name="text" maxlength="600" placeholder="Message the classroom…" required>
    ${role === 'tutor' && SpeechRecognition ? `<button type="button" class="icon-btn voice-btn" data-action="voice" aria-label="Dictate a tutor message" title="Dictate a message">${icon('mic', 18)}</button>` : ''}
    <button class="send-btn" aria-label="Send message">${icon('send', 18)}</button>
  </form>`;
}
function directMarkup() {
  const peers = state.members.filter((m) => m.role === (role === 'tutor' ? 'learner' : 'tutor'));
  const messages = state.directMessages.filter((m) => role === 'tutor'
    ? m.learnerId === directPeerId
    : (m.tutorId || (m.role === 'tutor' ? m.actorId : state.course.tutorId)) === directPeerId);
  return `<div class="feed-body">
    <div class="feed-intro"><span class="feed-dot"></span> One-to-one conversation</div>
    ${peers.length ? `<label class="peer-select">${role === 'tutor' ? 'Learner' : 'Tutor'}<select data-change="direct-peer">
      ${peers.map((m) => `<option value="${esc(m.id)}" ${m.id === directPeerId ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select></label>` : ''}
    ${!directPeerId ? '<p class="empty-note">A classroom member is needed to start a direct conversation.</p>' : ''}
    <div class="messages">${messages.map((m) => `<article class="message">
      ${avatar(initialsFor(m.author), m.role === 'tutor' ? 'violet' : 'mint')}
      <div class="message-content"><div class="message-meta"><strong>${esc(m.author)}</strong></div>
        <div class="message-time">${clockLabel(m.at)}</div><p>${esc(m.text)}</p></div>
    </article>`).join('')}</div>
  </div>
  <form class="compose" data-form="direct"><label class="sr-only" for="direct-input">Message your tutor or learner</label>
    <input id="direct-input" name="text" maxlength="600" placeholder="Write a direct message…" required ${directPeerId ? '' : 'disabled'}>
    <button class="send-btn" aria-label="Send direct message" ${directPeerId ? '' : 'disabled'}>${icon('send', 18)}</button>
  </form>`;
}
function assistantMarkup() {
  return `<div class="assistant-body">
    <div class="assistant-intro"><span class="assistant-icon">${icon('spark', 22)}</span><div><strong>Lesson assistant</strong><p>Ask about the tutor’s notes at your playback position.</p></div></div>
    <div class="assistant-thread">${assistantMessages.map((m) => `<div class="assistant-exchange">
      <div class="ask-bubble">${esc(m.question)}</div>
      <div class="answer-bubble"><span class="answer-mode">${esc(m.mode)}</span><p>${esc(m.text)}</p>
      <div class="source-links">${m.sources.map((s) => `<button data-action="seek" data-time="${s.time}">${icon('play', 12)} ${time(s.time)} · ${esc(s.title)}</button>`).join('')}</div></div>
    </div>`).join('')}</div>
    ${assistantBusy ? `<div class="assistant-exchange"><div class="ask-bubble">${esc(assistantPending)}</div><div class="answer-bubble"><p>Looking through the tutor’s notes…</p></div></div>` : ''}
    ${assistantMessages.length || assistantBusy ? '' : `<div class="suggestions">
      <button data-action="ask-suggestion" data-question="${state.course.id === 'calculus-a' ? 'Explain the inner function' : 'Explain the current lesson notes'}">${state.course.id === 'calculus-a' ? 'Explain the inner function' : 'Explain this lesson'} ${icon('chevron', 14)}</button>
      <button data-action="ask-suggestion" data-question="Summarize the lesson so far">Summarize so far ${icon('chevron', 14)}</button>
    </div>`}
  </div>
  <form class="compose" data-form="assistant"><label class="sr-only" for="ask-input">Ask the lesson assistant</label>
    <input id="ask-input" name="question" maxlength="600" placeholder="Ask about this lesson…" required ${assistantBusy ? 'disabled' : ''}>
    <button class="send-btn" aria-label="Ask assistant" ${assistantBusy ? 'disabled' : ''}>${icon('send', 18)}</button>
  </form>`;
}
function feedMarkup() {
  return `<section class="card feed-card">
    <div class="feed-heading"><div><div class="eyebrow">CLASSROOM SPACE</div><h2>Conversation</h2></div><span class="feed-heading-icon">${icon('chat', 19)}</span></div>
    <div class="tabs" role="tablist">
      <button role="tab" aria-selected="${tab === 'discussion'}" class="${tab === 'discussion' ? 'active' : ''}" data-action="tab-discussion">${icon('chat', 16)} Discussion</button>
      <button role="tab" aria-selected="${tab === 'direct'}" class="${tab === 'direct' ? 'active' : ''}" data-action="tab-direct">${icon('send', 15)} Direct</button>
      <button role="tab" aria-selected="${tab === 'assistant'}" class="${tab === 'assistant' ? 'active' : ''}" data-action="tab-assistant">${icon('spark', 16)} AI assistant</button>
    </div>
    ${tab === 'discussion' ? discussionMarkup() : tab === 'direct' ? directMarkup() : assistantMarkup()}
  </section>
  <section class="checkpoint-card">
    <span class="checkpoint-icon">${icon('clipboard', 21)}</span>
    <div class="checkpoint-content"><div class="eyebrow">IN-CLASS QUIZ</div><h3>${esc(state.quiz.title)}</h3>
      <p>${state.quizOpen ? 'Checkpoint is open for learners.' : 'Checkpoint is currently closed.'}</p>
      ${role === 'tutor' ? btn('quiz-editor', 'Manage checkpoint', 'edit', 'checkpoint') :
        btn('quiz', state.attempts.length ? 'View results' : 'Open checkpoint', 'chevron', 'checkpoint', state.quizOpen || state.attempts.length ? '' : 'disabled')}
    </div>
  </section>`;
}
function classroomMarkup() {
  return `<div class="page-heading">
    <div><div class="heading-meta"><span class="course-code">${esc(state.course.code)}</span><span class="meta-divider"></span><span>${esc(state.course.section)}</span></div>
      <h1>${esc(state.course.title)}</h1>
      <p>Explore the lesson, ask questions and follow along with your tutor.</p>
    </div>
    <div class="heading-actions">${btn('share', 'Share classroom', 'share')}</div>
  </div>
  <div class="session-strip"><div class="session-info"><span class="live-badge"><i></i> ${state.media ? (state.live ? 'Live video' : 'Recorded lesson') : state.live ? 'Live preview' : state.started ? 'Preview ended' : 'Session not started'}</span>
    <span class="session-tutor">${icon('users', 17)} ${esc(state.course.tutor)}${state.members.filter((m) => m.role === 'tutor').length > 1
      ? ' + ' + (state.members.filter((m) => m.role === 'tutor').length - 1) + ' tutors' : ''}</span></div>
    <div class="session-actions">
      ${role === 'tutor' ? (broadcast || (state.media && state.live) ?
        `<button class="text-btn" data-action="broadcast-end">${icon('pause', 16)} End broadcast</button>` :
        `<button class="text-btn" data-action="broadcast-open">${icon('live', 16)} Go live</button>
        <button class="text-btn" data-action="restart">${icon('refresh', 16)} Preview board</button>`) : ''}
      <button class="text-btn" data-action="attendance">${icon('check', 16)} Attendance</button>
      <button class="text-btn" data-action="catchup">${icon('spark', 16)} Catch up</button>
    </div>
  </div>
  <div class="class-grid"><div class="lesson-column">${playerMarkup()}${chapterMarkup()}</div>
    <div class="feed-column">${feedMarkup()}</div></div>`;
}
function heading(kicker, title, description, actions = '') {
  return `<div class="page-heading"><div><div class="heading-meta"><span class="course-code">${esc(state.course.code)}</span><span class="meta-divider"></span><span>${esc(kicker)}</span></div>
    <h1>${esc(title)}</h1><p>${esc(description)}</p></div><div class="heading-actions">${actions}</div></div>`;
}
function classroomsMarkup() {
  const classes = directory.classrooms.filter((c) => c.memberIds.includes(profile.id));
  return `<div class="page-heading"><div><div class="heading-meta"><span class="course-code">WORKSPACE</span></div>
    <h1>Classrooms</h1><p>Your classrooms, members and lesson workspaces.</p></div>
    <div class="heading-actions">${role === 'tutor'
      ? `<div class="button-row">${btn('import-course', 'Import course', 'upload')}${btn('new-classroom', 'Create classroom', 'plus', 'primary')}</div>`
      : btn('new-profile', 'Create profile', 'plus')}</div></div>
    <div class="content-stack"><section class="card padded"><div class="eyebrow">YOUR WORKSPACE</div><h2>Enrolled classrooms</h2>
      ${classes.length ? `<div class="resource-grid">${classes.map((c) => `<article class="resource-tile">
        <div class="resource-top"><span class="resource-icon">${icon('classroom', 21)}</span><span class="course-code">${esc(c.code)}</span></div>
        <h3>${esc(c.title)}</h3><p>${esc(c.section)} · ${esc(c.tutor)}</p>
        <p>${c.tutorCount} tutor${c.tutorCount === 1 ? '' : 's'} · ${c.learnerCount} learner${c.learnerCount === 1 ? '' : 's'}</p>
        <div class="button-row"><button class="btn btn-primary" data-action="open-classroom" data-id="${esc(c.id)}">${icon('chevron', 16)} Open classroom</button>
        ${c.tutorId === profile.id ? `<button class="btn btn-secondary" data-action="manage-members" data-id="${esc(c.id)}">${icon('users', 16)} Members</button>` : ''}</div>
      </article>`).join('')}</div>` : `<div class="empty-state"><p>No classrooms yet for ${esc(profile.name)}.</p>
        <p class="empty-note">${role === 'tutor' ? 'Create a classroom to begin authoring lessons.' : 'A tutor can add this profile to a classroom.'}</p></div>`}
    </section>
    <section class="card padded"><div class="eyebrow">LOCAL WORKSPACE</div><h2>Profiles</h2>
      <p class="body-copy">Switch profiles to explore each tutor and learner workspace.</p>
      <div class="profile-list">${directory.profiles.map((p) => `<div class="profile-row">
        ${avatar(initialsFor(p.name), p.role === 'tutor' ? 'violet' : 'mint')}
        <div><strong>${esc(p.name)}</strong><small>${p.role === 'tutor' ? 'Tutor' : 'Learner'}</small></div>
        ${p.id === profile.id ? '<span class="status-pill">Active</span>' : `<button class="text-btn" data-action="set-profile" data-id="${esc(p.id)}">Switch</button>`}
      </div>`).join('')}</div>
      ${btn('new-profile', 'Create profile', 'plus')}
    </section></div>`;
}
function newProfileDialog() {
  showDialog('Create a local profile', 'WORKSPACE',
    `<form class="stack-form" data-form="new-profile">
      <label>Display name<input name="name" maxlength="100" required placeholder="Name"></label>
      <label>Profile type<select name="role"><option value="learner">Learner</option><option value="tutor">Tutor</option></select></label>
      <button class="btn btn-primary">${icon('plus', 17)} Create profile</button>
    </form>`);
}
function newClassroomDialog() {
  showDialog('Create classroom', 'TUTOR WORKSPACE',
    `<form class="stack-form" data-form="new-classroom">
      <label>Classroom name<input name="title" maxlength="100" required placeholder="e.g. Introduction to Statistics"></label>
      <label>Course code<input name="code" maxlength="30" required placeholder="e.g. STA 101"></label>
      <label>Section<input name="section" maxlength="60" required value="Section A"></label>
      <label>Session length in minutes<input type="number" name="minutes" min="5" max="240" value="60" required></label>
      <fieldset><legend>Opening lesson</legend>
        <label>Chapter title<input name="chapterTitle" maxlength="120" required value="Introduction"></label>
        <label>Board heading<input name="heading" maxlength="120" required placeholder="What will learners explore?"></label>
        <label>Key idea<input name="formula" maxlength="120" required placeholder="A short takeaway or formula"></label>
        <label>Lesson notes<textarea name="note" maxlength="2000" rows="4" required placeholder="Add the opening notes"></textarea></label>
      </fieldset>
      <button class="btn btn-primary">${icon('plus', 17)} Create classroom</button>
    </form>`, true);
}
function importCourseDialog() {
  showDialog('Import a course', 'TUTOR WORKSPACE',
    `<p class="body-copy">Create a classroom from a LectureLoop course package. Members and learner activity stay in the original workspace.</p>
      <form class="stack-form" data-form="import-course">
        <label>Course package<input name="package" type="file" accept=".json,application/json" required></label>
        <button class="btn btn-primary">${icon('plus', 17)} Create from package</button>
      </form>`);
}
function membersDialog(id) {
  const c = directory.classrooms.find((item) => item.id === id);
  if (!c) return;
  const members = directory.profiles.filter((p) => c.memberIds.includes(p.id));
  const available = directory.profiles.filter((p) => !c.memberIds.includes(p.id));
  showDialog('Classroom members', c.title,
    `<div class="profile-list">${members.map((p) => `<div class="profile-row">${avatar(initialsFor(p.name), 'mint')}
      <div><strong>${esc(p.name)}</strong><small>${esc(p.role)}</small></div></div>`).join('')}</div>
      <form class="stack-form" data-form="members" data-id="${esc(id)}">
        <label>Add an existing member<select name="profileId"><option value="">Choose a member</option>
          ${available.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} · ${esc(p.role)}</option>`).join('')}</select></label>
        <label>Or create a profile<input name="name" maxlength="100" placeholder="Member name"></label>
        <label>New profile type<select name="role"><option value="learner">Learner</option><option value="tutor">Tutor</option></select></label>
        <button class="btn btn-primary">${icon('users', 17)} Add member</button>
      </form>`);
}
function libraryMarkup() {
  return heading('Course materials', 'Course library', 'Tutor-provided notes and lesson moments, all in one place.',
    role === 'tutor' ? `<div class="button-row">
      <a class="btn btn-secondary" href="${esc(contextUrl('/api/course-package', currentContext()))}">${icon('download', 17)} Export course</a>
      ${btn('new-chapter', 'Add chapter', 'plus')}${btn('new-resource', 'Add material', 'plus', 'primary')}</div>` : '') +
    `<div class="content-stack">
      <section class="card padded"><div class="eyebrow">COURSE MATERIALS</div><h2>Lesson notes</h2>
      <div class="resource-grid">${state.course.chapters.map((c, i) => `<article class="resource-tile">
        <div class="resource-top"><span class="resource-icon">${icon('library', 20)}</span><span class="tiny-label">CHAPTER ${String(i + 1).padStart(2, '0')}</span></div>
        <h3>${esc(c.title)}</h3><p>${esc(c.note)}</p>
        <div class="button-row"><button class="text-btn" data-action="seek" data-time="${c.start}" ${c.start > edge() ? 'disabled' : ''}>${icon('play', 15)} ${c.start > edge() ? 'Upcoming in preview' : 'Jump to ' + time(c.start)}</button>
        ${role === 'tutor' ? `<button class="text-btn" data-action="edit-chapter" data-id="${c.id}">${icon('edit', 15)} Edit notes</button>
          <button class="text-btn" data-action="draft-resource" data-id="${c.id}">${icon('spark', 15)} Draft study note</button>` : ''}</div>
      </article>`).join('')}</div></section>
      ${state.resources.length ? `<section class="card padded"><div class="eyebrow">ADDITIONAL MATERIALS</div><h2>Shared by the tutor</h2>
        <div class="resource-grid">${state.resources.map((r) => `<article class="resource-tile"><h3>${esc(r.title)}</h3><p>${esc(r.note)}</p></article>`).join('')}</div></section>` : ''}
      ${state.recordings.length ? `<section class="card padded"><div class="eyebrow">LESSON RECORDINGS</div><h2>Recording archive</h2>
        <div class="saved-list">${state.recordings.map((r) => `<div class="saved-row"><div class="event-info"><strong>${dateLabel(r.startedAt, { hour: 'numeric', minute: '2-digit' })}</strong>
        <p class="empty-note">${r.endedAt ? 'Recorded lesson' : 'Live broadcast'}</p></div>
        ${r.endedAt ? `<a class="btn btn-secondary" href="${esc(contextUrl('/api/media/file', currentContext(), { recording: r.id }))}">${icon('download', 16)} Download</a>` : ''}</div>`).join('')}</div></section>` : ''}
    </div>`;
}
function assignmentsMarkup() {
  const cards = state.assignments.map((assignment) => {
    const submissions = state.submissions.filter((s) => s.assignmentId === assignment.id);
    const own = submissions[0];
    return `<section class="card padded">
      <div class="assignment-title"><span class="resource-icon">${icon('assignment', 22)}</span><div><div class="eyebrow">COURSEWORK</div><h2>${esc(assignment.title)}</h2></div>
      <span class="status-pill">${role === 'learner' && own ? esc(own.status) : 'Open'}</span></div>
      <p class="body-copy prewrap">${esc(assignment.instructions)}</p>
      <div class="due-line">${icon('clock', 16)} Due ${dateLabel(assignment.due, { hour: 'numeric', minute: '2-digit' })}</div>
      ${role === 'tutor' ? `<button class="text-btn" data-action="edit-assignment" data-id="${esc(assignment.id)}">${icon('edit', 15)} Edit assignment</button>` : ''}
      ${role === 'learner' ? `<form class="stack-form" data-form="submission" data-id="${esc(assignment.id)}">
        <label>Your submission<textarea name="text" rows="6" maxlength="5000" required placeholder="Show your working here…">${esc(own?.text || '')}</textarea></label>
        ${own?.feedback ? `<div class="feedback-box"><strong>Tutor feedback</strong><p>${esc(own.feedback)}</p></div>` : ''}
        <button class="btn btn-primary" type="submit">${icon('send', 17)} ${own ? 'Update submission' : 'Submit assignment'}</button>
      </form>` : `<div class="review-list">
        ${submissions.length ? submissions.map((item) => `<div class="feedback-box"><strong>${esc(item.learner)} · ${esc(item.status)}</strong><p class="prewrap">${esc(item.text)}</p>
          <form class="stack-form" data-form="review" data-id="${esc(item.id)}"><label>Tutor feedback
            <textarea name="feedback" rows="4" required maxlength="1000">${esc(item.feedback || '')}</textarea></label>
            <button class="btn btn-primary">${icon('check', 17)} Save feedback</button></form></div>`).join('') :
          '<p class="empty-note">Learner submissions will appear here.</p>'}
      </div>`}
    </section>`;
  }).join('');
  return heading('Coursework', 'Assignments', 'Submit your work and follow the tutor’s feedback.',
    role === 'tutor' ? btn('edit-assignment', 'Create assignment', 'plus', 'primary') : '') +
    `<div class="content-stack">${cards || '<section class="card padded"><h2>No assignments yet</h2><p class="empty-note">Published assignments will appear here.</p></section>'}
    <section class="card padded"><div class="eyebrow">LIVE ASSESSMENT</div><h2>${esc(state.quiz.title)}</h2>
      <p class="body-copy">Tutor-authored questions with immediate marking.</p>
      ${role === 'tutor' ? btn('quiz-editor', 'Manage checkpoint', 'edit', 'primary') : btn('quiz', state.attempts.length ? 'View results' : 'Open checkpoint', 'clipboard', 'primary', state.quizOpen || state.attempts.length ? '' : 'disabled')}
    </section></div>`;
}
function eventCalendar(event) {
  const start = new Date(event.start);
  const end = new Date(start.getTime() + event.minutes * 60000);
  const compact = (d) => d.toISOString().replace(/[-:]|\.\d{3}/g, '');
  return 'https://calendar.google.com/calendar/render?action=TEMPLATE&text=' + encodeURIComponent(event.title) +
    '&dates=' + compact(start) + '/' + compact(end) + '&details=' + encodeURIComponent('LectureLoop · ' + state.course.code);
}
function calendarMarkup() {
  return heading('Schedule', 'Calendar', 'Keep lessons and deadlines alongside your own schedule.',
    `<div class="button-row">${role === 'tutor' ? btn('new-event', 'Add event', 'plus') : ''}${btn('calendar-download', 'Export calendar', 'download', 'primary')}</div>`) +
    `<section class="card padded"><div class="eyebrow">UPCOMING</div><h2>Class schedule</h2>
      <div class="event-list">${[...state.events].sort((a, b) => Date.parse(a.start) - Date.parse(b.start)).map((e) => `<article class="event-row">
        <div class="date-block"><strong>${new Date(e.start).getDate()}</strong><span>${new Date(e.start).toLocaleString(undefined, { month: 'short' }).toUpperCase()}</span></div>
        <div class="event-info"><span class="tiny-label">${esc(e.type)}</span><h3>${esc(e.title)}</h3><p>${dateLabel(e.start, { hour: 'numeric', minute: '2-digit' })} · ${e.minutes} min</p></div>
        <a class="btn btn-secondary" href="${esc(eventCalendar(e))}" target="_blank" rel="noreferrer">${icon('external', 16)} Google Calendar</a>
      </article>`).join('')}</div>
      <p class="empty-note">The calendar export works with Outlook, Apple Calendar and other calendar apps.</p>
    </section>`;
}
function insightsMarkup() {
  const totalRewinds = state.rewinds.length;
  const counts = state.course.chapters.map((c) => ({
    ...c, count: (state.sampleRewinds[c.id] || 0) + state.rewinds.filter((event) => event.chapterId === c.id).length
  }));
  const max = Math.max(1, ...counts.map((c) => c.count));
  return heading('Class activity', 'Class insights', 'A view of classroom participation and moments learners revisit.',
    role === 'tutor' ? btn('restart', 'Restart preview', 'refresh') : '') +
    `<div class="metric-grid">
      ${[['Discussion messages', state.messages.length, 'chat'], ['Quiz attempts', state.attemptHistory.length, 'clipboard'], ['Submissions', state.submissions.length, 'assignment'], ['Recorded rewinds', totalRewinds, 'rewind']].map(([label, value, glyph]) => `
        <div class="card metric"><span class="resource-icon">${icon(glyph, 20)}</span><strong>${value}</strong><span>${label}</span></div>`).join('')}
    </div>
    <section class="card padded insights-chart"><div class="eyebrow">LESSON ACTIVITY</div><h2>Revisited chapters</h2>
      <p class="body-copy">Includes illustrative classroom activity and rewinds made in this demo.</p>
      <div class="bar-list">${counts.map((c) => `<div class="bar-row"><span>${esc(c.title)}</span><div class="bar-track"><i style="width:${c.count / max * 100}%"></i></div><strong>${c.count}</strong></div>`).join('')}</div>
    </section>
    ${state.attemptHistory.length ? `<section class="card padded insights-chart"><div class="eyebrow">ASSESSMENT RECORD</div><h2>Quiz results</h2>
      <div class="saved-list">${state.attemptHistory.map((a) => `<div class="saved-row">
        <div class="event-info"><strong>${esc(a.quizTitle || state.quiz.title)}</strong><p>${esc(a.learner)} · ${dateLabel(a.at)}</p></div>
        <span class="status-pill">${a.score} / ${a.possible}</span></div>`).join('')}</div></section>` : ''}`;
}
function renderWorkspace() {
  if (!profile || !directory || (!state && view !== 'classrooms')) return;
  renderShell();
  const resumeVideo = viewer && !viewer.video.paused;
  if (viewer) viewer.video.remove();
  const content = { classrooms: classroomsMarkup, classroom: classroomMarkup, library: libraryMarkup, assignments: assignmentsMarkup, calendar: calendarMarkup, insights: insightsMarkup };
  workspace.innerHTML = content[view]();
  mountViewer();
  if (resumeVideo && viewer) viewer.video.play().catch(() => {});
  activeChapter = '';
  if (view === 'classroom') paintPlayer();
}
function renderConversation() {
  const feed = $('.feed-column');
  if (view !== 'classroom' || !feed) return renderWorkspace();
  renderShell();
  feed.innerHTML = feedMarkup();
}
function scrollConversation() {
  const feed = $('.feed-body');
  if (feed) feed.scrollTop = feed.scrollHeight;
}
function paintPlayer() {
  if (!state || view !== 'classroom' || !$('#stage')) return;
  const chapter = chapterAt(position);
  const stageKey = chapter.id + '-' + lessonPhase(chapter);
  if (activeChapter !== stageKey) {
    if (!state.media || lowData) $('#stage').innerHTML = stageMarkup();
    const card = $('.chapters-card');
    if (card) card.outerHTML = chapterMarkup();
    activeChapter = stageKey;
  }
  const scrubber = $('#scrubber');
  if (scrubber && !scrubbing) {
    scrubber.max = Math.max(1, Math.floor(edge()));
    scrubber.value = Math.floor(position);
    scrubber.style.setProperty('--progress', Math.min(100, position / Math.max(1, edge()) * 100) + '%');
  }
  if ($('#time-readout')) $('#time-readout').textContent = time(position) + ' / ' + time(edge());
  const play = $('#play-button');
  if (play && play.dataset.playing !== String(playing)) {
    play.innerHTML = icon(playing ? 'pause' : 'play', 19);
    play.setAttribute('aria-label', playing ? 'Pause preview' : 'Play preview');
    play.dataset.playing = String(playing);
  }
  const live = $('#live-button');
  if (live) live.classList.toggle('at-live', following && edge() < state.course.duration);
  const sound = $('#sound-button');
  if (sound && viewer) {
    const muted = viewer.video.muted || viewer.video.volume === 0;
    if (sound.dataset.muted !== String(muted)) {
      sound.dataset.muted = String(muted);
      sound.innerHTML = icon(muted ? 'muted' : 'volume', 19);
      sound.title = muted ? 'Unmute audio' : 'Mute audio';
      sound.setAttribute('aria-label', sound.title);
    }
  }
}
let scrubbing = false, scrubFrom = null;
function showDialog(title, subtitle, content, wide = false) {
  dialog.className = 'dialog' + (wide ? ' dialog-wide' : '');
  dialog.innerHTML = `<div class="dialog-head"><div><div class="eyebrow">${esc(subtitle)}</div><h2>${esc(title)}</h2></div>
    <button class="icon-btn" data-action="close-dialog" aria-label="Close dialog">${icon('close', 20)}</button></div><div class="dialog-body">${content}</div>`;
  if (!dialog.open) dialog.showModal();
}
function closeDialog() {
  if (dialog.open) dialog.close();
  renderWorkspace();
}
function bookmarksDialog() {
  showDialog('Saved moments', 'LESSON NAVIGATION',
    `<p class="body-copy">Save a timestamp from the lesson board to revisit it later.</p>
    <div class="saved-list">${state.bookmarks.length ? state.bookmarks.map((b) => `<div class="saved-row">
      <button class="saved-link" data-action="seek" data-time="${b.time}">${icon('play', 16)} <span><strong>${time(b.time)} · ${esc(b.title)}</strong>
      ${b.note ? `<small>${esc(b.note)}</small>` : ''}</span></button>
      <button class="icon-btn" data-action="remove-bookmark" data-id="${esc(b.id)}" aria-label="Remove saved moment">${icon('close', 16)}</button>
    </div>`).join('') : '<p class="empty-note">No saved moments yet.</p>'}</div>
    <form class="stack-form" data-form="bookmark"><label for="bookmark-note">Note for ${time(position)}</label>
      <input id="bookmark-note" name="note" maxlength="200" placeholder="Optional note">
      <button class="btn btn-primary">${icon('bookmark', 17)} Save current moment</button></form>`);
}
function quizDialog(showResults = true) {
  const attempt = state.attempts.at(-1);
  if (showResults && attempt) {
    return showDialog(state.quiz.title, 'CHECKPOINT RESULTS',
      `<div class="score-banner"><span>${icon('check', 22)}</span><div><strong>${attempt.score} / ${attempt.possible}</strong><p>Marked against the tutor’s guide</p></div></div>
      <div class="result-list">${attempt.marked.map((m, i) => `<div class="result-row"><span class="result-indicator ${m.correct ? 'correct' : ''}">${icon(m.correct ? 'check' : 'info', 16)}</span>
      <div><strong>Question ${i + 1} · ${m.correct ? 'Correct' : 'Review'}</strong><p>${esc(m.explanation)}</p></div></div>`).join('')}</div>
      ${state.quizOpen ? btn('retake-quiz', 'Try again', 'refresh') : ''}`);
  }
  if (!state.quizOpen) return notify('This checkpoint is closed.');
  showDialog(state.quiz.title, 'IN-CLASS QUIZ',
    `<p class="body-copy">${esc(state.quiz.description)}</p>
    <form class="stack-form quiz-form" data-form="quiz">
      ${state.quiz.questions.map((q, i) => `<fieldset><legend>${i + 1}. ${esc(q.text)}</legend>
        ${q.type === 'choice' ? q.options.map((option, j) => `<label class="option"><input type="radio" name="q${i}" value="${j}" required><span>${esc(option)}</span></label>`).join('') :
          `<input type="number" step="any" name="q${i}" aria-label="Answer to question ${i + 1}" required placeholder="Enter a number">`}
      </fieldset>`).join('')}
      <button class="btn btn-primary">${icon('check', 17)} Submit for marking</button>
    </form>`, true);
}
function questionFields(q, index) {
  const choice = q.type !== 'number';
  return `<fieldset data-question><legend>Question ${index + 1}</legend>
    <label>Question type<select name="type" data-change="question-type">
      <option value="choice" ${choice ? 'selected' : ''}>Multiple choice</option>
      <option value="number" ${choice ? '' : 'selected'}>Numeric answer</option></select></label>
    <label>Question<input name="text" value="${esc(q.text || '')}" required maxlength="300"></label>
    <label data-options ${choice ? '' : 'hidden'}>Options, one per line<textarea name="options" rows="4" ${choice ? 'required' : ''}>${esc((q.options || ['Option 1', 'Option 2']).join('\n'))}</textarea></label>
    <label><span data-answer-label>${choice ? 'Correct option number' : 'Correct numeric answer'}</span>
      <input name="answer" type="number" step="${choice ? '1' : 'any'}" ${choice ? 'min="1"' : ''} value="${choice ? (q.answer ?? 0) + 1 : q.answer ?? 0}" required></label>
    <label>Points<input type="number" name="points" min="1" max="10" value="${q.points || 1}" required></label>
    <label>Marking explanation<input name="explanation" value="${esc(q.explanation || '')}" maxlength="300" required></label>
    <button class="text-btn" type="button" data-action="remove-quiz-question">${icon('close', 15)} Remove question</button>
  </fieldset>`;
}
async function quizEditor() {
  const quiz = await request('/api/guide');
  showDialog('Manage checkpoint', 'TUTOR WORKSPACE',
    `<form class="stack-form quiz-form" data-form="quiz-editor">
      <label>Quiz title<input name="title" value="${esc(quiz.title)}" maxlength="100" required></label>
      <label>Instructions<input name="description" value="${esc(quiz.description)}" maxlength="250" required></label>
      <div data-question-list>${quiz.questions.map(questionFields).join('')}</div>
      <button class="btn btn-secondary" type="button" data-action="add-quiz-question">${icon('plus', 17)} Add question</button>
      <div class="button-row"><button class="btn btn-primary">${icon('live', 17)} Publish checkpoint</button>
        ${state.quizOpen ? btn('close-quiz', 'Close checkpoint', 'close') : ''}</div>
      <p class="empty-note">Publishing starts a new round. Earlier results remain in Class insights.</p>
    </form>`, true);
}
function renumberQuestions() {
  dialog.querySelectorAll('[data-question]').forEach((field, i) => { field.querySelector('legend').textContent = 'Question ' + (i + 1); });
}
async function askAssistant(question) {
  if (assistantBusy) return;
  const clean = question.trim();
  if (!clean) return;
  assistantBusy = true;
  assistantPending = clean;
  tab = 'assistant';
  if (view !== 'classroom') view = 'classroom';
  renderConversation();
  try {
    const answer = await request('/api/assistant', { question: clean, time: position });
    assistantMessages.push({ question: clean, ...answer });
    assistantMessages = assistantMessages.slice(-20);
  } finally {
    assistantBusy = false;
    assistantPending = '';
    renderConversation();
    const thread = $('.assistant-body');
    if (thread) thread.scrollTop = thread.scrollHeight;
  }
}
async function catchupDialog() {
  showDialog('Catching up…', 'LESSON RECAP', '<p class="body-copy">Gathering the tutor’s notes up to your playback position.</p>');
  try {
    const answer = await request('/api/assistant', { question: 'Summarize the lesson so far', time: position });
    if (!dialog.open) return;
    showDialog('Catch up on the lesson', 'RECAP · ' + time(position),
      `<div class="recap-box"><span class="answer-mode">${esc(answer.mode)}</span><p>${esc(answer.text)}</p></div>
        <div class="source-links">${answer.sources.map((s) => `<button data-action="seek" data-time="${s.time}">${icon('play', 13)} ${time(s.time)} · ${esc(s.title)}</button>`).join('')}</div>
        <p class="empty-note">Your playback position stays where you left it.</p>`);
  } catch (error) {
    if (dialog.open) showDialog('Recap unavailable', 'LESSON RECAP', `<p class="body-copy">${esc(error.message)}</p>`);
  }
}
function shareDialog() {
  const url = location.origin + '/?classroom=' + encodeURIComponent(classroomId);
  showDialog('Share classroom', 'CLASSROOM LINK',
    `<p class="body-copy">Copy the classroom link. Learners can open it using an enrolled local profile.</p>
      <label class="share-field">Classroom link<input id="share-url" readonly value="${esc(url)}"></label>
      <div class="button-row">${btn('copy-link', 'Copy link', 'share', 'primary')}</div>
      ${['localhost', '127.0.0.1'].includes(location.hostname) ? '<p class="empty-note">This address is local to this device. Use a reachable host address for another device.</p>' : ''}`);
}
function broadcastDialog() {
  showDialog('Start a live lesson', 'TUTOR BROADCAST',
    `<p class="body-copy">Choose a camera or screen and microphone. The lesson is recorded in this workspace for rewind and replay.</p>
      <div class="broadcast-options">
        <button class="btn btn-primary" data-action="broadcast-camera">${icon('classroom', 17)} Camera and microphone</button>
        <button class="btn btn-secondary" data-action="broadcast-screen">${icon('layers', 17)} Screen and microphone</button>
      </div>
      <p class="empty-note">Your browser will ask for the selected device permissions.</p>`);
}
async function beginBroadcast(mode) {
  if (broadcast || broadcastStarting) return;
  broadcastStarting = true;
  const context = currentContext();
  try {
    broadcast = await startBroadcast(context, mode, state.course.duration, async (error) => {
      broadcast = null;
      try {
        acceptState(await request('/api/state'));
        renderWorkspace();
      } catch {}
      notify(error ? 'Broadcast interrupted. Check the recording archive.' : 'Broadcast ended and recording saved.');
    });
    closeDialog();
    acceptState(await request('/api/state'));
    position = 0;
    following = true;
    playing = true;
    renderWorkspace();
    notify('Live broadcast started.');
  } finally {
    broadcastStarting = false;
  }
}
async function endBroadcast() {
  if (broadcast) {
    broadcast.stop();
    notify('Finishing the recording…');
    return;
  }
  if (!state.media) return;
  const response = await fetch(contextUrl('/api/media/stop', currentContext(), { recording: state.media.id }), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'The broadcast could not be ended.');
  acceptState(await request('/api/state'));
  renderWorkspace();
  notify('Broadcast ended.');
}
function resourceDialog(draft = null, chapterId = null) {
  showDialog('Add learning material', 'TUTOR WORKSPACE',
    `<form class="stack-form" data-form="resource">
      ${draft ? `<div class="feedback-box"><strong>${esc(draft.mode)}</strong><p>Review and edit this note before sharing it.</p></div>` : ''}
      <label>Import a text or Markdown file<input type="file" id="resource-file" accept=".txt,.md,text/plain,text/markdown"></label>
      <label>Material title<input name="title" maxlength="100" required placeholder="e.g. Revision notes" value="${esc(draft?.title || '')}"></label>
      <label>Notes<textarea name="note" maxlength="2000" rows="6" required placeholder="Add a short resource for the class">${esc(draft?.note || '')}</textarea></label>
      <label>Related chapter<select name="chapter">${state.course.chapters.map((c) => `<option value="${c.id}" ${c.id === chapterAt(position).id ? 'selected' : ''}>${esc(c.title)}</option>`).join('')}</select></label>
      <button class="btn btn-primary">${icon('plus', 17)} Share material</button>
    </form>`);
  if (chapterId) dialog.querySelector('[name="chapter"]').value = chapterId;
}
async function draftResource(chapterId) {
  showDialog('Drafting study note', 'TUTOR WORKSPACE', '<p class="body-copy" data-draft-wait>Preparing a note from the selected chapter…</p>');
  const marker = dialog.querySelector('[data-draft-wait]');
  try {
    const draft = await request('/api/resource-draft', { chapterId });
    if (dialog.open && marker.isConnected) resourceDialog(draft, chapterId);
  } catch (error) {
    if (dialog.open && marker.isConnected) { closeDialog(); notify(error.message); }
  }
}
function voiceDialog() {
  showDialog('Dictate a message', 'TUTOR DISCUSSION',
    `<p class="body-copy">Your browser may send audio to its speech recognition service. Review the transcript before adding it to the discussion.</p>
      <div class="stack-form"><label for="voice-text">Transcript</label><textarea id="voice-text" rows="5" maxlength="600" placeholder="Start dictation or type here"></textarea>
      <div class="button-row">${btn('voice-start', 'Start dictation', 'mic', 'primary')}${btn('voice-stop', 'Stop', 'pause')}</div>
      <p class="empty-note" id="voice-status">Microphone is off.</p>
      ${btn('voice-use', 'Add to message draft', 'check')}</div>`);
}
function startVoice() {
  if (!SpeechRecognition || recognition) return;
  recognition = new SpeechRecognition();
  recognition.lang = navigator.language || 'en-US';
  recognition.interimResults = false;
  recognition.onresult = (event) => {
    const field = $('#voice-text');
    if (field) field.value = (field.value + ' ' + event.results[event.results.length - 1][0].transcript).trim().slice(0, 600);
  };
  recognition.onerror = () => {
    if ($('#voice-status')) $('#voice-status').textContent = 'Dictation was unavailable. You can type the message instead.';
  };
  recognition.onend = () => {
    recognition = null;
    if ($('#voice-status')?.textContent === 'Listening…') $('#voice-status').textContent = 'Dictation stopped.';
  };
  try {
    recognition.start();
    $('#voice-status').textContent = 'Listening…';
  } catch {
    recognition = null;
    $('#voice-status').textContent = 'Dictation was unavailable. You can type the message instead.';
  }
}
function chapterEditor(id) {
  const chapter = state.course.chapters.find((c) => c.id === id);
  if (!chapter) return;
  showDialog('Edit lesson notes', 'TUTOR WORKSPACE',
    `<form class="stack-form" data-form="edit-chapter" data-id="${esc(id)}">
      <label>Start minute<input name="minute" type="number" min="0" max="${(state.course.duration - 1) / 60}" step="any" value="${chapter.start / 60}" ${chapter.start === 0 ? 'readonly' : ''} required></label>
      <label>Chapter title<input name="title" value="${esc(chapter.title)}" maxlength="120" required></label>
      <label>Board heading<input name="heading" value="${esc(chapter.heading)}" maxlength="120" required></label>
      <label>Board formula or key phrase<input name="formula" value="${esc(chapter.formula)}" maxlength="120" required></label>
      <label>Lesson notes<textarea name="note" rows="6" maxlength="2000" required>${esc(chapter.note)}</textarea></label>
      <button class="btn btn-primary">${icon('check', 17)} Save lesson notes</button>
    </form>`);
}
function newChapterDialog() {
  const last = state.course.chapters.at(-1).start;
  showDialog('Add lesson chapter', 'TUTOR WORKSPACE',
    `<form class="stack-form" data-form="new-chapter">
      <label>Start minute<input type="number" name="minute" min="0" max="${(state.course.duration - 1) / 60}" step="any" value="${Math.min(last / 60 + 1, state.course.duration / 60 - 1)}" required></label>
      <label>Chapter title<input name="title" maxlength="120" required></label>
      <label>Board heading<input name="heading" maxlength="120" required></label>
      <label>Key idea or formula<input name="formula" maxlength="120" required></label>
      <label>Lesson notes<textarea name="note" rows="6" maxlength="2000" required></textarea></label>
      <button class="btn btn-primary">${icon('plus', 17)} Add chapter</button>
    </form>`);
}
function newEventDialog() {
  const now = new Date(Date.now() + 3600000);
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  showDialog('Add calendar event', 'TUTOR WORKSPACE',
    `<form class="stack-form" data-form="new-event">
      <label>Event title<input name="title" maxlength="120" required></label>
      <label>Type<select name="type"><option>Lesson</option><option>Meeting</option><option>Deadline</option></select></label>
      <label>Start<input name="start" type="datetime-local" value="${local}" required></label>
      <label>Duration in minutes<input name="minutes" type="number" min="1" max="1440" value="60" required></label>
      <button class="btn btn-primary">${icon('plus', 17)} Add event</button>
    </form>`);
}
function assignmentEditor(id) {
  const a = state.assignments.find((item) => item.id === id) || { title: '', instructions: '', due: new Date(Date.now() + 86400000).toISOString() };
  const due = new Date(a.due);
  const localDue = new Date(due.getTime() - due.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  showDialog('Edit assignment', 'TUTOR WORKSPACE',
    `<form class="stack-form" data-form="edit-assignment" data-id="${esc(a.id || '')}">
      <label>Title<input name="title" value="${esc(a.title)}" maxlength="100" required></label>
      <label>Instructions<textarea name="instructions" rows="5" maxlength="3000" required>${esc(a.instructions)}</textarea></label>
      <label>Due date and time<input name="due" type="datetime-local" value="${localDue}" required></label>
      <button class="btn btn-primary">${icon('check', 17)} Publish changes</button>
    </form>`);
}
function attendanceDialog() {
  const checked = state.attendance.some((a) => a.actorId === profile.id);
  const previous = state.attendanceHistory.filter((a) => a.sessionId !== state.sessionId);
  showDialog('Class attendance', 'LESSON CHECK-IN',
    `<p class="body-copy">${state.attendance.length} learner${state.attendance.length === 1 ? '' : 's'} checked in to this session.</p>
      <div class="saved-list">${state.attendance.map((a) => `<div class="saved-row">
        ${avatar(a.name.split(' ').map((n) => n[0]).join('').slice(0, 2), 'mint')}
        <span><strong>${esc(a.name)}</strong><small class="attendance-time">${clockLabel(a.at)}${a.sample ? ' · Sample' : ''}</small></span>
      </div>`).join('')}</div>
      ${role === 'learner' ? (checked ? '<div class="feedback-box">You are checked in.</div>' : state.live
        ? btn('check-in', 'Check in to class', 'check', 'primary') : '<p class="empty-note">Check-in is closed for this session.</p>') : ''}
      ${previous.length ? `<h3>Earlier sessions</h3><div class="saved-list">${previous.slice().reverse().map((a) =>
        `<div class="saved-row"><span><strong>${esc(a.name)}</strong><small>${dateLabel(a.at, { hour: 'numeric', minute: '2-digit' })}</small></span></div>`).join('')}</div>` : ''}`);
}
async function notificationsDialog() {
  const notifications = state.notifications.filter((n) => n.audience === role).slice().reverse();
  showDialog('Notifications', 'CLASSROOM ALERTS',
    `<div class="saved-list">${notifications.length ? notifications.map((n) => `<article class="notification-row">
      <strong>${esc(n.title)}</strong><p>${esc(n.text)}</p><small>${dateLabel(n.at, { hour: 'numeric', minute: '2-digit' })}</small>
    </article>`).join('') : '<p class="empty-note">No alerts for this view yet.</p>'}</div>
    ${btn('refresh-notifications', 'Refresh alerts', 'refresh')}`);
  if (notifications.some((n) => !state.readNotifications[role].includes(n.id))) {
    await act('readNotifications');
    renderShell();
  }
}
function downloadCalendar() {
  const compact = (d) => new Date(d).toISOString().replace(/[-:]|\.\d{3}/g, '');
  const escapeIcs = (s) => String(s).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//LectureLoop//Classroom//EN'];
  for (const e of state.events) {
    lines.push('BEGIN:VEVENT', 'UID:' + e.id + '@lectureloop.demo', 'DTSTAMP:' + compact(Date.now()),
      'DTSTART:' + compact(e.start), 'DTEND:' + compact(new Date(e.start).getTime() + e.minutes * 60000),
      'SUMMARY:' + escapeIcs(e.title), 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  const url = URL.createObjectURL(new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/calendar' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'lectureloop-calendar.ics';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  notify('Calendar export downloaded.');
}
function seek(target) {
  const before = position;
  position = Math.max(0, Math.min(edge(), Number(target) || 0));
  following = false;
  playing = true;
  lastTick = performance.now();
  if (viewer && state.media) viewer.seek(position);
  if (before - position > 2) act('rewind', { time: position }).catch((e) => notify(e.message));
  view = 'classroom';
  if (dialog.open) dialog.close();
  renderWorkspace();
}
async function handleAction(el) {
  const action = el.dataset.action;
  switch (action) {
    case 'toggle-role':
      if (!roleMenu) await refreshDirectory();
      roleMenu = !roleMenu;
      renderShell();
      break;
    case 'set-profile':
      await selectProfile(el.dataset.id);
      notify('Local profile switched.');
      break;
    case 'new-profile': roleMenu = false; renderShell(); newProfileDialog(); break;
    case 'new-classroom': newClassroomDialog(); break;
    case 'import-course': importCourseDialog(); break;
    case 'manage-members': membersDialog(el.dataset.id); break;
    case 'open-classroom':
      await loadClassroom(el.dataset.id);
      view = 'classroom';
      tab = 'discussion';
      renderWorkspace();
      window.scrollTo({ top: 0, behavior: 'instant' });
      break;
    case 'toggle-data':
      lowData = !lowData;
      try { localStorage.setItem('lectureloop-data-saver', String(lowData)); } catch {}
      connectUpdates();
      renderWorkspace();
      if (!lowData) refresh();
      notify(lowData ? 'Text-first data saver enabled.' : 'Data saver disabled.');
      break;
    case 'play':
      if (viewer && state.media) { viewer.toggle(); break; }
      playing = !playing;
      following = false;
      lastTick = performance.now();
      paintPlayer();
      break;
    case 'rewind': seek(position - 15); break;
    case 'sound': viewer?.toggleSound(); paintPlayer(); break;
    case 'go-live':
      if (viewer && state.media) { viewer.goLive(); break; }
      position = edge();
      following = true;
      playing = true;
      lastTick = performance.now();
      paintPlayer();
      break;
    case 'seek': seek(el.dataset.time); break;
    case 'bookmark':
      await act('bookmark', { time: position });
      notify('Saved moment at ' + time(position) + '.');
      break;
    case 'bookmarks': bookmarksDialog(); break;
    case 'remove-bookmark':
      await act('removeBookmark', { id: el.dataset.id });
      bookmarksDialog();
      break;
    case 'tab-discussion': tab = 'discussion'; renderConversation(); break;
    case 'tab-direct': tab = 'direct'; renderConversation(); break;
    case 'flag-message':
      await act('flagMessage', { id: el.dataset.id });
      renderConversation();
      notify('Message flagged for tutor review.');
      break;
    case 'approve-message':
    case 'moderate-message':
      await act('moderateMessage', { id: el.dataset.id, hidden: action === 'moderate-message' && el.dataset.hidden === 'true' });
      renderConversation();
      notify('Discussion review saved.');
      break;
    case 'tab-assistant': tab = 'assistant'; renderConversation(); break;
    case 'ask-suggestion': await askAssistant(el.dataset.question); break;
    case 'catchup': await catchupDialog(); break;
    case 'broadcast-open': broadcastDialog(); break;
    case 'broadcast-camera': await beginBroadcast('camera'); break;
    case 'broadcast-screen': await beginBroadcast('screen'); break;
    case 'broadcast-end': await endBroadcast(); break;
    case 'attendance': attendanceDialog(); break;
    case 'check-in':
      await act('checkIn');
      attendanceDialog();
      renderShell();
      notify('Attendance recorded.');
      break;
    case 'notifications': await notificationsDialog(); break;
    case 'refresh-notifications':
      acceptState(await request('/api/state'));
      renderShell();
      await notificationsDialog();
      break;
    case 'share': shareDialog(); break;
    case 'copy-link':
      try {
        await navigator.clipboard.writeText($('#share-url').value);
        closeDialog();
        notify('Classroom link copied.');
      } catch {
        $('#share-url').focus();
        $('#share-url').select();
        notify('Link selected. Copy it with your keyboard.');
      }
      break;
    case 'quiz': quizDialog(); break;
    case 'retake-quiz': quizDialog(false); break;
    case 'quiz-editor': await quizEditor(); break;
    case 'add-quiz-question': {
      const list = dialog.querySelector('[data-question-list]');
      const count = list.querySelectorAll('[data-question]').length;
      if (count >= 30) return notify('A checkpoint can contain up to 30 questions.');
      list.insertAdjacentHTML('beforeend', questionFields({ type: 'choice', text: '', options: ['Option 1', 'Option 2'], answer: 0, points: 1 }, count));
      list.lastElementChild.querySelector('[name="text"]').focus();
      break;
    }
    case 'remove-quiz-question': {
      const list = dialog.querySelector('[data-question-list]');
      if (list.querySelectorAll('[data-question]').length <= 1) return notify('Keep at least one question.');
      el.closest('[data-question]').remove();
      renumberQuestions();
      break;
    }
    case 'close-quiz':
      await act('closeQuiz');
      closeDialog();
      notify('Checkpoint closed.');
      break;
    case 'new-resource': resourceDialog(); break;
    case 'draft-resource': await draftResource(el.dataset.id); break;
    case 'new-chapter': newChapterDialog(); break;
    case 'new-event': newEventDialog(); break;
    case 'edit-chapter': chapterEditor(el.dataset.id); break;
    case 'edit-assignment': assignmentEditor(el.dataset.id); break;
    case 'voice': voiceDialog(); break;
    case 'voice-start': startVoice(); break;
    case 'voice-stop': recognition?.stop(); break;
    case 'voice-use': {
      const text = $('#voice-text').value.trim();
      if (!text) return notify('Add a transcript first.');
      dialog.addEventListener('close', () => {
        const field = $('#message-input');
        if (field) { field.value = text; field.focus(); }
      }, { once: true });
      closeDialog();
      break;
    }
    case 'calendar-download': downloadCalendar(); break;
    case 'restart':
      await act('restart');
      position = edge();
      following = true;
      playing = true;
      lastTick = performance.now();
      renderWorkspace();
      notify('Lesson preview restarted.');
      break;
    case 'close-dialog': closeDialog(); break;
  }
}
document.addEventListener('click', async (event) => {
  const navItem = event.target.closest('[data-view]');
  if (navItem) {
    if (!state && navItem.dataset.view !== 'classrooms') return notify('Open a classroom first.');
    if (navItem.dataset.view === 'classrooms') {
      try { await refreshDirectory(); } catch (error) { return notify(error.message); }
    }
    view = navItem.dataset.view;
    roleMenu = false;
    renderWorkspace();
    window.scrollTo({ top: 0, behavior: 'instant' });
    return;
  }
  const action = event.target.closest('[data-action]');
  if (action && !action.disabled) {
    try { await handleAction(action); } catch (error) { notify(error.message); }
  } else if (roleMenu && !event.target.closest('.role-wrap, .profile')) {
    roleMenu = false;
    renderShell();
  }
});
document.addEventListener('submit', async (event) => {
  const form = event.target.closest('[data-form]');
  if (!form) return;
  event.preventDefault();
  const data = new FormData(form);
  const submit = form.querySelector('button[type="submit"], button:not([type]):not([data-action])');
  if (submit) submit.disabled = true;
  try {
    switch (form.dataset.form) {
      case 'message':
        await act('message', { text: data.get('text') });
        renderConversation();
        scrollConversation();
        if ($('#message-input')) $('#message-input').focus();
        break;
      case 'direct':
        await act('directMessage', { text: data.get('text'), learnerId: role === 'tutor' ? directPeerId : profile.id,
          tutorId: role === 'tutor' ? profile.id : directPeerId });
        renderConversation();
        scrollConversation();
        if ($('#direct-input')) $('#direct-input').focus();
        break;
      case 'assistant': await askAssistant(String(data.get('question') || '')); break;
      case 'bookmark':
        await act('bookmark', { time: position, note: data.get('note') });
        closeDialog();
        notify('Moment saved.');
        break;
      case 'quiz': {
        const answers = state.quiz.questions.map((q, i) => data.get('q' + i));
        await act('submitQuiz', { answers });
        renderWorkspace();
        quizDialog();
        break;
      }
      case 'quiz-editor': {
        const questions = [...form.querySelectorAll('[data-question]')].map((field) => {
          const get = (name) => field.querySelector('[name="' + name + '"]').value;
          const type = get('type');
          return {
            type, text: get('text'), points: Number(get('points')),
            answer: Number(get('answer')) - (type === 'choice' ? 1 : 0),
            explanation: get('explanation'),
            ...(type === 'choice' ? { options: get('options').split('\n').map((s) => s.trim()).filter(Boolean) } : {})
          };
        });
        await act('launchQuiz', { quiz: { title: data.get('title'), description: data.get('description'), questions } });
        closeDialog();
        notify('Checkpoint published to the classroom.');
        break;
      }
      case 'submission':
        await act('submission', { assignmentId: form.dataset.id, text: data.get('text') });
        renderWorkspace();
        notify('Assignment submitted.');
        break;
      case 'review':
        await act('reviewSubmission', { id: form.dataset.id, feedback: data.get('feedback') });
        renderWorkspace();
        notify('Tutor feedback saved.');
        break;
      case 'resource':
        await act('resource', { title: data.get('title'), note: data.get('note'), chapter: data.get('chapter') });
        closeDialog();
        notify('Learning material shared.');
        break;
      case 'edit-chapter':
        await act('editChapter', { id: form.dataset.id, start: Math.round(Number(data.get('minute')) * 60),
          title: data.get('title'), heading: data.get('heading'), formula: data.get('formula'), note: data.get('note') });
        closeDialog();
        notify('Lesson notes updated.');
        break;
      case 'edit-assignment':
        await act('editAssignment', { id: form.dataset.id || undefined, title: data.get('title'), instructions: data.get('instructions'), due: new Date(data.get('due')).toISOString() });
        closeDialog();
        notify('Assignment published and calendar updated.');
        break;
      case 'new-profile': {
        const created = await request('/api/profiles', { name: data.get('name'), role: data.get('role') });
        await refreshDirectory();
        closeDialog();
        await selectProfile(created.id);
        notify('Local profile created.');
        break;
      }
      case 'new-classroom': {
        const values = Object.fromEntries(data);
        const created = await request('/api/classrooms', { ...values, actorId: profile.id });
        await refreshDirectory();
        await loadClassroom(created.id);
        view = 'classroom';
        closeDialog();
        notify('Classroom created.');
        break;
      }
      case 'import-course': {
        const file = data.get('package');
        if (!file?.size || file.size > 1024 * 1024) throw new Error('Choose a JSON course package under 1 MB.');
        let pkg;
        try { pkg = JSON.parse(await file.text()); }
        catch { throw new Error('The selected file is not valid JSON.'); }
        const created = await request('/api/classrooms/import', { actorId: profile.id, package: pkg });
        await refreshDirectory();
        await loadClassroom(created.id);
        view = 'classroom';
        closeDialog();
        notify('Course package imported.');
        break;
      }
      case 'members': {
        let memberId = data.get('profileId');
        if (String(data.get('name') || '').trim()) {
          memberId = (await request('/api/profiles', { name: data.get('name'), role: data.get('role') })).id;
        }
        if (!memberId) throw new Error('Choose or create a member.');
        await request('/api/classrooms/' + encodeURIComponent(form.dataset.id) + '/members', { actorId: profile.id, profileId: memberId });
        await refreshDirectory();
        if (classroomId === form.dataset.id) acceptState(await request('/api/state'));
        membersDialog(form.dataset.id);
        notify('Member added to the classroom.');
        break;
      }
      case 'new-chapter':
        await act('addChapter', { start: Math.round(Number(data.get('minute')) * 60), title: data.get('title'),
          heading: data.get('heading'), formula: data.get('formula'), note: data.get('note') });
        closeDialog();
        notify('Lesson chapter added.');
        break;
      case 'new-event':
        await act('addEvent', { title: data.get('title'), eventType: data.get('type'),
          start: new Date(data.get('start')).toISOString(), minutes: Number(data.get('minutes')) });
        closeDialog();
        notify('Calendar event added.');
        break;
    }
  } catch (error) {
    notify(error.message);
  } finally {
    if (submit && submit.isConnected) submit.disabled = false;
  }
});
document.addEventListener('input', (event) => {
  if (event.target.id !== 'scrubber') return;
  if (!scrubbing) scrubFrom = position;
  scrubbing = true;
  position = Number(event.target.value);
  following = false;
  paintPlayer();
});
document.addEventListener('change', (event) => {
  if (event.target.dataset.change === 'question-type') {
    const field = event.target.closest('[data-question]');
    const choice = event.target.value === 'choice';
    const options = field.querySelector('[data-options]');
    const answer = field.querySelector('[name="answer"]');
    options.hidden = !choice;
    options.querySelector('textarea').required = choice;
    answer.step = choice ? '1' : 'any';
    if (choice) {
      answer.min = '1';
      if (Number(answer.value) < 1) answer.value = '1';
    } else answer.removeAttribute('min');
    field.querySelector('[data-answer-label]').textContent = choice ? 'Correct option number' : 'Correct numeric answer';
    return;
  }
  if (event.target.dataset.change === 'direct-peer') {
    directPeerId = event.target.value;
    renderWorkspace();
    return;
  }
  if (event.target.id === 'resource-file') {
    const file = event.target.files[0];
    if (!file) return;
    file.text().then((text) => {
      const form = event.target.form;
      if (!form) return;
      form.elements.title.value ||= file.name.replace(/\.[^.]+$/, '').slice(0, 100);
      form.elements.note.value = text.slice(0, 2000);
      if (text.length > 2000) notify('Imported the first 2,000 characters.');
    }).catch(() => notify('This file could not be read.'));
    return;
  }
  if (event.target.id !== 'scrubber') return;
  const before = scrubFrom;
  scrubbing = false;
  scrubFrom = null;
  playing = true;
  lastTick = performance.now();
  if (viewer && state.media) viewer.seek(position);
  if (before !== null && before - position > 2) act('rewind', { time: position }).catch((e) => notify(e.message));
  paintPlayer();
});
dialog.addEventListener('click', (event) => {
  if (event.target === dialog) closeDialog();
});
dialog.addEventListener('close', () => {
  if (recognition) recognition.abort();
  renderWorkspace();
  if (!lowData) refresh();
});
async function refresh() {
  const focused = document.activeElement;
  const composer = focused?.matches('.compose input');
  if (!state || lowData || document.hidden || dialog.open || roleMenu ||
    (focused?.matches('input, textarea, select') && !composer)) return;
  try {
    const next = await request('/api/state');
    const changed = signature(next) !== lastSignature;
    const previousMedia = state.media?.id;
    const previousCourse = JSON.stringify(state.course);
    const previousLive = state.live;
    const draft = composer ? { id: focused.id, value: focused.value, start: focused.selectionStart, end: focused.selectionEnd } : null;
    acceptState(next);
    directPeerId ||= role === 'tutor' ? state.members.find((m) => m.role === 'learner')?.id : state.course.tutorId;
    if (previousMedia !== next.media?.id) {
      releaseViewer();
      position = next.media ? 0 : edge();
      following = !next.media?.endedAt;
      playing = true;
    }
    if (changed) {
      const feed = $('.feed-body');
      const oldTop = feed?.scrollTop || 0;
      const nearEnd = feed && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 30;
      if (view === 'classroom' && previousMedia === next.media?.id && previousLive === next.live &&
        previousCourse === JSON.stringify(next.course)) renderConversation();
      else renderWorkspace();
      const updated = $('.feed-body');
      if (updated) updated.scrollTop = nearEnd ? updated.scrollHeight : oldTop;
      if (draft) {
        const input = document.getElementById(draft.id);
        if (input) {
          input.value = draft.value;
          input.focus({ preventScroll: true });
          input.setSelectionRange(draft.start, draft.end);
        }
      }
    }
  } catch {}
}
setInterval(() => {
  const now = performance.now();
  const elapsed = Math.min(1, (now - lastTick) / 1000);
  lastTick = now;
  if (!state) return;
  if (state.live && edge() >= state.course.duration) {
    state.live = false;
    edgeBase = state.course.duration;
    renderWorkspace();
  }
  if (playing && !scrubbing && !viewer) position = following ? edge() : Math.min(edge(), position + elapsed);
  if (position >= state.course.duration) playing = false;
  paintPlayer();
  if (now - lastPoll > 15000) {
    lastPoll = now;
    refresh();
  }
}, 250);
try {
  await refreshDirectory();
  let savedProfile, savedClass;
  try {
    savedProfile = sessionStorage.getItem('lectureloop-profile') ||
      (localStorage.getItem('lectureloop-role') === 'tutor' ? 'tutor-amara' : 'learner-maya');
    savedClass = sessionStorage.getItem('lectureloop-classroom');
  } catch {}
  profile = directory.profiles.find((p) => p.id === savedProfile) || directory.profiles[0];
  role = profile.role;
  const requested = new URL(location.href).searchParams.get('classroom') || savedClass;
  const available = directory.classrooms.filter((c) => c.memberIds.includes(profile.id));
  const selected = available.find((c) => c.id === requested) || (!requested ? available[0] : null);
  if (selected) await loadClassroom(selected.id);
  else {
    view = 'classrooms';
    if (requested) notify('Choose an enrolled profile to open the shared classroom.');
  }
  renderWorkspace();
} catch (error) {
  workspace.innerHTML = `<div class="card padded"><h1>Classroom unavailable</h1><p>${esc(error.message)}</p><p>Start the LectureLoop server and reload this page.</p></div>`;
}
