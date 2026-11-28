// Pure helper: render a mind-map tree as indented text.
// Kept in its own module so App.jsx can use it without
// pulling the whole MindMap component into the first-load bundle.

export function mindmapToText(tree) {
  if (!tree || typeof tree !== "object") return "";
  const lines = [];
  const walk = (node, depth) => {
    const label = node.topic || node.label || "";
    if (!label) return;
    lines.push(`${"  ".repeat(depth)}- ${label}${node.detail ? `: ${node.detail}` : ""}`);
    (node.children || []).forEach((child) => walk(child, depth + 1));
  };
  walk(tree, 0);
  return lines.join("\n");
}
