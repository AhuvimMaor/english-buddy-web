import { describe, it, expect } from 'vitest';
import { IceCandidateBuffer, createSerialQueue } from './webrtcSignaling';

describe('createSerialQueue', () => {
  it('runs tasks in order even when earlier tasks are slower', async () => {
    const queue = createSerialQueue();
    const order: number[] = [];
    queue.enqueue(async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push(1);
    });
    queue.enqueue(async () => {
      order.push(2);
    });
    await queue.idle();
    expect(order).toEqual([1, 2]);
  });

  it('continues after a task throws', async () => {
    const queue = createSerialQueue();
    const order: number[] = [];
    queue.enqueue(async () => {
      throw new Error('boom');
    });
    queue.enqueue(async () => {
      order.push(2);
    });
    await queue.idle();
    expect(order).toEqual([2]);
  });
});

describe('IceCandidateBuffer', () => {
  it('holds candidates until a remote description exists, then drains them', () => {
    const buffer = new IceCandidateBuffer();
    const a = { candidate: 'a', sdpMid: '0', sdpMLineIndex: 0 };
    const b = { candidate: 'b', sdpMid: '0', sdpMLineIndex: 0 };
    expect(buffer.add(a)).toBe('queued');
    expect(buffer.add(b)).toBe('queued');
    expect(buffer.markRemoteDescriptionReady()).toEqual([a, b]);
    expect(buffer.add({ candidate: 'c', sdpMid: '0', sdpMLineIndex: 0 })).toBe('ready');
  });
});
