NEEDS OWNER: What format should notes.json have? docs/spec.md puts "the format of notes.json" on the `Never decide alone` list, and memory-bank/decisions.md has no decisions yet. Options:
- (a) A JSON array of strings: `["first note", "second note"]`. This is the simplest option, but the format can't grow without a migration.
- (b) A JSON array of objects: `[{"id": 1, "text": "...", "created": "<ISO-8601>"}]`. The id makes deleting notes easier later.
- (c) An object with a version field: `{"version": 1, "notes": [{"id", "text", "created"}]}`. This is like (b), but a later format change can be detected and migrated.

I recommend (c). It costs little now and suits deleting notes and R9 sync later.

## Log
- Phase 1 is held until the owner fixes the notes.json format. That decision must not be made by the run.
- The spec sets "Project token budget: 0". I read this as no budget set, not as zero tokens allowed.
