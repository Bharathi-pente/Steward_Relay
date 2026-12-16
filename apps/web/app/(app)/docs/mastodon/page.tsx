import {
  Callout,
  Code,
  DocHeader,
  Mono,
  Section,
  Step,
  Steps,
  Table,
} from '../_components/docs-ui';

export const metadata = { title: 'Mastodon setup · Relay Docs' };

export default function MastodonDocsPage() {
  return (
    <>
      <DocHeader kicker="Channels" title="Mastodon">
        Relay connects to any compatible Mastodon instance by domain. It validates the instance,
        registers its own app on that server, and redirects you to authorize your account. Each
        Mastodon account becomes a publishing target in Publish → Mastodon.
      </DocHeader>

      <Callout tone="info" title="What this connector supports">
        Text posts with visibility (public, unlisted, followers-only), content warnings, sensitive
        media flags, image attachments with alt text, and scheduling through Relay. Direct posts,
        notifications and inbox sync are not implemented yet. Mastodon direct posts are
        mention-based and are not encrypted DMs.
      </Callout>

      <Section title="Connect an account">
        <Steps>
          <Step n={1} title="Open Channels → Mastodon">
            Enter your instance domain, for example <Mono>mastodon.social</Mono>, and click{' '}
            <Mono>Connect Mastodon</Mono>.
          </Step>
          <Step n={2} title="Authorize Relay">
            Relay opens the instance&apos;s OAuth page. Approve the requested scopes and return to
            Relay.
          </Step>
          <Step n={3} title="Publish">
            Open <Mono>Publish → Mastodon</Mono>, choose the account, write the post, optionally add
            images with alt text, choose visibility and publish or schedule it.
          </Step>
        </Steps>
      </Section>

      <Section title="Instance requirements">
        <Table
          columns={['Requirement', 'Details']}
          rows={[
            ['Protocol', 'HTTPS only. Relay rejects localhost, IP literals and private/reserved addresses.'],
            ['OAuth', 'Authorization code with dynamic app registration via POST /api/v1/apps.'],
            ['PKCE', 'S256 is used on Mastodon 4.3+; older instances use the standard code flow.'],
            ['Scopes', <Mono>read:accounts read:statuses read:notifications write:statuses write:media</Mono>],
            ['Limits', 'Character and media limits are read from /api/v2/instance when available.'],
          ]}
        />
      </Section>

      <Section title="Callback and environment">
        <p className="hint">
          Relay derives the OAuth callback from <Mono>APP_URL</Mono>:
        </p>
        <Code>{'https://<your-web-host>/api/v1/connect/mastodon/callback'}</Code>
        <p className="hint">
          To override it explicitly, set <Mono>MASTODON_REDIRECT_URI</Mono>. The hostname must stay
          stable while accounts are connected; a quick tunnel hostname changes when cloudflared
          restarts.
        </p>
        <Table
          columns={['Variable', 'Default', 'Purpose']}
          rows={[
            [<Mono>MASTODON_REDIRECT_URI</Mono>, 'derived from APP_URL', 'Exact OAuth callback URI'],
            [<Mono>MASTODON_HTTP_TIMEOUT_MS</Mono>, '15000', 'Timeout for Mastodon HTTP requests'],
            [<Mono>MASTODON_SYNC_INTERVAL_SECONDS</Mono>, '60', 'Reserved for future inbox polling'],
          ]}
        />
      </Section>

      <Callout tone="warn" title="Instance-admin notes">
        Mastodon stores the Relay app registration on the instance. Relay reuses the registration
        for the same tenant, callback URI and scope set. If an instance removes unused apps, Relay
        registers again before authorization. Disconnecting removes Relay&apos;s local token and
        does not delete any provider posts.
      </Callout>
    </>
  );
}
