import assert from 'node:assert/strict'
import test from 'node:test'
import { allowsTodayEmbedFrameNavigation, withTodayEmbedReferrer } from './embed-frames-core.ts'

void test('a Today window lets only embed frames load YouTube and X players', () => {
  const frame = (url, isMainFrame = false) => ({ url, isMainFrame })
  assert.equal(
    allowsTodayEmbedFrameNavigation(frame('https://www.youtube-nocookie.com/embed/x')),
    true
  )
  assert.equal(
    allowsTodayEmbedFrameNavigation(frame('https://platform.twitter.com/embed/Tweet.html?id=1')),
    true
  )
  // The page itself never navigates there, and nothing else loads in a frame.
  assert.equal(
    allowsTodayEmbedFrameNavigation(frame('https://www.youtube-nocookie.com/embed/x', true)),
    false
  )
  assert.equal(allowsTodayEmbedFrameNavigation(frame('https://www.youtube.com/watch?v=x')), false)
  assert.equal(
    allowsTodayEmbedFrameNavigation(frame('http://platform.twitter.com/embed/Tweet.html')),
    false
  )
  assert.equal(
    allowsTodayEmbedFrameNavigation(frame('https://evil.example/https://platform.twitter.com')),
    false
  )
  assert.equal(allowsTodayEmbedFrameNavigation(frame('not a url')), false)
})

void test('a YouTube player request from the app document names the app as its referrer', () => {
  const sent = withTodayEmbedReferrer(
    { url: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0', requestHeaders: {} },
    'ai.lody.desktop'
  )
  assert.equal(sent.Referer, 'https://ai.lody.desktop/')
  // A referrer the browser already sent (a dev server origin) is kept.
  assert.equal(
    withTodayEmbedReferrer(
      {
        url: 'https://www.youtube-nocookie.com/embed/x',
        requestHeaders: { Referer: 'http://localhost:5173/' }
      },
      'ai.lody.desktop'
    ).Referer,
    'http://localhost:5173/'
  )
  // Other requests, including the player's own subresources, are untouched.
  assert.equal(
    withTodayEmbedReferrer(
      { url: 'https://www.youtube-nocookie.com/s/player/base.js', requestHeaders: {} },
      'ai.lody.desktop'
    ).Referer,
    undefined
  )
  assert.equal(
    withTodayEmbedReferrer({ url: 'https://example.com/embed/x', requestHeaders: {} }, 'a').Referer,
    undefined
  )
})
