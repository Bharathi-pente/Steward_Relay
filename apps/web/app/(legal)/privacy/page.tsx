export const metadata = { title: 'Privacy Policy · Steward Relay' };

const CONTACT = process.env.PRIVACY_CONTACT_EMAIL?.trim() || 'privacy@stewardrelay.com';
const UPDATED = '20 December 2026';

export default function PrivacyPage() {
  return (
    <article className="legal-article">
      <span className="section-label">Legal</span>
      <h1>Privacy Policy</h1>
      <p className="legal-updated">Last updated: {UPDATED}</p>

      <p>
        Steward Relay (&quot;Relay&quot;, &quot;we&quot;, &quot;us&quot; or &quot;our&quot;)
        provides a multi-channel integration platform that helps organisations connect social,
        messaging and publishing accounts, publish content, and manage conversations from one
        place. This Privacy Policy explains how we collect, use, store and protect personal
        information when you use Relay and when you connect third-party services to it.
      </p>

      <h2>1. Information we collect</h2>
      <ul>
        <li>
          <strong>Account and workspace information</strong>, such as your name, email address,
          workspace/profile name, role, and login/session records.
        </li>
        <li>
          <strong>Connected channel information</strong>, such as platform account or Page IDs,
          usernames, display names, permissions/scopes granted, and OAuth access and refresh
          tokens. Tokens are stored encrypted at rest and are never shown again in the interface.
        </li>
        <li>
          <strong>Content and communications</strong>, such as posts, captions, uploaded images,
          videos and documents; inbound and outbound messages, comments, sender names or handles,
          timestamps and delivery/read status received through connected platforms.
        </li>
        <li>
          <strong>Usage and technical data</strong>, such as event logs, request metadata, IP
          address, browser/user-agent information, security events, and error diagnostics needed
          to operate and protect the service.
        </li>
      </ul>

      <h2>2. How we use information</h2>
      <ul>
        <li>To authenticate users and maintain workspace access.</li>
        <li>
          To connect to third-party platforms you authorise, publish content you schedule or send,
          sync messages/comments into the Inbox and Comments views, and deliver webhooks/events to
          destinations you configure.
        </li>
        <li>To operate, secure, troubleshoot and improve Relay, including abuse prevention and rate limiting.</li>
        <li>To comply with legal obligations and enforce our terms.</li>
      </ul>

      <h2>3. Legal bases</h2>
      <p>
        Where applicable law requires a legal basis, we process personal information to perform our
        contract with you, based on your instructions and consent when connecting a platform, for
        our legitimate interests in operating and securing Relay, and to comply with legal
        obligations.
      </p>

      <h2>4. Sharing and third-party platforms</h2>
      <p>
        We do not sell personal information. When you connect a channel or direct Relay to publish
        or reply, information is transmitted to the relevant platform (for example Meta/Facebook,
        Instagram, WhatsApp, Google/Blogger/YouTube, LinkedIn, Slack, Discord, Bluesky, Mastodon,
        LINE, Telegram or iMessage providers) under that platform&apos;s own terms and privacy
        policy. We also use infrastructure and service providers for hosting, databases, queues,
        storage and security, and may disclose information if required by law or to protect rights
        and safety.
      </p>

      <h2>5. Data retention</h2>
      <p>
        We retain information for as long as your workspace is active or as needed to provide
        Relay, comply with legal obligations, resolve disputes and enforce agreements. You can
        disconnect a channel, delete content where the interface allows it, or request deletion as
        described below. Backups and logs may persist for a limited period until rotated or
        deleted.
      </p>

      <h2>6. Security</h2>
      <p>
        We use administrative, technical and organisational safeguards designed to protect
        information, including encrypted credential storage, access controls and encrypted
        transport. No method of transmission or storage is completely secure, so we cannot
        guarantee absolute security.
      </p>

      <h2>7. Your choices and rights</h2>
      <p>
        Depending on your location, you may have the right to access, correct, delete, restrict or
        object to processing of your personal information, or to receive a portable copy. You can
        disconnect connected accounts in Relay at any time, which stops future processing through
        that channel. To exercise your rights, contact us using the details below. We may need to
        verify your identity before responding.
      </p>

      <h2>8. Cookies and local storage</h2>
      <p>
        Relay uses essential cookies for session authentication and a preference cookie for display
        theme. We do not use advertising cookies on Relay.
      </p>

      <h2>9. International transfers</h2>
      <p>
        Relay and its service providers may process information in countries other than your own.
        Where required, we use appropriate safeguards for such transfers.
      </p>

      <h2>10. Children&apos;s privacy</h2>
      <p>
        Relay is intended for organisations and professional use and is not directed to children.
        We do not knowingly collect personal information from children.
      </p>

      <h2>11. Changes to this policy</h2>
      <p>
        We may update this Privacy Policy from time to time. We will post the updated policy on
        this page and revise the &quot;Last updated&quot; date. Continued use of Relay after an
        update means you accept the revised policy.
      </p>

      <h2>12. Contact us</h2>
      <p>
        For privacy questions or requests, contact{' '}
        <a href={`mailto:${CONTACT}`}>{CONTACT}</a>.
      </p>
    </article>
  );
}
