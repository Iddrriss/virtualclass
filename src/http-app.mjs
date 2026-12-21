import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { ClassroomStore } from './classroom-store.mjs';
import { createClassroomService, cleanQuiz } from './classroom-service.mjs';
import { importCoursePackage } from './course-package.mjs';
import { MediaHub } from './media-hub.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const dataDir = process.env.LECTURELOOP_DATA_DIR || path.join(root, '.lectureloop');
const store = new ClassroomStore(dataDir);
store.bootstrap(path.join(dataDir, 'classroom.json'));
const media = new MediaHub(store.db);
const runtimes = new Map();
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function runtime(id) {
  if (!runtimes.has(id)) {
    const { course, state } = store.load(id);
    const service = createClassroomService({ course, state, getMembers: () => store.members(id),
      getRecording: () => media.current(id),
      persist: () => { store.save(course, state); media.changed(id); } });
    runtimes.set(id, service);
  }
  return runtimes.get(id);
}
function present(id, state) {
  return { ...state, recordings: media.list(id) };
}
function selectedActor(url, id) {
  const actor = store.members(id).find((member) => member.id === url.searchParams.get('actor'));
  if (!actor) throw new Error('Choose a member of this classroom.');
  return actor;
}
function workspace() {
  return { profiles: store.profiles(), classrooms: store.classrooms() };
}
function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
async function readJson(req, limit = 64000) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new Error('Request is too large.');
  }
  return JSON.parse(body || '{}');
}
async function readSegment(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 8 * 1024 * 1024) throw new Error('Recording segment is too large.');
    chunks.push(chunk);
  }
  if (!length) throw new Error('Recording segment is empty.');
  return Buffer.concat(chunks);
}
function required(value, label, max) {
  const text = String(value || '').trim().slice(0, max);
  if (!text) throw new Error('Provide ' + label + '.');
  return text;
}
function createClassroom(body) {
  const tutor = store.profile(body.actorId || '');
  if (!tutor || tutor.role !== 'tutor') throw new Error('Choose a tutor profile to create a classroom.');
  const minutes = Number(body.minutes);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 240) throw new Error('Choose a duration from 5 to 240 minutes.');
  const course = {
    id: randomUUID(), tutorId: tutor.id, tutor: tutor.name,
    code: required(body.code, 'a course code', 30), title: required(body.title, 'a classroom name', 100),
    section: required(body.section, 'a section name', 60), duration: minutes * 60, initialEdge: 0,
    chapters: [{ id: randomUUID(), start: 0, title: required(body.chapterTitle, 'an opening chapter title', 120),
      heading: required(body.heading, 'a board heading', 120), formula: required(body.formula, 'a key idea', 120),
      note: required(body.note, 'opening lesson notes', 2000), narration: '' }]
  };
  const questions = [1, 2, 3].map((n) => ({
    id: 'q' + n, type: n === 3 ? 'number' : 'choice', text: '', points: 1,
    ...(n === 3 ? { answer: 0 } : { options: ['Option 1', 'Option 2'], answer: 0 }),
    explanation: ''
  }));
  const state = { sessionStart: 0, quizOpen: false, quiz: { title: 'Class checkpoint', description: 'Complete the tutor’s questions.', questions },
    assignments: [], messages: [], directMessages: [], bookmarks: [], attempts: [], rewinds: [],
    submissions: [], resources: [], attendance: [], notifications: [], events: [], readNotifications: {}, sampleRewinds: {} };
  return store.createClassroom(course, state, tutor.id);
}

export function startServer() {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const route = url.pathname;
      if (route === '/api/workspace' && req.method === 'GET') return send(res, 200, workspace());
      if (route === '/api/profiles' && req.method === 'POST') {
        const body = await readJson(req);
        return send(res, 201, store.createProfile(body.name, body.role));
      }
      if (route === '/api/classrooms' && req.method === 'POST') {
        const id = createClassroom(await readJson(req));
        return send(res, 201, { id });
      }
      if (route === '/api/classrooms/import' && req.method === 'POST') {
        const body = await readJson(req, 1024 * 1024);
        const tutor = store.profile(body.actorId || '');
        if (!tutor || tutor.role !== 'tutor') throw new Error('Choose a tutor profile to import a course.');
        const { course, state } = importCoursePackage(body.package, tutor, cleanQuiz);
        const id = store.createClassroom(course, state, tutor.id);
        return send(res, 201, { id });
      }
      const memberRoute = route.match(/^\/api\/classrooms\/([^/]+)\/members$/);
      if (memberRoute && req.method === 'POST') {
        const body = await readJson(req);
        const classroom = store.classrooms().find((c) => c.id === memberRoute[1]);
        const member = store.profile(body.profileId || '');
        if (!classroom || classroom.tutorId !== body.actorId || !member) throw new Error('Choose the lead tutor and a member profile.');
        store.addMember(classroom.id, member.id);
        media.changed(classroom.id);
        return send(res, 200, workspace());
      }
      if (route.startsWith('/api/media/') || route === '/api/updates') {
        const id = url.searchParams.get('classroom') || '';
        const actor = selectedActor(url, id);
        const recordingId = url.searchParams.get('recording') || '';
        if (route === '/api/updates' && req.method === 'GET') return media.updates(res, id);
        if (route === '/api/media/feed' && req.method === 'GET') {
          const after = Number(req.headers['last-event-id'] ?? -1);
          return media.feed(res, id, recordingId, Number.isInteger(after) ? after : -1);
        }
        if (route === '/api/media/file' && req.method === 'GET') return media.file(res, id, recordingId, url.searchParams.get('inline') === '1');
        if (actor.role !== 'tutor') throw new Error('Choose the tutor workspace to broadcast.');
        if (route === '/api/media/start' && req.method === 'POST') {
          const body = await readJson(req);
          return send(res, 201, media.begin(id, String(body.mime || '')));
        }
        if (route === '/api/media/segment' && req.method === 'POST') {
          const bytes = await readSegment(req);
          media.append(id, recordingId, Number(url.searchParams.get('sequence')), bytes);
          return send(res, 200, { received: true });
        }
        if (route === '/api/media/stop' && req.method === 'POST') {
          media.finish(id, recordingId);
          return send(res, 200, { ended: true });
        }
        return send(res, 405, { error: 'Method not available.' });
      }
      if (['/api/state', '/api/guide', '/api/action', '/api/assistant', '/api/course-package', '/api/resource-draft'].includes(route)) {
        const id = url.searchParams.get('classroom') || '';
        const actor = selectedActor(url, id);
        const service = runtime(id);
        if (route === '/api/course-package' && req.method === 'GET') {
          if (actor.role !== 'tutor') throw new Error('Choose a tutor workspace to export a course.');
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': 'attachment; filename="lectureloop-course.json"', 'Cache-Control': 'no-store' });
          return res.end(JSON.stringify(service.exportPackage(), null, 2));
        }
        if (route === '/api/state' && req.method === 'GET') return send(res, 200, present(id, service.publicState(actor)));
        if (route === '/api/guide' && req.method === 'GET') {
          if (actor.role !== 'tutor') throw new Error('Choose the tutor workspace to edit the marking guide.');
          return send(res, 200, service.guide());
        }
        if (route === '/api/resource-draft' && req.method === 'POST') {
          if (actor.role !== 'tutor') throw new Error('Choose a tutor workspace to draft a study note.');
          const body = await readJson(req);
          return send(res, 200, await service.draftResource(body.chapterId));
        }
        if (route === '/api/action' && req.method === 'POST') {
          const body = await readJson(req);
          if (body.type === 'restart') {
            if (actor.role !== 'tutor') throw new Error('Choose the tutor workspace to restart.');
            media.deactivate(id);
          }
          return send(res, 200, present(id, await service.action(body, actor)));
        }
        if (route === '/api/assistant' && req.method === 'POST') {
          const body = await readJson(req);
          const question = required(body.question, 'a question', 600);
          const time = Math.max(0, Math.min(service.edge(), Number(body.time) || 0));
          return send(res, 200, await service.assistant(question, time));
        }
        return send(res, 405, { error: 'Method not available.' });
      }
      if (route.startsWith('/api/')) return send(res, 404, { error: 'Not found.' });
      const requested = route === '/' ? 'index.html' : decodeURIComponent(route.slice(1));
      const file = path.resolve(publicDir, requested);
      if (!file.startsWith(publicDir + path.sep)) return send(res, 404, { error: 'Not found.' });
      const contents = await readFile(file);
      res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });
      res.end(contents);
    } catch (error) {
      if (error.code === 'ENOENT') return send(res, 404, { error: 'Not found.' });
      send(res, 400, { error: error.message || 'Something went wrong.' });
    }
  });
  const port = Number(process.env.PORT || 3000);
  server.listen(port, process.env.HOST || '127.0.0.1', () => console.log('LectureLoop is available at http://localhost:' + port));
  return server;
}
