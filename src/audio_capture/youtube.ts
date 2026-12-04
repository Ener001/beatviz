/**
 * YouTube link support.
 *
 * The video plays in YouTube's official embedded player (privacy-enhanced
 * youtube-nocookie.com domain). Its audio cannot be read directly (cross-origin iframe),
 * so it is captured with getDisplayMedia on *this* tab (`preferCurrentTab`), which feeds
 * the same capture worklet as every other source. Nothing is downloaded.
 */

export interface YouTubeRef {
  id: string;
  /** Start offset in seconds (from t= / start= parameters), 0 if absent. */
  start: number;
}

const ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** Parse "1h2m3s", "90s", "90" style time offsets into seconds. */
export function parseTimeOffset(value: string | null): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value);
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  if (!m || (!m[1] && !m[2] && !m[3])) return 0;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

/**
 * Extract the video id (and start time) from any common YouTube URL form, or a bare id:
 * watch?v=, youtu.be/, /shorts/, /embed/, /live/, /v/, music.youtube.com, m.youtube.com.
 */
export function parseYouTubeUrl(input: string): YouTubeRef | null {
  const text = input.trim();
  if (ID_RE.test(text)) return { id: text, start: 0 };
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  let id: string | null = null;
  if (host === 'youtu.be') {
    id = url.pathname.split('/')[1] ?? null;
  } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (url.pathname === '/watch') id = url.searchParams.get('v');
    else {
      const m = /^\/(?:shorts|embed|live|v)\/([^/?#]+)/.exec(url.pathname);
      id = m ? m[1] : null;
    }
  }
  if (!id || !ID_RE.test(id)) return null;
  const start = parseTimeOffset(url.searchParams.get('t') ?? url.searchParams.get('start'));
  return { id, start };
}

export function youTubeEmbedUrl(ref: YouTubeRef): string {
  const params = new URLSearchParams({
    autoplay: '1',
    playsinline: '1',
    rel: '0',
    modestbranding: '1',
  });
  if (ref.start > 0) params.set('start', String(Math.floor(ref.start)));
  return `https://www.youtube-nocookie.com/embed/${ref.id}?${params}`;
}
