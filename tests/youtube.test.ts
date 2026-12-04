import { describe, expect, it } from 'vitest';
import { parseTimeOffset, parseYouTubeUrl, youTubeEmbedUrl } from '../src/audio_capture/youtube';

const ID = 'dQw4w9WgXcQ';

describe('YouTube link parsing', () => {
  it.each([
    `https://www.youtube.com/watch?v=${ID}`,
    `https://youtube.com/watch?v=${ID}&list=PL123&index=2`,
    `https://m.youtube.com/watch?v=${ID}`,
    `https://music.youtube.com/watch?v=${ID}&feature=share`,
    `https://youtu.be/${ID}`,
    `https://youtu.be/${ID}?si=abcdef`,
    `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/embed/${ID}`,
    `https://www.youtube.com/live/${ID}?feature=share`,
    `https://www.youtube-nocookie.com/embed/${ID}`,
    `youtube.com/watch?v=${ID}`,
    `  ${ID}  `,
  ])('extracts the id from %s', (url) => {
    expect(parseYouTubeUrl(url)?.id).toBe(ID);
  });

  it.each([
    'https://vimeo.com/12345',
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/channel/UC123',
    'not a url at all',
    '',
    'https://evil.example/watch?v=dQw4w9WgXcQ',
  ])('rejects %s', (url) => {
    expect(parseYouTubeUrl(url)).toBeNull();
  });

  it('reads start offsets', () => {
    expect(parseYouTubeUrl(`https://youtu.be/${ID}?t=95`)?.start).toBe(95);
    expect(parseYouTubeUrl(`https://www.youtube.com/watch?v=${ID}&t=1m30s`)?.start).toBe(90);
    expect(parseTimeOffset('1h2m3s')).toBe(3723);
    expect(parseTimeOffset('garbage')).toBe(0);
  });

  it('builds a privacy-enhanced autoplay embed URL', () => {
    const url = new URL(youTubeEmbedUrl({ id: ID, start: 42 }));
    expect(url.hostname).toBe('www.youtube-nocookie.com');
    expect(url.pathname).toBe(`/embed/${ID}`);
    expect(url.searchParams.get('autoplay')).toBe('1');
    expect(url.searchParams.get('start')).toBe('42');
  });
});
