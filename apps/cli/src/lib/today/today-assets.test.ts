import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  downloadTodayImageUrl,
  isPublicTodayFetchAddress,
  isTodayImageInlineable,
  sniffTodayImage,
} from './today-assets';

/** A PNG whose header declares `width`×`height`; the body is never decoded. */
function pngHeader(width: number, height: number, padding = 0): Uint8Array {
  const bytes = new Uint8Array(33 + padding);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13], 0);
  bytes.set(
    [...'IHDR'].map((char) => char.charCodeAt(0)),
    12
  );
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

describe('Today image headers', () => {
  it('reads type and size of PNG, JPEG, WebP and GIF, and tells animated GIFs apart', () => {
    expect(sniffTodayImage(pngHeader(1200, 800))).toEqual({
      mime: 'image/png',
      width: 1200,
      height: 800,
      animated: false,
    });

    const jpeg = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c,
      0x02, 0x58, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    expect(sniffTodayImage(jpeg)).toMatchObject({ mime: 'image/jpeg', width: 600, height: 300 });

    const webp = new Uint8Array(30);
    webp.set(
      [...'RIFF\0\0\0\0WEBPVP8X'].map((char) => char.charCodeAt(0)),
      0
    );
    webp[20] = 0x02;
    webp.set([0x1f, 0x03, 0x00, 0xc7, 0x00, 0x00], 24); // 800 × 200
    expect(sniffTodayImage(webp)).toEqual({
      mime: 'image/webp',
      width: 800,
      height: 200,
      animated: true,
    });

    const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00, 0x02, 0x01, 0x00, 0x00];
    const gif = (frames: number) =>
      Uint8Array.from([
        ...[...'GIF89a'].map((char) => char.charCodeAt(0)),
        0x10,
        0x00,
        0x08,
        0x00,
        0x00,
        0x00,
        0x00,
        ...Array.from({ length: frames }, () => frame).flat(),
        0x3b,
      ]);
    expect(sniffTodayImage(gif(1))).toEqual({
      mime: 'image/gif',
      width: 16,
      height: 8,
      animated: false,
    });
    expect(sniffTodayImage(gif(2))?.animated).toBe(true);

    expect(sniffTodayImage(new TextEncoder().encode('{"not":"an image"}'))).toBeNull();
    expect(
      sniffTodayImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))
    ).toBeNull();
  });
});

describe('Today image URL fetches', () => {
  let server: http.Server;
  let port = 0;
  const served = { image: Buffer.alloc(0) };

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      if (request.url === '/image.png') {
        response.writeHead(200, { 'content-type': 'image/png' });
        response.end(served.image);
      } else if (request.url === '/to-private') {
        response.writeHead(302, { location: 'http://10.1.2.3/image.png' });
        response.end();
      } else if (request.url?.startsWith('/loop')) {
        response.writeHead(302, { location: `http://img.test:${port}/loop` });
        response.end();
      } else if (request.url === '/huge') {
        response.writeHead(200);
        const chunk = Buffer.alloc(1024 * 1024);
        let sent = 0;
        const pump = () => {
          while (sent < 60) {
            sent += 1;
            if (!response.write(chunk)) return void response.once('drain', pump);
          }
          response.end();
        };
        pump();
      } else {
        response.writeHead(404);
        response.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const options = {
    resolve: async (host: string) =>
      host === 'img.test' ? [{ address: '127.0.0.1', family: 4 }] : [],
    isAllowedAddress: (address: string) =>
      address === '127.0.0.1' || isPublicTodayFetchAddress(address),
  };

  it('classifies non-public IPv4 and IPv6 addresses, including IPv4-mapped IPv6', () => {
    for (const address of [
      '0.0.0.0',
      '127.0.0.1',
      '10.0.0.1',
      '172.16.5.4',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
    ]) {
      expect(isPublicTodayFetchAddress(address), address).toBe(false);
    }
    for (const address of [
      '93.184.216.34',
      '100.128.0.1',
      '2606:4700::6810:84e5',
      '::ffff:8.8.8.8',
    ]) {
      expect(isPublicTodayFetchAddress(address), address).toBe(true);
    }
  });

  it('connects to the vetted address of a host only the injected resolver knows, and refuses private targets, schemes and redirect loops', async () => {
    served.image = Buffer.from(pngHeader(8, 8, 16));
    const fetched = await downloadTodayImageUrl(`http://img.test:${port}/image.png`, options);
    expect(Buffer.from(fetched.bytes)).toEqual(served.image);
    expect(fetched.fileName).toBe('image.png');

    await expect(downloadTodayImageUrl(`http://127.0.0.1:${port}/image.png`)).rejects.toThrow(
      /non-public address \(127\.0\.0\.1\)/
    );
    await expect(
      downloadTodayImageUrl(`http://[::ffff:127.0.0.1]:${port}/image.png`)
    ).rejects.toThrow(/non-public address/);
    await expect(
      downloadTodayImageUrl(`http://img.test:${port}/to-private`, options)
    ).rejects.toThrow(/non-public address \(10\.1\.2\.3\)/);
    await expect(downloadTodayImageUrl(`http://img.test:${port}/loop`, options)).rejects.toThrow(
      /redirected more than 3 times/
    );
    await expect(downloadTodayImageUrl('file:///etc/passwd', options)).rejects.toThrow(
      /must use http or https/
    );
    await expect(downloadTodayImageUrl(`http://img.test:${port}/huge`, options)).rejects.toThrow(
      /exceeds 50 MB/
    );
  });
});

describe('Today inline images', () => {
  it('inlines only originals within 1 MB and a 1568 px long side', () => {
    expect(isTodayImageInlineable({ width: 1568, height: 900 }, 1024 * 1024)).toBe(true);
    expect(isTodayImageInlineable({ width: 1569, height: 900 }, 1000)).toBe(false);
    expect(isTodayImageInlineable({ width: 800, height: 600 }, 1024 * 1024 + 1)).toBe(false);
  });
});
