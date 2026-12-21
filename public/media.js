export function contextUrl(route, context, extra = {}) {
  const query = new URLSearchParams({ classroom: context.classroom, actor: context.actor, ...extra });
  return route + '?' + query.toString();
}

async function post(url, body) {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'The broadcast could not be updated.');
  return result;
}
function bytesFromBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function createViewer(context, recording, { onPosition, onStatus, onVolume }) {
  const video = document.createElement('video');
  video.id = 'lesson-video';
  video.controls = true;
  video.playsInline = true;
  video.muted = true;
  let source, events, objectUrl, buffer;
  let following = !recording.endedAt;
  let ended = false, disposed = false, attemptedPlay = false, pendingSeek = null;
  const queue = [];
  function endStream() {
    if (ended && source?.readyState === 'open' && !buffer?.updating && !queue.length) {
      try { source.endOfStream(); } catch {}
    }
  }
  function seek(value, follow = false) {
    following = follow;
    if (!video.buffered.length) { pendingSeek = value; return; }
    const start = video.buffered.start(0);
    const end = video.buffered.end(video.buffered.length - 1);
    video.currentTime = Math.max(start, Math.min(value, Math.max(start, end - 0.05)));
    pendingSeek = null;
  }
  function pump() {
    if (disposed || !buffer || buffer.updating) return;
    if (queue.length) {
      try { buffer.appendBuffer(queue.shift()); }
      catch { onStatus('Playback buffer is full. Open the recording download to continue.'); }
      return;
    }
    endStream();
  }
  video.addEventListener('timeupdate', () => {
    if (video.buffered.length) {
      const end = video.buffered.end(video.buffered.length - 1);
      if (end - video.currentTime < 1.5 && !video.paused && !recording.endedAt && !ended) following = true;
    }
    onPosition(video.currentTime || 0, following, !video.paused);
  });
  video.addEventListener('seeking', () => {
    if (video.buffered.length) {
      const end = video.buffered.end(video.buffered.length - 1);
      following = !recording.endedAt && !ended && end - video.currentTime < 1.5;
    }
  });
  video.addEventListener('play', () => onPosition(video.currentTime || 0, following, true));
  video.addEventListener('pause', () => onPosition(video.currentTime || 0, false, false));
  video.addEventListener('volumechange', () => onVolume());

  if (!window.MediaSource || !MediaSource.isTypeSupported(recording.mime)) {
    if (recording.endedAt) {
      video.src = contextUrl('/api/media/file', context, { recording: recording.id, inline: '1' });
      onStatus('Recorded lesson');
    } else onStatus('Live playback is unavailable in this browser. Try a current Chromium browser.');
  } else {
    source = new MediaSource();
    objectUrl = URL.createObjectURL(source);
    video.src = objectUrl;
    source.addEventListener('sourceopen', () => {
      if (disposed || buffer) return;
      try {
        buffer = source.addSourceBuffer(recording.mime);
        buffer.addEventListener('updateend', () => {
          if (video.buffered.length) {
            const end = video.buffered.end(video.buffered.length - 1);
            if (pendingSeek !== null) seek(pendingSeek, following);
            else if (following && end - video.currentTime > 3) seek(end - 0.5, true);
            if (!attemptedPlay) {
              attemptedPlay = true;
              video.play().catch(() => {});
            }
          }
          pump();
        });
        buffer.addEventListener('error', () => onStatus('Playback could not decode this recording.'));
        events = new EventSource(contextUrl('/api/media/feed', context, { recording: recording.id }));
        events.addEventListener('chunk', (event) => {
          queue.push(bytesFromBase64(event.data));
          pump();
        });
        events.addEventListener('end', () => {
          ended = true;
          following = false;
          events.close();
          onStatus('Recorded lesson');
          pump();
        });
        events.onerror = () => { if (!ended) onStatus('Reconnecting to the lesson stream…'); };
        events.onopen = () => onStatus(recording.endedAt ? 'Recorded lesson' : 'Live stream');
      } catch {
        onStatus('This browser could not open the lesson stream.');
      }
    }, { once: true });
  }
  return {
    video,
    seek(value) {
      seek(value);
      video.play().catch(() => {});
    },
    toggleSound() {
      video.muted = !video.muted;
      if (!video.muted && video.volume === 0) video.volume = 1;
    },
    goLive() {
      if (video.buffered.length) seek(video.buffered.end(video.buffered.length - 1) - 0.5, true);
      video.play().catch(() => {});
    },
    toggle() {
      if (video.paused) video.play().catch(() => {});
      else { following = false; video.pause(); }
    },
    dispose() {
      disposed = true;
      events?.close();
      video.pause();
      video.removeAttribute('src');
      video.load();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      video.remove();
    }
  };
}

export async function startBroadcast(context, mode, duration, onEnded) {
  if (!navigator.mediaDevices || !window.MediaRecorder) throw new Error('Recording requires a supported browser on localhost or HTTPS.');
  const streams = [];
  let recording;
  try {
    let stream;
    if (mode === 'screen') {
      const screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      streams.push(screen);
      const microphone = await navigator.mediaDevices.getUserMedia({ audio: true });
      streams.push(microphone);
      stream = new MediaStream([...screen.getVideoTracks(), ...microphone.getAudioTracks()]);
    } else {
      stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      streams.push(stream);
    }
    const mime = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm']
      .find((type) => MediaRecorder.isTypeSupported(type));
    if (!mime) throw new Error('This browser cannot record WebM video.');
    recording = await post(contextUrl('/api/media/start', context), { mime });
    const recorder = new MediaRecorder(stream, { mimeType: mime });
    let sequence = 0, uploads = Promise.resolve(), failure = null, stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      if (recorder.state !== 'inactive') recorder.stop();
    };
    const timer = setTimeout(stop, duration * 1000);
    recorder.ondataavailable = (event) => {
      if (!event.data.size) return;
      const index = sequence++;
      uploads = uploads.then(async () => {
        if (failure) return;
        const url = contextUrl('/api/media/segment', context, { recording: recording.id, sequence: index });
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const response = await fetch(url, { method: 'POST', body: event.data });
            if (!response.ok) throw new Error('A recording segment could not be saved.');
            return;
          } catch (error) {
            if (attempt === 2) { failure = error; stop(); }
            else await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
          }
        }
      });
    };
    recorder.onstop = async () => {
      clearTimeout(timer);
      for (const item of streams) item.getTracks().forEach((track) => track.stop());
      await uploads;
      try { await post(contextUrl('/api/media/stop', context, { recording: recording.id }), {}); }
      catch (error) { failure ||= error; }
      onEnded(failure);
    };
    recorder.onerror = () => { failure = new Error('The browser interrupted the broadcast.'); stop(); };
    stream.getVideoTracks()[0].addEventListener('ended', stop, { once: true });
    recorder.start(1000);
    return { stop, id: recording.id };
  } catch (error) {
    for (const item of streams) item.getTracks().forEach((track) => track.stop());
    if (recording) await post(contextUrl('/api/media/stop', context, { recording: recording.id }), {}).catch(() => {});
    throw error;
  }
}
