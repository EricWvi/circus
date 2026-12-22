# Pages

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
  is hidden. `PageTitle` includes it: don't add another.
- **Column**: the page's own (`max-w-3xl` for a list, `max-w-190` for
  [settings](settings.md)), with `px-4 py-8`, and `gap-10` between the title
  and the sections under it.

A page with neither a header bar nor a title (a project's new session page)
puts `PageSidebarToggle` at the top of the same column instead, so the
toggle is where it would be beside a title.
