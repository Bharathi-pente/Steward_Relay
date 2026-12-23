export * from './types';
export { register, resolve, registered, capabilityMatrix } from './registry';
export {
  telegramAdapter,
  slackAdapter,
  whatsappAdapter,
  facebookAdapter,
  instagramAdapter,
  threadsAdapter,
  adapters,
} from './builtin';
export {
  THREADS_DEFAULT_SCOPES,
  THREADS_REPLY_SCOPES,
  fetchThreadsReplies,
  replyToThreads,
  type ThreadsReplyItem,
} from './threads/index';
export {
  INSTAGRAM_DEFAULT_SCOPES,
  INSTAGRAM_UNIFIED_PERMISSIONS,
  instagramWebhookFields,
  readPendingInstagramAccounts,
  replyToInstagramComment,
  type InstagramAuthorizedAccount,
} from './instagram/index';
export { listBloggerBlogs, sanitizeBloggerHtml, type BloggerBlog } from './blogger/index';
export {
  readPendingFacebookPages,
  syncFacebookPageSubscriptions,
  syncFacebookAppSubscriptions,
  fetchFacebookComments,
  replyToFacebookComment,
  type FacebookPage,
  type FacebookAppSubscriptionSyncResult,
  type FacebookFetchedComment,
  type FacebookSubscriptionSyncResult,
} from './facebook/index';
export {
  DEFAULT_MASTODON_SCOPES,
  canonicalizeMastodonOrigin,
  validateMastodonOrigin,
  discoverMastodonInstance,
  fetchMastodonInstanceInfo,
  registerMastodonApp,
  isPrivateOrReservedAddress,
  type MastodonInstanceInfo,
  type RegisteredMastodonApp,
} from './mastodon/http';
