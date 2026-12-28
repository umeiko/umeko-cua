import { parse, type Pattern } from "acorn";

function collect(pattern: Pattern, names: Set<string>): void {
  switch (pattern.type) {
    case "Identifier":
      names.add(pattern.name);
      break;
    case "AssignmentPattern":
      collect(pattern.left, names);
      break;
    case "RestElement":
      collect(pattern.argument, names);
      break;
    case "ArrayPattern":
      for (const item of pattern.elements) if (item) collect(item, names);
      break;
    case "ObjectPattern":
      for (const item of pattern.properties)
        collect(
          item.type === "RestElement" ? item.argument : item.value,
          names,
        );
      break;
  }
}

// Each call gets a fresh async scope. Publish accessors only after the cell
// succeeds, keeping closure references and normal let/const assignment semantics.
export function compileCell(code: string): string {
  if (typeof code !== "string" || code.length > 100_000) {
    throw new TypeError("Expected a JS string of at most 100000 characters");
  }
  const program = parse(code, {
    ecmaVersion: 2022,
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
  });
  const names = new Set<string>();
  for (const node of program.body) {
    if (node.type === "VariableDeclaration") {
      for (const item of node.declarations) collect(item.id, names);
    } else if (
      node.type === "FunctionDeclaration" ||
      node.type === "ClassDeclaration"
    ) {
      if (node.id) names.add(node.id.name);
    }
  }
  let helper = "__publish";
  for (let i = 0; names.has(helper) || code.includes(helper); i++)
    helper = "__publish" + i;
  const publish = Array.from(names, (name) => {
    const arg = name === "v" ? "_" : "v";
    return `${helper}(${JSON.stringify(name)},()=>${name},${arg}=>{${name}=${arg}});`;
  });
  // A top-level return ends the cell; serialize it through the bounded inspect channel.
  return `(async (${helper}) => { "use strict";
    return (async () => {
      ${code}
      ;
      ${publish.join("\n")}
    })().then(value => { if (value !== undefined) inspect(value); });
  })`;
}
