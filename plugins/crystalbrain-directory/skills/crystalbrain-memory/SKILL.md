---
name: crystalbrain-memory
description: Use the user's CrystalBrain memory when the answer may depend on what they told you before (their preferences, a person, project, client or past decision), when they ask what you remember, or when they state something durable about themselves or ask you to remember, correct or forget something.
---

# CrystalBrain memory

CrystalBrain holds what the user chose to keep about themselves, their work and the people in it. Use it when it helps the current request.

## Recall

- `memory_search` with a short sentence describing what the request is about, one topic per search, when the answer may depend on the user's preferences, a person, project, client or past decision they mention, or when they ask what you know or remember.
- `memory_related` with a name, when they want the whole picture on one project, person or customer.
- Entries of type `constraint` are hard limits: do not propose anything that breaks them. Entries of type `question` are undecided: do not treat them as decisions.

## Keep

- `memory_save`, one item per call, when the user states something durable about themselves: a fact, preference, standing instruction, goal, decision and its reason, outcome of a project, learning, or a person in their life. Also when they say remember, note or save.
- Do not save temporary task details, what `memory_search` already returned, or anything the user asks you not to keep.
- `document_save` only when the user asks to keep a document written in the chat.

## Correct and forget

- When the user corrects something `memory_search` returned, `memory_update` with its ID, instead of a new memory.
- When they ask you to forget it, `memory_archive` with its ID. The account owner can restore it from the dashboard.
