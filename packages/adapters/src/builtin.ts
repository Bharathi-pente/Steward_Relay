import { register } from './registry';
import type { PlatformAdapter } from './types';
import { telegramAdapter } from './telegram/index';
import { slackAdapter } from './slack/index';
import { whatsappAdapter } from './whatsapp/index';
import { imessageAdapter } from './imessage/index';
import { linkedinAdapter } from './linkedin/index';
import { discordAdapter } from './discord/index';
import { blueskyAdapter } from './bluesky/index';
import { youtubeAdapter } from './youtube/index';
import { lineAdapter } from './line/index';
import { bloggerAdapter } from './blogger/index';
import { mastodonAdapter } from './mastodon/index';
import { facebookAdapter } from './facebook/index';
import { instagramAdapter } from './instagram/index';
import { threadsAdapter } from './threads/index';

/**
 * Registration is explicit. A channel that is not listed here cannot be
 * resolved, and the registry refuses it rather than defaulting.
 */
const ADAPTERS: PlatformAdapter[] = [
  telegramAdapter,
  slackAdapter,
  whatsappAdapter,
  imessageAdapter,
  linkedinAdapter,
  discordAdapter,
  blueskyAdapter,
  youtubeAdapter,
  lineAdapter,
  bloggerAdapter,
  mastodonAdapter,
  facebookAdapter,
  instagramAdapter,
  threadsAdapter,
];

for (const adapter of ADAPTERS) register(adapter);

export {
  telegramAdapter,
  slackAdapter,
  whatsappAdapter,
  imessageAdapter,
  linkedinAdapter,
  discordAdapter,
  blueskyAdapter,
  youtubeAdapter,
  lineAdapter,
  bloggerAdapter,
  mastodonAdapter,
  facebookAdapter,
  instagramAdapter,
  threadsAdapter,
};
export { ADAPTERS as adapters };
