const START = 45 / 24;

export function mountRobot(canvas, { state, still, seed, onReady }) {
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return null;
  const poster = new Image();
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const data = matchMedia("(prefers-reduced-data: reduce)");
  const connection = navigator.connection;
  let visible = false;
  let disposed = false;
  let drawn = false;
  let playing = false;
  let video;
  let frame;
  let failed = false;

  function pose(next) {
    // Keep the entire silhouette legible even with a blank brief.
    const progress = (next.torso + next.head + next.armL + next.hips) / 4;
    canvas.dataset.light = String(next.paid ? 5 : Math.round(progress * 4));
  }

  function paint(source) {
    if (disposed) return;
    if (!drawn) {
      canvas.width = 624;
      canvas.height = 1120;
    }
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    if (!drawn) {
      drawn = true;
      onReady();
    }
  }

  function showPoster() {
    if (poster.naturalWidth) paint(poster);
  }

  function nextFrame() {
    if (!playing) return;
    if (video.readyState >= 2 && !video.seeking) paint(video);
    frame = video.requestVideoFrameCallback(nextFrame);
  }

  function stop() {
    if (!video) return;
    playing = false;
    video.pause();
    if (frame !== undefined) video.cancelVideoFrameCallback(frame);
    frame = undefined;
  }

  function fallback() {
    if (disposed) return;
    failed = true;
    stop();
    showPoster();
  }

  function sync() {
    if (disposed || failed || still) return;
    if (motion.matches || data.matches || connection?.saveData ||
        navigator.hardwareConcurrency < 4 || navigator.deviceMemory < 4) {
      stop();
      showPoster();
      return;
    }
    if (!visible || document.hidden) return stop();
    if (playing) return;
    if (!video) {
      video = document.createElement("video");
      if (!video.requestVideoFrameCallback || !video.canPlayType('video/mp4; codecs="avc1.640032"')) return fallback();
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      // The website still is frame 45. A draft keeps its own slow turn rate.
      video.playbackRate = 0.9 + parseInt(seed.slice(0, 2), 16) / 2550;
      video.onerror = fallback;
      video.src = MECH_CLIP;
      video.currentTime = START;
    }
    playing = true;
    frame = video.requestVideoFrameCallback(nextFrame);
    video.play().catch(error => {
      if (playing && error.name !== "AbortError") fallback();
    });
  }

  pose(state);
  poster.onload = () => { if (!drawn || !playing) showPoster(); };
  poster.src = MECH_STILL;
  const observer = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  });
  if (!still) {
    observer.observe(canvas);
    document.addEventListener("visibilitychange", sync);
    motion.addEventListener("change", sync);
    data.addEventListener("change", sync);
    connection?.addEventListener("change", sync);
  }

  return {
    pose,
    dispose() {
      disposed = true;
      observer.disconnect();
      document.removeEventListener("visibilitychange", sync);
      motion.removeEventListener("change", sync);
      data.removeEventListener("change", sync);
      connection?.removeEventListener("change", sync);
      poster.onload = null;
      stop();
      if (video) {
        video.onerror = null;
        video.removeAttribute("src");
        video.load();
      }
    },
  };
}
