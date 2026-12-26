// Each of the engine, auto and analysis slices has its own copy of AM's
// catalog validator. Fail the next upgrade if its identity branch has moved.
export function withCharacterQualifier(body, shared) {
  const signature = "function dEe(e, t, r, n, a = !1, o = !0) {\n    const i = a ? ip(t) : cEe(t);";
  if (body.split(signature).length !== 2 || body.includes("inlayCharacterTags"))
    throw new Error("Review the identity.character_tag validator for this Asset Maid release.");
  const qualified = signature.replace(" : cEe(t);", ' : e.id === "identity.character_tag" ? inlayCharacterTags(t, cEe) : cEe(t);');
  return '// Port: permit a colon inside a character series qualifier.\nimport { inlayCharacterTags } from "' + shared + '/character-tags.js";\n\n'
    + body.replace(signature, qualified);
}
