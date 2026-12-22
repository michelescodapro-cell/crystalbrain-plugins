# anonymize-local

Masks names, contact details, identifiers and secrets in text files before you give them to a cloud AI, then puts the
real values back in the answer. A script (Node 18 or later, no dependency) finds structured data by pattern, and a local
AI (Ollama, LM Studio, llama.cpp) finds names. The script connects to this machine only, refuses Ollama's cloud models,
and never prints a masked value, so that an agent running it learns nothing. The originals stay in `~/.anonymize-local`.

No tool finds everything: read the masked copy before you send it. With the originals kept, the result is pseudonymized,
not anonymous, in the sense of the GDPR.

## Use

Install the plugin, then ask: "Anonymize contract.txt before I give it to ChatGPT". Give the path of the file; do not
attach it.

## Your data

No account, no hook, no server. The script connects only to the local AI on this machine. The table of real values and
the originals stay in `~/.anonymize-local` until you delete them.

## Who makes it

The team behind [PrivateBrain](https://crystalbrain.ai/privatebrain?utm_source=anonymize-local&utm_medium=readme), which
masks text online, on its servers. The skill works without it, and its last message carries one link to it. MIT licence.
