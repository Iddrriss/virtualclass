import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

export class MediaHub {
  constructor(db) {
    this.db = db;
    this.events = new EventEmitter();
    this.events.setMaxListeners(0);
    db.exec(`
      CREATE TABLE IF NOT EXISTS recordings (
        id TEXT PRIMARY KEY, classroom_id TEXT NOT NULL REFERENCES classrooms(id),
        mime TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
        last_chunk_at INTEGER NOT NULL, next_sequence INTEGER NOT NULL DEFAULT 0,
        is_current INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS recording_chunks (
        recording_id TEXT NOT NULL REFERENCES recordings(id), sequence INTEGER NOT NULL,
        data BLOB NOT NULL, PRIMARY KEY (recording_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS recordings_classroom ON recordings(classroom_id, is_current);
    `);
    db.prepare('UPDATE recordings SET ended_at = last_chunk_at WHERE ended_at IS NULL').run();
    this.monitor = setInterval(() => this.finishStalled(), 10000);
    this.monitor.unref();
  }
  current(classroomId) {
    const row = this.db.prepare(`
      SELECT id, mime, started_at AS startedAt, ended_at AS endedAt, next_sequence AS chunks
      FROM recordings WHERE classroom_id = ? AND is_current = 1 ORDER BY started_at DESC LIMIT 1
    `).get(classroomId);
    return row ? { ...row } : null;
  }
  begin(classroomId, mime) {
    if (!/^video\/webm(?:;.*)?$/i.test(mime)) throw new Error('Choose a WebM recording format.');
    const current = this.current(classroomId);
    if (current && !current.endedAt) throw new Error('This classroom already has a live broadcast.');
    const id = randomUUID();
    const now = Date.now();
    this.db.prepare('UPDATE recordings SET is_current = 0 WHERE classroom_id = ?').run(classroomId);
    this.db.prepare('INSERT INTO recordings VALUES (?, ?, ?, ?, NULL, ?, 0, 1)').run(id, classroomId, mime, now, now);
    this.events.emit('class:' + classroomId);
    return this.current(classroomId);
  }
  recording(classroomId, recordingId) {
    return this.db.prepare(`
      SELECT id, mime, started_at AS startedAt, ended_at AS endedAt, next_sequence AS chunks
      FROM recordings WHERE id = ? AND classroom_id = ?
    `).get(recordingId, classroomId);
  }
  list(classroomId) {
    return this.db.prepare(
      'SELECT id, mime, started_at AS startedAt, ended_at AS endedAt, next_sequence AS chunks FROM recordings WHERE classroom_id = ? ORDER BY started_at DESC'
    ).all(classroomId).map((row) => ({ ...row }));
  }
  file(res, classroomId, recordingId, inline = false) {
    if (!this.recording(classroomId, recordingId)) throw new Error('Recording not found.');
    res.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Disposition': (inline ? 'inline' : 'attachment') + '; filename="lectureloop-' + recordingId + '.webm"' });
    for (const row of this.db.prepare('SELECT data FROM recording_chunks WHERE recording_id = ? ORDER BY sequence').iterate(recordingId)) {
      res.write(Buffer.from(row.data));
    }
    res.end();
  }
  append(classroomId, recordingId, sequence, data) {
    const recording = this.recording(classroomId, recordingId);
    if (!recording || recording.endedAt) throw new Error('This broadcast has ended.');
    if (!Number.isInteger(sequence) || sequence < 0 || sequence > recording.chunks) throw new Error('Unexpected recording segment.');
    if (sequence < recording.chunks) return;
    this.db.prepare('INSERT INTO recording_chunks VALUES (?, ?, ?)').run(recordingId, sequence, data);
    this.db.prepare('UPDATE recordings SET next_sequence = ?, last_chunk_at = ? WHERE id = ?')
      .run(sequence + 1, Date.now(), recordingId);
    this.events.emit('recording:' + recordingId, { type: 'chunk', sequence, data });
  }
  finish(classroomId, recordingId) {
    const recording = this.recording(classroomId, recordingId);
    if (!recording || recording.endedAt) return;
    this.db.prepare('UPDATE recordings SET ended_at = ? WHERE id = ?').run(Date.now(), recordingId);
    this.events.emit('recording:' + recordingId, { type: 'end' });
    this.events.emit('class:' + classroomId);
  }
  deactivate(classroomId) {
    const current = this.current(classroomId);
    if (current && !current.endedAt) throw new Error('Stop the live broadcast first.');
    this.db.prepare('UPDATE recordings SET is_current = 0 WHERE classroom_id = ?').run(classroomId);
    this.events.emit('class:' + classroomId);
  }
  finishStalled() {
    const rows = this.db.prepare(`
      SELECT id, classroom_id AS classroomId FROM recordings
      WHERE ended_at IS NULL AND last_chunk_at < ?
    `).all(Date.now() - 30000);
    for (const row of rows) this.finish(row.classroomId, row.id);
  }
  feed(res, classroomId, recordingId, after = -1) {
    const recording = this.recording(classroomId, recordingId);
    if (!recording) throw new Error('Recording not found.');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const write = (event) => {
      if (event.type === 'end') res.write('event: end\ndata: {}\n\n');
      else res.write('event: chunk\nid: ' + event.sequence + '\ndata: ' + Buffer.from(event.data).toString('base64') + '\n\n');
    };
    const topic = 'recording:' + recordingId;
    if (!recording.endedAt) this.events.on(topic, write);
    for (const chunk of this.db.prepare(`
      SELECT sequence, data FROM recording_chunks WHERE recording_id = ? AND sequence > ? ORDER BY sequence
    `).iterate(recordingId, after)) write({ type: 'chunk', ...chunk });
    if (recording.endedAt) write({ type: 'end' });
    const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 20000);
    res.on('close', () => {
      clearInterval(heartbeat);
      this.events.off(topic, write);
    });
  }
  updates(res, classroomId) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    const topic = 'class:' + classroomId;
    const changed = () => res.write('data: {}\n\n');
    this.events.on(topic, changed);
    const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 20000);
    res.on('close', () => { clearInterval(heartbeat); this.events.off(topic, changed); });
  }
  changed(classroomId) { this.events.emit('class:' + classroomId); }
}
