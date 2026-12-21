# Design rules

The rules the Web UI follows so that the same kind of thing looks the same
everywhere. Each kind of interface (a dialog, a page title, a list, a
setting row) gets its look from a shared component, and the numbers live in
that component, not in the places that use it. When a screen needs
something the shared component doesn't give, change the component (and its
page here), rather than adjusting one screen by hand.

These rules grow as the UI is reviewed. Each kind of interface has its own
page:

- [Dialogs](design/dialogs.md): structure, spacing, forms, text, size and
  scrolling, exceptions, and how to check a dialog.
- [Pages](design/pages.md): the title of a page without a header bar, its
  subtitle, and the phone's sidebar toggle.
