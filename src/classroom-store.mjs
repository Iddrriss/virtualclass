import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { course as sampleCourse } from './course-fixture.mjs';
import { seed } from './fixtures.mjs';

const collections = {
  messages: 'class_messages',
  directMessages: 'direct_messages',
  bookmarks: 'bookmarks',
  attempts: 'quiz_attempts',
  quizHistory: 'quiz_versions',
  rewinds: 'rewind_events',
  submissions: 'submissions',
  resources: 'learning_resources',
  attendance: 'attendance',
  notifications: 'notifications',
  events: 'calendar_events'
};

const schema = `
  CREATE TABLE IF NOT EXISTS profiles (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS classrooms (
    id TEXT PRIMARY KEY, code TEXT NOT NULL, title TEXT NOT NULL, section TEXT NOT NULL,
    tutor_id TEXT NOT NULL REFERENCES profiles(id), duration INTEGER NOT NULL,
    initial_edge INTEGER NOT NULL, session_start INTEGER NOT NULL,
    quiz_open INTEGER NOT NULL, quiz_title TEXT NOT NULL, quiz_description TEXT NOT NULL,
    sample_rewinds TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, quiz_version TEXT NOT NULL DEFAULT 'initial'
  );
  CREATE TABLE IF NOT EXISTS memberships (
    classroom_id TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
    profile_id TEXT NOT NULL REFERENCES profiles(id), joined_at INTEGER NOT NULL,
    PRIMARY KEY (classroom_id, profile_id)
  );
  CREATE TABLE IF NOT EXISTS chapters (
    classroom_id TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
    id TEXT NOT NULL, start INTEGER NOT NULL, title TEXT NOT NULL, heading TEXT NOT NULL,
    formula TEXT NOT NULL, note TEXT NOT NULL, narration TEXT NOT NULL,
    PRIMARY KEY (classroom_id, id), UNIQUE (classroom_id, start)
  );
  CREATE TABLE IF NOT EXISTS quiz_questions (
    classroom_id TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (classroom_id, position)
  );
  CREATE TABLE IF NOT EXISTS assignments (
    classroom_id TEXT PRIMARY KEY REFERENCES classrooms(id) ON DELETE CASCADE,
    title TEXT NOT NULL, instructions TEXT NOT NULL, due TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS class_assignments (
    classroom_id TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
    id TEXT NOT NULL, title TEXT NOT NULL, instructions TEXT NOT NULL, due TEXT NOT NULL,
    created_at INTEGER NOT NULL, PRIMARY KEY (classroom_id, id)
  );
  CREATE TABLE IF NOT EXISTS notification_reads (
    classroom_id TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
    profile_id TEXT NOT NULL REFERENCES profiles(id), notification_id TEXT NOT NULL,
    PRIMARY KEY (classroom_id, profile_id, notification_id)
  );
`;

export class ClassroomStore {
  constructor(directory) {
    mkdirSync(directory, { recursive: true });
    this.db = new DatabaseSync(path.join(directory, 'workspace.sqlite'));
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(schema);
    this.db.exec(`
      INSERT OR IGNORE INTO class_assignments (classroom_id, id, title, instructions, due, created_at)
      SELECT classroom_id, 'current', title, instructions, due, 0 FROM assignments
    `);
    const columns = this.db.prepare('PRAGMA table_info(classrooms)').all();
    if (!columns.some((column) => column.name === 'quiz_version')) {
      this.db.exec("ALTER TABLE classrooms ADD COLUMN quiz_version TEXT NOT NULL DEFAULT 'initial'");
    }
    for (const table of Object.values(collections)) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS ${table} (
          classroom_id TEXT NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
          id TEXT NOT NULL, owner_id TEXT, occurred_at INTEGER NOT NULL, content TEXT NOT NULL,
          PRIMARY KEY (classroom_id, id)
        );
        CREATE INDEX IF NOT EXISTS ${table}_owner ON ${table}(classroom_id, owner_id);
      `);
    }
    this.depth = 0;
    this.snapshots = new Map();
  }

  transaction(work) {
    if (this.depth) return work();
    this.db.exec('BEGIN');
    this.depth++;
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.depth--;
    }
  }

  profiles() {
    return this.db.prepare('SELECT id, name, role FROM profiles ORDER BY created_at, name').all();
  }

  profile(id) {
    return this.db.prepare('SELECT id, name, role FROM profiles WHERE id = ?').get(id);
  }

  createProfile(name, role, id = randomUUID()) {
    name = String(name || '').trim().slice(0, 100);
    if (!name || !['tutor', 'learner'].includes(role)) throw new Error('Provide a name and profile type.');
    this.db.prepare('INSERT INTO profiles VALUES (?, ?, ?, ?)').run(id, name, role, Date.now());
    return this.profile(id);
  }

  members(id) {
    return this.db.prepare(`
      SELECT p.id, p.name, p.role FROM profiles p
      JOIN memberships m ON p.id = m.profile_id WHERE m.classroom_id = ? ORDER BY p.role DESC, p.name
    `).all(id);
  }

  addMember(id, profileId) {
    if (!this.profile(profileId)) throw new Error('Profile not found.');
    this.db.prepare('INSERT OR IGNORE INTO memberships VALUES (?, ?, ?)').run(id, profileId, Date.now());
  }

  classrooms() {
    return this.db.prepare(`
      SELECT c.id, c.code, c.title, c.section, c.tutor_id AS tutorId, p.name AS tutor,
        (SELECT COUNT(*) FROM memberships m JOIN profiles mp ON mp.id = m.profile_id
          WHERE m.classroom_id = c.id AND mp.role = 'learner') AS learnerCount,
        (SELECT COUNT(*) FROM memberships m JOIN profiles mp ON mp.id = m.profile_id
          WHERE m.classroom_id = c.id AND mp.role = 'tutor') AS tutorCount
      FROM classrooms c JOIN profiles p ON p.id = c.tutor_id ORDER BY c.created_at, c.title
    `).all().map((c) => ({ ...c, memberIds: this.members(c.id).map((m) => m.id) }));
  }

  createClassroom(course, state, tutorId, memberIds = []) {
    return this.transaction(() => {
      const tutor = this.profile(tutorId);
      if (!tutor || tutor.role !== 'tutor') throw new Error('Choose a tutor profile.');
      this.db.prepare(`
        INSERT INTO classrooms (id, code, title, section, tutor_id, duration, initial_edge, session_start,
          quiz_open, quiz_title, quiz_description, sample_rewinds, created_at, quiz_version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(course.id, course.code, course.title, course.section, tutorId, course.duration,
        course.initialEdge, state.sessionStart, Number(state.quizOpen), state.quiz.title,
        state.quiz.description, JSON.stringify(state.sampleRewinds || {}), Date.now(), state.quiz.id || 'initial');
      this.addMember(course.id, tutorId);
      for (const member of memberIds) this.addMember(course.id, member);
      this.save(course, state);
      return course.id;
    });
  }

  load(id) {
    const row = this.db.prepare(`
      SELECT c.*, p.name AS tutor FROM classrooms c JOIN profiles p ON p.id = c.tutor_id WHERE c.id = ?
    `).get(id);
    if (!row) throw new Error('Classroom not found.');
    const chapters = this.db.prepare(`
      SELECT id, start, title, heading, formula, note, narration FROM chapters
      WHERE classroom_id = ? ORDER BY start
    `).all(id);
    const course = { id, code: row.code, title: row.title, section: row.section, tutor: row.tutor,
      tutorId: row.tutor_id, duration: row.duration, initialEdge: row.initial_edge, chapters };
    const state = {
      sessionStart: row.session_start, quizOpen: Boolean(row.quiz_open),
      quiz: { id: row.quiz_version, title: row.quiz_title, description: row.quiz_description,
        questions: this.db.prepare('SELECT content FROM quiz_questions WHERE classroom_id = ? ORDER BY position')
          .all(id).map((q) => JSON.parse(q.content)) },
      sampleRewinds: JSON.parse(row.sample_rewinds), readNotifications: {}
    };
    state.assignments = this.db.prepare(`
      SELECT id, title, instructions, due, created_at AS createdAt FROM class_assignments
      WHERE classroom_id = ? ORDER BY due, created_at
    `).all(id).map((row) => ({ ...row }));
    for (const [key, table] of Object.entries(collections)) {
      state[key] = this.db.prepare(`SELECT content FROM ${table} WHERE classroom_id = ? ORDER BY occurred_at, rowid`)
        .all(id).map((record) => JSON.parse(record.content));
    }
    for (const receipt of this.db.prepare('SELECT profile_id, notification_id FROM notification_reads WHERE classroom_id = ?').all(id)) {
      (state.readNotifications[receipt.profile_id] ||= []).push(receipt.notification_id);
    }
    for (const submission of state.submissions) submission.assignmentId ||= 'current';
    const updateAttendance = this.db.prepare('UPDATE attendance SET content = ? WHERE classroom_id = ? AND id = ?');
    for (const entry of state.attendance) {
      if (!entry.sessionId) {
        entry.sessionId = 'preview-' + state.sessionStart;
        updateAttendance.run(JSON.stringify(entry), id, entry.id);
      }
    }
    this.snapshots.set(id, this.snapshot(course, state));
    return { course, state };
  }

  snapshot(course, state) {
    const records = {};
    for (const key of Object.keys(collections)) {
      records[key] = new Map();
      for (const record of state[key] || []) {
        record.id ||= randomUUID();
        records[key].set(record.id, JSON.stringify(record));
      }
    }
    return {
      header: JSON.stringify([state.sessionStart, state.quizOpen, state.quiz.id || 'initial', state.quiz.title,
        state.quiz.description, state.sampleRewinds || {}]),
      chapters: JSON.stringify(course.chapters), questions: JSON.stringify(state.quiz.questions),
      assignments: JSON.stringify(state.assignments || []), reads: JSON.stringify(state.readNotifications || {}), records
    };
  }

  save(course, state) {
    const id = course.id;
    const previous = this.snapshots.get(id);
    const next = this.snapshot(course, state);
    this.transaction(() => {
      if (previous?.header !== next.header) {
      this.db.prepare(`
        UPDATE classrooms SET session_start = ?, quiz_open = ?, quiz_title = ?, quiz_description = ?,
          sample_rewinds = ?, quiz_version = ? WHERE id = ?
      `).run(state.sessionStart, Number(state.quizOpen), state.quiz.title, state.quiz.description,
        JSON.stringify(state.sampleRewinds || {}), state.quiz.id || 'initial', id);
      }
      if (previous?.chapters !== next.chapters) {
      this.db.prepare('DELETE FROM chapters WHERE classroom_id = ?').run(id);
      const chapterInsert = this.db.prepare('INSERT INTO chapters VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      for (const c of course.chapters) chapterInsert.run(id, c.id, c.start, c.title, c.heading, c.formula, c.note, c.narration || '');
      }
      if (previous?.questions !== next.questions) {
      this.db.prepare('DELETE FROM quiz_questions WHERE classroom_id = ?').run(id);
      const questionInsert = this.db.prepare('INSERT INTO quiz_questions VALUES (?, ?, ?)');
      state.quiz.questions.forEach((q, i) => questionInsert.run(id, i, JSON.stringify(q)));
      }
      if (previous?.assignments !== next.assignments) {
        const saveAssignment = this.db.prepare(`
          INSERT INTO class_assignments VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(classroom_id, id) DO UPDATE SET
          title = excluded.title, instructions = excluded.instructions, due = excluded.due
        `);
        for (const a of state.assignments || []) saveAssignment.run(id, a.id, a.title, a.instructions, a.due, a.createdAt || 0);
      }
      for (const [key, table] of Object.entries(collections)) {
        if (previous && [...next.records[key]].every(([recordId, content]) => previous.records[key].get(recordId) === content) &&
          previous.records[key].size === next.records[key].size) continue;
        const records = state[key] || [];
        const ids = new Set();
        const upsert = this.db.prepare(`
          INSERT INTO ${table} VALUES (?, ?, ?, ?, ?) ON CONFLICT(classroom_id, id) DO UPDATE SET
          owner_id = excluded.owner_id, occurred_at = excluded.occurred_at, content = excluded.content
          WHERE ${table}.content <> excluded.content
        `);
        for (const record of records) {
          const recordId = record.id || randomUUID();
          record.id = recordId;
          ids.add(recordId);
          const at = Number(record.at) || Date.parse(record.start || '') || 0;
          const content = next.records[key].get(recordId);
          if (previous?.records[key].get(recordId) !== content) {
            upsert.run(id, recordId, record.actorId || record.learnerId || null, at, content);
          }
        }
        const remove = this.db.prepare(`DELETE FROM ${table} WHERE classroom_id = ? AND id = ?`);
        for (const existingId of previous?.records[key].keys() || []) {
          if (!ids.has(existingId)) remove.run(id, existingId);
        }
      }
      if (previous?.reads !== next.reads) {
      this.db.prepare('DELETE FROM notification_reads WHERE classroom_id = ?').run(id);
      const readInsert = this.db.prepare('INSERT OR IGNORE INTO notification_reads VALUES (?, ?, ?)');
      for (const [profileId, ids] of Object.entries(state.readNotifications || {})) {
        for (const notificationId of ids) readInsert.run(id, profileId, notificationId);
      }
      }
    });
    this.snapshots.set(id, next);
  }

  bootstrap(legacyFile) {
    if (this.classrooms().length) return;
    this.transaction(() => {
      const people = [
        ['tutor-amara', 'Dr. Amara Mensah', 'tutor'], ['learner-maya', 'Maya Okafor', 'learner'],
        ['learner-daniel', 'Daniel Okoro', 'learner'], ['learner-priya', 'Priya Shah', 'learner']
      ];
      for (const [id, name, role] of people) this.createProfile(name, role, id);
      let state;
      try { state = JSON.parse(readFileSync(legacyFile, 'utf8')); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        state = seed();
      }
      const course = { ...structuredClone(sampleCourse), id: 'calculus-a', tutorId: 'tutor-amara' };
      for (const chapter of course.chapters) {
        if (state.lessonEdits?.[chapter.id]) Object.assign(chapter, state.lessonEdits[chapter.id]);
      }
      state.sessionStart ||= Date.now();
      state.assignment ||= { title: 'Chain rule practice',
        instructions: 'Differentiate (2x³ + 5)⁴. Show the inner and outer derivatives and explain how you combined them.',
        due: state.events.find((e) => e.type === 'Deadline')?.start || new Date(Date.now() + 172800000).toISOString() };
      state.assignments = [{ id: 'current', ...state.assignment, createdAt: 0 }];
      state.sampleRewinds ||= { inner: 4, rule: 7, worked: 2 };
      state.attendance ||= [];
      state.notifications ||= [];
      state.directMessages ||= [];
      state.readNotifications = {
        'learner-maya': state.readNotifications?.learner || [],
        'tutor-amara': state.readNotifications?.tutor || []
      };
      const byName = new Map(people.map(([id, name]) => [name, id]));
      for (const m of state.messages) m.actorId ||= byName.get(m.author) || 'learner-maya';
      for (const m of state.directMessages) {
        m.actorId ||= byName.get(m.author) || 'learner-maya';
        m.learnerId ||= 'learner-maya';
      }
      for (const key of ['bookmarks', 'attempts', 'submissions']) {
        for (const r of state[key]) r.actorId ||= byName.get(r.learner) || 'learner-maya';
      }
      for (const submission of state.submissions) submission.assignmentId ||= 'current';
      for (const a of state.attendance) {
        a.actorId ||= byName.get(a.name) || 'learner-maya';
        a.sessionId ||= 'preview-' + state.sessionStart;
      }
      state.rewinds = state.rewinds.map((r, i) => typeof r === 'string'
        ? { id: 'legacy-rewind-' + i, chapterId: r, actorId: 'learner-maya', at: 0 } : r);
      this.createClassroom(course, state, 'tutor-amara', people.slice(1).map(([id]) => id));
    });
  }
}
