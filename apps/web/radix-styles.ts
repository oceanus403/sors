import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parse } from "postcss";
import type { Plugin } from "vite";

const require = createRequire(import.meta.url);
const discovery = /^(?:Badge|BaseButton|BaseCard|BaseMenu.*|Box|Button|Callout.*|Card|DropdownMenuContent|Flex|Grid|Heading|PopperContent|ScrollAreaScrollbar|Select.*|Text|TextField.*)$/;
const sheets = ["virtual:radix-discovery.css", "virtual:radix-workspace.css"];

export function radixStyles(): Plugin {
  const source = parse("");
  for (const sheet of ["components", "utilities"]) {
    const file = require.resolve(`@radix-ui/themes/${sheet}.css`);
    source.append(parse(readFileSync(file, "utf8"), { from: file }));
  }
  const initial = source.clone();
  const workspace = source.clone();

  function isInitial(selectors: string[]) {
    return selectors.some((part) => {
      if (/\.(?:xs|sm|md|lg|xl)\\:/.test(part)) return false;
      const names = [...part.matchAll(/\.rt-([A-Z][A-Za-z0-9]*)/g)].map(([, name]) => name);
      return !names.length || names.some((name) => discovery.test(name));
    });
  }

  for (const [sheet, keepInitial] of [[initial, true], [workspace, false]] as const) {
    sheet.walkRules((rule) => {
      if (rule.parent?.type === "atrule" && rule.parent.name === "keyframes") return;
      if (isInitial(rule.selectors) !== keepInitial) rule.remove();
    });
  }
  const initialStyles = initial.clone();
  initialStyles.walkAtRules("keyframes", (rule) => { rule.remove(); });
  const initialBody = initialStyles.toString();
  for (const [sheet, keepInitial] of [[initial, true], [workspace, false]] as const) {
    sheet.walkAtRules((rule) => {
      if (!rule.nodes?.length || (rule.name === "keyframes" && initialBody.includes(rule.params) !== keepInitial)) {
        rule.remove();
      }
    });
  }

  return {
    name: "sors-radix-styles",
    resolveId(id) {
      if (sheets.includes(id)) return "\0" + id;
    },
    load(id) {
      if (id === "\0" + sheets[0]) return initial.toString();
      if (id === "\0" + sheets[1]) return workspace.toString();
    },
  };
}
