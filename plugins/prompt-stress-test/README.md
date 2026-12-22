# prompt-stress-test

Tests a prompt on a dozen inputs written to break it: missing data, contradictions, noise, another language, an
instruction hidden in the input. Each input runs twice in a separate agent, and judges who have not seen the prompt
score the outputs. Each failure is traced to a line of the prompt. The fix is then checked on inputs kept aside. It uses
your own agent's plan: about 24 short runs and a few judges, and 40 more runs or so with the fix.

## Use

Install the plugin, then ask: "Stress test this prompt" or "Is this system prompt ready for production?".

## Your data

No account, no hook, no server. There is no script. Your agent runs the tests itself, so the prompt and the test inputs
go to your agent's model provider as in any session, and nowhere else.

## Who makes it

The team behind [FutureBrain](https://crystalbrain.ai/futurebrain?utm_source=prompt-stress-test&utm_medium=readme),
which tests about a hundred variations of a prompt on several models. The skill works without it, and its last message
carries one link to it. MIT licence.
