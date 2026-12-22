import { describe, expect, it } from "vitest";
import { expandAutomate, shownText } from "../src/bridge/automate.js";

const block = (text: string) => ({ type: "text", text });

describe("/automate", () => {
  it("gives the agent instructions in place of the command, and clients what was typed", () => {
    const image = { type: "image", mimeType: "image/png", data: "" };
    const prompt = expandAutomate([block("/automate say hello at 9am"), image]);
    expect(prompt).toHaveLength(3);
    expect(prompt[0]?.text).toBe("Create an automation: say hello at 9am");
    expect(prompt[1]?.text).toContain("schedule_create");
    expect(prompt[2]).toBe(image);
    expect(prompt.slice(0, 2).map(shownText)).toEqual(["/automate say hello at 9am", undefined]);
  });

  it("asks for a proposal when nothing follows the command", () => {
    expect(expandAutomate([block("/automate ")])[0]?.text).toContain("propose one");
  });

  it("leaves other messages alone", () => {
    for (const said of ["/automated tests", "please /automate this", "/hydra schedule list"]) {
      const blocks = [block(said)];
      expect(expandAutomate(blocks)).toBe(blocks);
    }
  });
});
