// Config
export { config, publicBaseUrl, type Config } from './config';

// Data access
export { db, pool } from './db/client';
export * as schema from './db/schema';

// Security
export {
  hmacSha256Hex,
  safeEqualHex,
  verifySlackSignature,
  verifyTelegramSecret,
  verifyWhatsAppSignature,
} from './security/hmac';
export {
  seal,
  open,
  sealCredential,
  openCredential,
  redact,
  type ProviderCredential,
} from './security/vault';
export {
  hashKey,
  generateKey,
  createApiKey,
  listApiKeys,
  revokeApiKey,
  resolveApiKey,
  assertWritable,
  type ApiKey,
  type ResolvedKey,
  type Permission,
} from './security/api-keys';
export { lookup, store, release, prune, hashRequest } from './security/idempotency';
export { hashPassword, verifyPassword } from './security/passwords';
export {
  createUser,
  signInUser,
  resolveUserSession,
  destroySession,
  scopeFor,
  canManageTokens,
  canWrite,
  assertCanManageTokens,
  type User,
  type Role,
  type Membership,
  type SessionRecord,
  type SignedIn,
  type SignInOutcome,
} from './security/auth';

// Events
export {
  ingestEvent,
  claimNextEvent,
  markApplied,
  recordFailure,
  type IngestEventInput,
  type IngestResult,
  type ClaimedEvent,
} from './services/event-store';
export { eventQueue, enqueue, getQueue, queueHealth, closeQueues, QUEUE_NAMES, QUEUE_POLICY } from './jobs/queue';
export type { EventQueue, QueueName } from './jobs/queue';
export { registerHandler, startWorkers, stopWorkers } from './jobs/workers';
export type { JobHandler } from './jobs/workers';
export {
  listDeadLetters,
  openDeadLetterCount,
  recordDeadLetter,
  claimForReplay,
  pruneDeadLetters,
} from './services/dead-letters';
export type { DeadLetter } from './services/dead-letters';
export { applyEvent, applyPostEvent, type ApplyOutcome } from './services/webhook-apply';

// Scope
export {
  assertGroup,
  assertProfile,
  assertTenant,
  profileUsage,
  recordUsage,
  ScopeError,
  type Scope,
  type ResourceGroup,
} from './services/scope';

// Domain
export {
  createProfile,
  findProfileByExternalId,
  resolveProfileByExternalId,
  getProfile,
  listProfiles,
  updateProfile,
  deleteProfile,
  hashContent,
  ConflictError,
  NotFoundError,
  type Profile,
} from './services/profiles';
export {
  upsertAccount,
  storeCredential,
  readCredential,
  listAccounts,
  getAccount,
  setAccountHealth,
  setAccountDestination,
  findAccountByPrefix,
  findAccountByPlatformRef,
  firstTelegramDestination,
  markDisconnected,
  reconcileDirectory,
  recordConnectAttempt,
  completeConnectAttempt,
  failConnectAttempt,
  findConnectAttemptByState,
  consumeConnectAttempt,
  tenantForProfile,
  type PendingConnectAttempt,
  getConnectAttempt,
  assertAccountsOwned,
  type Account,
} from './services/accounts';
export {
  lineWebhookUrl,
  resolveLineWebhookConnection,
  markLineWebhookVerified,
  LineWebhookError,
  type LineWebhookConnection,
} from './services/line';
export {
  whatsappEnabled,
  whatsappConfigured,
  whatsappGraphVersion,
  whatsappWebhookUrl,
  listWhatsAppAccounts,
  saveWhatsAppAccount,
  markWhatsAppSubscription,
  markWhatsAppWebhook,
  markWhatsAppSendSuccess,
  markWhatsAppError,
  resolveWhatsAppWebhookAccount,
  quarantineWhatsAppEvent,
  normalizeWhatsAppRecipient,
  whatsappConversationWindow,
  createWhatsAppOutboundMessage,
  claimWhatsAppSendJob,
  completeWhatsAppSendJob,
  failWhatsAppSendJob,
  sweepWhatsAppQueuedJobs,
  recordWhatsAppStatus,
  recordWhatsAppConsent,
  recordWhatsAppMediaMetadata,
  saveWhatsAppTemplates,
  listWhatsAppTemplates,
  readWhatsAppCredential,
  type WhatsAppAccountView,
  type WhatsAppOutboundPayload,
  type ClaimedWhatsAppJob,
} from './services/whatsapp';
export {
  upsertConversation,
  upsertMessage,
  updateMessageStatus,
  updateMessageText,
  insertOutboundPlaceholder,
  reconcilePlaceholder,
  findOutgoingByBody,
  settleOutbound,
  emitOutboundEvent,
  conversationDeliveryState,
  assertConversationSendable,
  type DeliveryState,
  bumpUnread,
  clearUnread,
  listConversations,
  getConversation,
  listMessages,
  bodyHash,
  type Conversation,
  type Message,
} from './services/inbox';
export {
  getBlueskyInboxState,
  markBlueskySyncSuccess,
  recordBlueskySyncFailure,
  type BlueskyInboxState,
} from './services/bluesky-sync';
export {
  saveMastodonApp,
  getMastodonAppSecret,
  type MastodonAppSecret,
} from './services/mastodon';
export {
  createPost,
  getPost,
  listPosts,
  recomputePostStatus,
  updateTargetStatus,
  claimDueLegs,
  cancelPost,
  retryBlueskyAuthFailures,
  nextQueueSlot,
  findDuplicateTarget,
  type PostView,
  type PostTargetView,
  type PostMediaView,
  type PostMode,
  type DueLeg,
} from './services/publishing';
export {
  recordUpload,
  storeUpload,
  storeVideoUpload,
  storeDocumentUpload,
  readAssetBytes,
  getAsset,
  assertMediaOwned,
  promoteAsset,
  promoteAssets,
  listPostMedia,
  pruneExpired,
  listMedia,
  checksum,
  isSupportedImage,
  isSupportedVideo,
  isSupportedDocument,
  kindFromContentType,
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  MAX_DOCUMENT_BYTES,
  type MediaAsset,
  type PostMediaAsset,
} from './services/media';
export {
  getDashboard,
  getDailySeries,
  getFollowerSeries,
  upsertDailyMetrics,
  recordSyncState,
  type Dashboard,
  type DailyPoint,
  type Attribution,
} from './services/analytics';
export {
  buildEvent,
  registerEndpoint,
  listEndpoints,
  removeEndpoint,
  fanOut,
  claimDueDeliveries,
  deliverOnce,
  isDeliverableUrl,
  type RelayEvent,
  type Endpoint,
  type DueDelivery,
} from './services/outbound';
export {
  connectTelegram,
  listTelegramConnections,
  getTelegramConnection,
  verifyTelegramConnection,
  listDestinations,
  addDestination,
  setDestinationEnabled,
  sendTestMessage,
  enableWebhook,
  disableWebhook,
  webhookStatus,
  disconnectTelegram,
  reconnectTelegram,
  acceptTelegramUpdate,
  recordTelegramInbound,
  drainTelegramUpdates,
  pollTelegramInbound,
  validWebhookSecret,
  webhookUrl,
  TelegramError,
  type TelegramConnection,
  type TelegramDestination,
  type TelegramInbound,
  type TelegramDrainResult,
  type SendResult,
  type ConnectionStatus,
  type WebhookStatus,
} from './services/telegram';
export {
  saveOAuthApp,
  saveOAuthAppBotToken,
  getOAuthApp,
  getOAuthAppSecret,
  deleteOAuthApp,
  toConnectApp,
  type OAuthAppView,
  type OAuthAppSecret,
  type OAuthConnectApp,
} from './services/oauth-apps';
export {
  discoverChats,
  resetDiscoveryCode,
  type DiscoveryState,
  type DiscoveredChat,
} from './services/telegram-discovery';
export {
  connectImessage,
  listImessageConnections,
  disconnectImessage,
  listImessageContacts,
  addImessageContact,
  setImessageContactEnabled,
  sendImessageTest,
  acceptImessageEvent,
  probeImessageWebhook,
  recordImessageInbound,
  imessageWebhookUrl,
  ImessageError,
  type ImessageConnection,
  type ImessageContact,
  type ImessageInbound,
  type ImessageEventBody,
  type ImessageProbeResult,
  type ImessageConnectionStatus,
  type ImessageWebhookStatus,
} from './services/imessage';
export {
  loopMessageApi,
  HttpLoopMessageApi,
  type LoopMessageApi,
} from './services/imessage-provider';
export {
  telegramApi,
  HttpTelegramApi,
  TelegramProviderError,
  type TelegramApi,
  type BotIdentity,
  type TelegramChat,
  type SentMessage,
  type WebhookInfo,
} from './services/telegram-provider';
