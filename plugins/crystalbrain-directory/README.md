# CrystalBrain for Codex, ChatGPT and Cursor

Long-term memory for your AI agent. CrystalBrain keeps what you choose about yourself, your work and the people in it, and gives it back when a request needs it, in any app connected to the same memory.

- Website: https://crystalbrain.ai
- Guide: https://crystalbrain.ai/guide
- Help: https://crystalbrain.ai/help
- Privacy policy: https://crystalbrain.ai/privacy
- Terms: https://crystalbrain.ai/terms
- Support: contact@crystalbrain.ai

## What this plugin contains

- `mcp.json`: the CrystalBrain MCP server, `https://crystalbrain.ai/api/mcp` (remote, HTTPS, sign-in with OAuth).
- `skills/crystalbrain-memory`: when to search, save, correct or forget a memory.

No hooks, no scripts, no key to paste.

## Setup

1. Install the plugin.
2. Connect CrystalBrain when the app asks, and sign in or create an account.

## What the tools can do

Every tool works only on the memory of the account you signed in with. None of them sends email or messages, publishes anything outside CrystalBrain, makes a payment or deletes a memory or a document: what is forgotten is archived, and the account owner can restore it from the dashboard. Some tools replace text (a corrected memory, a skill saved again under the same name); they are listed below.

### Read only

| Tool | What it does |
| --- | --- |
| `memory_search` | Searches your memory for what a request needs. |
| `memory_related` | Everything about one project, person or customer. |
| `memory_list_spaces` | Lists your brains (topic spaces). |
| `memory_list`, `memory_get` | Lists memories, reads one in full. |
| `memory_similar` | Finds memories close to one memory. |
| `document_list`, `document_read`, `document_image` | Lists your documents, reads one whole, shows an image. |
| `document_download` | Returns a link to a document's original file. |
| `table_describe`, `table_query` | Describes a CSV table, computes totals and lists over it. |
| `memory_context` | Standing rules, profile and ongoing work, in one block. |
| `task_list`, `task_get` | Lists the open and blocked tasks, reads one. |
| `skill_list` | Lists the skills stored in CrystalBrain. |
| `user_list`, `user_get`, `brain_get`, `group_list`, `analytics_get` | For the account owner: users, brains, groups and usage figures. |

### Create and change

| Tool | What it does |
| --- | --- |
| `memory_save` | Saves a new memory. |
| `memory_update` | Corrects a memory: replaces its text. |
| `document_save` | Keeps a document written in the chat, when you ask. |
| `skill_save` | Saves a skill; a skill with the same name is replaced. |
| `skill_mention` | Fetches a skill by name and counts its use. |
| `tool_call_log` | Records the name of a tool the agent used (no arguments, no conversation text). |
| `skill_outcome` | Records whether a skill helped. |
| `task_update` | Creates a task or changes its status and next steps. |
| `link_save` | Saves a web link. |
| `brain_create` | Creates a brain (topic space). |
| `merge_undo` | Undoes a merge: the merged memories come back. |

### Archive and merge

| Tool | What it does |
| --- | --- |
| `memory_archive` | Forgets a memory: archives it. Searches no longer return it; it can be restored. |
| `memory_restore` | Restores an archived memory. |
| `memory_merge` | Merges duplicate memories into one; the originals are archived. |
| `contradiction_resolve` | Resolves a contradiction between two memories; the one not kept is archived. |

### Change access

These tools change who can read or write which memories. They are meant for the account owner, when they ask.

| Tool | What it does |
| --- | --- |
| `group_update` | Creates or renames a group of users, adds or removes members. |
| `brain_settings` | Sets what the AI may read and write in a brain, and which groups it is opened to. |
| `user_settings` | Sets a user's access to the brains opened to their groups. |

## License

MIT
