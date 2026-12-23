## How to know it works

- Claim nothing you have not seen: a test run, a command's output, a page. "Should work" is not a result.
- A new test proves nothing until it has failed for the right reason: break what it guards, watch it fail, put it back.
- A green total proves nothing about a test you just added: check that it ran.
- Read the whole log of a failure before deciding its cause.
- Never hide a command's errors (`2>/dev/null`) in a check: a hidden error reads as "nothing wrong".
