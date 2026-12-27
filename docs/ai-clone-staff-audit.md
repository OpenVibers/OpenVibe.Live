# Staff AI clone audit and private notices

Live records when staff use the existing site-wide chat permission to create an AI viewer based on a different OpenVibe
user or a relayed chatter. The bot and audit row commit together; if the audit cannot be written, no bot is created.
The actor's own channel is still the destination. Self-clones and channel-only clones do not use the staff audit.
For a staff relay clone, Live keeps the existing relay history/insight scope. A relay handle does not prove immutable
identity: the private audit records only an unresolved relay target and the created bot's ID, not the handle, and
there is no recipient notice. None of these paths represents consent from the target.

`GET /api/ai-viewers/clone-audit?before=<bot id>&limit=50` requires the authenticated Live owner. It is private and
never cached. It lists scope, actor/target identity where verified, role, created outcome and time, and notice state.
It contains no samples, handles, messages, model/provider details, keys, or prompt output. Deleting a bot does not
erase the audit; this PR adds no automated retention job.

A singly linked OpenVibe user can see one undismissed notice in the **signed-in Live web app**. Live looks it up using
both the authenticated immutable subject and its current unique Live binding in the same database query. A changed
binding cannot take over an old notice. The account can dismiss that specific notice; dismissed does not establish
that the person read it. Anons, API-token callers, wrong accounts, ambiguous bindings and unavailable lookups reveal nothing.
Sight is not guaranteed: this is not an alert on another site, and people who do not open Live may not see it.

The notice is private, never cached or part of anonymous/SSR HTML, and carries no actor, roster or conversation detail.
Live sends no email, digest, browser push, Network bell item, or other outbound notice for these audits.
