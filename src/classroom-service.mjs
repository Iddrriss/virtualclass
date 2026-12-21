import { randomUUID } from 'node:crypto';
import { defaultQuiz } from './fixtures.mjs';
import { coursePackage } from './course-package.mjs';

export function cleanQuiz(quiz) {
  if (!quiz || typeof quiz.title !== 'string' || !Array.isArray(quiz.questions) || quiz.questions.length < 1 || quiz.questions.length > 30) {
    throw new Error('Provide a title and between 1 and 30 questions.');
  }
  return {
    title: quiz.title.trim().slice(0, 100) || 'Classroom checkpoint',
    description: String(quiz.description || defaultQuiz.description).slice(0, 250),
    questions: quiz.questions.map((q, i) => {
      const text = String(q.text || '').trim().slice(0, 300);
      if (!text) throw new Error('Each question needs text.');
      const type = q.type === 'number' ? 'number' : 'choice';
      const answer = Number(q.answer);
      const points = Math.max(1, Math.min(10, Number(q.points) || 1));
      const options = type === 'choice' ? (q.options || []).map((v) => String(v).trim().slice(0, 120)) : undefined;
      if (!Number.isFinite(answer) || (type === 'choice' && (!options || options.length < 2 || options.length > 10 || options.some((v) => !v) || !Number.isInteger(answer) || answer < 0 || answer >= options.length))) throw new Error('Check each marking guide.');
      return { id: 'q' + (i + 1), type, text, ...(options ? { options } : {}), answer, points, explanation: String(q.explanation || 'Matched against the tutor’s marking guide.').slice(0, 300) };
    })
  };
}
export function createClassroomService({ course, state, persist, getMembers, getRecording }) {
function edge() {
  const recording = getRecording();
  if (recording) return Math.min(course.duration, Math.max(0, ((recording.endedAt || Date.now()) - recording.startedAt) / 1000));
  if (!state.sessionStart) return 0;
  return Math.min(course.duration, course.initialEdge + (Date.now() - state.sessionStart) / 1000);
}
function sessionId() {
  return getRecording()?.id || (state.sessionStart ? 'preview-' + state.sessionStart : null);
}
function publicState(actor) {
  const recording = getRecording();
  const questions = state.quiz.questions.map(({ answer, explanation, ...question }) => question);
  const tutor = actor.role === 'tutor';
  const attempts = state.attempts.filter((a) => tutor || a.actorId === actor.id);
  const notifications = state.notifications.filter((n) => n.audience === actor.role && (!n.recipientId || n.recipientId === actor.id));
  return {
    course, actor, members: getMembers(), edge: edge(), started: Boolean(recording || state.sessionStart),
    live: recording ? !recording.endedAt && edge() < course.duration : Boolean(state.sessionStart) && edge() < course.duration,
    media: recording,
    quiz: { id: state.quiz.id, title: state.quiz.title, description: state.quiz.description, questions },
    quizOpen: state.quizOpen, messages: state.messages.filter((m) => tutor || !m.hidden),
    bookmarks: state.bookmarks.filter((b) => b.actorId === actor.id),
    attempts: attempts.filter((a) => (a.quizId || 'initial') === (state.quiz.id || 'initial')),
    attemptHistory: attempts,
    rewinds: state.rewinds, submissions: state.submissions.filter((s) => tutor || s.actorId === actor.id),
    resources: state.resources, events: state.events,
    sessionId: sessionId(),
    attendance: state.attendance.filter((a) => a.sessionId === sessionId()),
    attendanceHistory: state.attendance.filter((a) => tutor || a.actorId === actor.id), notifications,
    readNotifications: { [actor.role]: state.readNotifications[actor.id] || [] },
    assignments: state.assignments,
    directMessages: state.directMessages.filter((m) => tutor
      ? (m.tutorId || (m.role === 'tutor' ? m.actorId : course.tutorId)) === actor.id
      : m.learnerId === actor.id),
    sampleRewinds: state.sampleRewinds || {}
  };
}
function chapterAt(time) {
  return [...course.chapters].reverse().find((item) => item.start <= time) || course.chapters[0];
}
function announce(audience, title, text, recipientId = null) {
  state.notifications.push({ id: randomUUID(), audience, title, text, recipientId, at: Date.now() });
}
async function reviewMessage(message) {
  if (!process.env.OPENAI_API_KEY || process.env.OPENAI_MODERATION !== '1') return;
  try {
    const response = await fetch('https://api.openai.com/v1/moderations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.OPENAI_API_KEY },
      body: JSON.stringify({ model: 'omni-moderation-latest', input: message.text }),
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) return;
    const result = await response.json();
    if (result.results?.[0]?.flagged && state.messages.includes(message)) {
      message.flagged = 'AI review';
      announce('tutor', 'Discussion review requested', 'A message was flagged for tutor review.');
      await persist();
    }
  } catch {}
}
function stamp(seconds) {
  const n = Math.max(0, Math.floor(seconds));
  return String(Math.floor(n / 60)) + ':' + String(n % 60).padStart(2, '0');
}
function lessonSources(time) {
  return [
    ...course.chapters.map((c) => ({ title: c.title, time: c.start, note: c.note })),
    ...state.resources.map((r) => ({ title: r.title,
      time: course.chapters.find((c) => c.id === r.chapterId)?.start ?? r.time ?? 0, note: r.note }))
  ].filter((source) => source.time <= time + 10);
}
function guideReply(question, time) {
  const q = question.toLowerCase();
  const sources = lessonSources(time);
  if (/recap|summary|summari/.test(q)) {
    const recent = sources.slice(0, course.chapters.filter((c) => c.start <= time + 10).length).slice(-3);
    return {
      text: recent.map((s) => s.note).join(' '),
      sources: recent.map(({ title, time }) => ({ title, time })),
      mode: 'source preview'
    };
  }
  const resource = sources.filter((s) => state.resources.some((r) => r.title === s.title) &&
    s.title.toLowerCase().split(/\W+/).some((word) => word.length > 3 && q.includes(word)));
  if (resource.length) {
    const { title, time, note } = resource[0];
    return { text: 'From the tutor’s shared material: ' + note, sources: [{ title, time }], mode: 'source preview' };
  }
  const available = course.chapters.filter((c) => c.start <= time + 10);
  const words = q.split(/\W+/).filter((word) => word.length > 3);
  const ranked = available.map((c) => ({ chapter: c, score: words.filter((word) =>
    (c.title + ' ' + c.heading + ' ' + c.note).toLowerCase().includes(word)).length }))
    .sort((a, b) => b.score - a.score);
  const matched = ranked[0]?.score ? ranked[0].chapter : chapterAt(time);
  const source = available.includes(matched) ? matched : available.at(-1) || course.chapters[0];
  return {
    text: 'From the tutor’s lesson notes: ' + source.note,
    sources: [{ title: source.title, time: source.start }],
    mode: 'source preview'
  };
}
async function assistant(question, time) {
  const sources = lessonSources(time);
  const context = sources.map((s) => '[' + stamp(s.time) + '] ' + s.title + ': ' + s.note).join('\n');
  const key = process.env.OPENAI_API_KEY;
  if (!key) return guideReply(question, time);
  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || 'gpt-4.1-mini',
        instructions: 'You facilitate a tutor-led classroom. Briefly recap or locate the tutor’s material using only the supplied notes. Do not invent explanations or answer outside these notes. If unsupported, say the learner can ask the tutor. Return JSON with text and a sources array of timestamp strings from the notes.',
        input: 'Lesson position ' + stamp(time) + '\nTutor notes:\n' + context + '\nLearner question: ' + question,
        text: { format: { type: 'json_object' } }
      }),
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error('Assistant unavailable');
    const result = await response.json();
    const raw = (result.output || []).flatMap((o) => o.content || []).filter((c) => c.type === 'output_text').map((c) => c.text).join('');
    const parsed = JSON.parse(raw);
    const cited = sources.filter((s) => (parsed.sources || []).includes(stamp(s.time)))
      .map(({ title, time }) => ({ title, time }));
    if (typeof parsed.text !== 'string' || !cited.length) return guideReply(question, time);
    return { text: parsed.text, sources: cited, mode: 'AI recap' };
  } catch {
    return { ...guideReply(question, time), mode: 'source preview · AI unavailable' };
  }
}
async function draftResource(chapterId) {
  const chapter = course.chapters.find((c) => c.id === chapterId);
  if (!chapter) throw new Error('Chapter not found.');
  const fallback = {
    title: (chapter.title + ' · Study note').slice(0, 100),
    note: (chapter.note + '\n\nReview question\nExplain ' + chapter.heading.toLowerCase() + ' in your own words. How does this key idea apply? ' + chapter.formula).slice(0, 2000),
    mode: 'Source-based draft'
  };
  if (!process.env.OPENAI_API_KEY) return fallback;
  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.OPENAI_API_KEY },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || 'gpt-4.1-mini', max_output_tokens: 400,
        instructions: 'Draft a concise supplementary study note for tutor review. Use only the supplied lesson notes. Include a short recap and one practice question. Return plain text.',
        input: chapter.title + '\n' + chapter.heading + '\n' + chapter.formula + '\n' + chapter.note
      }),
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) return fallback;
    const result = await response.json();
    const note = (result.output || []).flatMap((o) => o.content || [])
      .filter((c) => c.type === 'output_text').map((c) => c.text).join('\n').trim().slice(0, 2000);
    return note ? { title: fallback.title, note, mode: 'AI draft' } : fallback;
  } catch {
    return fallback;
  }
}
async function action(body, actor) {
  const now = Date.now();
  const tutor = actor.role === 'tutor';
  const tutorActions = ['moderateMessage', 'launchQuiz', 'closeQuiz', 'editChapter', 'addChapter', 'editAssignment', 'addEvent', 'resource', 'reviewSubmission', 'restart'];
  if (tutorActions.includes(body.type) && !tutor) throw new Error('Choose the tutor workspace for this action.');
  const initials = actor.name.replace(/^Dr\.\s*/i, '').split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase();
  switch (body.type) {
    case 'message': {
      const text = String(body.text || '').trim().slice(0, 600);
      if (!text) throw new Error('Write a message first.');
      const message = { id: randomUUID(), actorId: actor.id, author: actor.name, initials, role: actor.role, text, at: now };
      state.messages.push(message);
      if (!tutor) void reviewMessage(message);
      break;
    }
    case 'flagMessage': {
      const message = state.messages.find((m) => m.id === body.id);
      if (!message) throw new Error('Message not found.');
      if (!message.flagged) {
        message.flagged = 'Learner report';
        announce('tutor', 'Discussion review requested', 'A learner reported a message for tutor review.');
      }
      break;
    }
    case 'directMessage': {
      const text = String(body.text || '').trim().slice(0, 600);
      if (!text) throw new Error('Write a message first.');
      const learnerId = tutor ? body.learnerId : actor.id;
      const tutorId = tutor ? actor.id : body.tutorId;
      if (!getMembers().some((m) => m.id === learnerId && m.role === 'learner')) throw new Error('Choose a learner for this conversation.');
      if (!getMembers().some((m) => m.id === tutorId && m.role === 'tutor')) throw new Error('Choose a tutor for this conversation.');
      state.directMessages.push({ id: randomUUID(), actorId: actor.id, learnerId, tutorId, author: actor.name, role: actor.role, text, at: now });
      announce(tutor ? 'learner' : 'tutor', 'Direct message', 'A new message is available in the tutor conversation.', tutor ? learnerId : tutorId);
      break;
    }
    case 'moderateMessage': {
      const message = state.messages.find((m) => m.id === body.id);
      if (!message) throw new Error('Message not found.');
      message.hidden = body.hidden === true;
      delete message.flagged;
      break;
    }
    case 'bookmark': {
      const time = Math.max(0, Math.min(Math.floor(edge()), Number(body.time) || 0));
      if (!state.bookmarks.some((b) => b.time === time && b.actorId === actor.id)) state.bookmarks.push({ id: randomUUID(), actorId: actor.id, time, note: String(body.note || '').slice(0, 200), title: chapterAt(time).title });
      break;
    }
    case 'removeBookmark':
      state.bookmarks = state.bookmarks.filter((b) => b.id !== body.id || b.actorId !== actor.id);
      break;
    case 'rewind': {
      const chapter = chapterAt(Math.max(0, Math.min(edge(), Number(body.time) || 0)));
      state.rewinds.push({ id: randomUUID(), chapterId: chapter.id, actorId: actor.id, at: now });
      break;
    }
    case 'launchQuiz':
      if (body.quiz) {
        const next = cleanQuiz(body.quiz);
        if (state.quiz.questions.some((q) => q.text)) {
          for (const attempt of state.attempts) {
            if ((attempt.quizId || 'initial') === (state.quiz.id || 'initial')) {
              attempt.quizId ||= state.quiz.id || 'initial';
              attempt.quizTitle ||= state.quiz.title;
            }
          }
          (state.quizHistory ||= []).push({ ...structuredClone(state.quiz), id: state.quiz.id || 'initial', at: now });
        }
        state.quiz = { ...next, id: randomUUID() };
      }
      state.quizOpen = true;
      announce('learner', 'Checkpoint opened', state.quiz.title + ' is ready to complete.');
      break;
    case 'closeQuiz':
      state.quizOpen = false;
      break;
    case 'submitQuiz': {
      if (tutor) throw new Error('Choose a learner profile to submit a checkpoint.');
      if (!state.quizOpen) throw new Error('This checkpoint has closed.');
      if (!Array.isArray(body.answers) || body.answers.length !== state.quiz.questions.length) throw new Error('Answer each question.');
      const marked = state.quiz.questions.map((q, i) => {
        const value = body.answers[i];
        const valid = value !== null && value !== '' && Number.isFinite(Number(value));
        const correct = valid && Math.abs(Number(value) - q.answer) < 0.000001;
        return { id: q.id, correct, points: correct ? q.points : 0, possible: q.points, explanation: q.explanation };
      });
      state.attempts.push({ id: randomUUID(), quizId: state.quiz.id || 'initial', quizTitle: state.quiz.title,
        actorId: actor.id, learner: actor.name, at: now, marked, score: marked.reduce((a, x) => a + x.points, 0), possible: marked.reduce((a, x) => a + x.possible, 0) });
      break;
    }
    case 'resource': {
      const title = String(body.title || '').trim().slice(0, 100);
      const note = String(body.note || '').trim().slice(0, 2000);
      if (!title || !note) throw new Error('A title and notes are required.');
      const chapter = course.chapters.find((c) => c.id === body.chapter) || course.chapters[0];
      state.resources.push({ id: randomUUID(), title, note, chapterId: chapter.id, time: chapter.start, at: now });
      announce('learner', 'New course material', title + ' was shared by the tutor.');
      break;
    }
    case 'editChapter': {
      const chapter = course.chapters.find((c) => c.id === body.id);
      if (!chapter) throw new Error('Chapter not found.');
      const edit = Object.fromEntries(['title', 'heading', 'formula', 'note'].map((key) =>
        [key, String(body[key] || '').trim().slice(0, key === 'note' ? 2000 : 120)]));
      if (Object.values(edit).some((v) => !v)) throw new Error('Complete each lesson field.');
      if (body.start !== undefined) {
        const start = Number(body.start);
        if (!Number.isInteger(start) || start < 0 || start >= course.duration ||
          (chapter.start === 0 && start !== 0) || course.chapters.some((c) => c.id !== chapter.id && c.start === start)) {
          throw new Error('Choose a unique chapter start. The opening chapter begins at zero.');
        }
        edit.start = start;
      }
      Object.assign(chapter, edit);
      course.chapters.sort((a, b) => a.start - b.start);
      announce('learner', 'Lesson notes updated', chapter.title + ' was updated by the tutor.');
      break;
    }
    case 'addChapter': {
      const start = Number(body.start);
      const fields = Object.fromEntries(['title', 'heading', 'formula', 'note'].map((key) =>
        [key, String(body[key] || '').trim().slice(0, key === 'note' ? 2000 : 120)]));
      if (Object.values(fields).some((v) => !v) || !Number.isInteger(start) || start < 0 ||
        start >= course.duration || course.chapters.some((c) => c.start === start)) {
        throw new Error('Provide lesson details and a unique start time within the session.');
      }
      course.chapters.push({ id: randomUUID(), start, ...fields, narration: fields.note });
      course.chapters.sort((a, b) => a.start - b.start);
      announce('learner', 'New lesson chapter', fields.title + ' was added to the lesson.');
      break;
    }
    case 'editAssignment': {
      const existing = body.id ? state.assignments.find((a) => a.id === body.id) : null;
      if (body.id && !existing) throw new Error('Assignment not found.');
      const title = String(body.title || '').trim().slice(0, 100);
      const instructions = String(body.instructions || '').trim().slice(0, 3000);
      const due = new Date(body.due);
      if (!title || !instructions || !Number.isFinite(due.getTime())) throw new Error('Complete the assignment details.');
      const assignment = { id: existing?.id || randomUUID(), title, instructions, due: due.toISOString(), createdAt: existing?.createdAt || now };
      if (existing) Object.assign(existing, assignment);
      else state.assignments.push(assignment);
      const deadline = state.events.find((e) => e.assignmentId === assignment.id || (assignment.id === 'current' && e.id === 'deadline'));
      if (deadline) {
        deadline.title = title + ' due';
        deadline.start = due.toISOString();
      } else {
        state.events.push({ id: randomUUID(), assignmentId: assignment.id, title: title + ' due', start: due.toISOString(), minutes: 15, type: 'Deadline' });
      }
      announce('learner', 'Assignment updated', title + ' is available in Assignments.');
      break;
    }
    case 'addEvent': {
      const title = String(body.title || '').trim().slice(0, 120);
      const start = new Date(body.start);
      const minutes = Number(body.minutes);
      const type = body.eventType;
      if (!title || !Number.isFinite(start.getTime()) || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440 ||
        !['Lesson', 'Meeting', 'Deadline'].includes(type)) throw new Error('Complete the event details.');
      state.events.push({ id: randomUUID(), title, start: start.toISOString(), minutes, type });
      announce('learner', 'Calendar event added', title + ' is on the class calendar.');
      break;
    }
    case 'submission': {
      const assignment = state.assignments.find((a) => a.id === body.assignmentId);
      if (tutor || !assignment) throw new Error('Choose a learner profile and an available assignment.');
      const text = String(body.text || '').trim().slice(0, 5000);
      if (!text) throw new Error('Enter your work before submitting.');
      state.submissions = state.submissions.filter((s) => s.actorId !== actor.id || s.assignmentId !== assignment.id);
      state.submissions.push({ id: randomUUID(), assignmentId: assignment.id, actorId: actor.id, learner: actor.name, text, at: now, status: 'Submitted' });
      announce('tutor', 'Assignment submitted', actor.name + ' submitted ' + assignment.title + '.');
      break;
    }
    case 'reviewSubmission': {
      const submission = state.submissions.find((s) => s.id === body.id);
      if (!submission) throw new Error('Submission not found.');
      const feedback = String(body.feedback || '').trim().slice(0, 1000);
      if (!feedback) throw new Error('Enter tutor feedback.');
      submission.feedback = feedback;
      submission.status = 'Reviewed';
      const assignment = state.assignments.find((a) => a.id === submission.assignmentId);
      announce('learner', 'Assignment reviewed', 'Tutor feedback is available for ' + (assignment?.title || 'your assignment') + '.', submission.actorId);
      break;
    }
    case 'checkIn':
      if (tutor) throw new Error('Choose a learner profile to check in.');
      if (!sessionId() || (getRecording()?.endedAt || edge() >= course.duration)) throw new Error('Check-in is closed for this session.');
      if (!state.attendance.some((a) => a.actorId === actor.id && a.sessionId === sessionId())) {
        state.attendance.push({ id: randomUUID(), sessionId: sessionId(), actorId: actor.id, name: actor.name, at: now });
        announce('tutor', 'Learner checked in', actor.name + ' joined the lesson.');
      }
      break;
    case 'readNotifications': {
      state.readNotifications[actor.id] = state.notifications
        .filter((n) => n.audience === actor.role && (!n.recipientId || n.recipientId === actor.id)).map((n) => n.id);
      break;
    }
    case 'restart':
      state.sessionStart = now;
      break;
    default: throw new Error('Unknown classroom action.');
  }
  await persist();
  return publicState(actor);
}


return { publicState, action, assistant, draftResource, edge, guide: () => state.quiz, exportPackage: () => coursePackage(course, state) };
}
