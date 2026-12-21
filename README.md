# LectureLoop

LectureLoop is a tutor-led classroom workspace. Tutors provide the lesson, materials and marking guides. The classroom coordinates discussion, assessment and contextual assistance.

## Run locally

Use Node.js 24 or newer. From the project folder run

```powershell
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). The app uses Node’s built-in SQLite module and has no package dependencies. Set `PORT` to change the port. The server listens on the local machine by default.

## Explore the workspace

The seeded Applied Calculus classroom includes one tutor and three learner profiles. Use the profile menu to switch between them in a browser tab. Each tab remembers its selection.

- **Classrooms** lists the selected profile’s classrooms. Tutors can create a classroom and author opening notes. The lead tutor can add learners and additional tutors.
- **Classroom** provides group discussion, individual tutor–learner conversations, session attendance, saved moments, a checkpoint and contextual assistance. Tutors can review attendance from earlier sessions.
- **Go live** lets a tutor share a camera or screen with a microphone. The browser requests device permissions. Learners can rewind the video, return to the live edge and ask about notes associated with that time.
- **Course library** contains editable lesson chapters, shared text or Markdown material, tutor-reviewed study-note drafts and downloadable recordings.
- **Assignments** supports multiple tutor-authored assignments, learner submissions and tutor feedback.
- **Calendar** supports class events, Google Calendar links and an ICS export.
- **Class insights** shows participation, revisited chapters and retained quiz results.

For a one-to-one conversation, switch to **Direct** and select a tutor or learner. Publishing a checkpoint starts a new round while retaining earlier results.

## Move course materials between workspaces

Tutors can select **Export course** in the course library and import the JSON file from **Classrooms**. Import creates a new classroom owned by the selected tutor. The package contains lesson notes, the current checkpoint and marking guide, assignments, materials and calendar events. It excludes members, messages, attendance, submissions and recordings.

The version 1 package uses the format identifier `lectureloop.course`. Chapter and assignment identifiers connect materials and deadlines inside the package. Import generates new identifiers and leaves the checkpoint closed until the tutor publishes it. Calendar dates are preserved. Course packages contain marking guides, so share them only with the intended recipients.

An integration can use `GET /api/course-package?classroom=CLASSROOM_ID&actor=TUTOR_ID` to retrieve a package and `POST /api/classrooms/import` with a JSON body containing `actorId` and `package` to create a classroom. The local workspace endpoint `GET /api/workspace` lists available profiles and classrooms. These interfaces currently use local profiles and are intended for pilot integrations.

## Live video

Use a current Chromium-based browser on localhost or an HTTPS deployment. Camera and screen capture depend on browser support and the user granting device access. Screen sharing uses a separately captured microphone.

The local server stores WebM segments in SQLite and sends them to viewers through server-sent events. The browser plays the segments through Media Source Extensions. Recorded segments remain available in the library. If the broadcaster disappears, the server closes a stalled recording after approximately 30 seconds.

Lesson notes and chapter times are authored by the tutor. Automatic transcription, adaptive streaming and distributed media delivery remain future work. The local transport is intended for a small pilot and should be replaced with a managed streaming or conferencing service for a wider rollout.

## Optional AI

Without an API key, the assistant returns a labelled preview of the tutor’s notes. To enable generated, time-aware replies, set the following before starting the server.

```powershell
$env:OPENAI_API_KEY = "your-api-key"
$env:OPENAI_MODEL = "gpt-4.1-mini"
npm run dev
```

The learner’s question and relevant tutor notes are sent to the OpenAI Responses API. Requests may incur charges. If the service is unavailable, the app displays the source preview. See the [Responses API documentation](https://developers.openai.com/api/docs/guides/structured-outputs).

Tutors can draft a study note from a chapter in the course library. With an API key, the selected chapter is sent to the Responses API. The tutor can edit the draft before sharing it. Without a key, the app creates a source-based draft.

Set `OPENAI_MODERATION=1` alongside the key to send new learner discussion messages to OpenAI for optional review assistance. Flagged messages remain available for tutor review. Tutors can approve, hide or restore them. Manual flagging works without an API key.

Browser dictation may use the browser vendor’s speech service. The tutor starts it explicitly, reviews the transcript and sends the draft.

## Data and migration

The database lives at `.lectureloop/workspace.sqlite`. Set `LECTURELOOP_DATA_DIR` to use another directory. On first launch, the existing `.lectureloop/classroom.json` is imported if present. The original file is left untouched. Otherwise the sample classroom is created.

The store separates profiles, memberships, classrooms, chapters, assignments, quiz versions, activity records, calendar events and recorded video segments. The service retains classroom state in the running process and commits changed records to SQLite. Server-sent events notify open classroom views of changes. Data saver switches to text-first playback and pauses background updates.

Local profiles are an exploration mechanism. They do not provide production sign-in or verified identities. Keep this build local until a production identity provider, access controls and operational policies are in place.

## Project layout

- `server.mjs` starts the app.
- `src/http-app.mjs` connects the HTTP routes to classroom services and media delivery.
- `src/classroom-store.mjs` owns SQLite schema, persistence and legacy import.
- `src/classroom-service.mjs` contains classroom workflows, marking and contextual assistance.
- `src/course-package.mjs` defines portable course export and import.
- `src/media-hub.mjs` stores and distributes recording segments.
- `public/app.js` implements the workspace interface.
- `public/media.js` handles browser capture and video playback.

## Next milestones

1. Connect verified institutional identities and production-grade membership management.
2. Move the data layer to a managed shared database and media to object storage and a streaming provider.
3. Add richer assessment types, materials, scheduling and institutional integrations.
4. Introduce consent-based transcription, retention controls, accessibility reviews and operational monitoring.
