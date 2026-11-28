import { describe, expect, it } from "vitest";
import {
  LinearSRGBColorSpace,
  MeshDepthMaterial,
  ShaderChunk,
  ShaderLib,
  SRGBColorSpace,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";
import {
  CityStyleDepthMaterial,
  CityStyleMaterial,
  CityStyleTexture,
  createStyleUniforms,
  SlotStyle,
} from "../src/cityStyle";
import { DEFAULT_HIGHLIGHT_RGB } from "../src/surfaceColorLayers";
import {
  SLOT_HIDDEN,
  SLOT_OVERRIDE,
  SLOT_SELECTED,
  SLOT_TEXTURED,
} from "../src/slotFlags";
import { NO_OBJECT, WHOLE_OBJECT } from "@cityjson/navara-core";

function lambertShader(): WebGLProgramParametersWithUniforms {
  return {
    vertexShader: ShaderLib.lambert.vertexShader,
    fragmentShader: ShaderLib.lambert.fragmentShader,
    uniforms: {},
  } as unknown as WebGLProgramParametersWithUniforms;
}

const renderer = {} as WebGLRenderer;

function material(): CityStyleMaterial {
  return new CityStyleMaterial(
    createStyleUniforms(new CityStyleTexture(4), DEFAULT_HIGHLIGHT_RGB),
  );
}

describe("CityStyleTexture", () => {
  it("is as wide as its slots up to 1024, and grows in rows beyond", () => {
    expect(new CityStyleTexture(3).texture.image.width).toBe(3);
    const big = new CityStyleTexture(2500);
    expect(big.texture.image.width).toBe(1024);
    expect(big.texture.image.height).toBe(3);
    expect(new CityStyleTexture(0).texture.image.width).toBe(1);
  });

  it("stores colour as sRGB, so the GPU decodes it, and flags raw", () => {
    const t = new CityStyleTexture(2);
    expect(t.texture.colorSpace).toBe(SRGBColorSpace);
    expect(t.texture.colorSpace).not.toBe(LinearSRGBColorSpace);
    t.setColor(1, 1, 0, 0.25);
    t.setFlags(1, SLOT_SELECTED | SLOT_TEXTURED);
    expect(t.texel(1)).toEqual([255, 0, 137, SLOT_SELECTED | SLOT_TEXTURED]);
    t.clearFlags(SLOT_SELECTED);
    expect(t.texel(1)[3]).toBe(SLOT_TEXTURED);
  });

  it("gives each slot its own colour when neighbours repeat or differ", () => {
    const t = new CityStyleTexture(5);
    t.setColors([1, 0, 0.25, 1, 0, 0.25, 0, 1, 0, 1, 0, 0.25, 0.5, 0.5, 0.5]);
    expect([0, 1, 2, 3, 4].map((s) => t.texel(s).slice(0, 3))).toEqual([
      [255, 0, 137],
      [255, 0, 137],
      [0, 255, 0],
      [255, 0, 137],
      [188, 188, 188],
    ]);
  });

  /** What three does after it uploads the texture. */
  function uploaded(t: CityStyleTexture): void {
    t.texture.onUpdate?.(t.texture);
    t.texture.clearUpdateRanges();
  }

  it("uploads whole until the first upload, so the GPU copy starts complete", () => {
    const t = new CityStyleTexture(2500);
    t.setFlags(5, SLOT_SELECTED);
    t.commit();
    expect(t.texture.version).toBeGreaterThan(0);
    expect(t.texture.updateRanges).toEqual([]);
  });

  it("then uploads only the texels a commit changed, one range per row", () => {
    const t = new CityStyleTexture(20_000);
    t.commit();
    uploaded(t);
    const version = t.texture.version;
    t.setFlags(1030, SLOT_SELECTED);
    t.setFlags(5, SLOT_SELECTED);
    t.setFlags(7, SLOT_SELECTED);
    t.commit();
    expect(t.texture.version).toBe(version + 1);
    expect(t.texture.updateRanges).toEqual([
      { start: 5 * 4, count: 3 * 4 },
      { start: 1030 * 4, count: 4 },
    ]);
  });

  it("uploads a small texture whole: a ranged upload costs synchronous GL queries", () => {
    // three reads UNPACK_* back with getParameter around every ranged
    // upload; a stream holds hundreds of small cell textures, and a restyle
    // that queried for each blocked the main thread for over a second.
    const t = new CityStyleTexture(2500);
    t.commit();
    uploaded(t);
    t.setFlags(5, SLOT_SELECTED);
    t.commit();
    expect(t.texture.updateRanges).toEqual([]);
  });

  it("uploads whole when a commit changed most of the texture", () => {
    const t = new CityStyleTexture(20_000);
    t.commit();
    uploaded(t);
    t.setFlags(5, SLOT_SELECTED);
    t.commit();
    expect(t.texture.updateRanges).toHaveLength(1);
    for (let s = 0; s < 20_000; s++) t.setColor(s, 1, 0, 0);
    t.commit();
    expect(t.texture.updateRanges).toEqual([]);
  });

  it("keeps a whole upload whole when a small commit follows before it lands", () => {
    const t = new CityStyleTexture(20_000);
    t.commit();
    uploaded(t);
    for (let s = 0; s < 20_000; s++) t.setColor(s, 1, 0, 0);
    t.commit();
    t.setFlags(5, SLOT_SELECTED);
    t.commit();
    expect(t.texture.updateRanges).toEqual([]);
  });

  it("does not upload a commit that changed nothing", () => {
    const t = new CityStyleTexture(10);
    t.setColor(2, 1, 0, 0);
    t.setFlags(2, SLOT_SELECTED);
    t.commit();
    uploaded(t);
    const version = t.texture.version;
    t.setColor(2, 1, 0, 0);
    t.setFlags(2, SLOT_SELECTED);
    t.clearFlags(SLOT_TEXTURED);
    t.commit();
    expect(t.texture.version).toBe(version);
  });
});

describe("CityStyleMaterial", () => {
  it("reads its colour from the style texture and replaces the colour attribute", () => {
    const m = material();
    const shader = lambertShader();
    m.onBeforeCompile(shader, renderer);
    expect(shader.vertexShader).toContain("citySlot");
    expect(shader.vertexShader).toContain("texelFetch");
    expect(shader.vertexShader).not.toContain("#include <color_vertex>");
    expect(shader.vertexShader).toContain(`& ${SLOT_HIDDEN}`);
    // The SAME uniform objects, so a later texture swap reaches the program.
    expect(shader.uniforms.cityStyleTex).toBe(m.styleUniforms.cityStyleTex);
  });

  it("writes vColor at the width three declares it", () => {
    // three r183 declares `varying vec4 vColor` whatever the defines; a vec3
    // assignment does not compile, and the mesh draws nothing.
    const width = /varying (vec[34]) vColor/.exec(
      ShaderChunk.color_pars_vertex,
    )![1]!;
    const shader = lambertShader();
    material().onBeforeCompile(shader, renderer);
    const writes = [...shader.vertexShader.matchAll(/vColor = (\w+)\(/g)];
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) expect(w[1]).toBe(width);
  });

  it("declares citySlot as uint, the input three binds a Uint32Array to", () => {
    // three binds UNSIGNED_INT data with vertexAttribIPointer; a float input
    // fed that way makes every draw INVALID_OPERATION and nothing renders.
    const shader = lambertShader();
    material().onBeforeCompile(shader, renderer);
    expect(shader.vertexShader).toMatch(/attribute uint citySlot;/);
  });

  it("reads an instance's slots under USE_INSTANCING, in the lit and depth material", () => {
    const uniforms = createStyleUniforms(
      new CityStyleTexture(4),
      DEFAULT_HIGHLIGHT_RGB,
    );
    const lit = lambertShader();
    new CityStyleMaterial(uniforms).onBeforeCompile(lit, renderer);
    const depth = {
      vertexShader: ShaderLib.depth.vertexShader,
      fragmentShader: ShaderLib.depth.fragmentShader,
      uniforms: {},
    } as unknown as WebGLProgramParametersWithUniforms;
    new CityStyleDepthMaterial(uniforms).onBeforeCompile(depth, renderer);
    for (const shader of [lit, depth]) {
      // An integer input, declared only where three binds instances.
      expect(shader.vertexShader).toMatch(
        /#ifdef USE_INSTANCING\s+attribute uint cityInstanceSlot;\s+attribute uint cityTemplateSlot;\s+#endif/,
      );
      // Per surface: the surface's own slot.
      expect(shader.vertexShader).toContain(
        "cityTexelAt(int(citySlot + cityInstanceSlot))",
      );
      // Per instance: the instance's flags, and its colour when a style
      // overrides the template's.
      expect(shader.vertexShader).toContain(
        "cityTexelAt(int(cityInstanceSlot))",
      );
      expect(shader.vertexShader).toContain(`& ${SLOT_OVERRIDE}`);
      expect(shader.vertexShader).toContain(
        "cityTexelAt(int(cityTemplateSlot + citySlot))",
      );
    }
  });

  it("keeps the patch when an instance handler is deleted (the shadow registry's rollback)", () => {
    const m = material();
    m.onBeforeCompile = () => {};
    delete (m as { onBeforeCompile?: unknown }).onBeforeCompile;
    const shader = lambertShader();
    m.onBeforeCompile(shader, renderer);
    expect(shader.vertexShader).toContain("citySlot");
  });

  it("has its own program key, and a clone shares the uniforms", () => {
    const m = material();
    expect(m.customProgramCacheKey()).toMatch(/^city-style-/);
    const clone = m.clone();
    expect(clone.styleUniforms).toBe(m.styleUniforms);
  });
});

describe("CityStyleDepthMaterial", () => {
  it("is a plain depth material that hides a hidden slot from the shadow pass", () => {
    const uniforms = createStyleUniforms(
      new CityStyleTexture(4),
      DEFAULT_HIGHLIGHT_RGB,
    );
    const d = new CityStyleDepthMaterial(uniforms);
    expect(d).toBeInstanceOf(MeshDepthMaterial);
    const shader = {
      vertexShader: ShaderLib.depth.vertexShader,
      fragmentShader: ShaderLib.depth.fragmentShader,
      uniforms: {},
    } as unknown as WebGLProgramParametersWithUniforms;
    d.onBeforeCompile(shader, renderer);
    expect(shader.vertexShader).toContain("attribute uint citySlot;");
    expect(shader.vertexShader).toContain(`& ${SLOT_HIDDEN}`);
    expect(shader.uniforms.cityStyleTex).toBe(uniforms.cityStyleTex);
    expect(d.customProgramCacheKey()).not.toBe(
      new CityStyleMaterial(uniforms).customProgramCacheKey(),
    );
  });
});

describe("SlotStyle", () => {
  const tables = {
    slotObjects: Uint32Array.from([0, 1]),
    slotSurfaces: Uint32Array.from([0, 0]),
    slotTextures: Int32Array.from([-1, 3]),
    objectKeys: ["a", "b"],
  };

  it("re-points every material at the new texture on a rebuild", () => {
    const style = new SlotStyle(tables, DEFAULT_HIGHLIGHT_RGB);
    const before = style.uniforms.cityStyleTex.value;
    style.replace({ ...tables, slotObjects: Uint32Array.from([0, 1, 1]) });
    expect(style.uniforms.cityStyleTex.value).not.toBe(before);
    expect(style.styleTexture.slotCount).toBe(3);
  });

  it("hides every slot of a hidden object, and nothing else", () => {
    const style = new SlotStyle(tables, DEFAULT_HIGHLIGHT_RGB);
    style.setHighlight([{ kind: "object", layerId: "L", objectId: "b" }], null);
    style.setHidden(Uint8Array.from([0, 1]));
    expect(style.isHidden(0)).toBe(false);
    expect(style.isHidden(1)).toBe(true);
    // The highlight is a separate bit and survives.
    expect(style.styleTexture.texel(1)[3]).toBe(SLOT_HIDDEN | SLOT_SELECTED);
    style.setHidden(Uint8Array.from([0, 0]));
    expect(style.isHidden(1)).toBe(false);
    expect(style.styleTexture.texel(1)[3]).toBe(SLOT_SELECTED);
  });

  it("draws selection over hover over the image over the colour", () => {
    const style = new SlotStyle(tables, DEFAULT_HIGHLIGHT_RGB);
    style.setColors([0, 0, 0, 0, 0, 0]);
    style.setTextured((i) => i === 3);
    expect(style.drawnColor(0)).toEqual([0, 0, 0]);
    expect(style.drawnColor(1)).toEqual([1, 1, 1]);
    const b = { kind: "object" as const, layerId: "L", objectId: "b" };
    style.setHighlight([], b);
    const hover = DEFAULT_HIGHLIGHT_RGB.hover;
    expect(style.drawnColor(1)[0]).toBeCloseTo(hover[0], 6);
    style.setHighlight([b], b);
    const highlight = DEFAULT_HIGHLIGHT_RGB.highlight;
    expect(style.drawnColor(1)[0]).toBeCloseTo(highlight[0], 6);
  });
});

describe("SlotStyle styled per instance", () => {
  // Slot 0: an own surface of object 0. Slots 1-2: a template's two
  // surfaces. Slots 3-4: two instances, of objects 0 and 1.
  const tables = {
    slotObjects: Uint32Array.from([0, NO_OBJECT, NO_OBJECT, 0, 1]),
    slotSurfaces: Uint32Array.from([0, 0, 1, WHOLE_OBJECT, WHOLE_OBJECT]),
    slotTextures: Int32Array.from([-1, -1, -1, -1, -1]),
    objectKeys: ["a", "b"],
  };
  const base = [0, 0, 0, 1, 0, 0, 0, 1, 0, NaN, NaN, NaN, NaN, NaN, NaN];

  it("draws an instance in its template's colours until a style colours it", () => {
    const style = new SlotStyle(tables, DEFAULT_HIGHLIGHT_RGB);
    style.setColors(base);
    expect(style.styleTexture.texel(3)[3] & SLOT_OVERRIDE).toBe(0);
    expect(style.drawnColor(3, 1)).toEqual([1, 0, 0]);
    expect(style.drawnColor(3, 2)).toEqual([0, 1, 0]);
    const styled = [...base];
    styled.splice(9, 3, 0, 0, 1);
    style.setColors(styled);
    expect(style.styleTexture.texel(3)[3] & SLOT_OVERRIDE).toBe(SLOT_OVERRIDE);
    expect(style.drawnColor(3, 1)).toEqual([0, 0, 1]);
    expect(style.drawnColor(3, 2)).toEqual([0, 0, 1]);
    expect(style.drawnColor(4, 1)).toEqual([1, 0, 0]);
    style.setColors(base);
    expect(style.drawnColor(3, 2)).toEqual([0, 1, 0]);
  });

  it("hides and highlights an instance through its own slot", () => {
    const style = new SlotStyle(tables, DEFAULT_HIGHLIGHT_RGB);
    style.setColors(base);
    style.setHidden(Uint8Array.from([0, 1]));
    expect(style.isHidden(4)).toBe(true);
    expect(style.isHidden(3)).toBe(false);
    // A template's slots belong to no object and are never hidden.
    expect(style.isHidden(1)).toBe(false);
    expect(style.isHidden(2)).toBe(false);
    style.setHighlight(
      [{ kind: "surface", layerId: "L", objectId: "a", surfaceIndex: 2 }],
      null,
    );
    const highlight = DEFAULT_HIGHLIGHT_RGB.highlight;
    expect(style.drawnColor(3, 1)[0]).toBeCloseTo(highlight[0], 6);
    expect(style.styleTexture.texel(1)[3]).toBe(0);
  });
});
