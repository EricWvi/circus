# Notifications

English | [中文](notifications.zh.md)

Part of [Design rules](../design.md).

A notice tells of something that happened where the page the user is on
didn't show it: a problem, or a result the user needs to know (a deleted
project's folders left on a device, a bulk action that partly failed).
A success only for something the user started that went on out of
sight and finished later, with a way to its result (a device's file
saved as an attachment: "Saved README.md to the attachments of Fix the
login bug", with "Show attachments": it may be read on another
session's page, so it names the session); never for what the page the user
started it on shows done anyway. It floats under the title row for a while, then stays in
the notification center behind the rail's bell until the user clears it.
The model is a code editor's notifications: toasts, and a center behind a
bell.

The parts: `NoticeStrip` and `NoticeProvider`
([notices.tsx](../../src/components/notices.tsx)), the bell and the center
([notification-center.tsx](../../src/components/notification-center.tsx)),
what the center holds ([state/notices.ts](../../src/state/notices.ts)), and
the words of the server's notifications
([lib/notifications.ts](../../src/lib/notifications.ts)).

## Two kinds, one center

- **Server notifications** (`NotificationService`): what the control plane
  tells of, such as `ProjectFoldersLeft`, written by `DeleteProject` when a
  device's folder was kept or couldn't be deleted. A notification holds a
  kind and its parameters; the Web words it in the current language, so it
  follows a language change. The seen mark and clearing are on the server,
  so every device agrees. The page lists them every 5 seconds while signed
  in (as the session lists), and once right after `DeleteProject` returns.
- **Local notices**: a request from this browser failed (`useShowNotice`).
  In this page's memory, in the same shape; a reload clears them.

The center lists both by time, newest first.

## The floating notice

- **One sentence**: no title, no second line. The reason, the device's
  words and long lists go in its details, which the center shows.
- **Where**: centered under the title row, floating over the page, so it
  takes no room and nothing moves when it comes or goes. As wide as its
  text; it wraps only when the page is narrower. At most three float at
  once, the newest at the bottom; an older one makes way (it stays in the
  center).
- **Above a sheet or a dialog**: it stands above whatever sheet or dialog
  is open (the phone's tab panel and sidebar, any dialog) and takes the
  pointer there, though a modal one turns the pointer off for the rest of
  the page; pressing it doesn't count as a press outside, so the sheet or
  dialog stays open (the strip is a branch of the open layers,
  `DismissableLayer.Branch`). Focus that a press moved into the notice
  goes back where it was in the sheet or dialog when the notice goes.
  Screen readers keep it, a live region, though a modal one hides the rest
  of the page.
- **On a phone, with a sheet or a dialog open** (under 768px wide): the
  notices sit at the bottom of the screen, above the safe area, rather
  than under the title row, where they would lie over the sheet's tab row
  and a file tab's header and take a tap meant for them. In the
  navigation drawer they stand right of its rail, whose notifications and
  account are at its bottom. Decided by what is open (any sheet or dialog
  of the app's `Sheet` and `Dialog`), whatever the notice; one shown
  before moves there at once when the sheet opens, and back when it
  closes, never sliding over the page in between. On a wide screen they
  stay under the title row.
- **With the connection box**: on a session's page the connection box
  ("Reconnecting", "Offline") is in the same place; notices stand under it,
  8px apart, and slide back up when it goes.
- **Details**: a notice with details ends with a "Details" text button,
  which opens the center with its row expanded. It is drawn like the close
  button beside it: no underline, a background on hover.
- **A result** (`done`) has a check where a problem has the warning sign.
- **An action**: a notice may offer one thing to do about it (`action`,
  "Show attachments"), a text button after the sentence, drawn as
  Details is; pressing it runs it and clears the notice. The center's row
  has the same button.
- **Going**: it goes by itself 5 seconds after it appeared
  (`NOTICE_VISIBLE_MS`): it stands where the user is looking, so it
  doesn't wait for them. The 5 seconds aren't counted while the pointer is
  on it, focus is in it or the page is hidden (another browser tab), and
  start again after. One that goes by itself stays in the center, unseen,
  and the bell shakes once to say where it went. Its
  close button clears it: it doesn't stay. One cleared on another device
  goes at the next list. Whichever way it goes, focus in it goes to the
  page first, never to the document (back into the sheet or dialog it
  came from, when one is open).
- **What floats**: a local notice when it is raised; a server notification
  newer than the seen mark that this page hasn't floated yet, once. On the
  page's first list nothing floats; only the bell's dot tells. Nothing
  floats while the center is open: it shows there, seen.

## The bell and the center

- **Bell**: at the bottom of the rail, above the user's avatar (in the
  phone's drawer too). It carries a dot while something in the center is
  newer than what the user has seen; never a number. Its name says so to
  screen readers. Each time a floating notice goes by itself (not closed,
  its action not pressed), the bell's icon swings from its top for 0.9
  seconds and comes to rest (`animate-bell-shake`); the button doesn't
  move. Not under reduced motion, where the dot alone tells; and in the
  phone's drawer only a bell that is showing shakes.
- **Seen**: there is no read state per row. Opening the center makes
  everything in it seen (the server's mark moves to the newest listed) and
  the dot goes; what floats is in it now, so nothing floats any more.
- **Center**: a popover beside the bell on a wide screen, a sheet from the
  bottom on a phone. A title and "Clear all" over the list. Each row: the
  sentence, its time ("5m ago", the full date on hover), an expand button
  when it has details (the reason, the device's own words in the code font,
  one line per device when there are several; they can be selected and
  copied) and a clear button. An empty state ("No notifications") when
  there are none; while the server's notifications have never been listed,
  a quiet "Couldn't load notifications" in its place instead (local notices
  still list; a later failure keeps the last list).
- **Focus**: opened from a notice's Details, focus is on that row's expand
  button; otherwise on the panel itself, never on "Clear all", which a
  second Enter would press. Closing the popover gives focus back to the
  bell; closing the phone's sheet gives it to the sidebar's toggle, since
  what opened it (the drawer's bell or a notice's Details) is gone.
- **One size**: the popover is 24rem by 28rem (less when the window is
  smaller), the sheet 32rem high (85% of the screen at most); the list
  scrolls. Rows that expand, go or arrive never change its size.
- **Clearing**: a row's clear button, or closing a floating notice,
  dismisses that notification on the server (or drops the local notice).
  "Clear all" drops the local notices and dismisses the server's through
  the newest listed, so one that arrived since the page last listed stays.
  A dismissal the server refuses puts the row back.

## Writing a notice

One sentence, without a period at the end, in English and Chinese. Say
what happened and what it means ("Worker x no longer exists, so its agents
weren't changed"); put the reason, raw error text and lists in `details`.
The text is made when it renders (`content: () => …`), so it follows the
language.

```ts
const showNotice = useShowNotice()
showNotice({
  content: () => ({
    text: i18n.t("sessionList.archiveFailed", { count }),
    details: [{ text: errorMessage(error) }],
  }),
})
```

A detail line has `text`, `code` (the device's or server's own words, in
the code font), or both. A line with `devOnly` (a server's own message
beside the UI's words for its reason) shows only in developer mode, in
`DevOnly`'s marking; a notice whose every detail is such a line has no
Details button outside it.

```ts
showNotice({
  content: () => ({
    text: i18n.t("files.take.saved", { name }),
    done: true,
    action: { label: i18n.t("files.take.showAttachments"), run: openAttachments },
  }),
})
```

## Checking

Measure with the browser (`boundingBox()`) at 1280 and 390 wide: the
page's first content and the bell don't move when a floating notice comes
and goes; the center's box doesn't change when rows expand, are cleared or
arrive; with the connection box, the notice is under it and returns to its
place when the box goes. With a sheet or a dialog open, `elementFromPoint`
at 390 wide: every button of the panel sheet's tab row, of a file tab's
header, of a dialog and of the drawer's rail hits itself, and the notice
and its buttons hit themselves; at 1280 the notice stays under the title
row. The states panel's `shell.notifications` entry shows each state.
