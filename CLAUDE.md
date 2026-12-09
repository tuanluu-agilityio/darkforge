# darkforge development rules

## Keep README.md current

A change that alters what a user sees or does must update `README.md` in the same branch, before the branch is merged or its PR is opened. This covers a new or changed command, flag, skill, run mode, workflow step, stop reason a user acts on, or default config value.

- Update the Quick start, the Workflow section and its diagrams when the flow changes.
- Keep the README short and link to `docs/user-guide.md` and `docs/config.md` for details. The user guide, config reference and CHANGELOG are updated in the same change.
- A plan for such a change lists `README.md` in its docs task.
