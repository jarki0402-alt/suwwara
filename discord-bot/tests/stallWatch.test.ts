import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../src/log';
import { StallWatch } from '../src/player/stallWatch';

const blockFor = (ms: number) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // a synchronous hold-up, like a long parse
  }
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('StallWatch', () => {
  afterEach(() => vi.restoreAllMocks());

  it('logs a hold-up while a song is audible', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const watch = new StallWatch(() => true);
    watch.start();
    await wait(120);
    blockFor(350);
    await wait(150);
    watch.stop();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][1])).toMatch(/tertahan \d+ ms/);
  });

  it('stays quiet when nothing is audible or nothing held up', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const silent = new StallWatch(() => false);
    silent.start();
    await wait(120);
    blockFor(350);
    await wait(150);
    silent.stop();
    const calm = new StallWatch(() => true);
    calm.start();
    await wait(450);
    calm.stop();
    expect(warn).not.toHaveBeenCalled();
  });
});
