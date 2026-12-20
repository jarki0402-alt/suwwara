import { afterEach, describe, expect, it } from 'vitest';
import { clearRefusals, noteStuck, parseRefusal, playability, refusalFor, refusalResponse, rememberRefusal, ResolveRefusedError } from '../../server/src/youtube/refusals';

afterEach(() => clearRefusals());

describe('refusals', () => {
  it('reads the reason from ytdlp-service and ignores anything else', () => {
    expect(parseRefusal('{"detail":{"reason":"account","message":"Sign in to confirm your age"}}')).toEqual({
      reason: 'account',
      message: 'Sign in to confirm your age',
    });
    expect(parseRefusal('{"detail":"ERROR: something broke"}')).toBeNull();
    expect(parseRefusal('<html>502</html>')).toBeNull();
    expect(parseRefusal('{"detail":{"reason":"weird"}}')).toBeNull();
  });

  it('remembers each kind for its own time', () => {
    const now = 1_000_000;
    rememberRefusal('gone1', 'gone', now);
    rememberRefusal('age1', 'account', now);
    rememberRefusal('bot1', 'limited', now);
    expect(refusalFor('bot1', now + 60_000)).toBe('limited');
    expect(refusalFor('bot1', now + 3 * 60_000)).toBeNull();
    expect(refusalFor('age1', now + 30 * 60_000)).toBe('account');
    expect(refusalFor('age1', now + 2 * 60 * 60_000)).toBeNull();
    expect(refusalFor('gone1', now + 23 * 60 * 60_000)).toBe('gone');
  });

  it('tells the player to skip for good or to wait', () => {
    rememberRefusal('gone1', 'gone');
    rememberRefusal('age1', 'account');
    rememberRefusal('bot1', 'limited');
    expect(playability('gone1')).toBe('unplayable');
    expect(playability('age1')).toBe('unplayable');
    expect(playability('bot1')).toBe('limited');
    expect(playability('fine')).toBe('ok');
  });

  it('answers 410 for unplayable, 503 with Retry-After for limited, nothing for other errors', () => {
    expect(refusalResponse(new ResolveRefusedError('gone', 'x'))?.status).toBe(410);
    expect(refusalResponse(new ResolveRefusedError('account', 'x'))?.status).toBe(410);
    const limited = refusalResponse(new ResolveRefusedError('limited', 'x'));
    expect(limited?.status).toBe(503);
    expect(limited?.retryAfterSec).toBe(120);
    expect(refusalResponse(new Error('timeout'))).toBeNull();
  });

  it('stays bounded however many videos are refused', () => {
    for (let index = 0; index < 700; index += 1) rememberRefusal(`v${index}`, 'gone');
    expect(refusalFor('v0')).toBeNull();
    expect(refusalFor('v699')).toBe('gone');
  });

  it('puts a song on hold after its second bad ending, not its first', () => {
    const now = 1_000_000;
    expect(noteStuck('loop1', 'test', now)).toBe(false);
    expect(playability('loop1')).toBe('ok');
    expect(noteStuck('loop1', 'test', now + 60_000)).toBe(true);
    expect(refusalFor('loop1', now + 60_000)).toBe('stuck');
    expect(refusalResponse(new ResolveRefusedError('stuck', 'x'))?.status).toBe(410);
    // Ten minutes, then a fresh try.
    expect(refusalFor('loop1', now + 60_000 + 9 * 60_000)).toBe('stuck');
    expect(refusalFor('loop1', now + 60_000 + 11 * 60_000)).toBeNull();
  });

  it('reads "unplayable" to the player while a song is on hold', () => {
    noteStuck('loop2', 'test');
    noteStuck('loop2', 'test', Date.now() + 61_000);
    expect(playability('loop2')).toBe('unplayable');
  });

  it('counts the parallel chunk fetches of one failed play as one bad ending', () => {
    const now = 1_000_000;
    expect(noteStuck('burst', 'test', now)).toBe(false);
    expect(noteStuck('burst', 'test', now + 200)).toBe(false);
    expect(noteStuck('burst', 'test', now + 5_000)).toBe(false);
    expect(refusalFor('burst', now + 5_000)).toBeNull();
    // A real second try, a minute or more later, still puts a looping song on hold.
    expect(noteStuck('burst', 'test', now + 70_000)).toBe(true);
  });

  it('forgets a lone bad ending after the window', () => {
    const now = 1_000_000;
    noteStuck('once', 'test', now);
    expect(noteStuck('once', 'test', now + 16 * 60_000)).toBe(false);
    expect(refusalFor('once', now + 16 * 60_000)).toBeNull();
  });

  it('never takes "stuck" from ytdlp-service, it is only the backend\'s own', () => {
    expect(parseRefusal('{"detail":{"reason":"stuck","message":"x"}}')).toBeNull();
  });
});
