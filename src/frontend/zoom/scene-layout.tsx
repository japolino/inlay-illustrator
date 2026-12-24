import { useRef, useState } from "preact/hooks";
import { layoutGroup, layoutSvg, pathData, reframeLayout, REGION_COLORS, regionShapes, type SceneLayout } from "../../shared/scene-layout.js";
import type { Rect } from "./model.js";

export interface OverlayProps {
  scene: SceneLayout;
  rect: Rect;
  bottomInset: number;
  available: boolean;
  reuse: boolean;
  onReuse(value: boolean): void;
  edited?: boolean;
  onEdit?(scene: SceneLayout | undefined): void;
}

export function LayoutDrawing({ scene, opacity, selected }: { scene: SceneLayout; opacity: number; selected: number | null }) {
  const { vp, width, height, regions, contacts } = scene;
  const guide = "#f1f5f9";
  return (
    <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" width="100%" height="100%"
      aria-label="Planned composition" role="img" data-ii-scene-drawing="">
      <title>{scene.camera || "Planned composition"}</title>
      {vp && <g stroke={guide} fill="none" stroke-width="1.5" stroke-opacity={opacity * 0.85}>
        <path d={`M0 ${vp[1]}H${width}`} stroke-dasharray="8 6" />
        {[0, 0.25, 0.5, 0.75, 1].map(x =>
          <path key={x} d={`M${vp[0]} ${vp[1]} L${x * width} ${vp[1] < height / 2 ? height : 0}`} />)}
        <circle cx={vp[0]} cy={vp[1]} r="7" />
      </g>}
      {regions.map((region, i) => (
        <g key={i} opacity={opacity * (selected === null || selected === i ? 1 : 0.15)} fill={REGION_COLORS[i]} stroke-linejoin="round" stroke-linecap="round">
          <title>{region.label}</title>
          {regionShapes(region).map((s, j) => s[0] === "e"
            ? <ellipse key={j} cx={s[1]} cy={s[2]} rx={s[3]} ry={s[4]} />
            : s[0] === "p" ? <path key={j} d={pathData(s)} />
              : <path key={j} d={pathData(s)} fill="none" stroke={REGION_COLORS[i]} stroke-width={s[1]} />)}
        </g>
      ))}
      {contacts.map(([a, b, x, y, how], index) => (selected === null || selected === a || selected === b) &&
        <g key={index} transform={`translate(${x} ${y})`} opacity={Math.min(1, opacity * 3)}>
          <title>{how}</title>
          <circle r="12" fill="#101d2f" stroke={guide} stroke-width="2.5" />
          <text x="0" y="5" text-anchor="middle" fill={guide} font-family="monospace" font-size="15" font-weight="bold">{index + 1}</text>
        </g>)}
    </svg>
  );
}

const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary";

export function SceneLayoutOverlay(props: OverlayProps) {
  const { scene, rect, bottomInset, available, reuse, onReuse, edited, onEdit } = props;
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState(false);
  const [opacity, setOpacity] = useState(42);
  const [selected, setSelected] = useState<number | null>(null);
  const [adjusting, setAdjusting] = useState(false);
  const label = scene.beat[0]!.toUpperCase() + scene.beat.slice(1);
  const toggle = (i: number) => setSelected(prev => prev === i ? null : i);
  if (adjusting && available && reuse && onEdit) {
    return <LayoutAdjuster {...props} onEdit={onEdit} opacity={opacity} selected={selected}
      done={() => { setAdjusting(false); setNotes(false); }} />;
  }
  return (
    <>
      {open && <div class="pointer-events-none absolute z-10"
        style={{ left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` }}>
        <LayoutDrawing scene={scene} opacity={opacity / 100} selected={selected} />
      </div>}
      <div class="absolute left-3 z-20 max-w-[calc(100%-1.5rem)] overflow-auto rounded-lg shadow-lg backdrop-blur-xl"
        style={{ bottom: `${12 + bottomInset}px`, maxHeight: `calc(100% - ${bottomInset + 88}px)`, background: "rgba(16,29,47,.94)", color: "#f1f5f9" }}
        onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()} data-ii-scene-layout="">
        <div class="flex flex-wrap items-center gap-x-3 px-3 text-xs">
          <button type="button" aria-label="Scene layout" aria-expanded={open} onClick={() => setOpen(!open)}
            class={`inline-flex min-h-10 items-center gap-2 font-bold ${focus}`}>
            <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="#67cbff" stroke-width="1.5" aria-hidden="true">
              <path d="M1 7V3H6 M14 3H19V7 M19 13V17H14 M6 17H1V13 M1 11L9 8L19 11 M6 17L9 8L14 17" />
              <circle cx="9" cy="8" r="2" fill="#67cbff"/>
            </svg>
            {edited && reuse ? "Layout · edited" : "Layout"}
          </button>
          {open && <>
            <label class="inline-flex min-h-10 items-center gap-2">
              <input class="w-24" type="range" min="0" max="100" value={opacity} aria-label="Layout opacity"
                style={{ accentColor: "#67cbff" }} onInput={e => setOpacity(Number(e.currentTarget.value))} />
              <span class="w-9 text-right font-mono tabular-nums">{opacity}%</span>
            </label>
            <button type="button" aria-expanded={notes} class={`min-h-10 text-xs font-bold ${focus}`} onClick={() => setNotes(!notes)}>
              {notes ? "Hide plan" : "Shot plan"}
            </button>
          </>}
        </div>
        {open && notes && <div class="grid w-80 max-w-full gap-2 px-3 pb-3 text-xs leading-relaxed">
          <div class="flex items-center justify-between gap-3">
            <strong style={{ fontFamily: "Bahnschrift, system-ui, sans-serif", fontSize: "1rem" }}>{label}</strong>
            <span class="font-mono">{scene.width} × {scene.height} · {scene.strength}×</span>
          </div>
          {scene.camera && <p>{scene.camera}</p>}
          <div class="flex flex-wrap gap-1">
            {scene.regions.map((region, i) =>
              <button key={i} type="button" aria-pressed={selected === i} onClick={() => toggle(i)}
                class={`inline-flex min-h-7 max-w-full items-center gap-1.5 rounded px-1.5 text-left ${focus}`}
                style={{ background: selected === i ? "#36516c" : "#20344d" }}>
                <span class="size-2 shrink-0 rounded-full" style={{ background: REGION_COLORS[i] }} />
                <span class="break-words">{region.label}</span>
              </button>)}
          </div>
          {scene.contacts.length > 0 && <ol class="grid gap-1">
            {scene.contacts.map(([a,b,,,how], i) =>
              <li class="flex gap-2" key={i} style={{ opacity: selected === null || selected === a || selected === b ? 1 : 0.5 }}>
                <span class="font-mono" style={{ color: "#67cbff" }}>{i+1}</span>{how}
              </li>)}
          </ol>}
          {available ? <label class="flex min-h-7 items-center gap-2 font-bold">
            <input type="checkbox" checked={reuse} onChange={e => onReuse(e.currentTarget.checked)} style={{ accentColor: "#67cbff" }} />
            Reuse layout when regenerating
          </label> : <p>Select a Scene Layout workflow to reuse this plan.</p>}
          {available && reuse && onEdit && <div class="grid gap-2">
            <div class="flex items-center gap-3">
              <button type="button" class={`min-h-8 rounded px-2 text-left font-bold ${focus}`}
                style={{ color: "#102238", background: "#99deff" }} onClick={() => setAdjusting(true)}>
                {selected === null ? "Adjust shot" : "Adjust selection"}
              </button>
              {edited && <button type="button" class={`min-h-8 underline ${focus}`} onClick={() => onEdit(undefined)}>Reset layout</button>}
            </div>
            <p>{edited ? "Your changes apply on regeneration. The original image keeps its plan." :
              "Select a region to move it with anything it touches. Leave all regions visible to move the whole shot."}</p>
          </div>}
          <a class={`justify-self-start underline ${focus}`} style={{ color: "#67cbff" }} download={"inlay-" + scene.beat + ".svg"}
            href={"data:image/svg+xml;charset=utf-8," + encodeURIComponent(layoutSvg(scene))}>Save regional map as SVG</a>
        </div>}
      </div>
    </>
  );
}

type AdjustProps = OverlayProps & {
  onEdit: NonNullable<OverlayProps["onEdit"]>;
  selected: number | null;
  opacity: number;
  done(): void;
};

/** Edits are held in the zoom session. Only Regenerate can create a new image. */
function LayoutAdjuster({ scene, edited, rect, bottomInset, selected, opacity, onEdit, done }: AdjustProps) {
  const group = layoutGroup(scene, selected);
  const [preview, setPreview] = useState<SceneLayout>();
  const [limit, setLimit] = useState(false);
  const drag = useRef<{ id: number; x: number; y: number; last?: SceneLayout } | null>(null);
  const label = selected == null ? "Whole shot" :
    scene.regions[selected]!.label + (group.length > 1 ? " + " + (group.length - 1) + " linked" : "");
  const adjust = (dx: number, dy: number, factor = 1) => {
    const next = reframeLayout(scene, selected, dx, dy, factor);
    setLimit(!next);
    if (next) onEdit(next);
  };
  const steps = [
    ["Move left", "←", -1,0], ["Move right", "→", 1,0], ["Move up", "↑", 0,-1], ["Move down", "↓", 0,1],
    ["Scale down", "−", 0,0,1/1.1], ["Scale up", "+", 0,0,1.1],
  ] as const;
  const unit = Math.max(1, Math.round(Math.min(scene.width, scene.height) / 50));
  const stop = () => { drag.current = null; setPreview(undefined); };
  return <>
    <div class="absolute z-30" style={{ left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`,
      height: `${rect.height}px`, cursor: preview ? "grabbing" : "grab", touchAction: "none", userSelect: "none" }}
      data-ii-scene-drag="" onClick={e => e.stopPropagation()}
      onPointerDown={e => {
        if (e.button !== 0 || drag.current) return;
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
      }}
      onPointerMove={e => {
        const d = drag.current;
        if (!d || e.pointerId !== d.id) return;
        const dx = Math.round((e.clientX - d.x) * scene.width / rect.width);
        const dy = Math.round((e.clientY - d.y) * scene.height / rect.height);
        const next = reframeLayout(scene, selected, dx, dy);
        setLimit(!next);
        if (next) { d.last = (dx || dy) ? next : undefined; setPreview(d.last); }
      }}
      onPointerUp={e => {
        const d = drag.current;
        if (!d || e.pointerId !== d.id) return;
        if (d.last) onEdit(d.last);
        stop();
      }}
      onPointerCancel={stop} onLostPointerCapture={stop}>
      <LayoutDrawing scene={preview ?? scene} opacity={Math.max(0.32, opacity / 100)} selected={null} />
    </div>
    <div class="absolute left-3 z-40 grid w-80 max-w-[calc(100%-1.5rem)] gap-2 overflow-auto rounded-lg p-3 text-xs shadow-lg"
      style={{ bottom: `${12 + bottomInset}px`, maxHeight: `calc(100% - ${bottomInset + 24}px)`, background: "rgba(16,29,47,.96)", color: "#f1f5f9" }}
      data-ii-scene-layout="" onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()}>
      <div class="flex items-center gap-2">
        <strong class="min-w-0 flex-1 truncate" title={label}>{label}</strong>
        <button type="button" class={`min-h-8 underline disabled:opacity-50 ${focus}`} disabled={!edited}
          onClick={() => { setLimit(false); onEdit(undefined); }}>Reset</button>
        <button type="button" class={`min-h-8 rounded px-2 font-bold ${focus}`} style={{ color: "#102238", background: "#99deff" }} onClick={done}>Done</button>
      </div>
      <p role="status" style={{ color: limit ? "#ffca8b" : "#c2d7ee" }}>
        {limit ? "Keep contacts and part of each region in frame." : "Drag on the image or use the controls below."}
      </p>
      <div class="flex gap-1">
        {steps.map(([name, icon, x, y, scale]) => <button type="button" key={name} title={name} aria-label={name}
          class={`min-h-9 flex-1 rounded text-base font-bold ${focus}`} style={{ background: "#2a4663" }}
          onClick={() => adjust(x * unit, y * unit, scale)}>{icon}</button>)}
      </div>
      <label class="flex min-h-8 items-center gap-2">
        Strength
        <input aria-label="Layout strength" type="range" min="0.4" max="1.5" step="0.01"
          class="min-w-0 flex-1" style={{ accentColor: "#67cbff" }} value={scene.strength}
          onInput={e => onEdit({ ...scene, strength: Number(e.currentTarget.value) })} />
        <span class="font-mono">{scene.strength.toFixed(2)}×</span>
      </label>
    </div>
  </>;
}

