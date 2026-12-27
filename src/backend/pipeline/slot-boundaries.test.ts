import { describe, expect, test } from "bun:test";
import { extractChatAnalysisBlocks, extractSimultaneousSlots, parseChatAnalysisSlots } from "../../engine/v5/chat-analysis.js";
import { CHAT_ANALYSIS_HIDE_REGEX, crossesSlotBoundary } from "./slot-boundaries.js";

const rx = new RegExp(CHAT_ANALYSIS_HIDE_REGEX, "gi");
const display = (s: string) => s.replace(rx, "");
const scene = { illustrations: [{
  actor_roster: [],
  frame_placement: { items: [], instruction: 'A sign says "wait }" and \\\\ and [[/AM-SLOT]] inside a field.' },
}] };
const payload = JSON.stringify(scene);
const opening = "[[AM-SLOT]]";
const closing = "[[/AM-SLOT]]";

describe("Simultaneous slot boundaries", () => {
  for (const [kind, body] of [["compact", payload], ["multiline", JSON.stringify(scene, null, 2)]] as const) {
    for (const nl of ["\n", "\r\n"]) {
      test(kind + " with " + (nl.length === 2 ? "CRLF" : "LF") + " never exposes metadata and resumes at the next line", () => {
        const block = "Before." + nl + nl + opening + nl + body.replace(/\n/g, nl);
        const after = nl + '"After."';
        const prefix = "Before." + nl;
        for (const end of ["", closing, nl + closing]) {
          const text = block + end;
          for (let i = prefix.length + nl.length + 2; i <= text.length; i++) {
            expect(display(text.slice(0, i)).trimEnd()).toBe("Before.");
          }
          for (let i = nl.length + 1; i <= after.length; i++) {
            expect(display(text + after.slice(0, i))).toBe(prefix + after.slice(0, i));
          }
          const full = text + after;
          const parsed = extractSimultaneousSlots(full, 3, true);
          expect(parsed.body).toBe(extractChatAnalysisBlocks(full).body);
          expect(parsed.blocks).toHaveLength(1);
          expect(parseChatAnalysisSlots(parsed, "illustration:test@0", [], true).blocks[0]?.slot).toBe(0);
        }
      });
    }
  }

  test("does not interpret JSON fragments, ambiguous examples or an interrupted close as a scene", () => {
    const header = "A paragraph.\n\n" + opening + "\n";
    for (const data of [
      payload.slice(0, -1), payload + ",", "{invalid}", "{}", '{"illustrations":[]}',
      '{"illustrations":[{},{}]}', '{"illustrations":[{"frame_placement":"text"}]}',
      payload + "\n[[/AM-SL", payload + "\n" + "]", payload + "\n~~~",
    ]) {
      expect(extractSimultaneousSlots(header + data + "\nMore prose.", 2, true).blocks).toHaveLength(0);
    }
    expect(extractSimultaneousSlots(header + payload + "\n  ", 1, true).blocks).toHaveLength(0);
    expect(extractSimultaneousSlots(header + payload, 1, false).blocks).toHaveLength(1);
    expect(extractSimultaneousSlots(header + payload, 0, false).blocks).toHaveLength(0);
    expect(extractSimultaneousSlots("Narrative " + opening + payload + "\nNext.", 1, true).blocks).toHaveLength(0);
    expect(extractSimultaneousSlots("~~~\n" + header + payload + "\nNext.\n~~~", 1, true).blocks).toHaveLength(0);
  });

  test("an unusable block cannot hide the next valid block or spend a render", () => {
    const text = "Start.\n\n" + opening + '\n{"illustrations":[' + "\n\n" + opening + payload + closing + "\nThe end.";
    expect(display(text).trimEnd()).toContain("The end.");
    expect(display(text)).not.toContain("illustrations");
    expect(extractSimultaneousSlots(text, 2, true).blocks).toHaveLength(1);
  });

  test("mixed explicit and implicit scenes preserve order and ordinary bracketed prose", () => {
    const section = (i: number) => "Passage " + i + ".\n\n" + (i % 2 ? "[[am_slot]]" : opening) + "\n" +
      payload + (i % 2 ? "\n[[/AM_SLOT]]" : "") + "\n";
    const plain = "Then [someone] opened the door.\n\n[A note]\n\nA {literal} brace.";
    const text = Array.from({ length: 6 }, (_, i) => section(i)).join("") + plain;
    const result = extractSimultaneousSlots(text, 6, false);
    expect(result.blocks).toHaveLength(6);
    expect(display(text)).toBe(result.body);
    expect(display(text)).toEndWith(plain);
    expect(display(plain)).toBe(plain);
    expect(parseChatAnalysisSlots(result, "illustration:test@0", [], true).blocks.map(b => b.slot)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(display("Hi\n\n[[AM-SETUP]]\n{}\n[[/AM-SETUP]]\nDone")).toBe("Hi\n\nDone");
    expect(display("Hi\n\n[[AM-V5:turn_42]]\n{}\n[[/AM-V5]]\nDone")).toBe("Hi\n\nDone");
  });

  test("scan once at a split boundary, not once per character in the overlap", () => {
    expect(crossesSlotBoundary(closing + "\nAnd", "d")).toBe(false);
    expect(crossesSlotBoundary(closing, "]")).toBe(true);
    expect(crossesSlotBoundary("}\n[", "[")).toBe(false);
    expect(crossesSlotBoundary("}\n[A", "A")).toBe(true);
    expect(crossesSlotBoundary("}\n[[/AM-SLOT", "T")).toBe(false);
    expect(crossesSlotBoundary("}\nAfter.", ".")).toBe(false);
  });

  test("no missing scenes at any token boundary", () => {
    const text = "Before.\n\n" + opening + "\n" + payload + "\nAfter.\n\n" + opening + payload + closing + "\nLast.";
    for (const size of [1, 2, 3, 5, 11, 13, 25, 67, 512]) {
      let current = "";
      let count = 0;
      for (let i = 0; i < text.length; i += size) {
        const chunk = text.slice(i, i + size);
        const tail = current.slice(-64) + chunk;
        current += chunk;
        if (!crossesSlotBoundary(tail, chunk)) continue;
        const result = extractSimultaneousSlots(current, 2, true);
        expect(result.blocks.length).toBeGreaterThanOrEqual(count);
        count = result.blocks.length;
      }
      expect(count).toBe(2);
    }
  });
});
