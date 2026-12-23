export const metadata = { title: 'Terms of Service · Steward Relay' };

const UPDATED = '20 December 2026';

export default function TermsPage() {
  return (
    <article className="legal-article">
      <span className="section-label">Legal</span>
      <h1>Terms of Service</h1>
      <p className="legal-updated">Last updated: {UPDATED}</p>

      <p>
        These Terms of Service (&quot;Terms&quot;) govern your access to and use of Steward Relay
        (&quot;Relay&quot;). By accessing or using Relay, you agree to these Terms on behalf of
        yourself and the organisation you represent.
      </p>

      <h2>1. Use of Relay</h2>
      <p>
        Relay is a multi-channel integration platform for connecting authorised social, messaging
        and publishing accounts, publishing content, and managing conversations. You must use
        Relay only in compliance with applicable laws and the terms, policies and developer rules
        of connected platforms.
      </p>

      <h2>2. Accounts and credentials</h2>
      <p>
        You are responsible for maintaining the confidentiality of your login credentials and for
        all activity in your workspace. You must have authority to connect any third-party account
        or business asset you add to Relay. You will keep access tokens and app credentials
        confidential and notify us promptly of unauthorised access.
      </p>

      <h2>3. Connected platforms and content</h2>
      <p>
        Relay transmits content and messages to third-party platforms at your direction. You retain
        ownership of content you upload and are responsible for ensuring you have the rights and
        permissions needed to publish it. Third-party platforms are governed by their own terms and
        may change APIs, permissions or availability; Relay is not responsible for their acts or
        omissions.
      </p>

      <h2>4. Acceptable use</h2>
      <ul>
        <li>Do not send spam, unlawful, misleading, abusive or infringing content.</li>
        <li>Do not violate platform policies, privacy rights or intellectual property rights.</li>
        <li>Do not attempt to bypass security, rate limits, access controls or usage limits.</li>
        <li>Do not use Relay to distribute malware or interfere with the service or other users.</li>
      </ul>

      <h2>5. Availability and changes</h2>
      <p>
        Relay is provided on an &quot;as available&quot; basis. We may modify, suspend or
        discontinue features, and scheduled or unscheduled maintenance may interrupt access. We do
        not guarantee uninterrupted or error-free operation or that third-party platforms will
        accept any request.
      </p>

      <h2>6. Disclaimers and limitation of liability</h2>
      <p>
        To the maximum extent permitted by law, Relay is provided without warranties of any kind,
        express or implied. To the maximum extent permitted by law, Steward Relay will not be
        liable for indirect, incidental, special, consequential or punitive damages, or for loss of
        profits, revenue, data or goodwill arising from your use of Relay.
      </p>

      <h2>7. Termination</h2>
      <p>
        You may stop using Relay and disconnect connected accounts at any time. We may suspend or
        terminate access if you materially breach these Terms, create risk or legal exposure, or
        where required by law.
      </p>

      <h2>8. Changes to these Terms</h2>
      <p>
        We may update these Terms by posting a revised version on this page with a new &quot;Last
        updated&quot; date. Continued use of Relay after changes take effect constitutes acceptance
        of the revised Terms.
      </p>

      <h2>9. Contact</h2>
      <p>
        For questions about these Terms, contact{' '}
        <a href="mailto:privacy@stewardrelay.com">privacy@stewardrelay.com</a>.
      </p>
    </article>
  );
}
