import { describe, expect, it } from 'vitest';
import {
  findTodayLinks,
  todayEmbedFor,
  todayEmbedFrameSrc,
} from '../src/components/today/today-links';

const hrefs = (text: string) => findTodayLinks(text).map((link) => link.href);
const spans = (text: string) =>
  findTodayLinks(text).map((link) => text.slice(link.start, link.end));

describe('Today links', () => {
  it('finds http, https and www addresses inside a note', () => {
    const text = 'see https://lody.ai/docs and http://localhost:3000/x or www.notion.so/page';
    expect(spans(text)).toEqual([
      'https://lody.ai/docs',
      'http://localhost:3000/x',
      'www.notion.so/page',
    ]);
    expect(hrefs(text)).toEqual([
      'https://lody.ai/docs',
      'http://localhost:3000/x',
      'https://www.notion.so/page',
    ]);
  });

  it('leaves sentence punctuation and closing brackets outside the link', () => {
    expect(spans('Read https://a.dev/x. Then (https://b.dev/y), and "https://c.dev/z"!')).toEqual([
      'https://a.dev/x',
      'https://b.dev/y',
      'https://c.dev/z',
    ]);
    expect(spans('wiki https://en.wikipedia.org/wiki/Loro_(software) end')).toEqual([
      'https://en.wikipedia.org/wiki/Loro_(software)',
    ]);
  });

  it('stops at Chinese punctuation written right after an address', () => {
    expect(spans('看这个https://lody.ai/today，很好用。还有https://x.com/a/status/1。')).toEqual([
      'https://lody.ai/today',
      'https://x.com/a/status/1',
    ]);
  });

  it('never runs a link through a mention or across a line break', () => {
    expect(spans('https://a.dev/x￼https://b.dev\nnext')).toEqual([
      'https://a.dev/x',
      'https://b.dev',
    ]);
  });

  it('ignores schemes it would not open and text that only looks like an address', () => {
    expect(spans('javascript:alert(1) file:///etc/passwd ftp://a.dev mail@www.a.dev https:// x')).toEqual(
      []
    );
  });
});

describe('Today embeds', () => {
  it('embeds a YouTube video when the node is only its address', () => {
    for (const url of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtube.com/watch?feature=share&v=dQw4w9WgXcQ',
      'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtu.be/dQw4w9WgXcQ?si=abc',
      'https://www.youtube.com/shorts/dQw4w9WgXcQ',
      'https://www.youtube.com/live/dQw4w9WgXcQ',
      '  https://www.youtube.com/watch?v=dQw4w9WgXcQ  ',
    ]) {
      expect(todayEmbedFor(url)).toMatchObject({ kind: 'youtube', videoId: 'dQw4w9WgXcQ' });
    }
  });

  it('keeps a YouTube start time', () => {
    expect(todayEmbedFor('https://youtu.be/dQw4w9WgXcQ?t=90')).toMatchObject({ startSeconds: 90 });
    expect(todayEmbedFor('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m5s')).toMatchObject({
      startSeconds: 65,
    });
  });

  it('embeds an X or Twitter post when the node is only its address', () => {
    for (const url of [
      'https://x.com/jack/status/20',
      'https://twitter.com/jack/status/20?s=20',
      'https://mobile.twitter.com/jack/status/20/photo/1',
      'https://www.x.com/i/web/status/20',
    ]) {
      expect(todayEmbedFor(url)).toEqual({ kind: 'x', postId: '20', url: expect.any(String) });
    }
  });

  it('shows only a link when the address shares the node with other text', () => {
    expect(todayEmbedFor('watch https://youtu.be/dQw4w9WgXcQ')).toBeNull();
    expect(todayEmbedFor('https://youtu.be/dQw4w9WgXcQ https://x.com/jack/status/20')).toBeNull();
    expect(todayEmbedFor('https://youtu.be/dQw4w9WgXcQ\nnotes')).toBeNull();
  });

  it('does not embed other pages of those sites', () => {
    expect(todayEmbedFor('https://www.youtube.com/@lody')).toBeNull();
    expect(todayEmbedFor('https://www.youtube.com/watch?v=short')).toBeNull();
    expect(todayEmbedFor('https://x.com/jack')).toBeNull();
    expect(todayEmbedFor('https://x.com/jack/status/abc')).toBeNull();
    expect(todayEmbedFor('https://notyoutube.com/watch?v=dQw4w9WgXcQ')).toBeNull();
  });

  it('loads YouTube from its no-cookie player and X from its post frame in the app theme', () => {
    const video = todayEmbedFor('https://youtu.be/dQw4w9WgXcQ?t=90')!;
    expect(new URL(todayEmbedFrameSrc(video, 'dark')).origin).toBe('https://www.youtube-nocookie.com');
    expect(todayEmbedFrameSrc(video, 'dark')).toContain('/embed/dQw4w9WgXcQ?');
    expect(new URL(todayEmbedFrameSrc(video, 'dark')).searchParams.get('start')).toBe('90');

    const post = todayEmbedFor('https://x.com/jack/status/20')!;
    const src = new URL(todayEmbedFrameSrc(post, 'dark'));
    expect(src.origin).toBe('https://platform.twitter.com');
    expect(src.searchParams.get('id')).toBe('20');
    expect(src.searchParams.get('theme')).toBe('dark');
    expect(src.searchParams.get('dnt')).toBe('true');
  });
});
