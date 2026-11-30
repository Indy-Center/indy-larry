import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelName, prepareChannelIdSend } from '../src/managed-channels';
import { fakeDiscord, GUILD } from './fake-discord';

const CATEGORY = '200000000000000000';
const ELSEWHERE = '299999999999999999';
const CHANNEL = '700000000000000001';

const env = { DISCORD_TOKEN: 'token', GUILD_ID: GUILD, CHANNEL_CATEGORIES: `training:${CATEGORY}` };

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('channelName', () => {
  it('writes a name the way Discord stores it', () => {
    expect(channelName('Jo Rivera')).toBe('jo-rivera');
    expect(channelName("  Seán O'Brien-Smith ")).toBe('sean-o-brien-smith');
    expect(channelName('Jo 1234567')).toBe('jo-1234567');
  });
});

describe('prepareChannelIdSend', () => {
  it('accepts a channel under a category Larry looks after', async () => {
    fakeDiscord({ channels: [{ id: CHANNEL, name: 'jo-rivera', type: 0, parent_id: CATEGORY, guild_id: GUILD }] });
    const job = await prepareChannelIdSend(env, { channelId: CHANNEL, content: 'hello' });
    expect(job.target).toEqual({ channelId: CHANNEL });
    expect(job.message.content).toBe('hello');
  });

  it('refuses a channel anywhere else, and one Larry cannot see', async () => {
    fakeDiscord({ channels: [{ id: CHANNEL, name: 'general', type: 0, parent_id: ELSEWHERE, guild_id: GUILD }] });
    await expect(prepareChannelIdSend(env, { channelId: CHANNEL, content: 'x' })).rejects.toThrow("isn't one Larry looks after");
    await expect(prepareChannelIdSend(env, { channelId: '700000000000000002', content: 'x' })).rejects.toThrow("can't see channel");
  });

  it('checks the message before asking Discord anything', async () => {
    fakeDiscord({});
    await expect(prepareChannelIdSend(env, { channelId: CHANNEL })).rejects.toThrow('needs content');
    expect(fetch).not.toHaveBeenCalled();
  });
});
