import { listAccounts, listPosts } from '@relay/core';
import { capabilityMatrix } from '@relay/adapters';
import { requireSession } from '@/lib/session';
import { PublishForm } from './publish-form';
import { LinkedInPostCard } from './linkedin-post';

export const dynamic = 'force-dynamic';

export default async function PublishPage() {
  const session = await requireSession();

  const [accounts, posts] = session.profileId
    ? await Promise.all([
        listAccounts(session.scope, session.profileId),
        listPosts(session.scope, session.profileId),
      ])
    : [[], []];

  // A channel is only offered as a post target if its adapter can publish.
  // Messaging-only channels (Telegram, iMessage) belong in the Inbox, and
  // listing them here would create a leg that can never succeed.
  const matrix = capabilityMatrix();
  const publishable = accounts.filter(
    (account) => matrix[account.platform]?.publish === true
  );
  const messagingOnly = accounts.filter(
    (account) => matrix[account.platform]?.publish !== true
  );

  // LinkedIn gets its own section, shown even when nothing is connected so the
  // path to connect is discoverable from the page where you would post.
  const linkedinAccounts = accounts
    .filter((account) => account.platform === 'linkedin')
    .map((account) => ({
      id: account.id,
      label: account.displayName ?? account.username ?? 'LinkedIn member',
      disabled: account.status !== 'active',
    }));

  return (
    <>
      <div className="topbar">
        <h2>Publish</h2>
        <span className="sub">One composer action, many legs</span>
        <div className="spacer" />
        <span className="chip neutral">{posts.length} posts</span>
      </div>

      <div className="page">
        <p className="lede">
          A post is a header plus one independent leg per account. A leg that fails never
          rolls back another — the result is <b>partial</b>, and that is a normal outcome.
        </p>

        <PublishForm
          accounts={publishable.map((account) => ({
            id: account.id,
            label: account.displayName ?? account.username ?? account.platform,
            platform: account.platform,
            disabled: account.status !== 'active',
          }))}
          excludedPlatforms={[...new Set(messagingOnly.map((account) => account.platform))]}
        />

        <LinkedInPostCard accounts={linkedinAccounts} />

        <div className="card">
          <h4>Recent posts · {posts.length}</h4>
          {posts.length === 0 ? (
            <div className="empty">
              <b>Nothing published yet</b>
              Published posts and their per-leg status appear here.
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Post</th>
                  <th>Status</th>
                  <th>Legs</th>
                </tr>
              </thead>
              <tbody>
                {posts.map((post) => (
                  <tr key={post.id}>
                    <td>{post.content?.slice(0, 60) ?? '—'}</td>
                    <td>
                      <span
                        className={`chip ${
                          post.status === 'published'
                            ? 'ok'
                            : post.status === 'partial'
                              ? 'warn'
                              : post.status === 'failed'
                                ? 'bad'
                                : 'neutral'
                        }`}
                      >
                        {post.status}
                      </span>
                    </td>
                    <td className="mono">
                      {post.targets.map((target) => (
                        <div key={target.accountId}>
                          {target.platform}: {target.status}
                          {target.errorMessage ? ` — ${target.errorMessage}` : ''}
                        </div>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </>
  );
}
