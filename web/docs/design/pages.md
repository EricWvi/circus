# Pages

English | [中文](pages.zh.md)

Part of [Design rules](../design.md).

## Page title

A page without a header bar (the settings page, a project's settings and
sessions pages) starts its content column with its title, from
[src/components/page-title.tsx](../../src/components/page-title.tsx):

```tsx
<div className="min-h-0 flex-1 overflow-y-auto">
  <div className="mx-auto flex w-full max-w-3xl flex-col gap-10 px-4 py-8">
    <PageTitle title={t("projects.allSessions")} subtitle={project.name} />
    {/* the page's sections */}
  </div>
</div>
```

- **Title**: `PageTitle`'s `title`, the page's one `h1` (24px, semibold at
  the Medium interface size). It never wraps; a long one truncates.
- **Subtitle**: what the page belongs to, such as the project's name, in
  small muted text beside the title. Leave it out when the page belongs to
  nothing.
- **Mobile sidebar toggle**: on a phone the drawer's toggle stands before
  the title; on a wide screen the sidebar has its own button and the toggle
  is hidden. `PageTitle` includes it: don't add another. On a session's
  page the sidebar also collapses while the session's tab panel shows (see
  [The sidebar](tab-panel.md#the-sidebar)).
- **Column**: the page's own (`max-w-3xl` for a list, `max-w-190` for
  [settings](settings.md)), with `px-4 py-8`, and `gap-10` between the title
  and the sections under it.

A page with neither a header bar nor a title (a project's new session page,
the home page, a page that is still loading or failed to load) puts
`PageSidebarToggle` at the top of the same column instead, so the toggle is
where it would be beside a title.

## The new session page

A project's new session page has neither a header bar nor a title: its
sidebar toggle stands at the top of the column (and, on a phone, "Show
tabs" at the top right, as on a session's page), the cards that open tabs
in the space above, and the composer with the new session's options at the
bottom. It has tabs: the full view's row in a "new session" form, with the
page as its pinned tab, shown once a tab is open; they belong to the
project's draft session, which becomes the session when the first message
is sent, the page becoming its full view without anything moving. It has
a page of its own: [The new session page](new-session.md).

## The sidebar's project menu

The ellipsis at the end of a project's row in the sidebar opens the
project's menu: "Manage sessions" (its sessions page, with how many of
them want the user beside it, none at zero) and "Project settings", on a
phone too. The project's Ledger, issues and memory aren't in it: they open
as tabs, from a new tab's cards (see [Kinds of
tab](tab-panel.md#kinds-of-tab)); their whole pages keep their addresses,
reached from links elsewhere (the session's Ledger, notifications, an
issue named in a conversation). The menu is `ProjectMenu` in
[sessions-sidebar.tsx](../../src/components/nav/sessions-sidebar.tsx).

## Notices

A notice tells of something that happened where the page the user is on now
didn't show it (a deleted project's folders left on a device, a failed bulk
action). It is one sentence in a small box centered under the title row:
rounded like the system's other controls, with a border and a light shadow,
as wide as its text, wrapping only when the page is narrower. Notices float
over the page and take no room, so nothing moves when one comes or goes.
While a session's page shows its connection notice in the same place, they
stand under it. A notice stays until the user has done something, then goes
after a while into the notification center behind the rail's bell; its
close button clears it at once. See [Notifications](notifications.md) for
the center, what floats and when, and how to write one.

## A session's page

A session's page has no bar either, but its title and buttons must stay in
reach however far the conversation is scrolled, so they are a row lying over
the top of the conversation (`PageHeader` with `floating`): 48px high, no
border, solid behind its text and fading out over the 36px under it, with the
conversation scrolling behind. The conversation starts 72px down, clear of
the fade.

- **Title**: the session's, after its project's name. It is the session's
  menu (rename, mark as unread, archive, delete): a chevron follows it, and
  a press anywhere on it opens the menu. There is no other menu button. An
  archived session's menu has no "Mark as unread": no list shows an
  archived session as unread.
- **Buttons** (background tasks, agents, Ledger, attachments, the device)
  stay at the row's right end, and the button that shows the tab panel
  ("Show tabs", Ctrl+`) comes last, at the very end.
- **The tab panel** stands on the page's right, beside the conversation:
  previews of the Library files and attachments the user opened, the
  session's attachments, its terminals, and a new tab. While it is shown,
  the hide button
  at the end of its own tab row stands where the title row's toggle was,
  and the title row has no toggle. In the full view its row spans the page
  with the conversation as a pinned tab, and the whole page, title row
  without its toggle included, shows under the row while that tab is
  selected. See [The tab panel](tab-panel.md) and [The full
  view](full-view.md).
- **Phone**: the sidebar's toggle stands before the title, without a
  separator.

The same menu opens from the ellipsis at the end of the session's row in the
sidebar. That button lies over the row's end and shows while the row is
pointed at, focused by keyboard or its menu is open (always on a touch
screen); the row leaves room for it only then, so a title has the whole row
otherwise.

What stands between the title row and the composer is the conversation
alone; nothing is put in line above it, so nothing pushes it:

- **The connection's notice** ("Reconnecting", "Offline") is a small box
  under the title row, centered, lying over the conversation
  ([connection-banner.tsx](../../src/components/session/connection-banner.tsx)).
  It has no countdown and no button: the page retries by itself, every ten
  seconds at most.
- **The folder's notice**, while the session's default folder isn't ready,
  is the last item of the conversation
  ([workspace-notice.tsx](../../src/components/session/workspace-notice.tsx)):
  a quiet line while it waits or prepares ("Cloning the repository"), a card
  with the reason, the device's words and Retry once it failed. With
  developer mode the line names the repository and the path with the time
  taken, and a line recording how the folder was made ready stays in the
  conversation. A failure a retry superseded stays as a line for everyone.

### The header's entries

The header of a main session has three entries, in this order: background tasks, agents, Ledger. They are drawn the same way, with the two parts in [header-entry.tsx](../../src/components/session/header-entry.tsx): an icon, a word (`HeaderEntryLabel`: "Tasks", "Agents", "Ledger"), then a number on a round patch (`HeaderEntryCount`). A new entry uses the same parts; do not write the word or the number by hand.

- **The number** is what the entry counts now: the tasks that run, the agents that are not shut down, the Ledger changes that are not merged. At zero there is no number, only the icon and the word.
- **An entry is there once its session has had the thing**: a background task, an agent, a change to the Ledger. A session that never had one has no entry for it. For the Ledger this means changes that are open now, or a merge or a discard recorded in the conversation (the session's status only tells of open changes); while the snapshot has failed, the entry shows muted and says why.
- **A narrow header** (below the `@xl` container width, 576px) drops the word on all three and keeps the number; **a very narrow one** (below `@md`, 448px: a phone) shows the icon alone. The button's accessible name always says both ("6 agents", "Ledger: 5 changes").
- The Ledger's entry turns red, with a warning icon, when its changes have problems.
- **Check**: `team.agentList`, `session.bgtasks` and `session.ledger` in the states panel; measure the three buttons with `boundingBox()` at 1280, 560 and 390 wide: same height, same padding, the same gap between icon, word and number.
