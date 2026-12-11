import {
	createRuntimeMirror,
	createRuntimeToolDefinitions,
	type RuntimeConfig,
	type RuntimeContext,
	type RuntimeMirrorFileSystem,
} from "@hunvreus/heypi/runtime";

/**
 * Options for the Floo Sandbox runtime.
 *
 * Floo publishes its sandbox SDK for Python (`floo-sandbox` on PyPI), so this
 * provider speaks the same HTTPS wire protocol that SDK uses: one POST per
 * call to `/v1/sandbox/<call>` on the Floo API, a line of JSON arguments, then
 * any payload bytes, answered in the same shape.
 */
export type FlooRuntimeOptions = {
	workspace?: string;
	env?: Record<string, string>;
	/** Floo API key. Defaults to `FLOO_API_KEY`, then `FLOO_KEY`. */
	apiKey?: string;
	/** Org to act in, for a person's key. Defaults to `FLOO_ORG_ID`. */
	orgId?: string;
	/** Floo app the sandbox belongs to; created if missing. Default `heypi`. */
	app?: string;
	/** Dockerfile for the sandbox image. The image must include Bash. */
	dockerfile?: string;
	/** Sandbox lifetime in seconds. Default 3600. */
	timeout?: number;
	/** Floo API base URL. Default `https://api.getfloo.com`. */
	apiUrl?: string;
	/** Fetch implementation, for tests or a custom transport. */
	fetch?: typeof fetch;
};

type Fields = Record<string, unknown>;
type Answer = { fields: Fields; data: Buffer };
type Entry = { kind: string; mode: number; is_dir: boolean; link: string | null };

const WIRE_VERSION = "1";
const WAIT_SECONDS = 20;

class FlooSandbox {
	private constructor(
		private readonly options: FlooRuntimeOptions,
		private readonly sandboxId: string,
	) {}

	static async create(options: FlooRuntimeOptions, context: RuntimeContext): Promise<FlooSandbox> {
		const client = new FlooSandbox(options, "");
		const app = await client.call("app", { name: options.app ?? "heypi", create_if_missing: true });
		const dockerfile = options.dockerfile ?? "FROM node:22-bookworm-slim\n";
		while (!(await client.call("image", { dockerfile, seconds: WAIT_SECONDS })).fields.built) {
			// The first build of an image takes a while; ask again until it is built.
		}
		const created = await client.call("create", {
			app_id: app.fields.app_id,
			dockerfile,
			timeout: options.timeout ?? 3600,
			...(context.env && Object.keys(context.env).length > 0 ? { env: context.env } : {}),
		});
		return new FlooSandbox(options, String(created.fields.sandbox_id));
	}

	async call(name: string, args: Fields, payload?: Buffer): Promise<Answer> {
		const apiKey = this.options.apiKey ?? process.env.FLOO_API_KEY ?? process.env.FLOO_KEY;
		if (!apiKey) throw new Error("Floo runtime requires an apiKey option or FLOO_API_KEY");
		const orgId = this.options.orgId ?? process.env.FLOO_ORG_ID;
		const base = (this.options.apiUrl ?? "https://api.getfloo.com").replace(/\/$/, "");
		const send = this.options.fetch ?? fetch;
		const body = Buffer.concat([Buffer.from(`${JSON.stringify(args)}\n`), payload ?? Buffer.alloc(0)]);
		const response = await send(`${base}/v1/sandbox/${name}`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiKey}`,
				"Content-Type": "application/octet-stream",
				"Floo-Sandbox-Wire": WIRE_VERSION,
				...(orgId ? { "X-Floo-Org-Id": orgId } : {}),
			},
			body,
		});
		const raw = Buffer.from(await response.arrayBuffer());
		const split = raw.indexOf(0x0a);
		if (split < 0) throw new Error(`Floo sandbox call ${name} failed: HTTP ${response.status}`);
		const fields = JSON.parse(raw.subarray(0, split).toString("utf8")) as Fields;
		const error = fields.error as { message?: string; errno?: number } | undefined;
		if (error) throw new Error(error.message ?? `Floo sandbox call ${name} failed (errno ${error.errno})`);
		if (!response.ok) throw new Error(`Floo sandbox call ${name} failed: HTTP ${response.status}`);
		return { fields, data: raw.subarray(split + 1) };
	}

	private session(name: string, args: Fields = {}, payload?: Buffer): Promise<Answer> {
		return this.call(name, { sandbox_id: this.sandboxId, ...args }, payload);
	}

	async lookup(path: string): Promise<Entry | undefined> {
		const { fields } = await this.session("lookup", { path });
		return (fields.entry as Entry | null) ?? undefined;
	}

	/** Run a command, streaming output to `onData`; resolves with its exit code. */
	async exec(
		command: string,
		cwd: string,
		run: {
			env?: Record<string, string | undefined>;
			timeout?: number;
			signal?: AbortSignal;
			onData: (data: Buffer) => void;
		},
	): Promise<number> {
		const env = Object.fromEntries(
			Object.entries(run.env ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined),
		);
		let answer = await this.session("run", {
			args: ["/bin/bash", "-lc", command],
			workdir: cwd,
			env,
			timeout: run.timeout ?? null,
		});
		const processId = String(answer.fields.process_id);
		let taken = 0;
		const handOn = (current: Answer): void => {
			const chunks = current.fields.chunks as [number, number][];
			let start = 0;
			for (const chunk of chunks) {
				run.onData(current.data.subarray(start, start + chunk[1]));
				start += chunk[1];
			}
			taken = (typeof current.fields.after === "number" ? current.fields.after : taken) + chunks.length;
		};
		try {
			handOn(answer);
			while (!answer.fields.ended) {
				if (run.signal?.aborted) {
					await this.call("kill", { sandbox_id: this.sandboxId, process_id: processId }).catch(() => undefined);
					throw run.signal.reason ?? new Error("aborted");
				}
				answer = await this.call("output", {
					sandbox_id: this.sandboxId,
					process_id: processId,
					after: taken,
					seconds: WAIT_SECONDS,
				});
				handOn(answer);
			}
			return typeof answer.fields.returncode === "number" ? answer.fields.returncode : 1;
		} finally {
			await this.call("forget", { sandbox_id: this.sandboxId, process_id: processId }).catch(() => undefined);
		}
	}

	async terminate(): Promise<void> {
		await this.session("terminate");
	}

	fs(): RuntimeMirrorFileSystem {
		const shell = async (command: string): Promise<string> => {
			const chunks: Buffer[] = [];
			const exitCode = await this.exec(command, "/", { onData: (data) => chunks.push(data) });
			if (exitCode !== 0) throw new Error(Buffer.concat(chunks).toString("utf8") || `Sandbox command failed: ${exitCode}`);
			return Buffer.concat(chunks).toString("utf8");
		};
		const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
		const statOf = async (path: string) => {
			const entry = await this.lookup(path);
			if (!entry || entry.kind === "gone") throw new Error(`No such file or directory: ${path}`);
			return {
				isDirectory: () => entry.kind === "dir" || entry.is_dir,
				isFile: () => entry.kind === "file" || (entry.kind === "machine" && !entry.is_dir),
				isSymbolicLink: () => entry.kind === "link",
				mode: entry.mode,
			};
		};
		return {
			access: async (path) => {
				await statOf(path);
			},
			chmod: async (path, mode) => {
				await shell(`chmod ${mode.toString(8)} -- ${quote(path)}`);
			},
			mkdir: async (path) => {
				await this.session("mkdir", { path, parents: true });
			},
			readFile: async (path) => (await this.session("read", { path })).data,
			readlink: async (path) => {
				const entry = await this.lookup(path);
				if (entry?.link) return entry.link;
				return (await shell(`readlink -- ${quote(path)}`)).trimEnd();
			},
			readdir: async (path) => {
				const { fields } = await this.session("children", { path });
				return Object.keys(fields.children as Fields);
			},
			lstat: statOf,
			rm: async (path) => {
				await this.session("remove", { path, recursive: true });
			},
			stat: statOf,
			symlink: async (target, path) => {
				await shell(`ln -s -- ${quote(target)} ${quote(path)}`);
			},
			writeFile: async (path, content) => {
				await this.session("write", { path, mode: null }, Buffer.from(content));
			},
		};
	}
}

/** Run Pi's core tools in a managed Floo Sandbox. */
export function floo(options: FlooRuntimeOptions = {}): RuntimeConfig {
	return {
		kind: "floo",
		workspace: options.workspace,
		env: options.env,
		async provider(context) {
			const sandbox = await FlooSandbox.create(options, context);
			const mirror = createRuntimeMirror(sandbox.fs(), context);
			return {
				prepare: mirror.upload,
				tools: createRuntimeToolDefinitions({
					fs: mirror.fs,
					roots: context,
					bash: {
						async exec(command, cwd, run) {
							const exitCode = await mirror.downloadAfter(() => sandbox.exec(command, cwd, run));
							return { exitCode };
						},
					},
				}),
				async cleanup() {
					try {
						await mirror.download();
					} finally {
						await sandbox.terminate();
					}
				},
			};
		},
	};
}
