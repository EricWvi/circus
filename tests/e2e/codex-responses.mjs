import { customCall, responses } from "../../worker/test/fixtures/codex-responses.ts";

const command = (cmd) => `const result = await tools.exec_command(${JSON.stringify({ cmd, yield_time_ms: 30_000 })}); text(JSON.stringify(result));`;
const patch = "*** Begin Patch\n*** Add File: patched.txt\n+patched by Codex\n*** End Patch";
const programs = {
  "initial turn": command('printf "%s\\n" "$CIRCUS_E2E_EXECUTION_SITE" > execution-site; cat execution-site') +
    `text(await tools.apply_patch(${JSON.stringify(patch)}));`,
  "short disconnect": command('printf "%s\\n" "$$" > short-started; read -r _ < short-gate; printf "survived disconnect" > short-finished; cat short-finished'),
  "long disconnect": command('printf "%s\\n" "$$" > long-started; read -r _ < long-gate; touch long-finished'),
  "after expiry": command('printf "%s\\n" "$CIRCUS_E2E_EXECUTION_SITE" > recovered'),
  "after restart": command('printf "%s\\n" "$CIRCUS_E2E_EXECUTION_SITE" > resumed; cat patched.txt'),
};
const server = await responses(({ input, tools }) => {
  const user = input.findLast(({ type, role }) => type === "message" && role === "user");
  const text = user?.content?.map((part) => part.text).join("").trim() ?? "";
  const prompt = Object.keys(programs).find((name) => text.endsWith(name));
  const toolOutput = input.filter(({ type }) => type === "custom_tool_call_output")
    .map(({ call_id, output }) => ({ call_id, output }));
  const developer = input.filter(({ type, role }) => type === "message" && role === "developer")
    .map(({ content }) => content.map(({ text }) => text).join(""));
  process.stdout.write(JSON.stringify({
    prompt, text, developer,
    instructions: JSON.stringify(input).includes("DEVICE_CHECKOUT_INSTRUCTIONS"),
    codeMode: [tools ?? [], ...input.filter(({ type }) => type === "additional_tools").map(({ tools }) => tools)]
      .flat().some(({ type, name, tools }) => type === "namespace" && name === "functions" &&
        tools.some(({ name, type }) => name === "exec" && type === "custom")),
    toolOutput,
  }) + "\n");
  if (prompt && !input.some(({ call_id }) => call_id === prompt)) return customCall(prompt, programs[prompt]);
  // Keep the turn open if the native tool times out before tunnel retention ends.
  if (prompt === "long disconnect") return;
  return { type: "message", role: "assistant", id: "final", content: [{ type: "output_text", text: `Completed ${prompt}` }] };
});
process.stdout.write(server.url + "\n");
process.once("SIGTERM", () => { void server.close(); });
