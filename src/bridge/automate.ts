import { bag, text, type Json } from "./turns.js";

const META_KEY = "hydra-acp/ahp";
const COMMAND = /^\/automate(?=\s|$)\s*/;

// VS Code's /automate skill drives VS Code tools the agent never gets, so these stand in for it.
const INSTRUCTIONS = `The user is setting up an automation: a prompt that Hydra sends later, once or on a repeat.
Create it with the schedule_create tool (hydra-acp-schedule). Without that tool, use the hydra-acp-schedule skill or \`hydra schedule add\`. Do not use a scheduler of your own.
- If the task or the time is missing or ambiguous, ask.
- Show a short draft first (title, when, where it runs, the exact prompt) and wait for the user to approve it.
- Repeating: set new_session, so each run starts a fresh session, or reuse_session if runs should build on the one before. Neither remembers this chat, so the prompt must stand on its own.
- One time: leave new_session unset, so it comes back to this chat.`;

// A leading slash would make some agents treat the message as a command of their own and reject it.
export function expandAutomate(blocks: Json[]): Json[] {
  const [first, ...rest] = blocks;
  const said = text(first?.text);
  if (said === undefined || !COMMAND.test(said)) {
    return blocks;
  }
  const wanted = said.replace(COMMAND, "");
  return [
    {
      type: "text",
      text: `Create an automation: ${wanted || "propose one from what we have done in this chat"}`,
      _meta: { [META_KEY]: { shown: said } },
    },
    { type: "text", text: INSTRUCTIONS, _meta: { [META_KEY]: { hidden: true } } },
    ...rest,
  ];
}

// What a client should see of a text block; undefined for one only the agent is meant to read.
export function shownText(block: Json): string | undefined {
  const meta = bag(bag(block._meta)[META_KEY]);
  if (meta.hidden === true) {
    return undefined;
  }
  return text(meta.shown) ?? text(block.text) ?? "";
}
