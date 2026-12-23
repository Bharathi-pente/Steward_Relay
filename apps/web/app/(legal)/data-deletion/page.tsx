export const metadata = { title: 'User Data Deletion · Steward Relay' };

const CONTACT = process.env.PRIVACY_CONTACT_EMAIL?.trim() || 'privacy@stewardrelay.com';
const UPDATED = '20 December 2026';

export default function DataDeletionPage() {
  return (
    <article className="legal-article">
      <span className="section-label">Legal</span>
      <h1>User Data Deletion Instructions</h1>
      <p className="legal-updated">Last updated: {UPDATED}</p>

      <p>
        This page explains how to request deletion of personal information and connected-channel
        data processed by Steward Relay (&quot;Relay&quot;).
      </p>

      <h2>1. Disconnect a channel in Relay</h2>
      <p>
        Sign in to Relay, open <strong>Channels</strong>, and disconnect the relevant Facebook,
        Instagram, WhatsApp or other connected account. Disconnecting stops future processing
        through that channel and removes Relay&apos;s stored credential. You can also delete
        individual drafts, posts, media or comments where the interface offers a delete action.
      </p>

      <h2>2. Request deletion by email</h2>
      <p>
        To request deletion of your account/workspace data, email{' '}
        <a href={`mailto:${CONTACT}?subject=Data%20Deletion%20Request`}>{CONTACT}</a> with the
        subject &quot;Data Deletion Request&quot; and include:
      </p>
      <ul>
        <li>The email address associated with your Relay account or workspace.</li>
        <li>The connected platform(s) and account/Page/username involved.</li>
        <li>Whether you want the entire workspace deleted or only specific data.</li>
      </ul>
      <p>
        We will verify your request and delete the identified data from active systems within a
        reasonable period, generally within 30 days, unless we need to retain certain records for
        legal, security or fraud-prevention reasons.
      </p>

      <h2>3. Data already published on third-party platforms</h2>
      <p>
        Deleting data from Relay does not automatically delete posts, messages or comments that
        were already published or sent to a third-party platform. To remove those, delete them
        directly in the relevant platform (for example Facebook, Instagram or WhatsApp) or revoke
        Relay&apos;s access in that platform&apos;s app settings.
      </p>

      <h2>4. Contact</h2>
      <p>
        Questions about deletion can be sent to{' '}
        <a href={`mailto:${CONTACT}`}>{CONTACT}</a>. See also our{' '}
        <a href="/privacy">Privacy Policy</a>.
      </p>
    </article>
  );
}
