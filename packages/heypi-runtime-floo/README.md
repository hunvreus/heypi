# HeyPi Floo Sandbox runtime

Runs HeyPi's Pi core tools in a [Floo](https://getfloo.com) Sandbox: an isolated micro-VM whose
files live in a workspace, so file tools need no machine attached and a machine boots when a
command runs. The provider uploads the durable host roots at startup, mirrors direct file-tool
writes, downloads files after bash commands, and terminates the sandbox on cleanup.

```sh
npm install @hunvreus/heypi-runtime-floo
```

```ts
import { loadAgent } from "@hunvreus/heypi";
import { floo } from "@hunvreus/heypi-runtime-floo";

const agent = loadAgent("./agent", {
	runtime: floo({
		workspace: "./workspace",
		app: "heypi",
		timeout: 3600,
	}),
});
```

Authentication is a Floo API key: pass `apiKey`, or set `FLOO_API_KEY` (a person's key also needs
`orgId` or `FLOO_ORG_ID` to pick the org). Floo publishes its sandbox SDK for Python
(`floo-sandbox` on PyPI); this provider speaks the same HTTPS wire protocol that SDK uses, so it
needs no extra dependency. `dockerfile` sets the sandbox image (default `node:22-bookworm-slim`);
the first build of an image takes a while. Floo offers a 7-day free trial.

The mirror refreshes before each turn, preserves modes and root-confined symlinks, propagates
remote deletions, and leaves unrelated host files intact. Runtime `env` values are model-visible
and are not secret brokering. Commands run with `/bin/bash -lc`; the selected image must include
Bash.

See the [runtime documentation](https://heypi.dev/docs/configuration/runtimes/) and the
[Floo sandbox documentation](https://getfloo.com/docs).
