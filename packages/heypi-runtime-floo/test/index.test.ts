import { describe, expect, it } from "vitest";
import { floo } from "../src/index.js";

describe("Floo runtime", () => {
	it("declares a remote provider without creating a sandbox", () => {
		const runtime = floo({ workspace: "./workspace" });
		expect(runtime).toMatchObject({ kind: "floo", workspace: "./workspace" });
		expect(runtime.provider).toBeTypeOf("function");
	});

	it("creates a sandbox and runs bash over the Floo wire protocol", async () => {
		const calls: string[] = [];
		const answer = (fields: Record<string, unknown>, data = ""): Response =>
			new Response(Buffer.concat([Buffer.from(`${JSON.stringify(fields)}\n`), Buffer.from(data)]));
		const fakeFetch = (async (url: string, init: RequestInit) => {
			const call = String(url).split("/v1/sandbox/")[1] ?? "";
			calls.push(call);
			expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
			if (call === "app") return answer({ app_id: "app-1" });
			if (call === "image") return answer({ built: true });
			if (call === "create") return answer({ sandbox_id: "sb-1" });
			if (call === "lookup") return answer({ entry: null });
			if (call === "children") return answer({ children: {} });
			if (call === "mkdir" || call === "write" || call === "remove" || call === "forget") return answer({});
			if (call === "run") return answer({ process_id: "p-1", chunks: [[1, 3]], ended: true, returncode: 0 }, "hi\n");
			if (call === "terminate") return answer({ exit_code: 0 });
			throw new Error(`unexpected call ${call}`);
		}) as typeof fetch;

		const runtime = floo({ workspace: "./workspace", apiKey: "test-key", fetch: fakeFetch });
		const instance = await runtime.provider?.({ workspace: process.cwd() });
		expect(instance?.tools.length).toBeGreaterThan(0);
		await instance?.cleanup();
		expect(calls).toContain("create");
		expect(calls.at(-1)).toBe("terminate");
	});
});
