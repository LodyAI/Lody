import { describe, expect, it } from 'vitest';
import {
  avcFrameInfo,
  createBaguetteH264Parser,
  parseAvcDescription,
} from '../ios-simulator/service';
import { description, frame } from '../ios-simulator/h264.test-fixtures';
import {
  DeviceH264Flow,
  SIMULATOR_AVC_MAGIC,
  SimulatorFrameFlow,
  jpegDimensions,
  simulatorScale,
} from './gateway';

describe('simulator frame & H.264 flow', () => {
  it('enforces JPEG credit, FPS pacing, oversized isolation, cumulative ACKs, and scale', () => {
    const f = new SimulatorFrameFlow(true);
    f.offer(Buffer.alloc(300 * 1024, 1));
    expect(f.take(0)?.readUInt32BE(4)).toBe(1);
    for (let n = 2; n <= 10; n++) {
      f.offer(Buffer.alloc(300 * 1024, n));
      expect(f.take(n * 40)).toBeUndefined();
    }
    expect([f.acknowledge(1000), f.take(900), f.acknowledge(1)]).toEqual([false, undefined, true]);
    expect(f.take(1000)?.subarray(8)).toEqual(Buffer.alloc(300 * 1024, 10));

    const p = new SimulatorFrameFlow(true);
    p.offer(Buffer.from([1]));
    expect(p.take(0)?.subarray(8)).toEqual(Buffer.from([1]));
    p.offer(Buffer.from([2]));
    expect(p.take(10)).toBeUndefined();
    p.offer(Buffer.from([3]));
    expect(p.take(33)).toBeUndefined();
    expect(p.take(34)?.subarray(8)).toEqual(Buffer.from([3]));
    for (let i = 3; i <= 4; i++) {
      p.offer(Buffer.from([i + 1]));
      expect(p.take(i * 34)?.readUInt32BE(4)).toBe(i);
    }
    p.offer(Buffer.from([9]));
    expect([
      p.take(200),
      p.acknowledge(1),
      p.acknowledge(1),
      p.take(1100),
      p.acknowledge(4),
    ]).toEqual([undefined, true, true, undefined, true]);
    expect(p.take(1100)?.subarray(8)).toEqual(Buffer.from([9]));

    const jpeg = Buffer.from([255, 216, 255, 192, 0, 11, 8, 9, 252, 4, 155, 1, 1, 17, 0]);
    expect(jpegDimensions(jpeg)).toEqual({ width: 1179, height: 2556 });
    expect(jpegDimensions(jpeg.subarray(0, 10))).toBeUndefined();
    jpeg.writeUInt16BE(65535, 7);
    expect(jpegDimensions(jpeg)).toBeUndefined();
    const nat = { width: 1200, height: 2600 };
    expect(simulatorScale(nat, { width: 300, height: 650, dpr: 2 }, true)).toBe(2);
    expect(simulatorScale(nat, { width: 650, height: 300, dpr: 2 }, true)).toBe(2);
    expect(simulatorScale(nat, { width: 300, height: 650, dpr: 2 }, false)).toBe(1);
    expect(simulatorScale(nat, { width: 1200, height: 2600, dpr: 2 }, true)).toBe(1);
  });

  it('validates AVC SPS/PPS, preserves delta order, detects gaps, and rate-limits IDR recovery', () => {
    const cfg = parseAvcDescription(description);
    const hi = Buffer.from(
      '01640033ffe1001627640033ac13141001280507bb9a81010103c201084201000428ee3cb0',
      'hex'
    );
    expect(parseAvcDescription(hi).frameBits).toBeGreaterThanOrEqual(4);
    expect(cfg).toMatchObject({ frameBits: 4, ppsId: 0 });
    expect(avcFrameInfo(frame(7).subarray(1), cfg)).toEqual({
      key: false,
      reference: true,
      frameNum: 7,
    });
    expect(() => parseAvcDescription(description.subarray(0, 10))).toThrow();
    expect(() => avcFrameInfo(Buffer.from([0, 0, 1, 0, 0x41]), cfg)).toThrow();
    expect(() => avcFrameInfo(frame(2, true).subarray(1), cfg)).toThrow();

    const make = (remote = true) => {
      const reqs: number[] = [],
        parse = createBaguetteH264Parser();
      const f = new DeviceH264Flow(remote, () => reqs.push(1));
      const offer = (raw: Buffer, now: number) => parse(raw).forEach((p) => f.offer(p, now));
      offer(Buffer.concat([Buffer.from([1]), description]), 0);
      return { f, offer, reqs };
    };
    const local = make(false);
    const pkts: Buffer[] = [];
    for (let i = 0; i < 18; i++) {
      local.offer(frame(i % 16, i === 0), i);
      const p = local.f.take(i);
      if (p) pkts.push(p);
    }
    expect(pkts).toHaveLength(18);
    expect([pkts[0]?.readUInt32BE(0), pkts[1]?.readUInt16BE(9)]).toEqual([SIMULATOR_AVC_MAGIC, 0]);
    expect(pkts[0]?.subarray(11, 11 + description.length)).toEqual(description);
    expect([local.f.acknowledge(19), local.f.acknowledge(18)]).toEqual([false, true]);
    const bad = frame(1);
    bad[0] = 2;
    expect(() => local.offer(bad, 21)).toThrow();
    local.f.offer({ type: 'configuration', data: Buffer.from([1, 77, 0, 31]) }, 22);
    local.f.offer({ type: 'frame', key: false, data: Buffer.from([3]) }, 23);
    expect(local.f.take(23)).toBeUndefined();
    local.f.offer({ type: 'frame', key: true, data: Buffer.from([4]) }, 24);
    expect(local.f.take(24)?.subarray(11)).toEqual(Buffer.from([1, 77, 0, 31, 4]));

    const gap = make();
    gap.offer(frame(0, true, 1000), 0);
    expect(gap.f.take(0)?.readUInt32BE(4)).toBe(1);
    gap.offer(frame(2), 100);
    gap.offer(frame(3), 105);
    expect([gap.f.take(105), gap.reqs.length]).toEqual([undefined, 1]);
    gap.offer(frame(0, true, 1000), 110);
    const fresh = gap.f.take(110);
    expect([fresh?.[8], fresh?.readUInt32BE(4), gap.f.acknowledge(2)]).toEqual([2, 2, true]);

    const bud = make();
    bud.offer(frame(0), 0);
    bud.offer(frame(1), 1);
    expect(bud.f.take(1300)).toBeUndefined();
    for (let i = 0; i < 10; i++) bud.f.recover(1301 + i);
    expect(bud.reqs.length).toBe(1);
    bud.offer(frame(2), 1330);
    expect(bud.f.take(1331)).toBeUndefined();
    bud.offer(frame(0, true, 300_000), 1340);
    expect(bud.f.take(1340)?.[8]).toBe(2);
    bud.f.recover(2500);
    expect([bud.reqs.length, bud.f.acknowledge(1)]).toEqual([1, true]);
    bud.f.take(2500);
    expect(bud.reqs.length).toBe(2);
  });
});
