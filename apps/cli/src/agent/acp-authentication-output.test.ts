import { describe, expect, it } from 'vitest';

import {
  AcpAgentAuthorizationOutputParser,
  BuiltinAuthenticationOutputParser,
} from './acp-authentication-output';

describe('BuiltinAuthenticationOutputParser', () => {
  it('parses Codex device authorization across output chunks', () => {
    const parser = new BuiltinAuthenticationOutputParser('codex');

    expect(
      parser.push(
        'Open this link in your browser\nhttps://auth.openai.com/codex/device\n' +
          'Enter this one-time '
      )
    ).toEqual({ authorizationUrl: 'https://auth.openai.com/codex/device' });
    expect(parser.push('code (expires in 15 minutes)\nDQGR-SB46E\n')).toEqual({
      authorizationUrl: 'https://auth.openai.com/codex/device',
      userCode: 'DQGR-SB46E',
      expiresInSeconds: 900,
    });
    expect(parser.push('Waiting for authorization\n')).toBeUndefined();
  });

  it('parses Kimi device authorization and the code embedded in its URL', () => {
    const parser = new BuiltinAuthenticationOutputParser('kimi');

    expect(
      parser.push(
        'Opening browser for Kimi device login: ' +
          'https://www.kimi.com/code/authorize_device?user_code=GI5T-ACD0\n' +
          'Code expires in 1800s.\n'
      )
    ).toEqual({
      authorizationUrl: 'https://www.kimi.com/code/authorize_device?user_code=GI5T-ACD0',
      userCode: 'GI5T-ACD0',
      expiresInSeconds: 1800,
    });
  });

  it('parses Grok device authorization from the trusted xAI account host', () => {
    const parser = new BuiltinAuthenticationOutputParser('grok');
    const url = 'https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH';

    expect(parser.push(`Open this URL to authenticate:\n${url}\n`)).toEqual({
      authorizationUrl: url,
      userCode: 'ABCD-EFGH',
    });
  });

  it('strips terminal hyperlinks and exposes Claude manual-code fallback', () => {
    const parser = new BuiltinAuthenticationOutputParser('claude');
    const url = 'https://claude.com/cai/oauth/authorize?code=true&client_id=test&state=state-value';

    expect(
      parser.push(
        `If the browser did not open, visit: \u001b]8;;${url}\u0007\u001b[94m${url}\u001b[39m\u001b]8;;\u0007\n` +
          'Paste code here if prompted > '
      )
    ).toEqual({
      authorizationUrl: url,
      acceptsAuthorizationCode: true,
    });
  });

  it('offers the complete Google sign-in URL once, without a device code, for Antigravity', () => {
    const parser = new BuiltinAuthenticationOutputParser('antigravity');
    const prefix = 'https://accounts.google.com/o/oauth2/auth?client_id=test&code_challenge=ABCD-';
    const url = `${prefix}EFGH&state=synthetic`;
    expect(
      parser.push(`Open this link in a browser to log in with Google:\n\n  ${prefix}EFGH`)
    ).toBeUndefined();
    expect(parser.push('&state=synthetic')).toBeUndefined();
    expect(parser.push('\n')).toEqual({
      authorizationUrl: url,
      acceptsAuthorizationCode: true,
    });
    expect(parser.push('\nThen paste the authorization code or the full URL:\n')).toBeUndefined();
  });

  it.each([
    'https://accounts.google.com.attacker.example/o/oauth2/auth',
    'https://accounts.google.com/help',
    'https://www.kimi.com/code/authorize_device',
    'http://accounts.google.com/o/oauth2/auth',
  ])('rejects unrelated Antigravity authorization URL %s', (url) => {
    const parser = new BuiltinAuthenticationOutputParser('antigravity');
    expect(parser.push(`${url}\n`)).toBeUndefined();
  });

  it('does not expose URLs outside the provider allowlist', () => {
    const parser = new BuiltinAuthenticationOutputParser('codex');

    expect(parser.push('Open https://attacker.example/codex/device and continue')).toBeUndefined();
  });
});

describe('AcpAgentAuthorizationOutputParser', () => {
  it('offers an https authorization URL a third-party agent printed', () => {
    const parser = new AcpAgentAuthorizationOutputParser();
    const url = 'https://accounts.google.com/o/oauth2/auth?client_id=test&scope=profile';

    expect(parser.push(`Visit ${url} to finish signing in\n`)).toEqual({
      authorizationUrl: url,
    });
  });

  it('ignores links that are not authorization endpoints', () => {
    const parser = new AcpAgentAuthorizationOutputParser();

    expect(
      parser.push('Read the docs at https://example.com/docs/getting-started for setup')
    ).toBeUndefined();
  });

  it('ignores plaintext http URLs', () => {
    const parser = new AcpAgentAuthorizationOutputParser();

    expect(parser.push('Open http://example.com/oauth/authorize?client_id=test')).toBeUndefined();
  });

  it('never offers to send an authorization code back over the protocol channel', () => {
    const parser = new AcpAgentAuthorizationOutputParser();
    const url = 'https://example.com/device?user_code=ABCD-EFGH';

    expect(parser.push(`Enter the code at ${url}\n`)).toEqual({
      authorizationUrl: url,
      userCode: 'ABCD-EFGH',
    });
  });

  it('waits for a closing delimiter across split chunks and flushes at EOF across providers', () => {
    const claude = new BuiltinAuthenticationOutputParser('claude');
    expect(claude.push('Visit https://claude.ai/oauth/authorize?client_id=abc')).toBeUndefined();
    expect(claude.push('&state=xyz-123\n')).toEqual({
      authorizationUrl: 'https://claude.ai/oauth/authorize?client_id=abc&state=xyz-123',
      acceptsAuthorizationCode: true,
    });

    const acp = new AcpAgentAuthorizationOutputParser();
    expect(
      acp.push('Authenticate at https://accounts.google.com/o/oauth2/auth?client_id=1')
    ).toBeUndefined();
    expect(acp.push('&scope=openid&state=full-token')).toBeUndefined();
    expect(acp.flush()).toEqual({
      authorizationUrl:
        'https://accounts.google.com/o/oauth2/auth?client_id=1&scope=openid&state=full-token',
    });
  });
});
