import { randomUUID } from 'node:crypto';

const format = 'lectureloop.course';

export function coursePackage(course, state) {
  return {
    format, version: 1,
    course: {
      code: course.code, title: course.title, section: course.section, duration: course.duration,
      chapters: course.chapters.map(({ id, start, title, heading, formula, note }) =>
        ({ id, start, title, heading, formula, note }))
    },
    quiz: state.quiz.questions.every((q) => q.text?.trim())
      ? { title: state.quiz.title, description: state.quiz.description, questions: structuredClone(state.quiz.questions) } : null,
    assignments: state.assignments.map(({ id, title, instructions, due }) => ({ id, title, instructions, due })),
    resources: state.resources.map(({ title, note, chapterId }) => ({ title, note, chapterId })),
    events: state.events.map(({ id, title, start, minutes, type, assignmentId }) => ({
      title, start, minutes, type, assignmentId: assignmentId || (id === 'deadline' ? 'current' : undefined)
    }))
  };
}

function text(value, label, max) {
  const result = String(value || '').trim();
  if (!result || result.length > max) throw new Error('Provide a valid ' + label + '.');
  return result;
}
function date(value) {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error('Provide valid dates in the course package.');
  return parsed.toISOString();
}
function list(value, max) {
  if (!Array.isArray(value) || value.length > max) throw new Error('The course package contains an invalid list.');
  return value;
}

export function importCoursePackage(pkg, tutor, cleanQuiz) {
  if (pkg?.format !== format || pkg.version !== 1 || !pkg.course) throw new Error('Choose a LectureLoop course package, version 1.');
  const input = pkg.course;
  const duration = Number(input.duration);
  if (!Number.isInteger(duration) || duration < 300 || duration > 14400) throw new Error('Choose a session length from 5 to 240 minutes.');
  const chapterIds = new Map();
  const chapters = list(input.chapters, 100).map((c) => {
    const start = Number(c.start);
    if (!Number.isInteger(start) || start < 0 || start >= duration || chapterIds.has(c.id)) throw new Error('Check chapter times and identifiers.');
    const id = randomUUID();
    chapterIds.set(c.id, id);
    return { id, start, title: text(c.title, 'chapter title', 120), heading: text(c.heading, 'heading', 120),
      formula: text(c.formula, 'key idea', 120), note: text(c.note, 'lesson notes', 2000), narration: '' };
  }).sort((a, b) => a.start - b.start);
  if (!chapters.length || chapters[0].start !== 0 || new Set(chapters.map((c) => c.start)).size !== chapters.length) {
    throw new Error('Chapters need unique start times beginning at zero.');
  }
  const course = { id: randomUUID(), tutorId: tutor.id, tutor: tutor.name, duration, initialEdge: 0, chapters,
    code: text(input.code, 'course code', 30), title: text(input.title, 'course title', 100), section: text(input.section, 'section', 60) };
  const assignmentIds = new Map();
  const assignments = list(pkg.assignments || [], 200).map((a) => {
    const id = randomUUID();
    assignmentIds.set(a.id, id);
    return { id, title: text(a.title, 'assignment title', 100), instructions: text(a.instructions, 'instructions', 3000),
      due: date(a.due), createdAt: Date.now() };
  });
  const resources = list(pkg.resources || [], 200).map((r) => {
    const chapterId = chapterIds.get(r.chapterId);
    if (!chapterId) throw new Error('A resource refers to a missing chapter.');
    return { id: randomUUID(), title: text(r.title, 'material title', 100), note: text(r.note, 'material notes', 2000),
      chapterId, time: chapters.find((c) => c.id === chapterId).start, at: Date.now() };
  });
  const events = list(pkg.events || [], 200).map((e) => {
    const minutes = Number(e.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440 || !['Lesson', 'Meeting', 'Deadline'].includes(e.type)) {
      throw new Error('Check calendar event types and durations.');
    }
    const assignmentId = e.assignmentId ? assignmentIds.get(e.assignmentId) : undefined;
    if (e.assignmentId && !assignmentId) throw new Error('An event refers to a missing assignment.');
    return { id: randomUUID(), title: text(e.title, 'event title', 120), start: date(e.start), minutes, type: e.type,
      ...(assignmentId ? { assignmentId } : {}) };
  });
  const quiz = pkg.quiz ? { ...cleanQuiz(pkg.quiz), id: randomUUID() } : {
    title: 'Class checkpoint', description: 'Complete the tutor’s questions.',
    questions: [{ id: 'q1', type: 'choice', text: '', options: ['Option 1', 'Option 2'], answer: 0, points: 1, explanation: '' }]
  };
  const state = { sessionStart: 0, quizOpen: false, quiz, assignments, resources, events,
    messages: [], directMessages: [], bookmarks: [], attempts: [], quizHistory: [], rewinds: [], submissions: [],
    attendance: [], notifications: [], readNotifications: {}, sampleRewinds: {} };
  return { course, state };
}
