import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { render } from "preact";
import type { SceneLayout } from "../../shared/scene-layout.js";
import { SceneLayoutOverlay } from "./scene-layout.js";
import { containRect } from "./model.js";

const scene: SceneLayout = {
  version: 1, width: 1024, height: 576, beat: "impact", strength: 1.1, camera: "Side view",
  vp: [512,256], regions: [
    { label: "arm", head: null, shapes: [["s",22,60,300,350,330]] },
    { label: "sword", head: null, shapes: [["s",8,350,330,500,200]] },
  ], contacts: [[0,1,350,330,"hand on hilt"]],
};

test("the layout tracks the visible image in pixels and the shot plan is local to each image", async () => {
  const win = new Window();
  const root = win.document.body.appendChild(win.document.createElement("div")) as unknown as HTMLElement;
  let reuse = true;
  const show = (key: number, width: number, height: number, inset: number) => {
    const rect = containRect(width, height, 2048, 1152)!;
    render(<SceneLayoutOverlay key={key} scene={scene} rect={rect} bottomInset={inset}
      available={true} reuse={reuse} onReuse={v => { reuse = v; }} />, root);
    return rect;
  };
  const drawing = () => root.querySelector("[data-ii-scene-drawing]")?.parentElement;
  const update = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  try {
    show(1, 880, 552, 0);
    const open = root.querySelector<HTMLButtonElement>('[aria-label="Scene layout"]')!;
    expect(drawing()).toBeUndefined();
    open.click();
    await update();
    expect(drawing()!.style.width).toBe("880px");
    expect(drawing()!.style.height).toBe("495px");
    const rect = show(1, 360, 664, 88);
    const style = drawing()!.style;
    expect([style.left,style.top,style.width,style.height]).toEqual(
      [rect.left,rect.top,rect.width,rect.height].map(v => v + "px"));
    expect(root.querySelector<HTMLElement>("[data-ii-scene-layout]")!.style.bottom).toBe("100px");
    const slider = root.querySelector<HTMLInputElement>('input[type="range"]')!;
    slider.value = "65";
    slider.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    Array.from(root.querySelectorAll("button")).find(b => b.textContent === "Shot plan")!.click();
    await update();
    expect(root.textContent).toContain("65%");
    expect(root.textContent).toContain("hand on hilt");
    const href = root.querySelector("a")!.getAttribute("href")!;
    expect(decodeURIComponent(href)).toContain('viewBox="0 0 1024 576"');
    expect(decodeURIComponent(href)).not.toContain("hand on hilt");
    root.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    await update();
    expect(reuse).toBe(false);
    show(2, 360, 664, 88);
    expect(drawing()).toBeUndefined();
    expect(root.querySelector("a")).toBeNull();
  } finally {
    render(null, root);
    await win.happyDOM.abort();
  }
});

test("selection edits preserve a grip, strength and reset operate on the pending plan only", async () => {
  const win = new Window();
  const root = win.document.body.appendChild(win.document.createElement("div")) as unknown as HTMLElement;
  let edit: SceneLayout | undefined;
  const update = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  const show = () => render(<SceneLayoutOverlay scene={edit ?? scene} rect={containRect(880,552,2048,1152)!}
    edited={!!edit} available reuse bottomInset={0} onReuse={() => {}} onEdit={v => { edit = v; show(); }} />,root);
  const press = async (name: string) => {
    const btn = Array.from(root.querySelectorAll("button")).find(b => b.textContent?.trim() === name || b.getAttribute("aria-label") === name)!;
    btn.click();
    await update();
  };
  try {
    show();
    await press("Scene layout");
    await press("Shot plan");
    await press("sword");
    await press("Adjust selection");
    expect(root.textContent).toContain("sword + 1 linked");
    await press("Move right");
    expect(edit?.contacts[0]![2]).toEqual(362);
    expect(edit?.regions[0]!.shapes[0]!.at(-2)).toBe(362);
    expect(edit?.vp).toEqual(scene.vp);
    await press("Scale up");
    expect(edit?.regions[0]!.shapes[0]![1]).toBe(24.2);
    const range = root.querySelector<HTMLInputElement>('input[aria-label="Layout strength"]')!;
    range.value = "0.61";
    range.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    await update();
    expect(edit?.strength).toBe(0.61);
    await press("Done");
    expect(root.textContent).toContain("edited");
    await press("Shot plan");
    await press("Reset layout");
    expect(edit).toBeUndefined();
    expect(scene.contacts[0]![2]).toBe(350);
  } finally {
    render(null, root);
    await win.happyDOM.abort();
  }
});

