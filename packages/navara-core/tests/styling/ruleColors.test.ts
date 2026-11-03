/**
 * `compileRuleEvaluator` reads a field from the surface's attributes first,
 * then the object's (which carry its ancestors'), and metrics over both.
 */
import { describe, expect, it } from "vitest";
import type { CityObject, Surface } from "../../src/citymodel/types";
import type { Rule } from "../../src/rules/types";
import { compileRuleEvaluator } from "../../src/styling/ruleColors";
import { srgbHexToLinear } from "../../src/styling/srgb";

const RED = srgbHexToLinear("#ff0000");

function rule(field: string, value: string | number): Rule {
  return {
    id: field,
    name: field,
    color: "#ff0000",
    logic: "AND",
    enabled: true,
    conditions: [{ field, operator: "=", value }],
  };
}

function roof(attributes: Record<string, unknown>): Surface {
  return {
    type: "RoofSurface",
    rings: [
      [
        [0, 0, 10],
        [10, 0, 10],
        [10, 10, 10],
        [0, 10, 10],
      ],
    ],
    attributes,
    lod: "2",
  };
}

function colour(
  rules: Rule[],
  surfaceAttributes: Record<string, unknown>,
  objectAttributes: Record<string, unknown>,
) {
  const surface = roof(surfaceAttributes);
  const object: CityObject = {
    id: "B1",
    objectType: "Building",
    attributes: objectAttributes,
    surfaces: [surface],
    bbox: null,
    children: [],
    parents: [],
    lod: "2",
  };
  return compileRuleEvaluator(rules)!(
    { surfaceIndex: 0, surface },
    { objectId: "B1", object, attributes: objectAttributes },
  );
}

describe("compileRuleEvaluator attributes", () => {
  it("reads the object's attribute when the surface has none", () => {
    expect(colour([rule("use", "office")], {}, { use: "office" })).toEqual(RED);
  });

  it("reads the object's attribute when the surface has others", () => {
    expect(
      colour([rule("use", "office")], { slope: 3 }, { use: "office" }),
    ).toEqual(RED);
  });

  it("puts the surface's attribute over the object's", () => {
    expect(
      colour([rule("use", "shop")], { use: "shop" }, { use: "office" }),
    ).toEqual(RED);
    expect(
      colour([rule("use", "office")], { use: "shop" }, { use: "office" }),
    ).toBeNull();
  });

  it("puts metrics over both", () => {
    expect(
      colour(
        [rule("inclinationDeg", 0)],
        { inclinationDeg: 30 },
        { inclinationDeg: 30 },
      ),
    ).toEqual(RED);
  });
});
